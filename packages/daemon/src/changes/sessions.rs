//! The historical change follows the log. Only the exact worker observing
//! the checkout can supply its current branch and confirmed PR match.
use super::*;

pub(super) fn checkout(
    state: &State,
    ws: &Workspace,
    ctx: &Value,
    common: &str,
    top: &str,
) -> Option<Value> {
    let valid_name = |s: &str| {
        text(s, 256) && !s.contains(['/', '\\']) && !s.bytes().any(|b| b.is_ascii_control())
    };
    let repository = repository_display_name(common);
    let tree = ctx.get("worktree");
    let name = tree
        .and_then(|v| v.string("name"))
        .or_else(|| Path::new(top).file_name()?.to_str())?;
    let branch = ctx.get("branch")?;
    let head = ctx.get("headOid")?;
    if !valid_name(name)
        || !valid_name(repository)
        || (*branch != Value::Null
            && !branch.text().is_some_and(|s| {
                text(s, 1024)
                    && !s.starts_with('/')
                    && !s.contains([':', '\\'])
                    && !s.bytes().any(|b| b.is_ascii_control())
            }))
        || (*head != Value::Null && !head.text().is_some_and(oid))
    {
        return None;
    }
    let mut worktree = object! {"name":name};
    // At home the worker reports no move. Never infer the home checkout
    // for an explicit unmanaged move, which has only a display name.
    let id = match tree {
        Some(moved) => moved.string("id"),
        None => state
            .checkout(top)
            .filter(|t| {
                t.string("workspaceName") == Some(&ws.name) && t.string("path") == Some(top)
            })
            .and_then(|t| t.string("id")),
    };
    if let Some(id) = id {
        if crate::checkout::checkout_name(name, id) {
            worktree.set("name", id);
        }
        worktree.set("id", id);
    }
    Some(
        object! {"workspaceName":ws.name.as_str(),"repository":repository,"worktree":worktree,
        "branch":branch.clone(),"pullRequest":Value::Null},
    )
}

impl Service {
    pub fn session_checkout(&self, worker: Id, sid: &str) -> Option<Value> {
        let key = (worker, sid.to_owned());
        let mut context = self.checkouts.get(&key)?.clone();
        if let Some(active) = self.active.get(&key)
            && let Some(pr) = active
                .discovery
                .as_ref()
                .and_then(|d| d.pull_request.as_ref())
            && pr.get("matchedHeadOid") == active.fence.get("observedHeadOid")
        {
            let latest = self
                .store
                .changes
                .iter()
                .find(|c| c.get("id") == active.fence.get("changeId"))
                .and_then(|c| c.get("pullRequest"))
                .filter(|p| {
                    ["provider", "repository", "number"]
                        .iter()
                        .all(|k| p.get(k) == pr.get(k))
                })
                .unwrap_or(pr);
            context.set(
                "pullRequest",
                object! {"number":number(latest,"number")?,"status":latest.string("status")?},
            );
        }
        Some(context)
    }

    // Send only public fields to the store adapter for title/path redaction.
    // Keep shared changes indexed once, even when many logs share a branch.
    pub fn session_changes(&self, ws: &Workspace) -> Value {
        let scope = |v: &Value| {
            v.string("workspaceName") == Some(&ws.name)
                && number(v, "workspaceGeneration") == Some(ws.generation)
        };
        let repos: HashMap<_, _> = self
            .store
            .repos
            .iter()
            .filter(|r| scope(r))
            .filter_map(|r| Some((r.string("id")?, r.string("displayName")?)))
            .collect();
        let at = now();
        let changes = self.store.changes.iter().filter_map(|c| {
            let repository = *repos.get(c.string("repositoryId")?)?;
            let id = c.string("id")?;
            let mut context = object! {"changeId":id,"repository":repository,"branch":c.string("branch")?,
                "resolutionState":c.string("resolutionState")?};
            if let Some(pr) = c.get("pullRequest") {
                let stale = c.get("lastRefreshSucceeded") != Some(&Value::Bool(true)) || at >= number(c,"nextRefreshAt")?;
                context.set("pullRequest",object! {"provider":pr.string("provider")?,"number":number(pr,"number")?,
                    "title":pr.string("title")?,"status":pr.string("status")?,"stale":stale});
            }
            Some((id.to_owned(),context))
        }).collect();
        let bindings = self
            .store
            .bindings
            .iter()
            .filter(|b| scope(b))
            .filter_map(|b| {
                Some((
                    b.string("sessionId")?.to_owned(),
                    b.get("changeId")?.clone(),
                ))
            })
            .collect();
        object! {"changes":Value::Object(changes),"bindings":Value::Object(bindings)}
    }
}
