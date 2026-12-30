//! Recovery for workspace-root checkouts created by this isolated profile.
//! The caller serializes the operation and durably replaces one record per
//! `persist` callback. Only explicit retention may reclaim a freshly moved,
//! reverified copy. Never force removal or retry deletion of a parked copy.
mod output;
mod removal;
pub(crate) use removal::remove;
#[cfg(test)]
mod tests;

use self::output::Output;
use super::*;
use crate::{instance, proof, wire, workers::Registry};
use std::{
    io::Read,
    path::PathBuf,
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

type Result<T> = std::result::Result<T, &'static str>;
const FAILED: &str = "worktree_restore_failed";

fn oid(s: &str) -> bool {
    matches!(s.len(), 40 | 64)
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn overlaps(a: &str, b: &str) -> bool {
    #[cfg(windows)]
    let (a, b) = (a.to_lowercase(), b.to_lowercase());
    let (a, b): (&Path, &Path) = (a.as_ref(), b.as_ref());
    a.starts_with(b) || b.starts_with(a)
}

/// Syntactic v1 validation at load time. Ownership and repository identity are
/// checked again on disk, under the checkout leases, before any mutation.
pub fn valid_archive(record: &Value) -> bool {
    let Some(a) = record.get("checkoutArchive") else {
        return true;
    };
    let (Some(path), Some(id), Some(q)) = (
        record.string("path"),
        record.string("id"),
        a.string("quarantinePath"),
    ) else {
        return false;
    };
    let Some(uuid) = Path::new(q)
        .file_name()
        .and_then(|n| n.to_str())
        .and_then(|n| n.strip_prefix(&format!(".{id}.reclaim-")))
    else {
        return false;
    };
    a.only(&[
        "head",
        "commonDirectory",
        "archivedAt",
        "quarantinePath",
        "restoring",
    ]) && record.get("disposable") == Some(&Value::Bool(true))
        && valid_id(id)
        && record.string("branch").is_some_and(valid_ref)
        && a.string("head").is_some_and(oid)
        && matches!(
            a.get("archivedAt"),
            Some(Value::Number(0..=9_007_199_254_740_991))
        )
        && matches!(a.get("restoring"), None | Some(Value::Bool(_)))
        && a.string("commonDirectory")
            .is_some_and(|p| Path::new(p).is_absolute() && !p.contains(['\0', '\r', '\n']))
        && Path::new(path).is_absolute()
        && !path.contains(['\0', '\r', '\n'])
        && Path::new(path)
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|name| checkout_name(name, id))
        && uuid.len() == 36
        && uuid.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit() && !b.is_ascii_uppercase()
            }
        })
        && Path::new(path)
            .with_file_name(format!(".{id}.reclaim-{uuid}"))
            .to_str()
            == Some(q)
}

/// An interrupted restoration or a parked copy still holds capacity. Errors,
/// dangling symlinks and unexpected directory entries count as occupied.
pub fn retained(record: &Value) -> bool {
    let occupied = |path: &str| require_absent(Path::new(path)).is_err();
    record.string("path").is_none_or(occupied)
        || record.get("checkoutArchive").is_some_and(|a| {
            a.get("restoring") == Some(&Value::Bool(true))
                || a.string("quarantinePath").is_none_or(occupied)
        })
}

// One budget covers all Git probes and the session query, not one timeout
// per command. Reject truncated or non-UTF8 observations, never log stderr.
fn capture(cmd: &mut Command, deadline: Instant, quiet: bool) -> Result<String> {
    if Instant::now() >= deadline {
        return Err("git_failed");
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.env(
            "SystemRoot",
            std::env::var_os("SystemRoot").ok_or("git_failed")?,
        )
        .creation_flags(0x08000000);
    }
    let mut child = cmd
        .stdin(Stdio::null())
        .stderr(if quiet { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|_| "git_failed")?;
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take();
    let (send, recv) = mpsc::channel();
    thread::spawn(move || {
        const LIMIT: usize = 1024 * 1024;
        let mut text = String::new();
        if stdout
            .take(LIMIT as u64 + 1)
            .read_to_string(&mut text)
            .is_ok()
            && text.len() <= LIMIT
            // Warnings can indicate an incomplete worktree listing.
            && stderr.is_none_or(|mut stream| matches!(stream.read(&mut [0]), Ok(0)))
        {
            let _ = send.send(text);
        }
    });
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => {
                return recv
                    .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                    .map_err(|_| "git_failed");
            }
            Ok(Some(_)) => return Err("git_failed"),
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(5)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("git_failed");
            }
        }
    }
}

#[derive(Clone, Copy)]
enum Inspection {
    Clean,
    Populate,
    Removal { strip: bool },
}

struct Checkout<'a> {
    path: &'a str,
    source: &'a str,
    branch: &'a str,
    deadline: Instant,
    _leases: Vec<fs::File>,
}

impl<'a> Checkout<'a> {
    fn acquire(
        agent: &Path,
        source: &'a str,
        records: &'a [Value],
        index: usize,
        quarantine: &str,
    ) -> Result<Self> {
        let record = &records[index];
        let path = record.string("path").ok_or(FAILED)?;
        let id = record.string("id").ok_or(FAILED)?;
        let branch = record.string("branch").ok_or(FAILED)?;
        let mut workspace = Path::new(source);
        if let Some(relative) = record.string("sourceRootRelativePath") {
            for segment in relative.rsplit('/') {
                if workspace.file_name().and_then(|n| n.to_str()) != Some(segment) {
                    return Err("ownership_changed");
                }
                workspace = workspace.parent().ok_or(FAILED)?;
            }
        }
        if !valid_id(id)
            || !valid_ref(branch)
            || branch == "HEAD"
            || (cfg!(windows) && id.ends_with('.'))
            || record.get("disposable") != Some(&Value::Bool(true))
            || !checkout_name(
                path,
                &checkout_base(agent, workspace.to_str().ok_or(FAILED)?, id)?,
            )
            || directory(source).as_deref() != Some(source)
            || Path::new(path)
                .parent()
                .and_then(Path::to_str)
                .is_none_or(|p| directory(p).as_deref() != Some(p))
        {
            return Err("ownership_changed");
        }
        for (_, other) in records.iter().enumerate().filter(|(i, _)| *i != index) {
            for entry in [
                other.string("path"),
                other
                    .get("checkoutArchive")
                    .and_then(|a| a.string("quarantinePath")),
            ]
            .into_iter()
            .flatten()
            {
                let conflicts = |p: &str| overlaps(path, p) || overlaps(quarantine, p);
                if conflicts(entry) || directory(entry).as_deref().is_some_and(conflicts) {
                    return Err("ownership_changed");
                }
            }
        }
        Ok(Self {
            path,
            source,
            branch,
            deadline: Instant::now() + Duration::from_secs(30),
            _leases: vec![lease(agent, path, false)?, lease(agent, quarantine, false)?],
        })
    }

    fn git(&self, cwd: &str, args: &[&str]) -> Result<String> {
        let mut cmd = crate::environment::command("git");
        let path = cmd
            .get_envs()
            .find(|(k, _)| *k == "PATH")
            .and_then(|(_, v)| v.map(ToOwned::to_owned))
            .or_else(|| std::env::var_os("PATH"))
            .ok_or("git_failed")?;
        cmd.current_dir(cwd)
            .env_clear()
            .env("PATH", path)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_NO_REPLACE_OBJECTS", "1")
            .env("GIT_ALLOW_PROTOCOL", "")
            .env("LC_ALL", "C")
            .args([
                "--no-pager",
                "--no-optional-locks",
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "core.fsmonitor=false",
                "-c",
                "core.untrackedCache=false",
                "-c",
                "submodule.recurse=false",
            ])
            .args(args);
        let mut s = capture(
            &mut cmd,
            self.deadline,
            args.starts_with(&["worktree", "list"]),
        )?;
        if s.ends_with('\n') {
            s.pop();
        }
        Ok(s)
    }

    fn repository(&self, cwd: &str) -> Result<String> {
        let paths = self.git(
            cwd,
            &[
                "rev-parse",
                "--path-format=absolute",
                "--show-toplevel",
                "--git-common-dir",
            ],
        )?;
        let (root, common) = paths.split_once('\n').ok_or("ownership_changed")?;
        if common.contains(['\r', '\n'])
            || directory(root).as_deref() != Some(cwd)
            || directory(cwd).as_deref() != Some(cwd)
        {
            return Err("ownership_changed");
        }
        directory(common).ok_or("ownership_changed")
    }

    fn head(&self) -> Result<String> {
        let head = self.git(
            self.source,
            &[
                "rev-parse",
                "--verify",
                &format!("refs/heads/{}^{{commit}}", self.branch),
            ],
        )?;
        if !oid(&head) {
            return Err("ownership_changed");
        }
        Ok(head)
    }

    // Validate the one linked checkout at the exact recorded commit. A .git
    // pointer alone cannot grant permission to move it or populate its index.
    fn identity(&self, path: &str, common: &str, head: &str) -> Result<PathBuf> {
        if directory(path).as_deref() != Some(path)
            || !fs::symlink_metadata(Path::new(path).join(".git")).is_ok_and(|m| m.is_file())
            || self.repository(path)? != common
            || (self.branch != "HEAD"
                && self.git(path, &["symbolic-ref", "HEAD"])?
                    != format!("refs/heads/{}", self.branch))
            || self.git(path, &["rev-parse", "--verify", "HEAD"])? != head
        {
            return Err("ownership_changed");
        }
        let list = self.git(self.source, &["worktree", "list", "--porcelain", "-z"])?;
        let mut entries = list.split("\0\0").filter(|entry| {
            entry
                .split('\0')
                .next()
                .and_then(|line| line.strip_prefix("worktree "))
                .and_then(directory)
                .as_deref()
                == Some(path)
        });
        let entry = entries.next().ok_or("ownership_changed")?;
        let branch = if self.branch == "HEAD" {
            "detached".to_owned()
        } else {
            format!("branch refs/heads/{}", self.branch)
        };
        if entries.next().is_some() || !entry.split('\0').any(|s| s == branch) {
            return Err("ownership_changed");
        }
        if entry
            .split('\0')
            .any(|s| s == "locked" || s.starts_with("locked "))
        {
            return Err("locked");
        }
        let gitdir = PathBuf::from(
            directory(&self.git(path, &["rev-parse", "--absolute-git-dir"])?)
                .ok_or("ownership_changed")?,
        );
        if gitdir.parent() != Some(&Path::new(common).join("worktrees"))
            || fs::symlink_metadata(gitdir.join("index")).is_ok_and(|m| !m.is_file())
        {
            return Err("ownership_changed");
        }
        for marker in [
            "MERGE_HEAD",
            "CHERRY_PICK_HEAD",
            "REVERT_HEAD",
            "BISECT_LOG",
            "rebase-merge",
            "rebase-apply",
            "sequencer",
            "index.lock",
        ] {
            if require_absent(&gitdir.join(marker)).is_err() {
                return Err("operation_in_progress");
            }
        }
        Ok(gitdir)
    }

    fn check_filters(&self, path: &str) -> Result<()> {
        // Never execute clean/smudge or process filters from local config.
        if self
            .git(path, &["config", "--null", "--list", "--name-only"])?
            .split('\0')
            .any(|k| k.starts_with("filter."))
        {
            return Err("git_failed");
        }
        Ok(())
    }

    fn inspect(
        &self,
        path: &str,
        mode: Inspection,
        output: Option<&Output<'_>>,
    ) -> Result<(HashSet<PathBuf>, String)> {
        self.check_filters(path)?;
        let index = self.git(path, &["ls-files", "-v", "--stage", "-z"])?;
        let mut dirs = HashSet::from([PathBuf::from(path)]);
        let mut submodules = HashSet::new();
        for entry in index.split_terminator('\0') {
            if !entry.starts_with("H ") {
                return Err("index_flags");
            }
            let (_, file) = entry.split_once('\t').ok_or("git_failed")?;
            if entry.starts_with("H 160000 ") {
                // Archival and worker operations always retain submodules. An
                // explicit clean removal can preserve an unused gitlink.
                if !matches!(mode, Inspection::Removal { .. }) || output.is_none() {
                    return Err("submodule");
                }
                submodules.insert(file);
            }
            if file
                .rsplit('/')
                .next()
                .is_some_and(|s| s.eq_ignore_ascii_case("sessions.sqlite"))
            {
                return Err("dirty");
            }
            let file = Path::new(path).join(file);
            for ancestor in file.ancestors().skip(1) {
                if !dirs.insert(ancestor.to_owned()) {
                    break;
                }
            }
        }
        if !submodules.is_empty() {
            for line in self
                .git(path, &["submodule", "status", "--recursive"])?
                .lines()
            {
                let (head, file) = line
                    .strip_prefix('-')
                    .and_then(|s| s.split_once(' '))
                    .ok_or("submodule")?;
                if !oid(head) || !submodules.remove(file) {
                    return Err("submodule");
                }
                let dir = Path::new(path).join(file);
                if require_absent(&dir).is_err()
                    && (dir.to_str().and_then(directory).as_deref() != dir.to_str()
                        || fs::read_dir(&dir)
                            .map_err(|_| "submodule")?
                            .next()
                            .is_some())
                {
                    return Err("submodule");
                }
            }
            if !submodules.is_empty() {
                return Err("submodule");
            }
        }
        let status = self.git(
            path,
            &[
                "status",
                "--porcelain=v1",
                "-z",
                "--ignored=matching",
                "--untracked-files=all",
                "--ignore-submodules=all",
            ],
        )?;
        if let Some(output) = output {
            if let Some((command, agent, settings)) = output.source
                && !status.is_empty()
            {
                let mut input = object! {"operation":"ignored","path":path,"index":index,"status":status.as_str(),
                "strip":matches!(mode, Inspection::Removal { strip: true })};
                if let Some(patterns) = settings.get("regenerableIgnored") {
                    input.set("patterns", patterns.clone());
                }
                if !crate::store::checkout_output(command, agent, input, self.deadline) {
                    return Err("dirty");
                }
            } else {
                output.check(Path::new(path), &status, &dirs, self.deadline)?;
            }
        } else if status
            .split_terminator('\0')
            .any(|line| !matches!(mode, Inspection::Populate) || !line.starts_with(" D "))
        {
            return Err("dirty");
        }
        // Even a status-clean tracked directory can contain an independent
        // repository that Git will not report as an untracked file.
        if dirs
            .iter()
            .any(|dir| dir != Path::new(path) && require_absent(&dir.join(".git")).is_err())
        {
            return Err("dirty");
        }
        Ok((dirs, status))
    }

    fn bindings(
        &self,
        agent: &Path,
        workers: &Registry,
        record: &Value,
        tracked: &HashSet<PathBuf>,
    ) -> Result<Value> {
        let [node, launcher] = workers.command.as_slice() else {
            return Err("session_directory");
        };
        let node = Path::new(node);
        let launcher = Path::new(launcher);
        if !node.is_absolute()
            || !node
                .file_stem()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.eq_ignore_ascii_case("node"))
            || !launcher.is_absolute()
            || !launcher.ends_with("run-coding-agent-source.mjs")
        {
            return Err("session_directory");
        }
        let root = launcher
            .parent()
            .and_then(Path::parent)
            .ok_or("session_directory")?
            .join("packages/coding-agent");
        let mut cmd = Command::new(node);
        cmd.env_clear()
            .current_dir(root)
            .env("VOLT_CODING_AGENT_DIR", agent)
            .env("VOLT_SYSTEM_TEMP_DIR", agent.join("tmp"))
            .args([
                "--conditions=volt-source",
                "--input-type=module",
                "--eval",
                include_str!("../retention.mjs"),
                "--",
            ])
            .arg(record.to_string());
        let output = capture(&mut cmd, self.deadline, false).map_err(|_| "session_directory")?;
        let sessions = wire::parse(&output).ok_or("session_directory")?;
        let (
            Some(Value::Array(ids)),
            Some(Value::Array(defaults)),
            Some(Value::Array(directories)),
        ) = (
            sessions.get("sessionIds"),
            sessions.get("defaultSessionIds"),
            sessions.get("directories"),
        )
        else {
            return Err("session_directory");
        };
        if ids.is_empty() && record.get("createdBySessionId").is_none() {
            return Err("pending_launch");
        }
        if workers.checkout_busy(self.path, ids)
            || record
                .get("createdBySessionId")
                .is_some_and(|id| workers.checkout_busy(self.path, std::slice::from_ref(id)))
        {
            return Err("worktree_busy");
        }
        for cwd in directories {
            let cwd = cwd.text().ok_or("session_directory")?;
            if directory(cwd).as_deref() != Some(cwd) || !tracked.contains(Path::new(cwd)) {
                return Err("session_directory");
            }
        }
        let mut bound = record.clone();
        bound.set("sessionIds", ids.clone());
        if !defaults.is_empty() {
            bound.set("defaultSessionIds", defaults.clone());
        }
        Ok(bound)
    }

    fn populate(&self, gitdir: &Path) -> Result<()> {
        let path = self.path;
        self.check_filters(path)?;
        if !self.git(path, &["ls-files", "--others", "-z"])?.is_empty() {
            return Err(FAILED);
        }
        match fs::symlink_metadata(gitdir.join("index")) {
            Ok(m) if m.is_file() => (),
            Err(e) if e.kind() == ErrorKind::NotFound => {
                self.git(path, &["read-tree", "HEAD"])?;
            }
            _ => return Err(FAILED),
        }
        self.inspect(path, Inspection::Populate, None)?;
        // Non-force writes only missing files. Existing tracked files can
        // yield nonzero status; the complete final inspection is decisive.
        let _ = self.git(path, &["checkout-index", "--all"]);
        self.inspect(path, Inspection::Clean, None)?;
        Ok(())
    }
}

/// Park a clean owned checkout. The archived record is durable *before* the
/// move, so a failed move, a late writer, or a crash is recoverable in place.
pub fn archive(
    agent: &Path,
    source: &str,
    records: &[Value],
    index: usize,
    workers: &Registry,
    persist: impl FnMut(Value) -> Result<()>,
) -> Result<()> {
    park(agent, source, records, index, workers, None, persist)
}

/// Explicitly configured retention may make a cold archive. Default sweeps
/// still park the checkout; disabling retention never opts into deletion.
pub(crate) fn reclaim(
    agent: &Path,
    source: &str,
    records: &[Value],
    index: usize,
    workers: &Registry,
    cleanup: &Value,
    persist: impl FnMut(Value) -> Result<()>,
) -> Result<()> {
    let record = records.get(index).ok_or("worktree_not_found")?;
    let retention = cleanup.get("retention").ok_or("retention_disabled")?;
    let Some(Value::Number(ttl @ 1..=9_007_199_254_740_991)) = retention.get("ttlMs") else {
        return Err("retention_disabled");
    };
    if retention.get("enabled") != Some(&Value::Bool(true)) {
        return Err("retention_disabled");
    }
    let last_active = record.get("inactiveAt").or_else(|| record.get("createdAt"));
    if !matches!(last_active, Some(Value::Number(at)) if *at >= 0 && *at <= instance::now() - *ttl)
    {
        return Err("not_expired");
    }
    park(
        agent,
        source,
        records,
        index,
        workers,
        Some(Output::configured(cleanup, agent, workers)),
        persist,
    )
}

fn park(
    agent: &Path,
    source: &str,
    records: &[Value],
    index: usize,
    workers: &Registry,
    output: Option<Output<'_>>,
    mut persist: impl FnMut(Value) -> Result<()>,
) -> Result<()> {
    let record = records.get(index).ok_or("worktree_not_found")?;
    if crate::state::review::recorded(record) {
        return Err("worktree_busy");
    }
    if record.get("checkoutArchive").is_some() {
        return Err(if retained(record) {
            "recovery_required"
        } else {
            "already_archived"
        });
    }
    if record.get("disposable") != Some(&Value::Bool(true)) {
        return Err("not_disposable");
    }
    let path = record.string("path").ok_or("ownership_changed")?;
    let id = record
        .string("id")
        .filter(|id| valid_id(id))
        .ok_or("ownership_changed")?;
    let quarantine = Path::new(path).with_file_name(format!(
        ".{id}.reclaim-{}",
        proof::uuid().map_err(|_| "git_failed")?
    ));
    let q = quarantine.to_str().ok_or("ownership_changed")?;
    let checkout = Checkout::acquire(agent, source, records, index, q)?;
    let common = checkout.repository(source)?;
    let head = checkout.head()?;
    checkout.identity(path, &common, &head)?;
    let inspect = |location: &str| {
        let (dirs, _) = checkout.inspect(location, Inspection::Clean, output.as_ref())?;
        // An ID alone cannot locate a creator's cwd. Keep even ignored or
        // empty directories when the creator's location cannot be queried.
        if record.get("createdBySessionId").is_some()
            && record.get("createdBySessionRef").is_none()
            && !checkout
                .git(location, &["ls-files", "--others", "--directory", "-z"])?
                .is_empty()
        {
            return Err("session_directory");
        }
        Ok(dirs)
    };
    let tracked = inspect(path)?;
    let mut bound = checkout.bindings(agent, workers, record, &tracked)?;
    let pin = format!(
        "refs/volt/archives/{}/{head}",
        instance::digest(path.as_bytes())
    );
    if checkout
        .git(
            source,
            &[
                "update-ref",
                "--no-deref",
                &pin,
                &head,
                &"0".repeat(head.len()),
            ],
        )
        .is_err()
        && checkout.git(source, &["rev-parse", "--verify", &pin])? != head
    {
        return Err("git_failed");
    }
    bound.set(
        "checkoutArchive",
        object! {
            "head":head.as_str(), "commonDirectory":common.as_str(),
            "archivedAt":instance::now(), "quarantinePath":q
        },
    );
    if !valid_archive(&bound) {
        return Err("ownership_changed");
    }
    require_absent(&quarantine)?;
    persist(bound)?;
    checkout.identity(path, &common, &head)?;
    inspect(path)?;
    require_absent(&quarantine)?;
    checkout.git(source, &["worktree", "move", "--", path, q])?;
    checkout.identity(q, &common, &head)?;
    if output.is_some() {
        // The original path is no longer the deletion target. A late write,
        // failed check or Git refusal leaves the durable recovery intent in
        // place; resume can move that exact checkout back without resetting.
        if checkout.repository(source)? != common
            || checkout.head()? != head
            || checkout.git(source, &["rev-parse", "--verify", &pin])? != head
            || inspect(q).is_err()
            || require_absent(Path::new(path)).is_err()
        {
            return Err("recovery_required");
        }
        checkout
            .git(source, &["worktree", "remove", "--", q])
            .map_err(|_| "recovery_required")?;
        if require_absent(&quarantine).is_err() || require_absent(Path::new(path)).is_err() {
            return Err("recovery_required");
        }
    }
    Ok(())
}

/// Restore a validated archive after authorizing a session. Cold restoration
/// persists its capacity reservation *before* Git creates a new checkout.
pub fn restore(
    agent: &Path,
    source: &str,
    records: &[Value],
    index: usize,
    mut persist: impl FnMut(Value) -> Result<()>,
) -> Result<()> {
    let record = records.get(index).ok_or("worktree_not_found")?;
    let Some(a) = record.get("checkoutArchive") else {
        return Ok(());
    };
    if !valid_archive(record) {
        return Err(FAILED);
    }
    let q = a.string("quarantinePath").unwrap();
    let common = a.string("commonDirectory").unwrap();
    let head = a.string("head").unwrap();
    let checkout = Checkout::acquire(agent, source, records, index, q)?;
    let path = checkout.path;
    let cold = require_absent(Path::new(path)).is_ok() && require_absent(Path::new(q)).is_ok();
    let restoring = a.get("restoring") == Some(&Value::Bool(true));
    if cold
        && !restoring
        && records
            .iter()
            .filter(|r| r.string("workspaceName") == record.string("workspaceName") && retained(r))
            .count()
            >= WORKSPACE_LIMIT
    {
        return Err("worktree_limit_reached");
    }
    let preflight = || -> Result<()> {
        if Path::new(path)
            .parent()
            .and_then(Path::to_str)
            .is_none_or(|parent| directory(parent).as_deref() != Some(parent))
            || checkout.repository(source)? != common
            || checkout.head()? != head
        {
            return Err(FAILED);
        }
        if cold {
            let branch = format!("branch refs/heads/{}", checkout.branch);
            if checkout
                .git(source, &["worktree", "list", "--porcelain", "-z"])?
                .split('\0')
                .any(|line| line == branch)
            {
                return Err(FAILED);
            }
        }
        Ok(())
    };
    if cold && !restoring {
        preflight()?;
        let mut reserved = record.clone();
        let mut data = a.clone();
        data.set("restoring", true);
        reserved.set("checkoutArchive", data);
        persist(reserved)?;
    }
    // A branch can advance while the reservation is being published. Release
    // only before attempting mutation and while both paths are still absent.
    if preflight().is_err() {
        if cold && require_absent(Path::new(path)).is_ok() && require_absent(Path::new(q)).is_ok() {
            let mut released = record.clone();
            let Value::Object(mut data) = a.clone() else {
                unreachable!()
            };
            data.remove("restoring");
            released.set("checkoutArchive", Value::Object(data));
            persist(released)?;
        }
        return Err(FAILED);
    }
    if cold {
        require_absent(Path::new(q))?;
        require_absent(Path::new(path))?;
        checkout.git(
            source,
            &[
                "worktree",
                "add",
                "--no-checkout",
                "--no-guess-remote",
                "--",
                path,
                checkout.branch,
            ],
        )?;
    } else if require_absent(Path::new(q)).is_err() {
        checkout.identity(q, common, head)?;
        require_absent(Path::new(path))?;
        checkout.git(source, &["worktree", "move", "--", q, path])?;
    }
    let gitdir = checkout.identity(path, common, head)?;
    if cold || restoring {
        checkout.populate(&gitdir)?;
        checkout.identity(path, common, head)?;
    }
    require_absent(Path::new(q))?;
    let Value::Object(mut restored) = record.clone() else {
        unreachable!()
    };
    restored.remove("checkoutArchive");
    persist(Value::Object(restored))
}
