//! Phone opens share the same assignment and retention table as local opens.
//! Store access, Git identity checks and trust probes run off-loop. No
//! preparation reserves a worker or confers authority when it completes.
use super::*;
use crate::{checkout, environment, iroh_transport::Conversation, state};
use std::thread;

#[cfg(test)]
mod tests;

const UNAVAILABLE: &str = "session_unavailable";
const INVALID: &str = "invalid_conversation_target";
const RETRY: &str = "duplicate_conversation_connection";
const MAX_PREPARATIONS: usize = 4;
const MAX_PHONE_WORKERS: usize = 16;

// Only protocol outcomes cross the phone boundary, never worker or store messages.
pub(super) fn failure_outcome(code: &str) -> &'static str {
    match code {
        "workspace_unregistered" => "workspace_unregistered",
        "workspace_unavailable" => "workspace_unavailable",
        "host_storage_full" => "host_storage_full",
        "conversation_locked" => "conversation_locked",
        "conversation_in_use" => "conversation_in_use",
        RETRY => RETRY,
        _ => UNAVAILABLE,
    }
}

// Only one lookup/create for a session ID may be in flight. A fresh pairing
// also waits for the prior phone writer to release the exact log it resolved.
pub(super) struct Deferred {
    pub(super) open: Conversation,
    pub(super) requested: Option<String>,
    policy: Value,
    replacing: Option<Value>,
}

pub(super) struct Preparation {
    pub open: Option<Conversation>,
    replacing: Option<Value>,
    task: thread::JoinHandle<Option<Value>>,
    cwd: String,
    requested: Option<String>,
    validating_review: bool,
    policy: Value,
    checkout: Option<Pinned>,
}

// Hold the same shared lock from before creation (or after recovery) until
// the session leaves the worker. An id alone never authorizes restoration.
struct Pinned {
    root: String,
    source: String,
    lease: std::fs::File,
    expected: Option<Value>,
    review: Option<Value>,
}

impl Pinned {
    fn acquire(
        agent: &Path,
        ws: &Workspace,
        tree: &Value,
        expected: Option<Value>,
    ) -> Option<Self> {
        let root = tree.string("path")?;
        let source = State::source_path(ws, tree)
            .into_os_string()
            .into_string()
            .ok()?;
        if tree.get("checkoutArchive").is_some() || directory(root).as_deref() != Some(root) {
            return None;
        }
        Some(Self {
            root: root.to_owned(),
            source,
            lease: checkout::lease(agent, root, true).ok()?,
            expected,
            review: None,
        })
    }
}

fn read_log(
    command: &[OsString],
    agent: &Path,
    ws: &Workspace,
    cwd: &str,
    target: &str,
    requested: Option<&str>,
    pin: Option<&Pinned>,
) -> thread::JoinHandle<Option<Value>> {
    let command = command.to_vec();
    let agent = agent.to_owned();
    let workspace = ws.path.clone();
    let checkout = pin.map(|p| (p.source.clone(), p.root.clone()));
    let review = pin.and_then(|p| p.review.clone());
    let cwd = cwd.to_owned();
    let target = target.to_owned();
    let id = requested.map(str::to_owned);
    thread::spawn(move || {
        // The workspace owns phone approval. Only the resource location varies.
        let resources = if let Some((source, root)) = &checkout {
            if directory(&cwd)? != cwd || checkout::top_level(&cwd).ok()? != *root {
                return None;
            }
            checkout::adopted_branch(source, root).ok()?;
            if let Some(launch) = &review {
                let place = launch.get("placement")?;
                if place.string("commonDirectory")? != checkout::common_dir(source).ok()?
                    || place.string("sourceCwd")? != directory(source)?
                    || place.string("cwd")? != root
                {
                    return None;
                }
                source
            } else {
                root
            }
        } else {
            &workspace
        };
        let mut input = object! {"root":workspace.as_str(),"resourcesRoot":resources.as_str(),"cwd":cwd,"target":target};
        if let Some(id) = id {
            input.set("requested", id);
        }
        if let Some(review) = review {
            input.set("review", review);
        }
        store::phone(&command, &agent, input)
    })
}

// Only a new target chooses a checkout. Its directory is relative to the
// registered workspace, not an arbitrary path inside the profile.
fn destination(
    state: &State,
    agent: &Path,
    ws: &Workspace,
    target: &Value,
) -> Option<(String, Option<Pinned>)> {
    if directory(&ws.path).as_deref() != Some(&ws.path) {
        return None;
    }
    if target.string("target") != Some("new") {
        return Some((ws.path.clone(), None));
    }
    let worktree = target.string("worktreeId");
    let root = match worktree {
        Some(id) => state.tree_path(&ws.name, id)?,
        None => &ws.path,
    };
    let mut dir = PathBuf::from(root);
    if let Some(relative) = target.string("workingDirectory") {
        let source = Path::new(&ws.path).join(relative);
        if Path::new(&directory(source.to_str()?)?) != source {
            return None;
        }
        let prefix = state
            .checkout(root)
            .and_then(|t| t.string("sourceRootRelativePath"));
        let suffix = Path::new(relative)
            .strip_prefix(prefix.unwrap_or_default())
            .ok()?;
        dir.extend(suffix.components());
    }
    let cwd = dir.into_os_string().into_string().ok()?;
    let placement = state.phone_placement(ws, &cwd, target.string("sessionId")?, None)?;
    if placement.root != root || placement.tree.and_then(|t| t.string("id")) != worktree {
        return None;
    }
    // A retry of a new target can name a log that has since been parked.
    // Only the read-only resume path below may recover it, never creation.
    if placement
        .tree
        .is_some_and(|tree| tree.get("checkoutArchive").is_some())
    {
        return Some((cwd, None));
    }
    if directory(&cwd)? != cwd {
        return None;
    }
    let pin = match placement.tree {
        Some(tree) => Some(Pinned::acquire(agent, ws, tree, None)?),
        None => None,
    };
    Some((cwd, pin))
}

// Both policies were constructed with the same global denials and workspace
// block. Only a default grant permits unlisted extension tools.
fn within(policy: &Value, ceiling: &Value) -> bool {
    let (Some(Value::Array(tools)), Some(Value::Array(allowed))) =
        (policy.get("tools"), ceiling.get("tools"))
    else {
        return false;
    };
    let wildcard = |p: &Value| p.get("allowUnlistedExtensionTools") == Some(&Value::Bool(true));
    if policy.get("denyTools") != ceiling.get("denyTools") {
        return false;
    }
    wildcard(ceiling) || (!wildcard(policy) && tools.iter().all(|t| allowed.contains(t)))
}

impl Registry {
    // A structural intent writes the destination in the worker before the
    // phone is redirected. The destination may not yet have a runtime.
    pub(super) fn phone_destination(&self, state: &mut State, from: Id, request: &Value) -> Value {
        let id = request.string("id").unwrap_or_default();
        let Some((auth, current)) = request
            .string("relayId")
            .and_then(|relay| self.relays.authority(from, relay))
        else {
            return error(id, "not_found", "No active phone relay");
        };
        let Some(ws) = state
            .phone_workspace(auth)
            .filter(|_| self.hosts(from, current))
        else {
            return error(id, "revoked", "Phone authority changed");
        };
        let valid = |sid: &str| {
            let agent = self
                .workers
                .iter()
                .find(|w| w.connection == Some(from))?
                .dir
                .parent()?;
            let (loc, row) = store::review_log(&self.command, &agent.join("sessions"), sid, "")?;
            let Value::Number(created) = row.get("createdAt")? else {
                return None;
            };
            state.stored_phone_placement(
                ws,
                &loc.cwd,
                &loc.reference,
                Some(*created),
                row.get("member"),
            )
        };
        let Some(sid) = request.string("sessionId").filter(|s| {
            request.only(&["id", "type", "relayId", "sessionId"])
                && state::phone_session_id(s)
                && valid(s).is_some()
        }) else {
            return error(
                id,
                "invalid_session",
                "No such stored session in this workspace",
            );
        };
        // A switch asks for ownership before the worker accepts the move.
        // Only the separate post-acceptance report advances this device's cursor.
        if request.string("type") == Some("worker_last_session")
            && !state.remember_phone_move(auth, current, sid)
        {
            return error(id, "failed", "Could not save the destination");
        }
        object! {"type":"ok","id":id}
    }

    pub fn reserved(&self, sid: &str) -> bool {
        self.checkouts.restoring(sid)
            || self
                .deferred_phones
                .iter()
                .any(|p| p.requested.as_deref() == Some(sid))
            || self
                .preparing
                .iter()
                .any(|p| p.requested.as_deref() == Some(sid))
            || self
                .workers
                .iter()
                .any(|w| w.sessions.iter().any(|s| s.owns(sid)))
    }

    pub fn open_phone(
        &mut self,
        instance: &Instance,
        state: &State,
        global: &Value,
        open: Conversation,
    ) {
        let Some(ws) = state.phone_workspace(&open.auth) else {
            return open.reject("workspace_unregistered");
        };
        let target = open.target.string("target").unwrap();
        let requested = if target == "last" {
            state.devices.last_session(&open.auth.node, &ws.name)
        } else {
            open.target.string("sessionId")
        };
        // The accepted stream holds its global and per-node permits until the
        // relay ends. Snapshot the cursor here, not when a preparation slot opens.
        let pending = Deferred {
            requested: requested.map(str::to_owned),
            policy: open.auth.policy(ws, global),
            replacing: None,
            open,
        };
        if self.deferred_phones.is_empty() {
            self.start_phone(instance, state, pending);
        } else {
            self.deferred_phones.push(pending);
        }
    }

    pub(super) fn start_phone(&mut self, instance: &Instance, state: &State, pending: Deferred) {
        if pending.open.cancelled() {
            return;
        }
        let Some(ws) = state.phone_workspace(&pending.open.auth) else {
            return pending.open.reject("workspace_unregistered");
        };
        if self.fenced(&ws.name) {
            return pending.open.reject("workspace_unavailable");
        }
        if self.preparing.len() >= MAX_PREPARATIONS
            || pending.requested.as_deref().is_some_and(|sid| {
                self.checkouts.restoring(sid)
                    || self
                        .preparing
                        .iter()
                        .any(|p| p.requested.as_deref() == Some(sid))
                    || self.workers.iter().any(|worker| {
                        worker.sessions.iter().any(|s| {
                            s.owns(sid) && (s.closing.is_some() || worker.stopping.is_some())
                        })
                    })
            })
        {
            self.deferred_phones.push(pending);
            return;
        }
        let Deferred {
            open,
            requested: selected,
            policy,
            replacing,
        } = pending;
        let target = open.target.string("target").unwrap();
        let requested = selected.as_deref();
        let mut lookup_only = replacing.is_some();
        if let Some(id) = requested {
            if !state::phone_session_id(id) {
                return open.reject(UNAVAILABLE);
            }
            // Do not create a default-store namesake for an in-memory or private log.
            let default = instance.dir.parent().unwrap().join("sessions");
            for worker in &self.workers {
                let Some(group) = worker.sessions.iter().find(|s| s.owns(id)) else {
                    continue;
                };
                if worker.exclusive.is_some()
                    || group
                        .reference(id)
                        .and_then(|r| r.string("sessionDirectory"))
                        .map(Path::new)
                        != Some(&default)
                {
                    return open.reject(UNAVAILABLE);
                }
                if target == "new" {
                    // Classify a live collision by the stored placement, just like
                    // a cold retry. A missing log here is not a license to create.
                    lookup_only = true;
                } else if worker.workspace.generation != ws.generation {
                    return open.reject(UNAVAILABLE);
                }
            }
        }
        let agent = instance.dir.parent().unwrap();
        let review = match requested.map(|id| state.review_launch(ws, id)).transpose() {
            Ok(launch) => launch.flatten(),
            Err(_) => return open.reject(UNAVAILABLE),
        };
        let validating_review = review.is_some_and(|r| r.get("sessionGeneration").is_none());
        let (cwd, checkout) = if let Some(launch) = review {
            let place = launch.get("placement").unwrap();
            let cwd = place.string("cwd").unwrap();
            if target == "new"
                && (open.target.string("worktreeId") != place.string("worktreeId")
                    || open.target.string("workingDirectory")
                        != place.string("sourceRootRelativePath"))
            {
                return open.reject(INVALID);
            }
            if ((validating_review || target == "new")
                && state::review::missing_grant(&open.auth).is_some())
                || (validating_review && self.reserved(requested.unwrap()))
            {
                return open.reject(UNAVAILABLE);
            }
            let Some(mut pin) = state
                .checkout(cwd)
                .and_then(|t| Pinned::acquire(agent, ws, t, None))
            else {
                return open.reject(UNAVAILABLE);
            };
            pin.review = Some(launch.clone());
            (cwd.to_owned(), Some(pin))
        } else if let Some(destination) = destination(state, agent, ws, &open.target) {
            destination
        } else {
            return open.reject(INVALID);
        };
        // A bare binding permits creation only in the explicitly requested,
        // pinned checkout. The store still looks up the exact ID first.
        let bound = requested.filter(|id| state.bound_elsewhere(id, None));
        let named_creation = target == "new"
            && checkout.is_some()
            && bound
                .and_then(|id| state.id_only_tree(ws, id))
                .is_some_and(|tree| tree.string("id") == open.target.string("worktreeId"));
        let target = if lookup_only
            || (checkout.is_none() && open.target.get("worktreeId").is_some())
            || (bound.is_some() && !named_creation)
        {
            "session"
        } else {
            target
        };
        let task = if validating_review {
            let command = self.command.clone();
            let agent = agent.to_owned();
            let placement = review.unwrap().get("placement").unwrap().clone();
            thread::spawn(move || {
                store::review(
                    &command,
                    &agent,
                    object! {"operation":"validate","placement":placement},
                )
            })
        } else {
            read_log(
                &self.command,
                agent,
                ws,
                &cwd,
                target,
                requested,
                checkout.as_ref(),
            )
        };
        self.preparing.push(Preparation {
            task,
            cwd,
            checkout,
            requested: selected,
            validating_review,
            replacing,
            policy,
            open: Some(open),
        });
    }

    pub(super) fn prepared_phones(
        &mut self,
        instance: &Instance,
        state: &mut State,
        peers: &Peers,
    ) {
        while let Some(index) = self.preparing.iter().position(|p| p.task.is_finished()) {
            let prep = self.preparing.remove(index);
            let result = prep.task.join().ok().flatten();
            let Some(mut open) = prep.open.filter(|o| !o.cancelled()) else {
                continue;
            };
            let Some(ws) = state.phone_workspace(&open.auth).cloned() else {
                open.reject("workspace_unregistered");
                continue;
            };
            let Some(row) = result else {
                open.reject(UNAVAILABLE);
                continue;
            };
            if let Some(outcome) = row.string("failure") {
                open.reject(failure_outcome(outcome));
                continue;
            }
            let review = prep.checkout.as_ref().and_then(|pin| pin.review.as_ref());
            let agent = instance.dir.parent().unwrap();
            if row.get("missing") == Some(&Value::Bool(true))
                && open.target.string("target") == Some("last")
                && prep.checkout.is_none()
                && prep.replacing.is_none()
                && let Some(id) = prep.requested.as_deref()
            {
                // A deleted default-store log retains its checkout. An ambiguous,
                // custom-only, archived or foreign binding never redirects creation.
                let Some(pin) = state
                    .replacement_tree(&ws, id)
                    .and_then(|tree| Pinned::acquire(agent, &ws, tree, None))
                else {
                    open.reject(UNAVAILABLE);
                    continue;
                };
                let cwd = pin.root.clone();
                let task = read_log(
                    &self.command,
                    agent,
                    &ws,
                    &cwd,
                    "last",
                    Some(id),
                    Some(&pin),
                );
                self.preparing.push(Preparation {
                    open: Some(open),
                    task,
                    cwd,
                    checkout: Some(pin),
                    ..prep
                });
                continue;
            }
            if let Some(launch) = review {
                if self.fenced(&ws.name)
                    || directory(&ws.path).as_deref() != Some(&ws.path)
                    || state
                        .review_launch(&ws, launch.string("sessionId").unwrap())
                        .ok()
                        .flatten()
                        != Some(launch)
                {
                    open.reject(UNAVAILABLE);
                    continue;
                }
                if prep.validating_review {
                    if row.get("valid") != Some(&Value::Bool(true)) {
                        open.reject(UNAVAILABLE);
                        continue;
                    }
                    let task = read_log(
                        &self.command,
                        agent,
                        &ws,
                        &prep.cwd,
                        open.target.string("target").unwrap(),
                        prep.requested.as_deref(),
                        prep.checkout.as_ref(),
                    );
                    self.preparing.push(Preparation {
                        open: Some(open),
                        task,
                        validating_review: false,
                        ..prep
                    });
                    continue;
                }
            }
            let (
                Some(reference),
                Some(cwd),
                Some(Value::Number(created)),
                Some(selection),
                Some(Value::Bool(trusted)),
            ) = (
                row.get("reference").filter(|r| valid_reference(r)),
                row.string("cwdKey"),
                row.get("createdAt"),
                row.string("selection"),
                row.get("projectTrusted"),
            )
            else {
                open.reject(UNAVAILABLE);
                continue;
            };
            let sid = reference.string("sessionId").unwrap();
            if reference.string("sessionDirectory").map(Path::new) != Some(&agent.join("sessions"))
                || prep
                    .replacing
                    .as_ref()
                    .is_some_and(|expected| expected != reference)
                || open.target.string("sessionId").is_some_and(|id| id != sid)
                || (selection == "resumed" && prep.requested.as_deref() != Some(sid))
                || row.string("cwd") != Some(cwd)
                || directory(&ws.path).as_deref() != Some(&ws.path)
                || self.fenced(&ws.name)
            {
                open.reject(UNAVAILABLE);
                continue;
            }
            if let Some(launch) = review
                && (prep.cwd != cwd
                    || prep.requested.as_deref() != Some(sid)
                    || (launch.string("sessionId") == Some(sid)
                        && launch.get("sessionGeneration").is_none()
                        && state.complete_review(&ws, launch, reference).is_err()))
            {
                open.reject(UNAVAILABLE);
                continue;
            }
            // A new target names a specific destination. A log in another
            // workspace is a conflicting target, not an unavailable resume.
            let new = open.target.string("target") == Some("new");
            if new && prep.cwd != cwd {
                open.reject(INVALID);
                continue;
            }
            let member = row.get("member");
            let Some(placement) =
                state.stored_phone_placement(&ws, cwd, reference, Some(*created), member)
            else {
                open.reject(UNAVAILABLE);
                continue;
            };
            let derived = member.and_then(|m| state.member_launch(&ws, cwd, reference, m));
            if derived.is_some() && (new || (prep.checkout.is_some() && derived != review)) {
                open.reject(UNAVAILABLE);
                continue;
            }
            let Some(relative) = placement.working_directory(cwd) else {
                open.reject(UNAVAILABLE);
                continue;
            };
            // On retry compare the workspace-relative name as well as the
            // absolute path: a nested checkout's root is named by its source.
            if (!relative.is_empty() && !state::valid_source_root(&relative))
                || (new
                    && selection == "resumed"
                    && open.target.string("workingDirectory")
                        != (!relative.is_empty()).then_some(relative.as_str()))
                || (new
                    && open.target.string("worktreeId")
                        != placement.tree.and_then(|t| t.string("id")))
            {
                open.reject(INVALID);
                continue;
            }
            // A resume names only a log. Once its index proves ownership, use
            // the local restore path, pin the checkout and read that exact log
            // again with project trust evaluated against the restored files.
            if placement.tree.is_some() && prep.checkout.is_none() {
                let stored = store::Location {
                    reference: reference.clone(),
                    cwd: cwd.to_owned(),
                };
                let launch = derived.cloned();
                if selection == "resumed"
                    && launch.is_none()
                    && placement
                        .tree
                        .is_some_and(|tree| tree.get("checkoutArchive").is_some())
                {
                    self.checkouts.phone_resume(
                        state,
                        stored,
                        Deferred {
                            open,
                            requested: Some(sid.to_owned()),
                            policy: prep.policy,
                            replacing: Some(reference.clone()),
                        },
                    );
                    continue;
                }
                if selection != "resumed"
                    || (launch.is_none() && state.prepare_checkout(cwd, &stored, self).is_err())
                {
                    open.reject(UNAVAILABLE);
                    continue;
                }
                let Some(mut pin) = state
                    .checkout(cwd)
                    .and_then(|tree| Pinned::acquire(agent, &ws, tree, Some(stored.reference)))
                else {
                    open.reject(UNAVAILABLE);
                    continue;
                };
                pin.review = launch;
                let task = read_log(
                    &self.command,
                    agent,
                    &ws,
                    cwd,
                    "session",
                    Some(sid),
                    Some(&pin),
                );
                self.preparing.push(Preparation {
                    open: Some(open),
                    task,
                    cwd: cwd.to_owned(),
                    requested: prep.requested,
                    replacing: prep.replacing,
                    validating_review: false,
                    policy: prep.policy,
                    checkout: Some(pin),
                });
                continue;
            }
            let root = placement.root;
            if directory(cwd).as_deref() != Some(cwd)
                || prep.checkout.as_ref().is_some_and(|pin| {
                    pin.root != root
                        || prep.cwd != cwd
                        || pin.expected.as_ref().is_some_and(|r| r != reference)
                })
            {
                open.reject(UNAVAILABLE);
                continue;
            }
            let mut resolved = object! {"sessionId":sid,"selection":selection,"workspaceName":ws.name.as_str(),"workspacePath":ws.path.as_str()};
            if let Some(tree) = placement.tree {
                let id = tree.string("id").unwrap();
                resolved.set("worktreeId", id);
                let mut auth = open.preamble.get("authorization").unwrap().clone();
                auth.set("worktreeId", id);
                auth.set("worktreePath", root);
                if let Some(prefix) = tree.string("sourceRootRelativePath") {
                    auth.set("worktreeSourceRootRelativePath", prefix);
                }
                open.preamble.set("authorization", auth);
            }
            if !relative.is_empty() && (!new || open.target.get("workingDirectory").is_some()) {
                resolved.set("workingDirectory", relative);
            }
            if selection != "created"
                && let Some(id) = prep.requested.as_deref()
            {
                resolved.set("requestedSessionId", id);
            }
            open.preamble.set("resolvedTarget", resolved);
            let root = root.to_owned();
            let project = review
                .and_then(|r| r.get("placement")?.string("sourceCwd"))
                .unwrap_or(&root);
            let base = placement.tree.and_then(|t| t.get("baseRef")).cloned();
            let needs_binding = placement.tree.is_some_and(|tree| {
                !matches!(tree.get("defaultSessionIds"), Some(Value::Array(ids)) if ids.iter().any(|id| id.text() == Some(sid)))
            });
            if review.is_none() && needs_binding && state.bind(&ws.name, &root, reference).is_err()
            {
                open.reject(UNAVAILABLE);
                continue;
            }
            if let Some(worker) = self
                .workers
                .iter_mut()
                .find(|w| w.sessions.iter().any(|s| s.owns(sid)))
            {
                let index = worker.sessions.iter().position(|s| s.owns(sid)).unwrap();
                let group = &mut worker.sessions[index];
                if worker.stopping.is_some() || group.closing.is_some() {
                    open.reject(RETRY);
                } else if worker.workspace.generation != ws.generation
                    || worker.exclusive.is_some()
                    || group.reference(sid) != Some(reference)
                    || group.spec.string("root") != Some(&root)
                    || group.spec.string("cwd") != Some(cwd)
                    || (review.is_some() && group.spec.string("projectCwd") != Some(project))
                {
                    open.reject(UNAVAILABLE);
                } else if open.fresh_pairing && !new && worker.origin == "phone" {
                    // A pairing is a new authority, not a reconnect. Close only
                    // the selected phone group, then recheck the log and grant.
                    self.close_conversation(peers, ws.generation, sid);
                    open.fresh_pairing = false;
                    // Resume this exact-log check before younger opens of the same ID.
                    let next = self
                        .deferred_phones
                        .iter()
                        .position(|p| p.requested.as_deref() == Some(sid))
                        .unwrap_or(self.deferred_phones.len());
                    self.deferred_phones.insert(
                        next,
                        Deferred {
                            open,
                            requested: Some(sid.to_owned()),
                            policy: prep.policy,
                            replacing: Some(reference.clone()),
                        },
                    );
                } else if group
                    .spec
                    .get("toolPolicy")
                    .is_some_and(|p| !within(p, &prep.policy))
                {
                    open.reject("conversation_in_use");
                } else if group.opening() {
                    // Share a single writer. Each waiter has its own authority and
                    // receives a separate relay only after a validated worker_ready.
                    if group.phones.len() >= 64 {
                        open.reject("workspace_unavailable");
                    } else {
                        group.phones.push(open);
                    }
                } else if worker.ready {
                    worker.offer_phone(index, open, state, peers, &mut self.relays, &self.command);
                } else {
                    open.reject(RETRY);
                }
                continue;
            }
            let Ok((index, reason)) = self.phone_worker(instance, &ws, &prep.policy, *trusted)
            else {
                open.reject("workspace_unavailable");
                continue;
            };
            let worker = &mut self.workers[index];
            let mut spec = object! {"workerId":worker.id.as_str(),"origin":"phone",
            "workspace":object!{"name":ws.name.as_str(),"path":ws.path.as_str(),"generation":ws.generation},
            "cwd":cwd,"root":root.as_str(),"projectCwd":project,"session":reference.clone(),
            "toolPolicy":prep.policy,"projectTrusted":*trusted};
            if let Some(base) = base {
                spec.set("baseRef", base);
            }
            if let Some(peer) = worker.connection.and_then(|id| peers.get(&id)) {
                peer.send(object! {"type":"worker_open","spec":spec.clone()});
            }
            worker.sessions.push(Session {
                id: sid.to_owned(),
                spec,
                dispatched: true,
                opening: true,
                pending: None,
                phone_clients: HashSet::from([open.auth.node.clone()]),
                phone_drain: None,
                phones: vec![open],
                _checkout: prep.checkout.map(|pin| pin.lease),
                waiters: vec![],
                claims: vec![],
                started: Instant::now(),
                active: false,
                idle_since: None,
                closing: None,
                process_required: false,
                handoff: Handoff::None,
            });
            self.audit_assignment(index, sid, reason, false);
        }
        // Collect completions first, including any continued checkout/receipt
        // checks. Scan FIFO once: a blocked ID must not stall unrelated IDs.
        for pending in std::mem::take(&mut self.deferred_phones) {
            self.start_phone(instance, state, pending);
        }
    }

    fn phone_worker(
        &mut self,
        instance: &Instance,
        ws: &Workspace,
        policy: &Value,
        trusted: bool,
    ) -> io::Result<(usize, &'static str)> {
        // TUI workers can share an existing log, never an unrelated phone open.
        if let Some(index) = self.workers.iter().position(|w| {
            w.origin == "phone"
                && w.live()
                && w.workspace.generation == ws.generation
                && w.sessions.len() < CAPACITY
                && w.sessions.iter().flat_map(Session::ids).count() < MAX_HOSTED
                && w.sessions.first().is_some_and(|s| {
                    s.spec.get("toolPolicy") == Some(policy)
                        && s.spec.get("projectTrusted") == Some(&Value::Bool(trusted))
                })
        }) {
            return Ok((index, "live"));
        }
        if self.workers.iter().filter(|w| w.origin == "phone").count() >= MAX_PHONE_WORKERS {
            return Err(io::Error::other("phone worker capacity reached"));
        }
        journal::prune_workers(&instance.dir.join("workers"), |id| {
            self.workers.iter().any(|w| w.id == id)
        });
        let worker = Worker::launch(
            &self.command,
            instance,
            ws.clone(),
            "phone",
            object! {},
            environment::phone_worker(),
            None,
        )?;
        self.workers.push(worker);
        Ok((self.workers.len() - 1, "first_worker"))
    }
}

impl Worker {
    pub(super) fn offer_phone(
        &mut self,
        index: usize,
        open: Conversation,
        state: &mut State,
        peers: &Peers,
        relays: &mut Relays,
        command: &[OsString],
    ) {
        if open.cancelled() {
            return;
        }
        let group = &mut self.sessions[index];
        let Some(ws) = state.phone_workspace(&open.auth) else {
            return open.reject("workspace_unregistered");
        };
        let resolved = open.preamble.get("resolvedTarget").unwrap();
        let sid = resolved.string("sessionId").unwrap().to_owned();
        let cwd = group.spec.string("cwd").unwrap();
        let Some(reference) = group.reference(&sid) else {
            return open.reject(UNAVAILABLE);
        };
        let proof = if state.checkout(cwd).is_some_and(state::review::recorded)
            && !state.review_reserved(&sid)
        {
            let default = self.dir.parent().unwrap().join("sessions");
            store::review_log(command, &default, &sid, "")
                .filter(|(loc, _)| loc.cwd == cwd && loc.reference == *reference)
        } else {
            None
        };
        if directory(&ws.path).as_deref() != Some(&ws.path)
            || directory(cwd).as_deref() != Some(cwd)
            || state
                .stored_phone_placement(
                    ws,
                    cwd,
                    reference,
                    None,
                    proof.as_ref().and_then(|(_, row)| row.get("member")),
                )
                .is_none_or(|placement| {
                    Some(placement.root) != group.spec.string("root")
                        || placement.tree.and_then(|t| t.string("id"))
                            != resolved.string("worktreeId")
                        || placement
                            .tree
                            .is_some_and(|t| t.get("checkoutArchive").is_some())
                })
        {
            return open.reject(UNAVAILABLE);
        }
        let Some(connection) = self.connection else {
            return open.reject(RETRY);
        };
        // A review proof can outlive the requesting stream.
        if open.cancelled() {
            return;
        }
        let auth = open.auth.clone();
        if relays
            .offer_phone(connection, &self.id, peers, &sid, open)
            .is_some()
        {
            group.phone_clients.insert(auth.node.clone());
            if group.id == sid {
                state.remember_phone_session(&auth, &sid);
            }
        }
    }
}
