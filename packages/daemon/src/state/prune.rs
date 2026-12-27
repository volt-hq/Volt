//! Non-purging worktree reconciliation. Never run repository-wide Git pruning:
//! it could discard another workspace's metadata or a parked checkout's index.
use super::{State, Value, Workspace, directory, journal, now, object, review};
use crate::{checkout, instance};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

// Same workspace segment as checkout::checkout_path and getWorkspaceWorktreesDir.
fn checkout_dir(agent: &Path, ws: &Workspace) -> PathBuf {
    let name: String = Path::new(&ws.path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("workspace")
        .chars()
        .take(48)
        .collect();
    let hash = instance::digest(ws.path.as_bytes());
    agent
        .join("worktrees")
        .join(format!("{name}-{}", &hash[..8]))
}

fn orphans(agent: &Path, ws: &Workspace, protected: &[PathBuf]) -> Vec<Value> {
    let parent = checkout_dir(agent, ws);
    // A registered or adopted checkout may occupy the segment itself. Never
    // scan its contents as orphans or follow a replacement directory.
    if protected.iter().any(|root| parent.starts_with(root))
        || parent.to_str().and_then(directory).as_deref() != parent.to_str()
    {
        return vec![];
    }
    let Ok(entries) = fs::read_dir(&parent) else {
        return vec![];
    };
    let mut moved = Vec::new();
    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let path = entry.path();
        if name.contains(".orphan-")
            || !entry.file_type().is_ok_and(|t| t.is_dir())
            || protected.iter().any(|owned| owned.starts_with(&path))
        {
            continue;
        }
        let Some(source) = path.to_str() else {
            continue;
        };
        let Ok(_lease) = checkout::lease(agent, source, false) else {
            continue;
        };
        let target = parent.join(format!("{name}.orphan-{}", now()));
        if directory(source).as_deref() == Some(source)
            && fs::symlink_metadata(&target).is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
            && fs::rename(&path, target).is_ok()
        {
            moved.push(name);
        }
    }
    moved.sort_unstable();
    moved.into_iter().map(Value::from).collect()
}

impl State {
    pub fn prune_on_start(&mut self, agent: &Path) {
        if self
            .settings
            .get("worktreeCleanup")
            .and_then(|c| c.get("pruneOnStart"))
            == Some(&Value::Bool(false))
        {
            return;
        }
        for ws in self.workspaces.clone() {
            if crate::lifecycle::stopping() {
                break;
            }
            if !self
                .worktrees
                .iter()
                .any(|t| t.string("workspaceName") == Some(&ws.name))
                && !checkout_dir(agent, &ws).is_dir()
            {
                continue;
            }
            // Best-effort per workspace. A failed reconciliation must not
            // prevent startup or strand the other workspaces.
            if let Err(code) = self
                .prune(&object! {"type":"worktree_prune","id":"startup","workspaceName":ws.name})
            {
                journal::log(
                    &agent.join("daemon"),
                    "warn",
                    &format!("worktree prune failed on start: {code}"),
                );
            }
        }
    }

    pub fn prune(&mut self, request: &Value) -> Result<Value, &'static str> {
        let id = request.string("id").ok_or("invalid_request")?;
        if request.string("type") != Some("worktree_prune")
            || !request.only(&["type", "id", "workspaceName", "purgeRecovery"])
            || request
                .get("workspaceName")
                .is_some_and(|v| v.text().is_none())
        {
            return Err("invalid_request");
        }
        match request.get("purgeRecovery") {
            None | Some(Value::Bool(false)) => (),
            Some(Value::Bool(true)) => return Err("unsupported"),
            _ => return Err("invalid_request"),
        }
        let selected = request.string("workspaceName");
        if selected.is_some_and(|name| !self.workspaces.iter().any(|ws| ws.name == name)) {
            return Err("not_found");
        }
        let agent = self
            .path
            .parent()
            .and_then(Path::parent)
            .and_then(Path::to_str)
            .and_then(directory)
            .map(PathBuf::from)
            .ok_or("storage_error")?;
        // Different workspace names can share a directory. Protect every
        // registered root, adopted checkout and recovery path, not just this
        // request's selection. Keep both recorded and resolved spellings.
        let protected: Vec<_> = self
            .workspaces
            .iter()
            .map(|ws| ws.path.as_str())
            .chain(self.worktrees.iter().flat_map(|t| {
                [
                    t.string("path"),
                    t.get("checkoutArchive")
                        .and_then(|a| a.string("quarantinePath")),
                ]
                .into_iter()
                .flatten()
            }))
            .flat_map(|p| {
                [Some(PathBuf::from(p)), directory(p).map(PathBuf::from)]
                    .into_iter()
                    .flatten()
            })
            .collect();
        let mut removed = std::collections::HashMap::<String, Vec<Value>>::new();
        let mut leases = Vec::new();
        let mut next = self.clone();
        next.worktrees.retain(|tree| {
            let name = tree.string("workspaceName").unwrap();
            if selected.is_some_and(|n| n != name)
                || tree.get("checkoutArchive").is_some()
                || review::recorded(tree)
                || checkout::retained(tree)
            {
                return true;
            }
            let path = tree.string("path").unwrap();
            match checkout::lease(&agent, path, false) {
                Ok(lease) => leases.push(lease),
                // A missing parent has no checkout to lock. Other failures
                // are not evidence the checkout is absent or unoccupied.
                Err("worktree_not_found")
                    if Path::new(path).parent().is_some_and(|p| {
                        fs::symlink_metadata(p).is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
                    }) => {}
                Err(_) => return true,
            }
            if checkout::retained(tree) {
                return true;
            }
            removed
                .entry(name.to_owned())
                .or_default()
                .push(tree.get("id").unwrap().clone());
            false
        });
        // Publish once, before moving any orphan. A failed write leaves all
        // records and directories as they were and emits no success audit.
        if !removed.is_empty() {
            self.commit(next)?;
        }
        let mut results = Vec::new();
        for ws in self
            .workspaces
            .iter()
            .filter(|ws| selected.is_none_or(|n| ws.name == n))
        {
            let mut details = object! {
                "removedRecords":removed.remove(&ws.name).unwrap_or_default(),
                "orphanCheckouts":orphans(&agent, ws, &protected),
            };
            journal::activity(
                self.path.parent().unwrap(),
                "worktree_pruned",
                Some(&ws.name),
                Some(details.clone()),
                None,
            );
            details.set("workspaceName", ws.name.as_str());
            results.push(details);
        }
        Ok(object! {"type":"worktree_prune_result", "id":id, "results":results})
    }
}
