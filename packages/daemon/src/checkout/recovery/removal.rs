//! Explicit checkout removal, distinct from automatic retention. The caller
//! serializes admission; hold all leases through the durable state update.
mod directory;
use self::directory::Directory;
use super::*;
use crate::state::{State, Workspace};
use std::io::Write;

const FAILED: &str = "git_failed";
const DIRTY: &str = "worktree_dirty";
const MARKER: &str = ".volt-safe-to-purge.json";
const LIST: &[&str] = &["worktree", "list", "--porcelain", "-z"];

fn absent(path: &Path) -> bool {
    fs::symlink_metadata(path).is_err_and(|e| e.kind() == ErrorKind::NotFound)
}

fn pointer(file: &Path, prefix: &str) -> Result<PathBuf> {
    let meta = fs::symlink_metadata(file).map_err(|_| FAILED)?;
    if !meta.is_file() || meta.len() > 8192 {
        return Err(FAILED);
    }
    let mut text = String::new();
    fs::File::open(file)
        .and_then(|f| f.take(8193).read_to_string(&mut text))
        .map_err(|_| FAILED)?;
    let name = text.strip_prefix(prefix).ok_or(FAILED)?;
    let name = name.strip_suffix('\n').unwrap_or(name);
    if text.len() as u64 != meta.len()
        || name.is_empty()
        || name.trim() != name
        || name.contains(['\0', '\r', '\n', '\u{fffd}'])
    {
        return Err(FAILED);
    }
    Ok(file.parent().ok_or(FAILED)?.join(name))
}

// An absent .git file or a pointer to a missing *direct child* of this
// repository's worktrees directory, never just a failed Git probe.
fn relinquished(path: &Path, common: &str) -> bool {
    let marker = path.join(".git");
    absent(&marker)
        || pointer(&marker, "gitdir: ").is_ok_and(|admin| {
            admin.parent() == Some(Path::new(common).join("worktrees").as_path())
                && admin.file_name().is_some()
                && absent(&admin)
        })
}

// Git can fail partway through a listing. In particular a truncated last
// record must never be interpreted as proof that a checkout is gone.
fn listed(entry: &str) -> Result<(&str, bool)> {
    let mut fields = entry.split('\0');
    let name = fields
        .next()
        .and_then(|s| s.strip_prefix("worktree "))
        .filter(|s| Path::new(s).is_absolute() && !s.contains('\u{fffd}'))
        .ok_or(FAILED)?;
    match fields.next() {
        Some("bare") if fields.next().is_none() => return Ok((name, false)),
        Some(head) if head.strip_prefix("HEAD ").is_some_and(oid) => (),
        _ => return Err(FAILED),
    }
    match fields.next() {
        Some("detached") => (),
        Some(branch)
            if branch
                .strip_prefix("branch refs/")
                .is_some_and(|s| !s.is_empty() && !s.bytes().any(|c| c <= 32 || c == 127)) => {}
        _ => return Err(FAILED),
    }
    let mut prunable = false;
    for field in fields {
        match field.split(' ').next() {
            Some("locked") => (),
            Some("prunable") => prunable = true,
            _ => return Err(FAILED),
        }
    }
    Ok((name, prunable))
}

impl Checkout<'_> {
    fn list_for_removal(&self) -> Result<Vec<(String, bool)>> {
        let list = self.git(self.source, LIST)?;
        list.strip_suffix("\0\0")
            .ok_or(FAILED)?
            .split("\0\0")
            .map(|entry| {
                let (path, prunable) = listed(entry)?;
                Ok((path.to_owned(), prunable))
            })
            .collect()
    }

    fn released(&self, common: &str) -> Result<()> {
        let mut source_listed = false;
        for (index, (name, prunable)) in self.list_for_removal()?.iter().enumerate() {
            if overlaps(name, self.path) {
                return Err(FAILED);
            }
            if *prunable && absent(Path::new(name)) {
                continue;
            }
            let known = directory(name).ok_or(FAILED)?;
            if overlaps(&known, self.path) {
                return Err(FAILED);
            }
            if known == self.source
                || (index == 0
                    && known == common
                    && directory(&self.git(self.source, &["rev-parse", "--absolute-git-dir"])?)
                        .as_deref()
                        == Some(common))
            {
                source_listed = true;
            }
        }
        if !source_listed || self.repository(self.source)? != common {
            return Err(FAILED);
        }
        Ok(())
    }

    fn live(&self, common: &str, record: &Value) -> Result<PathBuf> {
        let pointer_path = pointer(&Path::new(self.path).join(".git"), "gitdir: ")?;
        let linked = pointer_path.to_str().and_then(directory).ok_or(FAILED)?;
        if Path::new(&linked).parent() != Some(&Path::new(common).join("worktrees")) {
            return Err(FAILED);
        }
        let head = self.git(self.path, &["rev-parse", "--verify", "HEAD"])?;
        if !oid(&head)
            || record.get("checkoutArchive").is_some_and(|a| {
                a.string("commonDirectory") != Some(common) || a.string("head") != Some(&head)
            })
        {
            return Err(FAILED);
        }
        let admin = self.identity(self.path, common, &head)?;
        // A copied .git pointer could name a different checkout of this repo.
        let backlink = pointer(&admin.join("gitdir"), "")?;
        if Path::new(&linked) != admin
            || backlink.file_name() != Some(".git".as_ref())
            || backlink
                .parent()
                .and_then(Path::to_str)
                .and_then(directory)
                .as_deref()
                != Some(self.path)
        {
            return Err(FAILED);
        }
        Ok(admin)
    }

    fn force(&self, common: &str, record: &Value, _output: Option<&Output<'_>>) -> Result<()> {
        let path = Path::new(self.path);
        let parent = Directory::open(path.parent().ok_or(FAILED)?)?;
        let repository = Directory::open(Path::new(common))?;
        let target = Directory::open(path)?;
        let managed = record.get("disposable") == Some(&Value::Bool(true));
        if !relinquished(path, common) {
            Output::check_tree(path, self.deadline)?;
            self.live(common, record)?;
            parent.check()?;
            repository.check()?;
            target.check()?;
            drop(target);
            let removed = self.git(
                self.source,
                &["worktree", "remove", "--force", "--", self.path],
            );
            if removed.is_ok() {
                // A writer may already have created an unrelated replacement.
                return if absent(path) { Ok(()) } else { Err(FAILED) };
            }
            // Git can retire its registration but leave files behind. Do not
            // retry Git or recursively delete on the strength of its exit code.
            if absent(path) {
                self.released(common)?;
                return repository.check();
            }
        } else {
            drop(target);
        }
        let target = Directory::open(path)?;
        if !relinquished(path, common) {
            return Err(FAILED);
        }
        if managed {
            self.head()?;
            Output::check_tree(path, self.deadline)?;
        }
        self.released(common)?;
        repository.check()?;
        parent.check()?;
        target.check()?;
        if !relinquished(path, common) {
            return Err(FAILED);
        }
        // A stale adoption permits forgetting the record, never deleting a
        // directory that has since occupied its path.
        if managed {
            // No /proc/self/fd on Darwin. Use Volt's native directory handle
            // only for this verified child, never a path-based recursive retry.
            #[cfg(target_os = "macos")]
            if let Some((command, agent, _)) = _output.and_then(|policy| policy.source) {
                let input = object! {"operation":"released", "path":self.path,
                "parent":parent.identity()?, "target":target.identity()?};
                if !crate::store::checkout_output(command, agent, input, self.deadline)
                    || !absent(path)
                {
                    return Err(FAILED);
                }
                return parent.check();
            }
            drop(target);
            parent.remove(path, true)?;
        }
        Ok(())
    }

    // Only prune the registration we just detached. Never let an unrelated
    // prunable sibling lose its index as a side effect of this request.
    fn prune_missing(&self) {
        if absent(Path::new(self.path))
            && self.repository(self.source).is_ok()
            && let Ok(entries) = self.list_for_removal()
        {
            let mut missing = entries.iter().filter(|(_, prunable)| *prunable);
            if missing
                .next()
                .is_some_and(|(p, _)| Path::new(p) == Path::new(self.path))
                && missing.next().is_none()
            {
                let _ = self.git(self.source, &["worktree", "prune"]);
            }
        }
    }

    fn clean(&self, path: &str, output: Option<&Output<'_>>, strip: bool) -> Result<()> {
        let root = Path::new(path);
        let pin = Directory::open(root)?;
        require_absent(&root.join(MARKER))?;
        let (_, status) = self.inspect(path, Inspection::Removal { strip }, output)?;
        let native = output.is_none_or(|policy| policy.source.is_none());
        if native && !cfg!(any(windows, target_os = "linux")) && !status.is_empty() {
            return Err(DIRTY);
        }
        if strip && native && !status.is_empty() {
            // inspect validated the entire set, including tracked ancestors,
            // nested repositories and session stores, before the first delete.
            for entry in status.split_terminator('\0') {
                let relative = entry.strip_prefix("!! ").ok_or(DIRTY)?;
                let target = root.join(
                    relative
                        .trim_end_matches('/')
                        .replace('/', std::path::MAIN_SEPARATOR_STR),
                );
                let parent = Directory::open(target.parent().ok_or(DIRTY)?)?;
                pin.check()?;
                parent.remove(&target, relative.ends_with('/'))?;
            }
        }
        if strip
            && !status.is_empty()
            && !self
                .inspect(path, Inspection::Removal { strip: false }, output)?
                .1
                .is_empty()
        {
            return Err(DIRTY);
        }
        pin.check()?;
        require_absent(&root.join(MARKER))
    }
}

/// `cleanup` is the live policy for a management request. Worker callers
/// still require a completely clean managed checkout, including ignored files.
pub(crate) fn remove(
    agent: &Path,
    workspaces: &[Workspace],
    records: &[Value],
    index: usize,
    force: bool,
    cleanup: Option<(&Value, &Registry)>,
    persist: impl FnOnce(Option<&str>) -> Result<()>,
) -> Result<()> {
    let record = &records[index];
    let workspace = workspaces
        .iter()
        .find(|ws| record.string("workspaceName") == Some(&ws.name))
        .ok_or("not_found")?;
    let path = record.string("path").ok_or(FAILED)?;
    let id = record.string("id").filter(|s| valid_id(s)).ok_or(FAILED)?;
    let source = State::source_path(workspace, record);
    let source = source.to_str().ok_or(FAILED)?;
    let mut checkout = Checkout {
        path,
        source,
        branch: record.string("branch").ok_or(FAILED)?,
        deadline: Instant::now() + Duration::from_secs(30),
        _leases: vec![lease(agent, path, false)?],
    };
    if let Some(archive) = record.get("checkoutArchive") {
        let q = archive.string("quarantinePath").ok_or(FAILED)?;
        checkout._leases.push(lease(agent, q, false)?);
        if !absent(Path::new(q)) {
            return Err(DIRTY);
        }
    }
    let root = Path::new(path);
    let refused = if force { FAILED } else { DIRTY };
    let managed = record.get("disposable") == Some(&Value::Bool(true));
    let owned = managed && checkout_name(path, &checkout_base(agent, &workspace.path, id)?);
    if absent(root) {
        // A lost checkout or completed cold archive has no data to discard.
        // A broken link or an access error is not absence.
        checkpoint(Step::Remove(record.clone()))?;
        persist(None)?;
        if owned {
            checkout.prune_missing();
        }
        return Ok(());
    }
    if directory(source).as_deref() != Some(source) {
        return Err("not_a_git_repository");
    }
    if directory(path).as_deref() != Some(path) || (managed && !owned) {
        return Err(refused);
    }
    let conflicts =
        |p: &str| overlaps(path, p) || directory(p).is_some_and(|real| overlaps(path, &real));
    if agent.starts_with(root)
        || workspaces.iter().any(|ws| conflicts(&ws.path))
        || records.iter().enumerate().any(|(i, other)| {
            i != index
                && [
                    other.string("path"),
                    other
                        .get("checkoutArchive")
                        .and_then(|a| a.string("quarantinePath")),
                ]
                .into_iter()
                .flatten()
                .any(conflicts)
        })
    {
        return Err(refused);
    }
    let common = checkout
        .repository(source)
        .map_err(|_| "not_a_git_repository")?;
    if overlaps(path, &common) {
        return Err(refused);
    }
    let output = cleanup.map(|(settings, workers)| Output::configured(settings, agent, workers));
    if force {
        checkpoint(Step::Remove(record.clone()))?;
        checkout
            .force(&common, record, output.as_ref())
            .map_err(|_| FAILED)?;
        return persist(None);
    }
    let admin = checkout.live(&common, record).map_err(|_| DIRTY)?;
    checkout
        .clean(path, output.as_ref(), false)
        .map_err(|_| DIRTY)?;
    checkpoint(Step::Remove(record.clone()))?;
    let trees = agent.join("worktrees");
    let recovery = trees.join("recovery");
    private_dir(&trees).map_err(|_| FAILED)?;
    let _trees = Directory::open(&trees)?;
    private_dir(&recovery).map_err(|_| FAILED)?;
    let recovery_pin = Directory::open(&recovery)?;
    let count = fs::read_dir(&recovery)
        .map_err(|_| FAILED)?
        .filter(|entry| {
            entry
                .as_ref()
                .ok()
                .and_then(|e| e.file_type().ok())
                .is_none_or(|t| t.is_dir())
        })
        .count();
    if root.parent() != Some(&recovery) && count >= 32 {
        crate::state::make_recovery_room(agent, workspaces, records, count - 31)
            .map_err(|_| FAILED)?;
    }
    let suffix = proof::uuid().map_err(|_| FAILED)?;
    let destination = recovery.join(format!("{id}-{}-{}", instance::now(), &suffix[..6]));
    let q = destination.to_str().ok_or(FAILED)?;
    checkout._leases.push(lease(agent, q, false)?);
    let parent = Directory::open(root.parent().ok_or(FAILED)?)?;
    if checkout.live(&common, record).map_err(|_| DIRTY)? != admin {
        return Err(DIRTY);
    }
    parent.check()?;
    recovery_pin.check()?;
    require_absent(&destination)?;
    fs::rename(root, &destination).map_err(|_| FAILED)?;
    let copy = Directory::open(&destination);
    let clean = copy.is_ok()
        && checkout
            .git(q, &["rev-parse", "--absolute-git-dir"])
            .ok()
            .as_deref()
            .and_then(directory)
            .as_deref()
            == admin.to_str()
        && checkout.clean(q, output.as_ref(), true).is_ok();
    if let Err(code) = persist((!clean).then_some(q)) {
        if parent.check().is_ok() && absent(root) && copy.is_ok_and(|pin| pin.check().is_ok()) {
            let _ = fs::rename(&destination, root);
        }
        return Err(code);
    }
    if !clean {
        return Err(DIRTY);
    }
    checkout.prune_missing();
    // The recovery copy must remain unmarked until the state is durable.
    if copy.as_ref().is_ok_and(|pin| pin.check().is_ok())
        && let Ok(mut out) = instance::file()
            .create_new(true)
            .open(destination.join(MARKER))
    {
        let _ = writeln!(out, "{}", object! {"workspaceName":workspace.name.as_str()})
            .and_then(|_| out.sync_all());
    }
    Ok(())
}
