//! Close only the checkout's conversations. The control loop must keep
//! processing worker releases while a force request waits for their leases.
use crate::{
    Host,
    control::{Id, error},
    journal,
    sessions::Request,
    wire::{Value, object},
};
use std::time::{Duration, Instant};

pub enum Caller {
    Local(Id, String),
    Phone(Request),
}

pub struct Removal {
    caller: Caller,
    record: Value,
    generation: i64,
    started: Instant,
    runtimes: usize,
    streams: usize,
}

impl Caller {
    pub(crate) fn reply(
        self,
        host: &Host,
        workspace: &str,
        tree: &str,
        force: bool,
        result: Result<(usize, usize), &'static str>,
    ) {
        match self {
            Self::Local(from, id) => {
                journal::record(
                    &host.instance.dir,
                    "worktree_removed",
                    Some(workspace),
                    result.is_ok(),
                );
                if let Some(peer) = host.peers.get(&from) {
                    peer.send(match result {
                        Ok(_) => object! {"type":"ok","id":id},
                        Err(code) => error(&id, code, "Could not remove checkout"),
                    });
                }
            }
            Self::Phone(request) => {
                let mut details = object! {"worktreeId":tree,"force":force};
                if let Ok((runtimes, _)) = result {
                    details.set("stoppedRuntimeCount", runtimes as i64);
                }
                request.audit_management(host, "worktree_removed", details, result.err());
                let id = request.query_id.as_str();
                let response = match result {
                    Ok((runtimes, streams)) => {
                        object! {"type":"accepted","intentId":id,"ordinals":vec![],
                        "result":object! {"worktreeId":tree,"removed":true,"stoppedRuntimeCount":runtimes as i64,"closedStreamCount":streams as i64}}
                    }
                    Err(code) => {
                        object! {"type":"rejected","intentId":id,"reason":object! {"code":"failed","message":code}}
                    }
                };
                request.send(host, Some(response));
            }
        }
    }
}

impl Host {
    pub fn remove_tree(&mut self, caller: Caller, workspace: &str, tree: &str, force: bool) {
        let Some(ws) = self.state.workspaces.iter().find(|ws| ws.name == workspace) else {
            return caller.reply(self, workspace, tree, force, Err("not_found"));
        };
        let Some(record) = self.state.tree_record(workspace, tree) else {
            return caller.reply(self, workspace, tree, force, Err("worktree_not_found"));
        };
        if matches!(caller, Caller::Phone(_)) && !self.state.phone_tree(ws, record) {
            return caller.reply(self, workspace, tree, force, Err("worktree_not_found"));
        }
        if self.workers.checkouts.full()
            || self.removals.len() >= 16
            || self.removals.iter().any(|r| r.record == *record)
        {
            return caller.reply(self, workspace, tree, force, Err("worktree_busy"));
        }
        if force {
            let (groups, streams) = self
                .workers
                .checkout_groups(ws.generation, record.string("path").unwrap());
            if !groups.is_empty() {
                for id in &groups {
                    self.workers
                        .close_conversation(&self.peers, ws.generation, id);
                }
                self.removals.push(Removal {
                    caller,
                    record: record.clone(),
                    generation: ws.generation,
                    started: Instant::now(),
                    runtimes: groups.len(),
                    streams,
                });
                return;
            }
        }
        self.queue_removal(caller, ws.clone(), record.clone(), force, 0, 0);
    }

    pub fn finish_removals(&mut self) {
        for removal in std::mem::take(&mut self.removals) {
            let record = &removal.record;
            let workspace = record.string("workspaceName").unwrap();
            let tree = record.string("id").unwrap();
            let current = match &removal.caller {
                Caller::Local(from, _) => self.peers.contains_key(from),
                Caller::Phone(request) => request
                    .current(self)
                    .is_some_and(|(ws, _)| self.state.phone_tree(ws, record)),
            };
            let result = if !current
                || self.stopping.is_some()
                || !self
                    .state
                    .workspaces
                    .iter()
                    .any(|ws| ws.name == workspace && ws.generation == removal.generation)
            {
                Err("workspace_unregistered")
            } else if self.state.tree_record(workspace, tree) != Some(record)
                || removal.started.elapsed() >= Duration::from_secs(15)
            {
                Err("worktree_busy")
            } else if self
                .workers
                .checkout_busy(record.string("path").unwrap(), &[])
            {
                self.removals.push(removal);
                continue;
            } else {
                // Recheck reservations, unrelated ID-only bindings and on-disk
                // identity under the exclusive lease, not just the snapshot.
                let ws = self
                    .state
                    .workspaces
                    .iter()
                    .find(|w| w.generation == removal.generation)
                    .unwrap()
                    .clone();
                self.queue_removal(
                    removal.caller,
                    ws,
                    removal.record,
                    true,
                    removal.runtimes,
                    removal.streams,
                );
                continue;
            };
            removal.caller.reply(self, workspace, tree, true, result);
        }
    }
}
