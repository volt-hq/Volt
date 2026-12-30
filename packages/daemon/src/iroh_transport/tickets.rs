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
use iroh::{EndpointAddr, Watcher};
use iroh_tickets::endpoint::EndpointTicket;
use std::{
    collections::{HashMap, HashSet},
    path::Path,
};

struct Pending {
    owner: Id,
    workspace: String,
    hash: String,
    managed: bool,
    expires: i64,
}

#[derive(Default)]
pub struct Tickets {
    pub address: Option<EndpointAddr>,
    pub network: super::Network,
    pub endpoint: std::sync::Weak<iroh::Endpoint>,
    pub connected: bool,
    pub failed: bool,
    activation: Option<tokio::sync::oneshot::Sender<()>>,
    requests: HashMap<String, Pending>,
}

impl Tickets {
    pub fn managed(&self) -> bool {
        self.network.managed()
    }

    pub fn publish(&mut self, binding: super::Binding, state: &mut State, dir: &Path) {
        let changed = state.iroh_port().is_some_and(|port| port != binding.port);
        if state.persist_iroh(binding.key, binding.port).is_err() {
            journal::log(dir, "warn", "Iroh endpoint state could not be saved");
            return;
        }
        if changed {
            journal::log(dir, "warn", "Iroh could not reuse the saved direct port");
        }
        self.endpoint = binding.endpoint;
        if self.network.loopback {
            if let Some(endpoint) = self.endpoint.upgrade()
                && binding.activate.send(()).is_ok()
            {
                self.address = Some(
                    EndpointAddr::new(endpoint.id())
                        .with_ip_addr((std::net::Ipv4Addr::LOCALHOST, binding.port).into()),
                );
            }
        } else {
            self.activation = Some(binding.activate);
            self.refresh_address();
        }
    }

    pub(super) fn refresh_address(&mut self) -> bool {
        let Some(endpoint) = self.endpoint.upgrade() else {
            return false;
        };
        let connected = self.network.mode != "disabled"
            && endpoint
                .home_relay_status()
                .get()
                .iter()
                .any(|s| s.is_connected());
        // Match Endpoint::online for unmanaged relays, without blocking the
        // control loop. Managed hosts must be able to pair before enrollment.
        if self.activation.is_some()
            && self.network.mode != "disabled"
            && !self.managed()
            && !connected
        {
            return false;
        }
        if let Some(activate) = self.activation.take()
            && activate.send(()).is_err()
        {
            self.endpoint = Default::default();
            return false;
        }
        self.address = Some(endpoint.addr());
        connected
    }

    pub fn start(
        &mut self,
        state: &mut State,
        owner: Id,
        peer: &Peer,
        request: &Value,
        claim: Option<&Value>,
    ) {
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
        let expires = match state.issue_ticket(request, &hash, claim) {
            Ok(expires) => expires,
            Err(code) => {
                if claim.is_some() && state.settings.get("relayCredentialClaim") == claim {
                    let _ = state.update_relay(|settings, _| {
                        settings.remove("relayCredentialClaim");
                    });
                }
                if code == "host_storage_full" {
                    return peer.send(error(id, "iroh_unavailable", super::STORAGE_FULL));
                }
                let message = match code {
                    "workspace_local_only" => "Register a shared workspace to pair a device",
                    "invalid_request" => "Invalid pairing access",
                    "storage_error" => "Could not save pairing ticket",
                    _ => "Workspace is not registered or unavailable",
                };
                return peer.send(error(id, code, message));
            }
        };
        let mut dial = address.clone();
        if address.relay_urls().next().is_none()
            && let Some(url) = self.network.urls.first()
        {
            dial = dial.with_relay_url(url.parse().expect("validated URL"));
        }
        let mut payload = object! {"alpn":"volt/1", "expiresAt":expires,
        "irohTicket":EndpointTicket::new(dial).to_string(), "nodeId":address.id.to_string(),
        "relayMode":self.network.mode, "secret":secret, "workspace":workspace};
        if self.network.mode == "production" {
            payload.set(
                "relayUrls",
                self.network
                    .urls
                    .iter()
                    .cloned()
                    .map(Value::from)
                    .collect::<Vec<_>>(),
            );
            if let Some(token) = &self.network.token {
                payload.set("relayAuthToken", token.as_str());
            } else if let Some(claim) = claim {
                payload.set("relayCredentialClaim",object!{"claimId":claim.string("claimId").unwrap(),"serviceUrl":claim.string("serviceUrl").unwrap()});
            }
        }
        let ticket = format!(
            "volt+iroh://v1/{}",
            proof::encode(payload.to_string().as_bytes())
        );
        let key = request_id.as_str();
        peer.send(object! {"type":"pair_started", "id":id, "requestId":key});
        let mut progress =
            object! {"type":"pairing_progress", "requestId":key, "phase":"ticket", "ticket":ticket};
        if self.managed() && claim.is_none() {
            progress.set(
                "relayAccessUnavailable",
                "Managed relay access unavailable. Pairing for direct connections only.",
            );
        }
        peer.send(progress);
        peer.send(object! {"type":"pairing_progress", "requestId":key, "phase":"waiting"});
        self.requests.insert(
            request_id,
            Pending {
                owner,
                workspace: workspace.into(),
                hash,
                managed: claim.is_some(),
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

    pub fn reset_managed(&mut self, peers: &HashMap<Id, Peer>) {
        self.fail(peers, |p| p.managed, "Managed relay access reset");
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
