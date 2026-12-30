//! Local control provisioning for ordinary v1 worktrees. The caller pins the
//! registered workspace generation and serializes admission through publication.
//! Archive and restore never discard a checkout left by a failed save.
mod listing;
mod process;
pub(crate) use process::run as run_command;
mod recovery;
use crate::{
    instance::private_dir,
    state::{directory, valid_source_root},
    wire::{Value, object},
};
pub(crate) use listing::{dirty, filter_bindings};
pub use recovery::{archive, restore, retained, valid_archive};
pub(crate) use recovery::{reclaim, remove};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    hash::{BuildHasher, RandomState},
    io::ErrorKind,
    path::Path,
};

pub(crate) const WORKSPACE_LIMIT: usize = 16;

fn valid_id(id: &str) -> bool {
    id.len() <= 64
        && id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b))
}

fn valid_ref(name: &str) -> bool {
    !name.is_empty()
        && name.encode_utf16().count() <= 255
        && !name.starts_with(['-', '/'])
        && !name.ends_with(['/', '.'])
        && !name.ends_with(".lock")
        && !name.contains(['~', '^', ':', '?', '*', '[', '\\', '\u{feff}'])
        && !name
            .chars()
            .any(|c| c.is_ascii_control() || c.is_whitespace())
        && !["..", "@{", "//"].iter().any(|s| name.contains(s))
}

fn slug() -> String {
    let adjectives = [
        "amber", "brisk", "calm", "dusky", "eager", "fresh", "keen", "lucid", "quiet", "swift",
    ];
    let nouns = [
        "basin", "cedar", "delta", "ember", "grove", "harbor", "mesa", "ridge", "summit", "vale",
    ];
    // A display name, not a credential. Check it for collisions like any supplied id.
    let n = RandomState::new().hash_one(()) as usize;
    format!(
        "{}-{}-{:02}",
        adjectives[n % 10],
        nouns[n / 10 % 10],
        n / 100 % 100
    )
}

fn adopted_id(path: &str, used: &HashSet<&str>) -> String {
    let name = Path::new(path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    let mut base = String::new();
    let mut replacing = false;
    for c in name.to_lowercase().chars() {
        if base.is_empty() && !c.is_ascii_alphanumeric() {
            continue;
        }
        if c.is_ascii_alphanumeric() || "._-".contains(c) {
            base.push(c);
            replacing = false;
        } else if !replacing {
            base.push('-');
            replacing = true;
        }
        if base.len() == 64 {
            break;
        }
    }
    if base.is_empty() {
        base.push_str("adopted");
    }
    if !used.contains(base.as_str()) {
        return base;
    }
    for index in 1..100 {
        let suffix = format!("-{index}");
        base.truncate(64 - suffix.len());
        let id = format!("{base}{suffix}");
        if !used.contains(id.as_str()) {
            return id;
        }
    }
    slug()
}

// The daemon can have been launched from a different Git checkout. Do not
// inherit a hook's repository, worktree, object store or index selection.
fn run_git(cwd: &str, args: &[&str]) -> Result<String, &'static str> {
    let output = run_command(
        crate::environment::command("git")
            .current_dir(cwd)
            .env_remove("GIT_DIR")
            .env_remove("GIT_COMMON_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE")
            .env_remove("GIT_OBJECT_DIRECTORY")
            .env_remove("GIT_ALTERNATE_OBJECT_DIRECTORIES")
            .env_remove("GIT_NAMESPACE")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("LC_ALL", "C")
            .args(args),
    )?;
    if !output.status.success() {
        let error = String::from_utf8_lossy(&output.stderr).to_ascii_lowercase();
        return Err(if error.contains("not a git repository") {
            "not_a_git_repository"
        } else if error.contains("already exists") {
            if error.contains("branch") || error.contains("-b") {
                "worktree_branch_conflict"
            } else {
                "worktree_exists"
            }
        } else {
            "git_failed"
        });
    }
    let mut result = String::from_utf8(output.stdout).map_err(|_| "git_failed")?;
    if result.ends_with('\n') {
        result.pop();
    }
    Ok(result)
}

pub fn top_level(cwd: &str) -> Result<String, &'static str> {
    directory(&run_git(cwd, &["rev-parse", "--show-toplevel"])?).ok_or("git_failed")
}

pub fn common_dir(root: &str) -> Result<String, &'static str> {
    directory(&run_git(
        root,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )?)
    .ok_or("git_failed")
}

fn default_base(root: &str) -> Option<String> {
    if let Ok(branch) = run_git(root, &["symbolic-ref", "--short", "-q", "HEAD"])
        && valid_ref(&branch)
    {
        return Some(branch);
    }
    run_git(root, &["rev-parse", "HEAD"])
        .ok()
        .filter(|sha| (4..=64).contains(&sha.len()) && sha.bytes().all(|b| b.is_ascii_hexdigit()))
}

// Never attribute a nested or unrelated repository to the parent workspace.
pub(crate) fn adopted_branch(source: &str, target: &str) -> Result<String, &'static str> {
    if source == target
        || top_level(source).as_deref() != Ok(source)
        || common_dir(source).map_err(|_| "worktree_source_unregistered")? != common_dir(target)?
    {
        return Err("worktree_source_unregistered");
    }
    // -z keeps whitespace, quotes and non-ASCII paths literal. Require both
    // checkouts in the same list; the target's .git pointer alone isn't proof.
    let list = run_git(source, &["worktree", "list", "--porcelain", "-z"])?;
    let mut source_listed = false;
    let mut branch = None;
    for entry in list.split("\0\0") {
        let mut lines = entry.split('\0');
        let Some(path) = lines
            .next()
            .and_then(|line| line.strip_prefix("worktree "))
            .and_then(directory)
        else {
            continue;
        };
        if path == source {
            source_listed = true;
        } else if path == target {
            branch = lines.find_map(|line| {
                if line == "detached" {
                    Some("HEAD")
                } else {
                    line.strip_prefix("branch refs/heads/")
                }
            });
        }
    }
    if !source_listed {
        return Err("worktree_source_unregistered");
    }
    let branch = branch.ok_or("worktree_not_found")?;
    if !valid_ref(branch) {
        return Err("git_failed");
    }
    Ok(branch.to_owned())
}

// Git accepts an existing empty directory. Volt must never take one over,
// or follow a dangling symlink to an unowned destination.
fn require_absent(path: &Path) -> Result<(), &'static str> {
    match fs::symlink_metadata(path) {
        Ok(_) => Err("worktree_exists"),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(_) => Err("git_failed"),
    }
}

// The unsuffixed V1 path is an ownership check, never a new destination.
fn checkout_base(agent: &Path, workspace_path: &str, id: &str) -> Result<String, &'static str> {
    if !valid_id(id) {
        return Err("invalid_worktree_id");
    }
    let agent = agent.to_str().and_then(directory).ok_or("git_failed")?;
    let root = Path::new(&agent).join("worktrees");
    let name: String = Path::new(workspace_path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("workspace")
        .chars()
        .take(48)
        .collect();
    let [a, b, c, d, ..] = <[u8; 32]>::from(Sha256::digest(workspace_path));
    let parent = root.join(format!("{name}-{a:02x}{b:02x}{c:02x}{d:02x}"));
    parent
        .join(id)
        .into_os_string()
        .into_string()
        .map_err(|_| "git_failed")
}

// Checkout identity must survive removal, a restart and reuse of the same
// workspace path and id. Ordinary and PR checkouts share this allocator.
pub(crate) fn checkout_path(
    agent: &Path,
    workspace_path: &str,
    id: &str,
) -> Result<String, &'static str> {
    let base = checkout_base(agent, workspace_path, id)?;
    let uuid = crate::proof::uuid().map_err(|_| "git_failed")?;
    let nonce = crate::instance::digest(uuid.as_bytes());
    Ok(format!("{base}@{}", &nonce[..16]))
}

// Match the whole historical or generated name, never just an id prefix.
pub(crate) fn checkout_name(name: &str, base: &str) -> bool {
    name == base
        || name
            .strip_prefix(base)
            .and_then(|s| s.strip_prefix('@'))
            .is_some_and(|nonce| {
                nonce.len() == 16
                    && nonce
                        .bytes()
                        .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
            })
}

// Match worktree-lock.ts: canonical parent plus basename, also when the
// original checkout is absent. Never unlink a lock file.
pub fn lease(agent: &Path, path: &str, shared: bool) -> Result<fs::File, &'static str> {
    let path = Path::new(path);
    let parent = path
        .parent()
        .and_then(Path::to_str)
        .and_then(directory)
        .ok_or("worktree_not_found")?;
    let identity = Path::new(&parent).join(path.file_name().ok_or("worktree_not_found")?);
    let identity = identity.to_str().ok_or("worktree_not_found")?;
    #[cfg(windows)]
    let identity = identity.to_lowercase();
    let locks = agent.join("worktree-locks");
    private_dir(&locks).map_err(|_| "storage_error")?;
    let hash = crate::instance::digest(identity.as_bytes());
    let lock = crate::instance::file()
        .read(true)
        .create(true)
        .open(locks.join(format!("{hash}.lock")))
        .map_err(|_| "storage_error")?;
    if shared {
        lock.try_lock_shared()
    } else {
        lock.try_lock()
    }
    .map_err(|_| "worktree_busy")?;
    Ok(lock)
}

pub fn listed_paths(source: &str) -> Option<HashSet<String>> {
    let list = run_git(source, &["worktree", "list", "--porcelain", "-z"]).ok()?;
    Some(
        list.split("\0\0")
            .filter_map(|record| directory(record.split('\0').next()?.strip_prefix("worktree ")?))
            .collect(),
    )
}

pub fn ahead_behind(source: &str, record: &Value) -> Option<Value> {
    let base = record.string("baseRef").unwrap_or("HEAD");
    let branch = record.string("branch")?;
    if !valid_ref(base) || !valid_ref(branch) {
        return None;
    }
    let output = run_git(
        source,
        &[
            "rev-list",
            "--left-right",
            "--count",
            &format!("{base}...{branch}"),
            "--",
        ],
    )
    .ok()?;
    let mut columns = output.split_ascii_whitespace();
    let behind = columns.next()?.parse::<u32>().ok()?;
    let ahead = columns.next()?.parse::<u32>().ok()?;
    columns
        .next()
        .is_none()
        .then(|| object! {"behind":i64::from(behind),"ahead":i64::from(ahead)})
}

pub(crate) fn prepare_destination(path: &Path) -> Result<(), &'static str> {
    let parent = path.parent().ok_or("git_failed")?;
    let root = parent.parent().ok_or("git_failed")?;
    for dir in [root, parent] {
        private_dir(dir).map_err(|_| "git_failed")?;
        if dir.to_str().and_then(directory).as_deref() != dir.to_str() {
            return Err("git_failed");
        }
    }
    // Recheck after the source and base probes, immediately before git add.
    require_absent(path)
}

#[derive(Clone)]
pub struct WorkerOrigin<'a> {
    pub source: &'a str,
    pub reuse_branch: bool,
    pub creator: Option<(&'a str, Value)>,
}

/// Return a v1 record for the caller to commit atomically, not a status DTO.
/// `agent` is an existing private profile; paths in the pinned snapshot are
/// canonical. Only a local worktree_adopt may supply an absolute checkout path.
pub fn provision(
    agent: &Path,
    workspace_name: &str,
    workspace_path: &str,
    records: &[Value],
    request: &Value,
    now: i64,
    origin: Option<WorkerOrigin<'_>>,
) -> Result<Value, &'static str> {
    let source = origin.as_ref().map_or(workspace_path, |o| o.source);
    let relative = Path::new(source)
        .strip_prefix(workspace_path)
        .map_err(|_| "invalid_working_directory")?;
    let relative = relative
        .to_str()
        .ok_or("invalid_working_directory")?
        .replace(std::path::MAIN_SEPARATOR, "/");
    if !relative.is_empty() && !valid_source_root(&relative) {
        return Err("invalid_working_directory");
    }
    let adopt = match request.string("type") {
        Some("worktree_create") => false,
        Some("worktree_adopt") => true,
        _ => return Err("invalid_request"),
    };
    if !request.only(&[
        "type",
        "id",
        "workspaceName",
        "worktreeName",
        "baseRef",
        if adopt { "path" } else { "branch" },
    ]) || request.string("workspaceName") != Some(workspace_name)
        || request
            .fields()
            .is_none_or(|fields| fields.values().any(|v| v.text().is_none()))
    {
        return Err("invalid_request");
    }
    let name = request.string("worktreeName");
    let base = request.string("baseRef");
    if name.is_some_and(|id| !valid_id(id)) {
        return Err("invalid_worktree_id");
    }
    if base.is_some_and(|s| !valid_ref(s))
        || request.string("branch").is_some_and(|s| !valid_ref(s))
    {
        return Err("git_failed");
    }
    let requested = if adopt {
        let path = request.string("path").ok_or("invalid_request")?;
        Some(directory(path).ok_or("worktree_not_found")?)
    } else {
        None
    };
    let owned = records
        .iter()
        .filter(|r| r.string("workspaceName") == Some(workspace_name));
    if owned.clone().filter(|record| retained(record)).count() >= WORKSPACE_LIMIT {
        return Err("worktree_limit_reached");
    }
    let used: HashSet<_> = owned.filter_map(|r| r.string("id")).collect();
    let target = requested.as_deref().map(top_level).transpose()?;
    let id = name.map(str::to_owned).unwrap_or_else(|| {
        target
            .as_deref()
            .map_or_else(slug, |p| adopted_id(p, &used))
    });
    if used.contains(id.as_str()) {
        return Err("worktree_exists");
    }
    let (path, branch) = if let Some(target) = target {
        let branch = adopted_branch(workspace_path, &target)?;
        (target, branch)
    } else {
        let branch = request
            .string("branch")
            .map_or_else(|| format!("volt/{id}"), str::to_owned);
        if !valid_ref(&branch) {
            return Err("git_failed");
        }
        // A trailing dot aliases a different directory in Win32 paths even
        // when an explicit branch would otherwise allow this id.
        if cfg!(windows) && id.ends_with('.') {
            return Err("invalid_worktree_id");
        }
        let path = checkout_path(agent, workspace_path, &id)?;
        require_absent(Path::new(&path))?;
        if directory(source).as_deref() != Some(source) || top_level(source)? != source {
            return Err("invalid_working_directory");
        }
        common_dir(source)?;
        (path, branch)
    };
    if records.iter().any(|r| {
        r.string("path") == Some(&path)
            || r.get("checkoutArchive")
                .and_then(|a| a.string("quarantinePath"))
                == Some(&path)
    }) {
        return Err("worktree_exists");
    }
    use crate::workers::jobs::{Step, checkpoint};
    let recorded_base = base.map(str::to_owned).or_else(|| default_base(source));
    if !adopt {
        let reuse = origin.as_ref().is_some_and(|o| o.reuse_branch)
            && run_git(
                source,
                &[
                    "rev-parse",
                    "--verify",
                    "--quiet",
                    &format!("refs/heads/{branch}"),
                ],
            )
            .is_ok();
        checkpoint(Step::Create(id.clone(), path.clone()))?;
        prepare_destination(Path::new(&path))?;
        crate::workers::jobs::reserve_destination(agent, &path)?;
        if reuse {
            run_git(
                source,
                &["worktree", "add", "--no-guess-remote", "--", &path, &branch],
            )?;
        } else {
            run_git(
                source,
                &[
                    "worktree",
                    "add",
                    "-b",
                    &branch,
                    "--",
                    &path,
                    base.unwrap_or("HEAD"),
                ],
            )?;
        }
        if directory(&path).as_ref() != Some(&path) {
            return Err("git_failed");
        }
    } else {
        crate::workers::jobs::reserve_destination(agent, &path)?;
        checkpoint(Step::Create(id.clone(), path.clone()))?;
    }
    let mut record = object! {"id":id, "workspaceName":workspace_name, "path":path,
    "branch":branch, "createdAt":now, "sessionIds":vec![]};
    if !adopt {
        record.set("disposable", true);
    }
    if !relative.is_empty() {
        record.set("sourceRootRelativePath", relative);
    }
    if let Some((sid, reference)) = origin.and_then(|o| o.creator) {
        record.set("createdBySessionId", sid);
        record.set("createdBySessionRef", reference);
    }
    if let Some(base) = recorded_base {
        record.set("baseRef", base);
    }
    Ok(record)
}

#[cfg(test)]
mod tests {
    mod recovery;
    mod removal;
    mod replacement;

    // Ported from daemon-worktree-manager.test.ts. All git operations,
    // including the fixture's linked worktrees, stay inside this test's root.
    use super::*;
    use crate::{proof, state::State};
    use std::{env, path::PathBuf, process::Command};

    struct Fixture {
        root: PathBuf,
        repo: PathBuf,
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.root).unwrap();
        }
    }

    fn git(dir: &Path, args: &[&str]) -> String {
        let output = Command::new("git")
            .current_dir(dir)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", dir.join("missing-config"))
            .env("GIT_ALLOW_PROTOCOL", "")
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_COMMON_DIR")
            .env_remove("GIT_INDEX_FILE")
            .env_remove("GIT_OBJECT_DIRECTORY")
            .env_remove("GIT_ALTERNATE_OBJECT_DIRECTORIES")
            .args(["-c", "user.email=test@example.com", "-c", "user.name=Test"])
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success(), "{args:?}: {output:?}");
        String::from_utf8(output.stdout).unwrap().trim_end().into()
    }

    #[test]
    fn bounded_git_handles_hooks_pipe_inheritance_and_output_limits() {
        use std::{
            sync::atomic::AtomicBool,
            time::{Duration, Instant},
        };
        let f = Fixture::new();
        let cwd = f.repo.to_str().unwrap();
        assert_eq!(
            run_git(f.root.to_str().unwrap(), &["status"]),
            Err("not_a_git_repository")
        );
        let hook = f.repo.join(".git/hooks");
        fs::create_dir_all(&hook).unwrap();
        let script = hook.join("post-checkout");
        fs::write(&script, "#!/bin/sh\necho started > ran\nsleep 15\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let cancelled = AtomicBool::new(false);
        let start = Instant::now();
        let mut cmd = Command::new("git");
        cmd.current_dir(cwd)
            .args(["-c", "core.hooksPath=.git/hooks", "checkout", "main"]);
        assert!(process::capture(&mut cmd, start + Duration::from_secs(2), &cancelled).is_err());
        assert!(f.repo.join("ran").exists());
        for alias in [
            "!sleep 15 >&2 &",
            "!yes x | head -c 1200000",
            "!yes y | head -c 1200000 >&2",
        ] {
            let mut cmd = Command::new("git");
            cmd.current_dir(cwd)
                .args(["-c", &format!("alias.probe={alias}"), "probe"]);
            assert!(
                process::capture(
                    &mut cmd,
                    Instant::now() + Duration::from_secs(2),
                    &cancelled
                )
                .is_err(),
                "{alias}"
            );
        }
        assert!(start.elapsed() < Duration::from_secs(8));
        assert_eq!(run_git(cwd, &["branch", "--show-current"]).unwrap(), "main");
    }

    impl Fixture {
        fn new() -> Self {
            let scratch = env::var_os("VOLT_SCRATCH_DIR").map_or_else(env::temp_dir, PathBuf::from);
            let scratch = directory(scratch.to_str().unwrap()).unwrap();
            let root = Path::new(&scratch).join(format!("wt-{}", &proof::uuid().unwrap()[..12]));
            fs::create_dir(&root).unwrap();
            let repo = root.join("source repo");
            let f = Self { root, repo };
            fs::create_dir(&f.repo).unwrap();
            git(&f.repo, &["init", "--template=", "--initial-branch=main"]);
            fs::write(f.repo.join("tracked"), "original").unwrap();
            git(&f.repo, &["add", "tracked"]);
            git(&f.repo, &["commit", "-m", "initial"]);
            f
        }

        // The historical, unsuffixed V1 path. New fixtures use the published path.
        fn checkout(&self, id: &str) -> PathBuf {
            let path = self.repo.to_str().unwrap();
            let hash = crate::instance::digest(path.as_bytes());
            self.root
                .join("worktrees")
                .join(format!("source repo-{}", &hash[..8]))
                .join(id)
        }

        fn provision_nested(&self, relative: &str) -> Result<Value, &'static str> {
            let workspace = self.root.join("workspace");
            let source = workspace.join(relative);
            let source = source.to_str().unwrap();
            git(&self.repo, &["worktree", "add", "--detach", source, "HEAD"]);
            let dir = self.root.join("daemon");
            private_dir(&dir).unwrap();
            let mut state = State::load(&dir).unwrap();
            let ws = state
                .register("ws", workspace.to_str().unwrap(), false)
                .unwrap();
            let source = state.repository(&ws, source).unwrap();
            let origin = WorkerOrigin {
                source: &source,
                reuse_branch: false,
                creator: None,
            };
            state.provision_for(
                &object! {"type":"worktree_create", "workspaceName":"ws", "worktreeName":"topic"},
                Some(origin),
                &Default::default(),
            )
        }

        fn run(&self, records: &[Value], request: &Value) -> Result<Value, &'static str> {
            provision(
                &self.root,
                "ws",
                self.repo.to_str().unwrap(),
                records,
                request,
                123,
                None,
            )
        }
    }

    #[test]
    fn creates_the_v1_record_and_checkout_from_the_workspace() {
        let f = Fixture::new();
        let request = object! {"type":"worktree_create","workspaceName":"ws","id":"req","worktreeName":"fix-login"};
        let created = f.run(&[], &request).unwrap();
        let checkout = PathBuf::from(created.string("path").unwrap());
        let base = f.checkout("fix-login");
        assert_ne!(checkout, base);
        assert!(checkout_name(
            checkout.to_str().unwrap(),
            base.to_str().unwrap()
        ));
        assert!(
            created
                == object! {"id":"fix-login","workspaceName":"ws","path":checkout.to_str().unwrap(),
                "branch":"volt/fix-login","baseRef":"main","createdAt":123,"sessionIds":vec![],"disposable":true},
            "{created}"
        );
        assert_eq!(
            fs::read_to_string(checkout.join("tracked")).unwrap(),
            "original"
        );
        assert_eq!(
            git(&checkout, &["branch", "--show-current"]),
            "volt/fix-login"
        );
        assert_eq!(git(&f.repo, &["branch", "--show-current"]), "main");
        fs::write(checkout.join("keep"), "untracked").unwrap();
        // Even if the parent never published the record, don't reuse its directory.
        assert_eq!(f.run(&[], &request).err(), Some("worktree_branch_conflict"));
        assert_eq!(f.run(&[created], &request).err(), Some("worktree_exists"));
        assert_eq!(
            fs::read_to_string(checkout.join("keep")).unwrap(),
            "untracked"
        );
    }

    #[cfg(unix)]
    #[test]
    fn nested_source_with_a_colon_survives_restart() {
        let f = Fixture::new();
        let created = f.provision_nested("vendor:lib").unwrap();
        let checkout = created.string("path").unwrap();
        let state = State::load(&f.root.join("daemon")).unwrap();
        assert_eq!(
            state
                .checkout(checkout)
                .unwrap()
                .string("sourceRootRelativePath"),
            Some("vendor:lib")
        );
        assert_eq!(
            state.repository(&state.workspaces[0], checkout).unwrap(),
            f.root.join("workspace/vendor:lib").to_str().unwrap()
        );
    }

    #[test]
    fn invalid_nested_source_cannot_create_checkout_branch_or_record() {
        let f = Fixture::new();
        assert_eq!(
            f.provision_nested(".git/repo").err(),
            Some("invalid_working_directory")
        );
        assert!(!f.root.join("worktrees").exists());
        assert!(git(&f.repo, &["branch", "--list", "volt/topic"]).is_empty());
        let state = State::load(&f.root.join("daemon")).unwrap();
        assert!(state.tree_path("ws", "topic").is_none());
    }

    #[test]
    fn uses_the_linked_workspace_head_and_honors_explicit_base_and_branch() {
        let f = Fixture::new();
        let linked = f.root.join("linked");
        let path = linked.to_str().unwrap();
        git(&f.repo, &["worktree", "add", "--detach", path, "HEAD"]);
        fs::write(linked.join("tracked"), "detached").unwrap();
        git(&linked, &["commit", "-am", "change"]);
        let head = git(&linked, &["rev-parse", "HEAD"]);
        let mut request = object! {"type":"worktree_create","workspaceName":"ws","id":"req"};
        let tree = provision(&f.root, "ws", path, &[], &request, 123, None).unwrap();
        let checkout = Path::new(tree.string("path").unwrap());
        assert_eq!(tree.string("baseRef"), Some(head.as_str()));
        assert_eq!(
            tree.string("branch").unwrap(),
            format!("volt/{}", tree.string("id").unwrap())
        );
        assert_eq!(
            fs::read_to_string(checkout.join("tracked")).unwrap(),
            "detached"
        );
        request.set("branch", "custom/topic");
        request.set("baseRef", "main");
        request.set("worktreeName", "topic");
        let second = provision(&f.root, "ws", path, &[tree], &request, 124, None).unwrap();
        let checkout = Path::new(second.string("path").unwrap());
        assert_eq!(second.string("baseRef"), Some("main"));
        assert_eq!(git(checkout, &["branch", "--show-current"]), "custom/topic");
        assert_eq!(
            fs::read_to_string(checkout.join("tracked")).unwrap(),
            "original"
        );
    }

    #[test]
    fn adopts_the_listed_root_without_modifying_or_marking_it_disposable() {
        let f = Fixture::new();
        let external = f.root.join("Manual Tree");
        let path = external.to_str().unwrap();
        git(&f.repo, &["worktree", "add", "-b", "feature/manual", path]);
        fs::write(external.join("tracked"), "dirty").unwrap();
        let child = external.join("subdir");
        fs::create_dir(&child).unwrap();
        let request = object! {"type":"worktree_adopt","workspaceName":"ws","id":"req","path":child.to_str().unwrap()};
        let existing = object! {"workspaceName":"ws", "id":"manual-tree", "path":f.checkout("missing").to_str().unwrap()};
        let adopted = f.run(&[existing], &request).unwrap();
        assert!(
            adopted
                == object! {"id":"manual-tree-1","workspaceName":"ws","path":path,
                "branch":"feature/manual","baseRef":"main","createdAt":123,"sessionIds":vec![]},
            "{adopted}"
        );
        assert_eq!(f.run(&[adopted], &request).err(), Some("worktree_exists"));
        assert_eq!(
            fs::read_to_string(external.join("tracked")).unwrap(),
            "dirty"
        );
        assert!(!f.root.join("worktrees").exists());
    }

    #[test]
    fn rejects_an_unrelated_or_missing_checkout_and_the_source_itself() {
        let f = Fixture::new();
        let unrelated = Fixture::new();
        let path = unrelated.root.join("external");
        let mut request = object! {"type":"worktree_adopt","workspaceName":"ws","id":"req","path":path.to_str().unwrap()};
        assert_eq!(f.run(&[], &request).err(), Some("worktree_not_found"));
        git(
            &unrelated.repo,
            &[
                "worktree",
                "add",
                "-b",
                "feature/manual",
                path.to_str().unwrap(),
            ],
        );
        assert_eq!(
            f.run(&[], &request).err(),
            Some("worktree_source_unregistered")
        );
        request.set("path", f.repo.to_str().unwrap());
        assert_eq!(
            f.run(&[], &request).err(),
            Some("worktree_source_unregistered")
        );
    }

    #[test]
    fn refuses_invalid_names_refs_and_unexpected_control_fields() {
        let f = Fixture::new();
        let mut request = object! {"type":"worktree_create","workspaceName":"ws","id":"req"};
        for name in [
            "",
            "UPPER",
            "../evil",
            "-option",
            "a/b",
            "a\\b",
            &"x".repeat(65),
        ] {
            request.set("worktreeName", name);
            assert_eq!(f.run(&[], &request).err(), Some("invalid_worktree_id"));
        }
        request.set("worktreeName", "valid");
        for key in ["branch", "baseRef"] {
            for invalid in [
                "-D",
                "a..b",
                "ref with space",
                "a~b",
                "a:b",
                "branch.lock",
                "",
            ] {
                let mut bad = request.clone();
                bad.set(key, invalid);
                assert_eq!(f.run(&[], &bad).err(), Some("git_failed"));
            }
        }
        request.set("path", f.repo.to_str().unwrap());
        assert_eq!(f.run(&[], &request).err(), Some("invalid_request"));
        assert!(!f.root.join("worktrees").exists());
    }

    #[test]
    fn counts_only_retained_workspace_checkouts_but_reserves_missing_ids() {
        let f = Fixture::new();
        let request =
            object! {"type":"worktree_create","workspaceName":"ws","id":"req","worktreeName":"new"};
        let mut records = Vec::new();
        for i in 0..16 {
            let id = format!("existing-{i}");
            let path = f.root.join(&id);
            fs::create_dir(&path).unwrap();
            records.push(object! {"workspaceName":"ws", "id":id,"path":path.to_str().unwrap()});
        }
        assert_eq!(
            f.run(&records, &request).err(),
            Some("worktree_limit_reached")
        );
        let adopt = object! {"type":"worktree_adopt","workspaceName":"ws","id":"req","path":f.repo.to_str().unwrap()};
        assert_eq!(
            f.run(&records, &adopt).err(),
            Some("worktree_limit_reached")
        );
        records[0].set("path", f.root.join("missing").to_str().unwrap());
        records[1].set("workspaceName", "other");
        let mut duplicate = request.clone();
        duplicate.set("worktreeName", "existing-0");
        assert_eq!(f.run(&records, &duplicate).err(), Some("worktree_exists"));
        f.run(&records, &request).unwrap();
    }

    #[test]
    fn maps_branch_conflicts_non_repositories_and_enclosing_repositories() {
        let f = Fixture::new();
        let request = object! {"type":"worktree_create","workspaceName":"ws","id":"req","worktreeName":"topic"};
        git(&f.repo, &["branch", "volt/topic"]);
        assert_eq!(f.run(&[], &request).err(), Some("worktree_branch_conflict"));
        let base = f.checkout("topic");
        assert!(
            fs::read_dir(base.parent().unwrap())
                .unwrap()
                .next()
                .is_none()
        );
        let child = f.repo.join("subdir");
        fs::create_dir(&child).unwrap();
        for (path, code) in [
            (&f.root, "not_a_git_repository"),
            (&child, "invalid_working_directory"),
        ] {
            assert_eq!(
                provision(
                    &f.root,
                    "ws",
                    path.to_str().unwrap(),
                    &[],
                    &request,
                    123,
                    None
                )
                .err(),
                Some(code)
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinked_checkout_parents_and_dangling_destinations() {
        use std::os::unix::fs::symlink;
        let f = Fixture::new();
        let checkout = f.checkout("link");
        let parent = checkout.parent().unwrap();
        let root = parent.parent().unwrap();
        crate::instance::private_dir(root).unwrap();
        symlink(&f.repo, parent).unwrap();
        let request = object! {"type":"worktree_create","workspaceName":"ws","id":"req","worktreeName":"link"};
        assert!(f.run(&[], &request).is_err());
        assert!(!f.repo.join("link").exists());
        fs::remove_file(parent).unwrap();
        crate::instance::private_dir(parent).unwrap();
        symlink(f.root.join("missing"), &checkout).unwrap();
        assert_eq!(prepare_destination(&checkout), Err("worktree_exists"));
        assert!(checkout.is_symlink());
    }

    #[test]
    fn listing_compares_the_recorded_base_and_reports_retention_separately() {
        let f = Fixture::new();
        let dir = f.root.join("daemon");
        private_dir(&dir).unwrap();
        let mut state = State::load(&dir).unwrap();
        state
            .register("ws", f.repo.to_str().unwrap(), false)
            .unwrap();
        state
            .setting(
                "worktreeCleanup",
                object! {"retention":object!{"enabled":true,"ttlMs":1}},
            )
            .unwrap();
        let request =
            object! {"type":"worktree_create","workspaceName":"ws","worktreeName":"counts"};
        let created = state.provision(&request).unwrap();
        let checkout = PathBuf::from(created.string("path").unwrap());
        assert!(created.get("aheadBehind").is_none());
        git(&checkout, &["commit", "--allow-empty", "-m", "ahead"]);
        for message in ["one", "two"] {
            git(&f.repo, &["commit", "--allow-empty", "-m", message]);
        }
        fs::create_dir_all(f.repo.join(".git/info")).unwrap();
        fs::write(f.repo.join(".git/info/exclude"), "private\n").unwrap();
        fs::write(checkout.join("private"), "retain").unwrap();
        state.sweep_checkouts(&crate::workers::Registry::default());
        let list = state.trees(Some("ws"), &[]).unwrap();
        assert!(
            list[0].get("aheadBehind") == Some(&object! {"ahead":1,"behind":2}),
            "{}",
            list[0]
        );
        assert!(list[0].get("dirty") == Some(&Value::Bool(false)));
        assert_eq!(list[0].string("cleanupSkipped"), Some("dirty"));
        assert_eq!(
            fs::read_to_string(checkout.join("private")).unwrap(),
            "retain"
        );
        let state = State::load(&dir).unwrap();
        assert!(
            state.trees(None, &[]).unwrap()[0]
                .get("cleanupSkipped")
                .is_none()
        );
        git(
            &f.repo,
            &[
                "worktree",
                "move",
                checkout.to_str().unwrap(),
                f.root.join("moved").to_str().unwrap(),
            ],
        );
        fs::create_dir(&checkout).unwrap();
        let status = &state.trees(None, &[]).unwrap()[0];
        assert!(status.get("available") == Some(&Value::Bool(false)));
        assert!(status.get("aheadBehind").is_none());
    }

    #[test]
    fn ordinary_removal_preserves_private_ignored_files_and_dirty_adoptions() {
        let f = Fixture::new();
        let dir = f.root.join("daemon");
        private_dir(&dir).unwrap();
        let mut state = crate::state::State::load(&dir).unwrap();
        state
            .register("ws", f.repo.to_str().unwrap(), false)
            .unwrap();
        let request = object! {"type":"worktree_create","workspaceName":"ws","id":"req","worktreeName":"ignored"};
        let tree = state.provision(&request).unwrap();
        let path = PathBuf::from(tree.string("path").unwrap());
        fs::create_dir_all(f.repo.join(".git/info")).unwrap();
        fs::write(f.repo.join(".git/info/exclude"), "private\n").unwrap();
        fs::write(path.join("private"), "retain").unwrap();
        assert!(git(&path, &["status", "--porcelain"]).is_empty());
        let remove = object! {"type":"worktree_remove","workspaceName":"ws","id":"req","worktreeId":"ignored"};
        let mut explicit = remove.clone();
        explicit.set("force", false);
        for r in [remove, explicit] {
            assert_eq!(
                state.remove_checkout(&r, &crate::workers::Registry::default()),
                Err("worktree_dirty")
            );
            assert_eq!(fs::read_to_string(path.join("private")).unwrap(), "retain");
        }
        let external = f.root.join("manual");
        git(
            &f.repo,
            &[
                "worktree",
                "add",
                "-b",
                "manual",
                external.to_str().unwrap(),
            ],
        );
        state.provision(&object! {"type":"worktree_adopt", "workspaceName":"ws", "id":"req", "path":external.to_str().unwrap()}).unwrap();
        fs::write(external.join("notes"), "keep").unwrap();
        let remove = object! {"type":"worktree_remove","workspaceName":"ws","id":"req","worktreeId":"manual"};
        assert_eq!(
            state.remove_checkout(&remove, &crate::workers::Registry::default()),
            Err("worktree_dirty")
        );
        assert_eq!(fs::read_to_string(external.join("notes")).unwrap(), "keep");
        assert!(external.join("tracked").is_file());
        assert_eq!(
            crate::state::State::load(&dir)
                .unwrap()
                .trees(None, &[])
                .unwrap()
                .len(),
            2
        );
    }

    #[test]
    fn refuses_even_empty_existing_directories() {
        let f = Fixture::new();
        let checkout =
            PathBuf::from(checkout_path(&f.root, f.repo.to_str().unwrap(), "empty").unwrap());
        prepare_destination(&checkout).unwrap();
        fs::create_dir(&checkout).unwrap();
        assert_eq!(prepare_destination(&checkout), Err("worktree_exists"));
        let historical = f.checkout("empty");
        fs::create_dir(&historical).unwrap();
        let request =
            object! {"type":"worktree_create", "workspaceName":"ws", "worktreeName":"empty"};
        let created = f.run(&[], &request).unwrap();
        assert!(
            Path::new(created.string("path").unwrap())
                .join("tracked")
                .is_file()
        );
        for existing in [checkout, historical] {
            assert!(fs::read_dir(existing).unwrap().next().is_none());
        }
    }
}
