//! Phone opens share the same assignment and retention table as local opens.
//! Store access, Git identity checks and trust probes run off-loop. No
//! preparation reserves a worker or confers authority when it completes.
use super::*;
use crate::{checkout, environment, iroh_transport::Conversation, state};
use std::thread;

const UNAVAILABLE: &str = "session_unavailable";
const INVALID: &str = "invalid_conversation_target";
const RETRY: &str = "duplicate_conversation_connection";
const MAX_PREPARATIONS: usize = 4;
const MAX_PHONE_WORKERS: usize = 16;

pub(super) struct Preparation {
    pub open: Option<Conversation>,
    task: thread::JoinHandle<Option<Value>>,
    cwd: String,
    requested: Option<String>,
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
    let cwd = cwd.to_owned();
    let target = target.to_owned();
    let id = requested.map(str::to_owned);
    thread::spawn(move || {
        let resources = if let Some((source, root)) = &checkout {
            if directory(&cwd)? != cwd || checkout::top_level(&cwd).ok()? != *root {
                return None;
            }
            checkout::adopted_branch(source, root).ok()?;
            root
        } else {
            &workspace
        };
        store::phone(
            &command,
            &agent,
            &workspace,
            resources,
            &cwd,
            &target,
            id.as_deref(),
        )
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
        if self.fenced(&ws.name) || self.preparing.len() >= MAX_PREPARATIONS {
            return open.reject("workspace_unavailable");
        }
        if let Some(id) = requested {
            if !state::phone_session_id(id) {
                return open.reject(UNAVAILABLE);
            }
            // Do not create a default-store namesake for an in-memory or private log.
            let default = instance.dir.parent().unwrap().join("sessions");
            for worker in &self.workers {
                if let Some(group) = worker.sessions.iter().find(|s| s.owns(id))
                    && (worker.workspace.generation != ws.generation
                        || worker.exclusive.is_some()
                        || group
                            .reference(id)
                            .and_then(|r| r.string("sessionDirectory"))
                            .map(Path::new)
                            != Some(&default))
                {
                    return open.reject(UNAVAILABLE);
                }
            }
        }
        let agent = instance.dir.parent().unwrap();
        let Some((cwd, checkout)) = destination(state, agent, ws, &open.target) else {
            return open.reject(INVALID);
        };
        // A stale binding is never a reason to create a namesake at home.
        let target = if (checkout.is_none() && open.target.get("worktreeId").is_some())
            || requested.is_some_and(|id| state.bound_elsewhere(id, None))
        {
            "session"
        } else {
            target
        };
        let task = read_log(
            &self.command,
            agent,
            ws,
            &cwd,
            target,
            requested,
            checkout.as_ref(),
        );
        let requested = requested.map(str::to_owned);
        self.preparing.push(Preparation {
            task,
            cwd,
            checkout,
            requested,
            policy: open.auth.policy(ws, global),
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
            let agent = instance.dir.parent().unwrap();
            if reference.string("sessionDirectory").map(Path::new) != Some(&agent.join("sessions"))
                || open.target.string("sessionId").is_some_and(|id| id != sid)
                || (selection == "resumed" && prep.requested.as_deref() != Some(sid))
                || row.string("cwd") != Some(cwd)
                || directory(&ws.path).as_deref() != Some(&ws.path)
                || self.fenced(&ws.name)
            {
                open.reject(UNAVAILABLE);
                continue;
            }
            let Some(placement) = state.phone_placement(&ws, cwd, sid, Some(*created)) else {
                open.reject(UNAVAILABLE);
                continue;
            };
            let Some(relative) = placement.working_directory(cwd) else {
                open.reject(UNAVAILABLE);
                continue;
            };
            let new = open.target.string("target") == Some("new");
            if (!relative.is_empty() && !state::valid_source_root(&relative))
                || (new
                    && (prep.cwd != cwd
                        || open.target.string("worktreeId")
                            != placement.tree.and_then(|t| t.string("id"))))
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
                if selection != "resumed" || state.prepare_checkout(cwd, &stored).is_err() {
                    open.reject(UNAVAILABLE);
                    continue;
                }
                let Some(pin) = state
                    .checkout(cwd)
                    .and_then(|tree| Pinned::acquire(agent, &ws, tree, Some(stored.reference)))
                else {
                    open.reject(UNAVAILABLE);
                    continue;
                };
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
                && let Some(id) = prep.requested
            {
                resolved.set("requestedSessionId", id);
            }
            open.preamble.set("resolvedTarget", resolved);
            let root = root.to_owned();
            let base = placement.tree.and_then(|t| t.get("baseRef")).cloned();
            let needs_binding = placement.tree.is_some_and(|tree| {
                !matches!(tree.get("defaultSessionIds"), Some(Value::Array(ids)) if ids.iter().any(|id| id.text() == Some(sid)))
            });
            if needs_binding && state.bind(&ws.name, &root, reference).is_err() {
                open.reject(UNAVAILABLE);
                continue;
            }
            if let Some(worker) = self
                .workers
                .iter_mut()
                .find(|w| w.sessions.iter().any(|s| s.owns(sid)))
            {
                let index = worker.sessions.iter().position(|s| s.owns(sid)).unwrap();
                let group = &worker.sessions[index];
                if !worker.live() || group.opening() || group.closing.is_some() {
                    open.reject(RETRY);
                } else if worker.workspace.generation != ws.generation
                    || worker.exclusive.is_some()
                    || group.reference(sid) != Some(reference)
                    || group.spec.string("root") != Some(&root)
                    || group.spec.string("cwd") != Some(cwd)
                {
                    open.reject(UNAVAILABLE);
                } else if group
                    .spec
                    .get("toolPolicy")
                    .is_some_and(|p| !within(p, &prep.policy))
                {
                    open.reject("conversation_in_use");
                } else {
                    worker.offer_phone(index, open, state, peers, &mut self.relays);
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
            "cwd":cwd,"root":root.as_str(),"projectCwd":root.as_str(),"session":reference.clone(),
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
                pending: None,
                phone_clients: HashSet::from([open.auth.node.clone()]),
                phone: Some(open),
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

    pub fn revoke_phone(&mut self, peers: &Peers, node: &str) {
        self.relays.revoke_phone(node, peers);
        let mut closing = Vec::new();
        for w in &self.workers {
            for s in &w.sessions {
                if s.phone_clients.contains(node) {
                    closing.push((w.workspace.generation, s.id.clone()));
                }
            }
        }
        for (generation, sid) in closing {
            self.close_conversation(peers, generation, &sid);
        }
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
        if directory(&ws.path).as_deref() != Some(&ws.path)
            || directory(cwd).as_deref() != Some(cwd)
            || state
                .phone_placement(ws, cwd, &sid, None)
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
