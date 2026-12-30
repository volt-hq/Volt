//! A committed grant change fences relays immediately. Only the old groups'
//! release (or their worker's exit) may unblock cleanup and the control reply.
use super::*;
use crate::Host;
use std::sync::{Arc, Weak};

pub(super) struct GroupDrain {
    lifetime: Arc<()>,
    // A forced close drops the open's waiters. Still accept the worker's
    // open failure: an aborted open has no writer to report worker_released.
    pub(super) opening: bool,
}

pub(super) struct AccessChange {
    from: Id,
    reply: Value,
    groups: Vec<Weak<()>>,
    revoke: Option<Revocation>,
}

struct Revocation {
    request: Value,
    targets: Vec<Value>,
    endpoints: Vec<Value>,
    active: i64,
    pending: i64,
    connections: i64,
    streams: Vec<(String, String)>,
}

impl Registry {
    fn close_phone_groups(&mut self, peers: &Peers, node: &str) -> Vec<Weak<()>> {
        let mut groups = Vec::new();
        let mut closing = Vec::new();
        for worker in &mut self.workers {
            for group in &mut worker.sessions {
                if !group.phone_clients.contains(node) {
                    continue;
                }
                // Only this assignment holds the strong reference. Concurrent
                // revocations share it; a reopen of the same ID never does.
                let opening = group.opening();
                let drain = group.phone_drain.get_or_insert_with(|| GroupDrain {
                    lifetime: Arc::new(()),
                    opening,
                });
                groups.push(Arc::downgrade(&drain.lifetime));
                closing.push((worker.workspace.generation, group.id.clone()));
            }
        }
        for (generation, sid) in closing {
            self.close_conversation(peers, generation, &sid);
        }
        groups
    }
}

impl Host {
    pub fn drain_access(&mut self, from: Id, request: Value, reply: Value, targets: Vec<Value>) {
        let node = request.string("clientNodeId").unwrap();
        let streams = self.phones.revoke_streams(node);
        let connections = self.phones.disconnect(node);
        let (active, pending) = self.workers.relays.revoke_phone(node, &self.peers);
        let groups = self.workers.close_phone_groups(&self.peers, node);
        let revoke = if request.string("type") == Some("client_revoke") {
            self.phones.push.revoke(node);
            Some(Revocation {
                endpoints: self.stage_endpoint_revocation(node),
                request,
                targets,
                active,
                pending,
                connections,
                streams,
            })
        } else {
            None
        };
        self.workers.access_changes.push(AccessChange {
            from,
            reply,
            groups,
            revoke,
        });
    }

    pub fn finish_access_changes(&mut self) {
        let ready: Vec<_> = self
            .workers
            .access_changes
            .extract_if(.., |change| {
                change.groups.iter().all(|group| group.strong_count() == 0)
            })
            .collect();
        for change in ready {
            if let Some(revoke) = change.revoke {
                let details = object! {
                    "clientNodeId":revoke.request.string("clientNodeId").unwrap(),
                    "activeRelayCount":revoke.active,"pendingRelayCount":revoke.pending,
                    "closedConnectionCount":revoke.connections,"stoppedRuntimeCount":change.groups.len() as i64,
                    "closeReason":"revoked","source":"control_channel"
                };
                if revoke.streams.is_empty() {
                    let closed = revoke.active > 0
                        || revoke.pending > 0
                        || revoke.connections > 0
                        || !change.groups.is_empty();
                    journal::activity(
                        &self.instance.dir,
                        "active_connection_revoked",
                        None,
                        Some(details),
                        (!closed).then_some("no active connection found"),
                    );
                } else {
                    for (workspace, id) in revoke.streams {
                        let mut stream = details.clone();
                        stream.set("streamId", id);
                        journal::activity(
                            &self.instance.dir,
                            "active_connection_revoked",
                            Some(&workspace),
                            Some(stream),
                            None,
                        );
                    }
                }
                // Cleanup still belongs to the daemon if the caller disconnected.
                self.dispatch_push(
                    change.from,
                    revoke.request,
                    revoke.targets,
                    crate::push::Purpose::Revoke(revoke.endpoints),
                );
                continue;
            }
            if let Some(peer) = self.peers.get(&change.from) {
                peer.send(change.reply);
            }
        }
    }
}
