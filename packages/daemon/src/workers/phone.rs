//! Phone opens share the same assignment and retention table as local opens.
//! Only the store lookup/creation runs off-loop. No preparation reserves a
//! worker or confers authority when it completes.
use super::*;
use crate::{environment, iroh_transport::Conversation, state};
use std::thread;

const UNAVAILABLE: &str = "session_unavailable";
const RETRY: &str = "duplicate_conversation_connection";
const MAX_PREPARATIONS: usize = 4;
const MAX_PHONE_WORKERS: usize = 16;

pub(super) struct Preparation {
    pub open: Option<Conversation>,
    task: thread::JoinHandle<Option<Value>>,
    cwd: String,
    requested: Option<String>,
    policy: Value,
}

fn regular(state: &State, ws: &Workspace, cwd: &str) -> bool {
    directory(&ws.path).as_deref() == Some(&ws.path)
        && directory(cwd).as_deref() == Some(cwd)
        && Path::new(cwd).starts_with(&ws.path)
        && state.checkout(cwd).is_none()
        && state
            .placement(cwd)
            .is_some_and(|owner| owner.generation == ws.generation)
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
            if !state::phone_session_id(id) || state.checkout_session(id) {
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
        let mut dir = PathBuf::from(&ws.path);
        if let Some(relative) = open.target.string("workingDirectory") {
            dir.push(relative);
        }
        let Some(cwd) = dir
            .to_str()
            .and_then(directory)
            .filter(|cwd| Path::new(cwd) == dir && regular(state, ws, cwd))
        else {
            return open.reject("invalid_conversation_target");
        };
        let command = self.command.clone();
        let agent = instance.dir.parent().unwrap().to_owned();
        let root = ws.path.clone();
        let requested = requested.map(str::to_owned);
        let id = requested.clone();
        let target = target.to_owned();
        let create_at = cwd.clone();
        let task = thread::spawn(move || {
            store::phone(&command, &agent, &root, &create_at, &target, id.as_deref())
        });
        self.preparing.push(Preparation {
            task,
            cwd,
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
            let Some(ws) = state.phone_workspace(&open.auth) else {
                open.reject("workspace_unregistered");
                continue;
            };
            let Some(row) = result else {
                open.reject(UNAVAILABLE);
                continue;
            };
            let (Some(reference), Some(cwd), Some(selection), Some(Value::Bool(trusted))) = (
                row.get("reference").filter(|r| valid_reference(r)),
                row.string("cwd"),
                row.string("selection"),
                row.get("projectTrusted"),
            ) else {
                open.reject(UNAVAILABLE);
                continue;
            };
            let sid = reference.string("sessionId").unwrap();
            let default = instance.dir.parent().unwrap().join("sessions");
            if reference.string("sessionDirectory").map(Path::new) != Some(&default)
                || open.target.string("sessionId").is_some_and(|id| id != sid)
                || row.string("cwdKey").and_then(directory).as_deref() != Some(cwd)
                || !regular(state, ws, cwd)
                || state.checkout_session(sid)
                || self.fenced(&ws.name)
            {
                open.reject(UNAVAILABLE);
                continue;
            }
            let relative = Path::new(cwd)
                .strip_prefix(&ws.path)
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/");
            if (!relative.is_empty() && !state::valid_source_root(&relative))
                || (open.target.string("target") == Some("new")
                    && (prep.cwd != cwd
                        || open.target.string("workingDirectory").unwrap_or_default() != relative))
            {
                open.reject("invalid_conversation_target");
                continue;
            }
            let mut resolved = object! {"sessionId":sid,"selection":selection,"workspaceName":ws.name.as_str(),"workspacePath":ws.path.as_str()};
            if !relative.is_empty() {
                resolved.set("workingDirectory", relative);
            }
            if selection != "created"
                && let Some(id) = prep.requested
            {
                resolved.set("requestedSessionId", id);
            }
            open.preamble.set("resolvedTarget", resolved);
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
                    || group.spec.string("root") != Some(&ws.path)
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
            let Ok((index, reason)) = self.phone_worker(instance, ws, &prep.policy, *trusted)
            else {
                open.reject("workspace_unavailable");
                continue;
            };
            let worker = &mut self.workers[index];
            let spec = object! {"workerId":worker.id.as_str(),"origin":"phone",
            "workspace":object!{"name":ws.name.as_str(),"path":ws.path.as_str(),"generation":ws.generation},
            "cwd":cwd,"root":ws.path.as_str(),"projectCwd":ws.path.as_str(),"session":reference.clone(),
            "toolPolicy":prep.policy,"projectTrusted":*trusted};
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
                _checkout: None,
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
        let sid = open
            .preamble
            .get("resolvedTarget")
            .unwrap()
            .string("sessionId")
            .unwrap()
            .to_owned();
        if !regular(state, ws, group.spec.string("cwd").unwrap()) || state.checkout_session(&sid) {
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
