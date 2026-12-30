//! Worker requests use the authenticated registration, never a workspace name
//! supplied by the caller. A creator is distinct from a session bound by cwd.
use super::*;
use crate::checkout::{WorkerOrigin, common_dir};

impl Registry {
    pub(super) fn release_checkout(
        &mut self,
        from: Id,
        request: &Value,
    ) -> Result<Value, &'static str> {
        let id = request.string("id").ok_or("invalid_request")?;
        if request.string("type") == Some("worker_worktree_release")
            && request.only(&["id", "type", "pinId"])
        {
            let key = request.string("pinId").ok_or("invalid_request")?;
            let worker = self
                .workers
                .iter_mut()
                .find(|w| w.connection == Some(from))
                .ok_or("not_registered")?;
            worker.pins.remove(key).ok_or("not_found")?;
            return Ok(object! {"type":"ok","id":id});
        }
        Err("invalid_request")
    }
    pub(super) fn worker_checkout(
        &self,
        state: &State,
        from: Id,
        request: &Value,
    ) -> Result<(Workspace, Option<Value>), &'static str> {
        let worker = self
            .workers
            .iter()
            .find(|w| w.connection == Some(from))
            .ok_or("not_registered")?;
        let ws = &worker.workspace;
        if worker.stopping.is_some()
            || !state
                .workspaces
                .iter()
                .any(|w| w.generation == ws.generation)
        {
            return Err("not_current");
        }
        let hosted = |sid: &str| {
            worker
                .sessions
                .iter()
                .find(|s| s.dispatched && s.closing.is_none() && s.owns(sid))
                .ok_or("not_hosted")
        };
        let mut creator = None;
        if request.string("type") == Some("worker_worktree_restore") {
            if !request.only(&["id", "type", "path", "sessionRef"]) {
                return Err("invalid_request");
            }
            let reference = request
                .get("sessionRef")
                .filter(|r| valid_reference(r))
                .ok_or("invalid_request")?;
            hosted(reference.string("sessionId").unwrap())?;
            if worker.pins.len() >= 256 {
                return Err("too_many");
            }
            let path = request.string("path").ok_or("invalid_request")?;
            let tree = state
                .checkout(directory(path).as_deref().unwrap_or(path))
                .ok_or("worktree_restore_failed")?;
            if tree.string("workspaceName") != Some(&ws.name) {
                return Err("worktree_restore_failed");
            }
        } else if let Some(value) = request.get("sessionId") {
            let sid = value.text().ok_or("invalid_request")?;
            creator = Some(match hosted(sid)?.reference(sid) {
                Some(log) => log.clone(),
                None if worker.exclusive.is_some() => Value::Null,
                None => return Err("not_found"),
            });
        }
        Ok((ws.clone(), creator))
    }
    pub(super) fn worker_checkout_reply(
        &mut self,
        from: Id,
        id: &str,
        result: Result<jobs::Output, &'static str>,
    ) -> Result<Value, &'static str> {
        match result? {
            jobs::Output::Value(value) => Ok(value),
            jobs::Output::Pin(_, lease) => {
                let key = proof::uuid().map_err(|_| "storage_error")?;
                let worker = self
                    .workers
                    .iter_mut()
                    .find(|w| w.connection == Some(from))
                    .ok_or("not_registered")?;
                worker.pins.insert(key.clone(), lease);
                Ok(object! {"type":"worker_worktree_pinned","id":id,"pinId":key})
            }
            _ => unreachable!(),
        }
    }
    pub(super) fn run_worker_checkout(
        &self,
        state: &mut State,
        ws: &Workspace,
        request: &Value,
        creator: Option<Value>,
    ) -> Result<jobs::Output, &'static str> {
        let kind = request.string("type").ok_or("invalid_request")?;
        let id = request.string("id").ok_or("invalid_request")?;
        if kind == "worker_worktree_restore" {
            let (path, lease) = state.pin_checkout(request, self)?;
            return Ok(jobs::Output::Pin(path, lease));
        }
        let cwd = request.string("cwd").ok_or("invalid_request")?;
        let source = state.repository(ws, cwd)?;
        let common = common_dir(&source)?;
        let belongs = |tree: &Value| {
            State::source(ws, tree)
                .and_then(|p| common_dir(&p).ok())
                .as_ref()
                == Some(&common)
        };
        match kind {
            "worker_worktree_create"
                if request.only(&[
                    "type",
                    "id",
                    "cwd",
                    "sessionId",
                    "branch",
                    "worktreeName",
                    "baseRef",
                    "reuseBranch",
                ]) =>
            {
                let creator = request.string("sessionId").zip(creator);
                let reuse_branch = match request.get("reuseBranch") {
                    None => false,
                    Some(Value::Bool(value)) => *value,
                    _ => return Err("invalid_request"),
                };
                let mut create =
                    object! {"type":"worktree_create","workspaceName":ws.name.as_str(),"id":id};
                for field in ["worktreeName", "baseRef", "branch"] {
                    if let Some(v) = request.get(field) {
                        create.set(field, v.clone());
                    }
                }
                let tree = state.provision_for(
                    &create,
                    Some(WorkerOrigin {
                        source: &source,
                        reuse_branch,
                        creator,
                    }),
                    self,
                )?;
                Ok(object! {"type":"worktree_result", "id":id, "worktree":tree}.into())
            }
            "worker_worktree_list" if request.only(&["type", "id", "cwd"]) => {
                let mut trees = state
                    .trees(Some(&ws.name), &self.command)
                    .ok_or("not_found")?;
                trees.retain(|tree| {
                    tree.string("path")
                        .and_then(|p| state.checkout(p))
                        .is_some_and(belongs)
                });
                Ok(object! {"type":"worktrees_result", "id":id, "worktrees":trees}.into())
            }
            "worker_worktree_remove" if request.only(&["type", "id", "cwd", "worktreeId"]) => {
                let tree_id = request.string("worktreeId").ok_or("invalid_request")?;
                if !state
                    .tree_path(&ws.name, tree_id)
                    .and_then(|p| state.checkout(p))
                    .is_some_and(belongs)
                {
                    return Err("worktree_not_found");
                }
                let remove = object! {"workspaceName":ws.name.as_str(),"worktreeId":tree_id};
                state.remove_checkout(&remove, self)?;
                Ok(object! {"type":"ok","id":id}.into())
            }
            _ => Err("invalid_request"),
        }
    }
}
