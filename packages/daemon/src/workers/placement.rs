//! Recheck a blocked open only after release, exit or refusal. Extension
//! fallback is different: keep the original preparation (including a fork's
//! exact reference), but put the opener's terminal IDs back in the process.
use super::*;

pub(super) struct Waiting {
    pub from: Id,
    pub request: Value,
    pub reference: Option<Value>,
    pub generation: i64,
}

#[derive(PartialEq)]
pub(super) enum Handoff {
    None,
    Requested,
    Opening,
}

pub(super) struct Retry {
    pub workspace: Workspace,
    pub config: Value,
    pub env: Environment,
    pub queued: Vec<Session>,
    pub reason: &'static str,
}

impl Worker {
    pub(super) fn isolated(&self) -> bool {
        self.config.get("noExtensions") != Some(&Value::Bool(true))
            && self
                .sessions
                .first()
                .is_some_and(|s| s.spec.get("terminalEnv").is_some())
    }
    pub(super) fn process_retry(&self, mut session: Session, resume: bool) -> Retry {
        let mut env = self.env.clone();
        let Value::Object(fields) = &mut session.spec else {
            unreachable!()
        };
        if let Some(Value::Object(terminal)) = fields.remove("terminalEnv") {
            for (key, value) in terminal {
                if let Value::String(value) = value {
                    env.insert(key, value);
                }
            }
        }
        if resume {
            fields.remove("sessionStart");
            session.handoff = Handoff::Opening;
            session.opening = true;
            session.closing = None;
            session.process_required = false;
            session.idle_since = None;
        }
        Retry {
            workspace: self.workspace.clone(),
            config: self.config.clone(),
            env,
            queued: vec![session],
            reason: "configuration",
        }
    }
}

impl Registry {
    // Prefer the oldest live host over a startup. Only a category, never
    // an environment key or value, is retained for diagnostics.
    pub(super) fn choose(
        &self,
        ws: &Workspace,
        config: &Value,
        env: &Environment,
        isolated: bool,
    ) -> (Option<usize>, &'static str) {
        let mut starting = None;
        let mut miss = (0, "first_worker");
        for (index, w) in self.workers.iter().enumerate() {
            let first = w.sessions.first();
            let reason = if w.workspace.name != ws.name {
                (1, "workspace")
            } else if w.workspace.generation != ws.generation {
                (2, "generation")
            } else if w.stopping.is_some() {
                (3, "retiring")
            } else if w.origin != "tui"
                || w.exclusive.is_some()
                || first.is_some_and(|s| {
                    s.spec
                        .get("session")
                        .is_some_and(|v| v.get("trustPreflight").is_some())
                })
            {
                (4, "private_worker")
            } else if w.config != *config || w.isolated() != isolated {
                (5, "configuration")
            } else if w.env != *env {
                (6, "environment")
            } else if w.sessions.len() >= CAPACITY
                || w.sessions.iter().flat_map(Session::ids).count() >= 256
            {
                (7, "capacity")
            } else if w.live() && w.connection.is_some() {
                return (Some(index), "live");
            } else if first.is_none_or(|s| !s.dispatched) {
                (8, "startup_failed")
            } else if first
                .is_some_and(|s| s.pending.as_ref().is_some_and(|o| !o.questions.is_empty()))
            {
                (8, "startup_prompt")
            } else if first.is_some_and(|s| s.started.elapsed() >= Duration::from_secs(5)) {
                (8, "startup_timeout")
            } else {
                starting.get_or_insert(index);
                continue;
            };
            if reason.0 > miss.0 {
                miss = reason;
            }
        }
        (starting, miss.1)
    }

    pub(super) fn audit_assignment(&self, index: usize, session: &str, reason: &str, waited: bool) {
        let w = &self.workers[index];
        let mut workers = 0i64;
        let mut conversations = 0i64;
        let mut idle = 0i64;
        for worker in self
            .workers
            .iter()
            .filter(|other| other.workspace.name == w.workspace.name)
        {
            workers += 1;
            for s in worker.sessions.iter().filter(|s| s.dispatched) {
                conversations += 1;
                if !s.opening()
                    && !s.busy()
                    && s.closing.is_none()
                    && worker.stopping.is_none()
                    && worker
                        .connection
                        .is_some_and(|id| s.ids().all(|sid| self.relays.count(id, Some(sid)) == 0))
                {
                    idle += 1;
                }
            }
        }
        let mut details = object! {"workerId":w.id.as_str(),"origin":w.origin,"sessionId":session,"workspaceGeneration":w.workspace.generation,"reason":reason,"waited":waited,
        "workspaceOccupancy":object!{"workers":workers,"conversations":conversations,"detachedIdle":idle}};
        let kind = if matches!(reason, "live" | "shared_startup") {
            details.set("conversations", w.sessions.len() as i64);
            "worker_open"
        } else {
            details.set("pid", i64::from(w.process.id()));
            "worker_spawned"
        };
        journal::activity(&w.dir, kind, Some(&w.workspace.name), Some(details), None);
    }

    pub(super) fn reassign(&mut self, instance: &Instance, state: &mut State, peers: &Peers) {
        for Retry {
            workspace,
            config,
            env,
            mut queued,
            reason,
        } in std::mem::take(&mut self.retries)
        {
            queued.retain(|s| {
                s.handoff == Handoff::Opening
                    || s.pending
                        .as_ref()
                        .is_some_and(|o| peers.contains_key(&o.from))
                    || s.waiters.iter().any(|o| peers.contains_key(&o.from))
                    || s.phones.iter().any(|open| !open.cancelled())
            });
            let Some(first) = queued.first() else {
                continue;
            };
            if !state
                .workspaces
                .iter()
                .any(|ws| ws.generation == workspace.generation)
            {
                for s in &mut queued {
                    s.fail(
                        peers,
                        "workspace_unregistered",
                        "The workspace was unregistered",
                    );
                }
                continue;
            }
            let isolated = config.get("noExtensions") != Some(&Value::Bool(true))
                && first.spec.get("terminalEnv").is_some();
            let existing = self.workers.iter().position(|w| {
                w.live()
                    && w.origin == "tui"
                    && w.exclusive.is_none()
                    && w.workspace.generation == workspace.generation
                    && w.sessions.len() + queued.len() <= CAPACITY
                    && w.sessions.iter().flat_map(Session::ids).count() + queued.len() <= 256
                    && w.config == config
                    && w.env == env
                    && w.isolated() == isolated
            });
            let index = if let Some(index) = existing {
                index
            } else {
                journal::prune_workers(&instance.dir.join("workers"), |id| {
                    self.workers.iter().any(|w| w.id == id)
                });
                let Ok(worker) =
                    Worker::launch(&self.command, instance, workspace, "tui", config, env, None)
                else {
                    for s in &mut queued {
                        s.fail(peers, "worker_failed", "Could not start another worker");
                    }
                    continue;
                };
                self.workers.push(worker);
                self.workers.len() - 1
            };
            let live = existing.is_some();
            for mut s in queued {
                let worker = &mut self.workers[index];
                s.spec.set("workerId", worker.id.as_str());
                s.started = Instant::now();
                s.dispatched = live || worker.sessions.is_empty();
                if let Some(open) = &mut s.pending {
                    open.spawned = worker.sessions.is_empty();
                }
                if live && let Some(peer) = worker.connection.and_then(|id| peers.get(&id)) {
                    peer.send(object! {"type":"worker_open","spec":s.spec.clone()});
                }
                let dispatch = s.dispatched;
                worker.sessions.push(s);
                if dispatch {
                    self.audit_assignment(
                        index,
                        &self.workers[index].sessions.last().unwrap().id,
                        if live { "shared_startup" } else { reason },
                        true,
                    );
                }
            }
        }
        for waiting in std::mem::take(&mut self.waiting) {
            let Some(peer) = peers.get(&waiting.from) else {
                continue;
            };
            let id = waiting.request.string("id").unwrap_or_default();
            let Some(workspace) = state
                .workspaces
                .iter()
                .find(|ws| ws.generation == waiting.generation)
            else {
                peer.send(error(
                    id,
                    "workspace_unregistered",
                    "The workspace was unregistered",
                ));
                continue;
            };
            let sid = waiting
                .request
                .get("target")
                .and_then(|t| t.string("sessionId"));
            if self.fenced(&workspace.name)
                || sid.is_some_and(|sid| {
                    self.workers.iter().any(|w| {
                        w.sessions
                            .iter()
                            .any(|s| s.owns(sid) && (w.stopping.is_some() || s.closing.is_some()))
                    })
                })
            {
                self.waiting.push(waiting);
                continue;
            }
            if let Some(expected) = &waiting.reference {
                let path = Path::new(expected.string("sessionDirectory").unwrap());
                let sid = expected.string("sessionId").unwrap();
                if store::reference(&self.command, path, sid).as_ref() != Some(expected) {
                    peer.send(error(
                        id,
                        "conversation_in_use",
                        "Session changed while waiting for release",
                    ));
                    continue;
                }
            }
            if let Err(e) = self.open(instance, state, peers, waiting.from, &waiting.request) {
                peer.send(e);
            }
        }
    }
}
