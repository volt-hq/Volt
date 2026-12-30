//! Host-only PR receipts. A pending launch reserves one session, not a
//! general-purpose checkout. A completed launch names the exact saved log;
//! reuse preserves separate bindings for prior ordinary logs.
use super::{
    HashSet, MAX_GENERATION, Path, State, Value, Workspace, directory, lower_hex, valid_id,
};
use crate::{checkout, devices::pairing::Authority, wire::object};

mod preparation;
pub use preparation::{Operation, Preparation};

const FAILED: &str = "review_preparation_failed";
const STALE: &str = "review_preparation_stale";
const CONFLICT: &str = "review_preparation_conflict";

pub fn missing_grant(auth: &Authority) -> Option<&'static str> {
    ["conversation.control.v1", "worktrees.manage.v1"].into_iter().find(|cap| {
        !matches!(auth.rpc.get("capabilities"), Some(Value::Array(caps)) if caps.iter().any(|c| c.text() == Some(*cap)))
    })
}

fn text(value: &Value) -> bool {
    value.text().is_some_and(|s| {
        !s.is_empty() && s.chars().count() <= 4096 && !s.bytes().any(|b| b.is_ascii_control())
    })
}

fn pull_request(pr: &Value) -> bool {
    pr.only(&[
        "provider",
        "url",
        "number",
        "title",
        "repository",
        "headRefName",
        "headRefOid",
    ]) && matches!(pr.string("provider"), Some("github" | "azure-devops"))
        && pr
            .string("url")
            .is_some_and(|s| (1..=2000).contains(&s.chars().count()))
        && matches!(pr.get("number"), Some(Value::Number(1..=2147483647)))
        && ["title", "repository", "headRefName"]
            .iter()
            .all(|k| pr.get(k).is_some_and(text))
        && pr
            .string("headRefOid")
            .is_some_and(|s| matches!(s.len(), 40 | 64) && lower_hex(s))
}

fn placement(place: &Value) -> bool {
    place.only(&[
        "workspaceName",
        "workspaceGeneration",
        "worktreeId",
        "cwd",
        "sourceCwd",
        "sourceRootRelativePath",
        "commonDirectory",
        "pullRequest",
        "repositoryId",
        "headRepositoryId",
        "remote",
    ]) && [
        "workspaceName",
        "cwd",
        "sourceCwd",
        "commonDirectory",
        "repositoryId",
        "headRepositoryId",
        "remote",
    ]
    .iter()
    .all(|key| place.get(key).is_some_and(text))
        && matches!(
            place.get("workspaceGeneration"),
            Some(Value::Number(1..=MAX_GENERATION))
        )
        && place.string("worktreeId").is_some_and(valid_id)
        && place.get("sourceRootRelativePath").is_none_or(text)
        && place.get("pullRequest").is_some_and(pull_request)
}

pub(super) fn launches(value: &Value) -> bool {
    let Value::Array(launches) = value else {
        return false;
    };
    let mut seen = HashSet::new();
    launches.len() <= 64
        && launches.iter().all(|launch| {
            launch.only(&[
                "sessionId",
                "requestFingerprint",
                "placement",
                "disposition",
                "sessionGeneration",
                "storeId",
            ]) && launch.string("sessionId").is_some_and(|id| {
                (1..=128).contains(&id.len())
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_-".contains(&b))
                    && seen.insert(id)
            }) && launch
                .string("requestFingerprint")
                .is_some_and(|s| s.len() == 64 && lower_hex(s))
                && matches!(launch.string("disposition"), Some("created" | "reused"))
                && launch.get("placement").is_some_and(placement)
                && launch.get("sessionGeneration").is_some() == launch.get("storeId").is_some()
                && launch.get("sessionGeneration").is_none_or(text)
                && launch.get("storeId").is_none_or(text)
        })
}

pub fn recorded(tree: &Value) -> bool {
    !entries(tree).is_empty()
}

pub(super) fn entries(tree: &Value) -> &[Value] {
    match tree.get("prReviewLaunches") {
        Some(Value::Array(records)) => records,
        _ => &[],
    }
}

fn bind_defaults(tree: &mut Value, sessions: &[Value]) {
    for key in ["sessionIds", "defaultSessionIds"] {
        let mut ids = match tree.get(key) {
            Some(Value::Array(ids)) => ids.clone(),
            _ => Vec::new(),
        };
        for reference in sessions {
            let id = reference.get("sessionId").unwrap();
            if !ids.contains(id) {
                ids.push(id.clone());
            }
        }
        tree.set(key, ids);
    }
}

// An exact default-store reference supersedes its ID even when the store or
// generation changes. Never downgrade a mismatched reference to an ID match.
fn default_binding<'a>(tree: &'a Value, id: &'a Value, directory: &Path) -> &'a Value {
    if let Some(Value::Array(refs)) = tree.get("customSessionRefs")
        && let Some(exact) = refs.iter().find(|r| {
            r.get("sessionId") == Some(id)
                && r.string("sessionDirectory").map(Path::new) == Some(directory)
        })
    {
        return exact;
    }
    id
}

impl State {
    pub fn review_reserved(&self, sid: &str) -> bool {
        self.worktrees.iter().any(|t| {
            entries(t)
                .iter()
                .any(|launch| launch.string("sessionId") == Some(sid))
        })
    }

    pub fn review_launch(&self, ws: &Workspace, sid: &str) -> Result<Option<&Value>, &'static str> {
        let mut matches = self
            .worktrees
            .iter()
            .filter(|t| t.string("workspaceName") == Some(&ws.name))
            .flat_map(|tree| entries(tree).iter().map(move |entry| (tree, entry)))
            .filter(|(_, entry)| entry.string("sessionId") == Some(sid));
        let Some((tree, launch)) = matches.next() else {
            return Ok(None);
        };
        if matches.next().is_some() || self.bound_elsewhere(sid, Some(tree)) {
            return Err(CONFLICT);
        }
        let placement = launch.get("placement").ok_or(STALE)?;
        let source = Self::source_path(ws, tree);
        let root = tree.string("path").ok_or(STALE)?;
        if placement.string("workspaceName") != Some(&ws.name)
            || placement.get("workspaceGeneration") != Some(&Value::Number(ws.generation))
            || placement.string("worktreeId") != tree.string("id")
            || placement.string("cwd") != Some(root)
            || placement.string("sourceCwd") != source.to_str()
            || directory(placement.string("sourceCwd").ok_or(STALE)?).as_deref() != source.to_str()
            || placement.string("sourceRootRelativePath") != tree.string("sourceRootRelativePath")
            || tree.get("checkoutArchive").is_some()
            || !self.phone_tree(ws, tree)
            || self.checkout(root) != Some(tree)
        {
            return Err(STALE);
        }
        Ok(Some(launch))
    }

    pub fn bound_review<'a>(
        &'a self,
        ws: &Workspace,
        tree: &Value,
        cwd: &str,
        reference: &Value,
    ) -> Option<&'a Value> {
        let launch = self
            .review_launch(ws, reference.string("sessionId")?)
            .ok()??;
        let placement = launch.get("placement")?;
        let default = self.path.parent()?.parent()?.join("sessions");
        (Path::new(reference.string("sessionDirectory")?) == default
            && placement.string("worktreeId") == tree.string("id")
            && placement.string("cwd") == Some(cwd)
            && launch.string("sessionGeneration").is_some()
            && launch.get("sessionGeneration") == reference.get("sessionGeneration")
            && launch.get("storeId") == reference.get("storeId"))
        .then_some(placement)
    }

    // A checkout created for a PR cannot have prior logs. On a reused
    // checkout they borrow the source project, never a PR binding.
    fn reused_launch<'a>(&'a self, ws: &Workspace, tree: &Value) -> Option<&'a Value> {
        let first = entries(tree).first()?;
        if tree.string("workspaceName") != Some(&ws.name)
            || first.string("disposition") != Some("reused")
        {
            return None;
        }
        let launch = self.review_launch(ws, first.string("sessionId")?).ok()??;
        (launch == first).then_some(launch)
    }

    // V1 identifies default-store logs by membership in both ID lists.
    fn ordinary_binding(&self, tree: &Value, id: &Value, default: bool) -> bool {
        let Some(sid) = id.text() else {
            return false;
        };
        let bound = |key| matches!(tree.get(key), Some(Value::Array(ids)) if ids.contains(id));
        bound("sessionIds")
            && (!default || bound("defaultSessionIds"))
            && !self.review_reserved(sid)
            && !self.bound_elsewhere(sid, Some(tree))
    }

    /// Ordinary logs need a prior binding. Handoffs instead need
    /// host-only records and a run index pointing to the completed launch.
    pub fn member_launch<'a>(
        &'a self,
        ws: &Workspace,
        cwd: &str,
        reference: &Value,
        member: &Value,
    ) -> Option<&'a Value> {
        let sid = reference.string("sessionId")?;
        let tree = self.checkout(cwd)?;
        let directory = Path::new(reference.string("sessionDirectory")?);
        let default = directory == self.path.parent()?.parent()?.join("sessions");
        if ["sessionId", "sessionGeneration", "storeId"]
            .iter()
            .any(|key| reference.get(key) != member.get(key))
        {
            return None;
        }
        if member.string("kind") == Some("ordinary") {
            let id = reference.get("sessionId")?;
            let matches = if default {
                let binding = default_binding(tree, id, directory);
                binding == id || binding == reference
            } else {
                matches!(tree.get("customSessionRefs"), Some(Value::Array(refs)) if refs.contains(reference))
            };
            if member.string("cwd") != Some(cwd)
                || !matches
                || !self.ordinary_binding(tree, id, default)
                || (tree.get("disposable") == Some(&Value::Bool(true))
                    && !matches!((member.get("createdAt"), tree.get("createdAt")), (Some(Value::Number(time)), Some(Value::Number(start))) if time >= start))
            {
                return None;
            }
            return self.reused_launch(ws, tree);
        }
        if !matches!(member.string("kind"), Some("alias" | "discussion"))
            || !default
            || self.review_reserved(sid)
            || self.bound_elsewhere(sid, Some(tree))
        {
            return None;
        }
        let source = member.get("source")?;
        let launch = self.review_launch(ws, source.string("sessionId")?).ok()??;
        let placement = launch.get("placement")?;
        (launch.string("sessionGeneration")? == source.string("sessionGeneration")?
            && launch.string("storeId")? == reference.string("storeId")?
            && placement.string("cwd")? == cwd
            && placement.string("worktreeId")? == tree.string("id")?
            && placement == member.get("placement")?)
        .then_some(launch)
    }

    // Validate the actual log before borrowing the launch's placement. An
    // unverified id still cannot select a review tree for a new conversation.
    pub fn stored_phone_placement<'a>(
        &'a self,
        ws: &'a Workspace,
        cwd: &str,
        reference: &Value,
        created: Option<i64>,
        member: Option<&Value>,
    ) -> Option<super::PhonePlacement<'a>> {
        let sid = reference.string("sessionId")?;
        if let Some(tree) = self.checkout(cwd).filter(|tree| recorded(tree)) {
            if self.bound_review(ws, tree, cwd, reference).is_none() {
                let member = member?;
                let launch = self.member_launch(ws, cwd, reference, member)?;
                if member.string("kind") == Some("ordinary") {
                    // A pending launch cannot authorize a new target. A prior
                    // binding can still resume, including in a subfolder.
                    if Path::new(reference.string("sessionDirectory")?)
                        != self.path.parent()?.parent()?.join("sessions")
                        || (tree.get("disposable") == Some(&Value::Bool(true))
                            && matches!((created, tree.get("createdAt")), (Some(time), Some(Value::Number(start))) if time < *start))
                    {
                        return None;
                    }
                    return Some(super::PhonePlacement {
                        root: tree.string("path")?,
                        tree: Some(tree),
                    });
                }
                return self.phone_placement(ws, cwd, launch.string("sessionId")?, created);
            }
        } else if self.review_reserved(sid) || member.is_some_and(|m| m.get("placement").is_some())
        {
            return None;
        }
        self.phone_placement(ws, cwd, sid, created)
    }

    pub fn stored_review_project<'a>(
        &'a self,
        command: &[std::ffi::OsString],
        stored: &crate::store::Location,
    ) -> Option<&'a str> {
        let cwd = &stored.cwd;
        let sid = stored.reference.string("sessionId")?;
        if self.review_reserved(sid) {
            return self.review_project(cwd, &stored.reference);
        }
        let store = Path::new(stored.reference.string("sessionDirectory")?);
        let (current, row) = crate::store::review_log(command, store, sid, "")?;
        if current.reference != stored.reference || current.cwd != *cwd {
            return None;
        }
        let launch = self.member_launch(
            self.placement(cwd)?,
            cwd,
            &stored.reference,
            row.get("member")?,
        )?;
        verified_source(cwd, launch.get("placement")?)
    }

    /// Local restores and worker pins must prove the original checkout, even
    /// after restart. A completed review may now contain requested edits.
    pub fn review_project<'a>(&'a self, cwd: &str, reference: &Value) -> Option<&'a str> {
        let ws = self.placement(cwd)?;
        let placement = self.bound_review(ws, self.checkout(cwd)?, cwd, reference)?;
        verified_source(cwd, placement)
    }

    // The session writer has committed the immutable binding. Publish the V1
    // receipt and default-store binding in one write, or leave it retryable.
    pub fn complete_review(
        &mut self,
        ws: &Workspace,
        launch: &Value,
        reference: &Value,
    ) -> Result<(), &'static str> {
        let sid = reference.string("sessionId").ok_or(CONFLICT)?;
        if launch.get("sessionGeneration").is_some() || self.review_launch(ws, sid)? != Some(launch)
        {
            return Err(CONFLICT);
        }
        let mut next = self.clone();
        let tree = next
            .worktrees
            .iter_mut()
            .find(|t| entries(t).contains(launch))
            .ok_or(STALE)?;
        let mut records = entries(tree).to_vec();
        let entry = records.iter_mut().find(|e| *e == launch).ok_or(STALE)?;
        entry.set(
            "sessionGeneration",
            reference.get("sessionGeneration").ok_or(CONFLICT)?.clone(),
        );
        entry.set("storeId", reference.get("storeId").ok_or(CONFLICT)?.clone());
        tree.set("prReviewLaunches", records);
        bind_defaults(tree, std::slice::from_ref(reference));
        self.commit(next)
    }

    pub(super) fn review_refs(&self, ws: &Workspace, tree: &Value) -> Vec<Value> {
        let mut refs: Vec<_> = entries(tree)
            .iter()
            .filter_map(|entry| {
                let sid = entry.string("sessionId")?;
                let generation = entry.string("sessionGeneration")?;
                let store = entry.string("storeId")?;
                (self.review_launch(ws, sid).ok()?? == entry).then(|| {
                    object! {"sessionId":sid,"sessionGeneration":generation,"storeId":store,
                    "placement":entry.get("placement").unwrap().clone()}
                })
            })
            .collect();
        if let Some(Value::Array(defaults)) = tree.get("defaultSessionIds")
            && self.reused_launch(ws, tree).is_some()
        {
            let default = self
                .path
                .parent()
                .unwrap()
                .parent()
                .unwrap()
                .join("sessions");
            refs.extend(
                defaults
                    .iter()
                    .filter(|id| self.ordinary_binding(tree, id, true))
                    .map(|id| default_binding(tree, id, &default).clone()),
            );
        }
        refs
    }
}

fn verified_source<'a>(cwd: &str, placement: &'a Value) -> Option<&'a str> {
    let source = placement.string("sourceCwd")?;
    let root = placement.string("cwd")?;
    if checkout::top_level(cwd).ok()? != root
        || checkout::common_dir(source).ok()? != placement.string("commonDirectory")?
    {
        return None;
    }
    checkout::adopted_branch(source, root).ok()?;
    Some(source)
}
