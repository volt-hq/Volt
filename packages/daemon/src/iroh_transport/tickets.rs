//! Only the authenticated control connection that requested a ticket receives
//! its secret and progress. V1 holds the grant and hash, never the ticket URL.
use crate::{
    NO_TRANSPORT,
    control::{Id, Peer, error},
    devices::pairing::secret_hash,
    instance, journal, proof,
    state::State,
    wire::{Value, object},
};
use iroh::EndpointAddr;
use iroh_tickets::endpoint::EndpointTicket;
use std::{
    collections::{HashMap, HashSet},
    path::Path,
};

struct Pending {
    owner: Id,
    workspace: String,
    hash: String,
    expires: i64,
}

#[derive(Default)]
pub struct Tickets {
    pub address: Option<EndpointAddr>,
    requests: HashMap<String, Pending>,
}

impl Tickets {
    pub fn start(&mut self, state: &mut State, owner: Id, peer: &Peer, request: &Value) {
        let id = request.string("id").unwrap();
        let Some(address) = &self.address else {
            return peer.send(error(id, "iroh_unavailable", NO_TRANSPORT));
        };
        let Some(workspace) = request.string("workspaceName") else {
            return peer.send(error(id, "invalid_request", "Missing workspace name"));
        };
        let (Ok(request_id), Ok(secret)) = (proof::uuid(), proof::pairing_secret()) else {
            return peer.send(error(id, "pair_failed", "Could not create pairing secret"));
        };
        let hash = secret_hash(&secret);
        let expires = match state.issue_pairing(request, &hash) {
            Ok(expires) => expires,
            Err(code) => {
                let message = match code {
                    "workspace_local_only" => "Register a shared workspace to pair a device",
                    "invalid_request" => "Invalid pairing access",
                    "storage_error" => "Could not save pairing ticket",
                    _ => "Workspace is not registered or unavailable",
                };
                return peer.send(error(id, code, message));
            }
        };
        let payload = object! {"alpn":"volt/1", "expiresAt":expires,
        "irohTicket":EndpointTicket::new(address.clone()).to_string(), "nodeId":address.id.to_string(),
        "relayMode":"disabled", "secret":secret, "workspace":workspace};
        let ticket = format!(
            "volt+iroh://v1/{}",
            proof::encode(payload.to_string().as_bytes())
        );
        let key = request_id.as_str();
        peer.send(object! {"type":"pair_started", "id":id, "requestId":key});
        peer.send(
            object! {"type":"pairing_progress", "requestId":key, "phase":"ticket", "ticket":ticket},
        );
        peer.send(object! {"type":"pairing_progress", "requestId":key, "phase":"waiting"});
        self.requests.insert(
            request_id,
            Pending {
                owner,
                workspace: workspace.into(),
                hash,
                expires,
            },
        );
    }

    pub fn cancel(&mut self, state: &mut State, owner: Id, request: &Value) -> Value {
        let id = request.string("id").unwrap();
        let Some(key) = request.string("requestId") else {
            return error(id, "invalid_request", "Missing pairing request id");
        };
        let Some(pending) = self.requests.get(key).filter(|p| p.owner == owner) else {
            return error(id, "not_found", "pairing request not found");
        };
        if state
            .cancel_pairings(&[pending.hash.as_str()].into())
            .is_err()
        {
            return error(id, "cancel_failed", "Could not save pairing cancellation");
        }
        self.requests.remove(key);
        object! {"type":"ok", "id":id}
    }

    pub fn close(&mut self, state: &mut State, owner: Option<Id>, dir: &Path) {
        let hashes: HashSet<_> = self
            .requests
            .values()
            .filter(|p| owner.is_none_or(|id| p.owner == id))
            .map(|p| p.hash.as_str())
            .collect();
        if hashes.is_empty() {
            return;
        }
        if state.cancel_pairings(&hashes).is_err() {
            journal::log(
                dir,
                "warn",
                "Failed to save pairing cancellation after control disconnect",
            );
        }
        self.requests
            .retain(|_, p| owner.is_some_and(|id| p.owner != id));
    }

    pub fn completed(&mut self, peers: &HashMap<Id, Peer>, hash: &str, node: &str) {
        self.requests.retain(|key, pending| {
            if pending.hash != hash {
                return true;
            }
            if let Some(peer) = peers.get(&pending.owner) {
                peer.send(object! {"type":"pairing_progress", "requestId":key.as_str(), "phase":"completed", "clientNodeId":node});
            }
            false
        });
    }

    pub fn unregister(&mut self, peers: &HashMap<Id, Peer>, workspace: &str) {
        self.fail(
            peers,
            |p| p.workspace == workspace,
            "workspace unregistered",
        );
    }

    pub fn tick(&mut self, state: &mut State, peers: &HashMap<Id, Peer>, dir: &Path) {
        if self.requests.is_empty() {
            return;
        }
        let now = instance::now();
        if self.requests.values().any(|p| now > p.expires) {
            if state.expire_pairings(now).is_err() {
                journal::log(dir, "warn", "Failed to save expired pairing tickets");
            }
            self.fail(peers, |p| now > p.expires, "pairing ticket expired");
        }
    }

    fn fail(
        &mut self,
        peers: &HashMap<Id, Peer>,
        matches: impl Fn(&Pending) -> bool,
        reason: &str,
    ) {
        self.requests.retain(|key, pending| {
            if !matches(pending) {
                return true;
            }
            if let Some(peer) = peers.get(&pending.owner) {
                peer.send(object! {"type":"pairing_progress", "requestId":key.as_str(), "phase":"failed", "error":reason});
            }
            false
        });
    }
}
