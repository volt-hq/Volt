//! Serialize broker calls without blocking local control or worker heartbeats.
//! Apply a reply only to the exact persisted authority that started the call.
use super::{Admission, network::setting};
use crate::{
    Host,
    control::{Id, error},
    instance::now,
    journal, proof,
    sessions::Request,
    store,
    wire::{Value, object},
};
use std::{
    thread,
    time::{Duration, Instant},
};

#[cfg(test)]
mod tests;

const CLAIM: &str = "relayCredentialClaim";
const CREDENTIAL: &str = "relayCredential";
const REVOKE: &str = "relayCredentialRevocation";
const ENDPOINTS: &str = "relayCredentialAppEndpoints";
const REVOKED_MESSAGE: &str = "The credential service revoked this computer's relay access. Run `volt remote credential revoke`, then pair a phone again.";

#[derive(Default)]
pub struct Broker {
    job: Option<Job>,
    draining: Vec<HeldEndpoint>,
    removals: Vec<ClientRemoval>,
    pub refresh_at: i64,
    pub(super) reconnect: bool,
    checks: Vec<(Instant, Id, String)>,
    poll_at: i64,
    cleanup_at: i64,
    attempt: i64,
    exchange_failures: i64,
    refresh_failures: i64,
    last_refresh: i64,
    verdict: Option<&'static str>,
    waiting: Vec<(Instant, Admission)>,
    direct_through: Option<Instant>,
    retry_after: i64,
}

// Keep a committed record out of the periodic sweep until the worker and
// push drains finish. An existing removal can settle during that interval.
struct HeldEndpoint {
    record: Value,
    attempted: bool,
}

struct ClientRemoval {
    from: Id,
    id: String,
    remaining: Vec<Value>,
}

enum Action {
    Pair(Id, Value, i64),
    Enroll(Request),
    Exchange(Instant),
    Refresh,
    Reset,
    Remove(Value),
}
struct Job {
    action: Action,
    input: Value,
    task: thread::JoinHandle<Option<Value>>,
    replies: Vec<(Id, String)>,
}

fn number(value: &Value, field: &str) -> Option<i64> {
    match value.get(field) {
        Some(Value::Number(n)) => Some(*n),
        _ => None,
    }
}

fn records(settings: &Value, operation: &str) -> Value {
    let mut input = object! {"operation":operation};
    for (field, name) in [
        (CREDENTIAL, "credential"),
        (CLAIM, "claim"),
        (REVOKE, "revocation"),
    ] {
        if let Some(value) = settings.get(field) {
            input.set(name, value.clone());
        }
    }
    input
}

fn endpoints(settings: &Value) -> &[Value] {
    match settings.get(ENDPOINTS) {
        Some(Value::Array(list)) => list,
        _ => &[],
    }
}

pub(super) fn exchanged(settings: &Value, claim: &str) -> bool {
    endpoints(settings)
        .iter()
        .any(|endpoint| endpoint.string("claimId") == Some(claim))
}

impl Host {
    pub fn transport_status(&self, status: &mut Value) {
        let tickets = &self.phones.tickets;
        let network = &tickets.network;
        if !tickets.failed && (network.mode.is_empty() || self.workers.command.is_empty()) {
            return;
        }
        let mut health = if self.state.storage_full {
            object! {"state":if tickets.address.is_some(){"degraded"} else {"unavailable"},"reasonCode":"host_storage_full","message":super::STORAGE_FULL}
        } else if tickets.failed {
            object! {"state":"unavailable","reasonCode":"endpoint_start_failed","message":"Phone transport failed to start. Check `volt daemon logs`."}
        } else {
            object! {"state":if tickets.address.is_some(){"ready"} else {"starting"}}
        };
        if network.mode == "production" {
            health.set(
                "relayConnection",
                if tickets.address.is_none()
                    || (network.managed() && network.access(&self.state).is_none())
                {
                    "unknown"
                } else if tickets.connected {
                    "connected"
                } else {
                    "disconnected"
                },
            );
        }
        status.set("remoteTransport", health);
        if network.mode.is_empty() {
            return;
        }
        let mut environment = object! {"inUse":network.in_use.as_str()};
        let settings = &self.state.settings;
        if let Some(selected) = setting(&self.instance.dir) {
            if selected != network.in_use && !network.pinned && network.mode == "production" {
                let enrolled = [CLAIM, CREDENTIAL, REVOKE]
                    .iter()
                    .any(|name| settings.get(name).is_some());
                environment.set("move", if enrolled { "reset" } else { "restart" });
            }
            environment.set("setting", selected);
        }
        status.set("relayEnvironment", environment);
        if !network.managed() {
            return;
        }
        let mut credential = object! {};
        let broker = &self.phones.broker;
        let expiry = settings
            .get(CREDENTIAL)
            .and_then(|c| number(c, "accessTokenExpiresAt"));
        let state = if settings.get(REVOKE).is_some() {
            "revocation_pending"
        } else if let Some(verdict) = broker.verdict {
            verdict
        } else if expiry.is_some_and(|t| t <= now()) {
            "expired"
        } else if settings
            .get(CLAIM)
            .is_some_and(|c| number(c, "expiresAt").is_none_or(|end| end > now()))
        {
            "pairing"
        } else if expiry.is_some() {
            "active"
        } else {
            "unpaired"
        };
        credential.set("state", state);
        if let Some(expiry) = expiry {
            credential.set("expiresAt", expiry);
            if broker.refresh_at > 0
                && broker.refresh_at < i64::MAX
                && !matches!(
                    broker.job.as_ref().map(|j| &j.action),
                    Some(Action::Refresh)
                )
            {
                credential.set("nextRefreshAt", broker.refresh_at);
            }
        }
        status.set("relayCredential", credential);
    }

    pub fn push_delivery(&self) -> &'static str {
        if self.phones.broker.verdict == Some("subscription_inactive") {
            "subscription_inactive"
        } else if self.phones.tickets.network.access(&self.state).is_some() {
            "active"
        } else {
            "unavailable"
        }
    }

    fn begin_broker(&mut self, action: Action, reply: Option<(Id, String)>) {
        let op = match action {
            Action::Pair(..) | Action::Enroll(_) => "create",
            Action::Exchange(_) => "exchange",
            Action::Reset => "revoke",
            Action::Refresh => "refresh",
            Action::Remove(_) => "remove",
        };
        let broker = &mut self.phones.broker;
        debug_assert!(broker.job.is_none());
        let mut input = records(&self.state.settings, op);
        match &action {
            Action::Remove(endpoint) => input.set("endpoint", endpoint.clone()),
            Action::Exchange(_) => {
                input.set("attempt", broker.attempt + 1);
                input.set("failureCount", broker.exchange_failures + 1);
            }
            Action::Refresh => {
                broker.last_refresh = now();
                input.set("failureCount", broker.refresh_failures + 1);
            }
            _ => (),
        }
        let command = self.workers.command.clone();
        let agent = self.instance.dir.parent().unwrap().to_owned();
        let arg = input.clone();
        let task = thread::spawn(move || store::broker(&command, &agent, arg));
        broker.job = Some(Job {
            action,
            input,
            task,
            replies: reply.into_iter().collect(),
        });
    }

    fn create_claim(&mut self, client: Option<&str>) -> Result<(), &'static str> {
        let tickets = &self.phones.tickets;
        if !tickets.managed()
            || self.state.settings.get(REVOKE).is_some()
            || self.phones.broker.verdict == Some("revoked")
        {
            return Err("unavailable");
        }
        if self.phones.broker.job.is_some() || self.state.settings.get(CLAIM).is_some() {
            return Err("busy");
        }
        let node = tickets
            .address
            .as_ref()
            .ok_or("unavailable")?
            .id
            .to_string();
        let mut candidate = object! {"schemaVersion":1,"hostNodeId":node,"serviceUrl":tickets.network.service.as_deref().unwrap(),
        "relayUrls":tickets.network.urls.iter().cloned().map(Value::from).collect::<Vec<_>>(),
        "claimSecret":format!("vpc_{}",proof::token().map_err(|_|"failed")?)};
        if let Some(client) = client {
            candidate.set("clientNodeId", client);
        }
        if self.state.settings.get(CREDENTIAL).is_none() {
            candidate.set(
                "bootstrapRefreshToken",
                format!("vrr_{}", proof::token().map_err(|_| "failed")?),
            );
        }
        self.state.update_relay(|s, _| {
            s.insert(CLAIM.into(), candidate);
        })
    }

    pub fn pair(&mut self, from: Id, request: Value) {
        if self.phones.tickets.managed()
            && let Ok(generation) = self.state.validate_pairing(&request)
            && self.create_claim(None).is_ok()
        {
            return self.begin_broker(Action::Pair(from, request, generation), None);
        }
        self.phones
            .tickets
            .start(&mut self.state, from, &self.peers[&from], &request, None);
    }

    pub fn enroll(&mut self, request: Request) {
        if self.phones.tickets.managed()
            && let Some(claim) = self.state.settings.get(CLAIM)
            && claim.string("clientNodeId") == Some(&request.auth.node)
            && claim.string("claimId").is_some()
            && number(claim, "expiresAt").is_some_and(|t| t > now())
        {
            return self.enrollment_reply(request, Ok(claim));
        }
        match self.create_claim(Some(&request.auth.node)) {
            Ok(()) => self.begin_broker(Action::Enroll(request), None),
            Err(code) => self.enrollment_reply(request, Err(code)),
        }
    }

    fn enrollment_reply(&self, request: Request, claim: Result<&Value, &str>) {
        if request.current(self).is_none() {
            return request.send(self, None);
        }
        let id = request.query_id.as_str();
        let frame = match claim {
            Ok(claim) => {
                object! {"type":"accepted","intentId":id,"ordinals":vec![],"result":object!{"claimId":claim.string("claimId").unwrap(),"serviceUrl":claim.string("serviceUrl").unwrap(),"expiresAt":number(claim,"expiresAt").unwrap()}}
            }
            Err(code) => {
                object! {"type":"rejected","intentId":id,"reason":object!{"code":code,"message":if code=="busy" {"Relay setup is already in progress."} else {"Managed relay access is unavailable."}}}
            }
        };
        request.send(self, Some(frame));
    }

    pub fn relay_control(&mut self, from: Id, request: &Value) {
        let id = request.string("id").unwrap();
        let peer = &self.peers[&from];
        let tickets = &self.phones.tickets;
        if self.workers.command.is_empty() || tickets.network.mode.is_empty() {
            return peer.send(error(id, "iroh_unavailable", crate::NO_TRANSPORT));
        }
        let broker = &mut self.phones.broker;
        let reset = request.string("type") == Some("relay_credential_revoke");
        let settings = &self.state.settings;
        if reset {
            if ![REVOKE, CREDENTIAL, CLAIM]
                .iter()
                .any(|key| settings.get(key).is_some())
            {
                return peer.send(error(
                    id,
                    "relay_credential_revoke_failed",
                    "no managed Iroh relay credential is configured",
                ));
            }
            // A stored credential can be reset even if the live endpoint failed
            // or the relay is dormant. Never contact the service in loopback mode.
            if tickets.network.loopback {
                return peer.send(error(
                    id,
                    "relay_credential_revoke_failed",
                    "Relay reset is unavailable offline.",
                ));
            }
        } else {
            let unavailable =
                |message: &str| peer.send(error(id, "relay_credential_check_unavailable", message));
            if settings.get(REVOKE).is_some() {
                return unavailable(
                    "A relay credential reset is pending. Retry the reset instead.",
                );
            }
            if tickets.network.mode != "production" {
                return unavailable(&format!(
                    "Managed relay access is not in use in {} relay mode. Restart the daemon in production relay mode to use it.",
                    tickets.network.mode
                ));
            }
            if !tickets.managed() || settings.get(CREDENTIAL).is_none() {
                return unavailable(
                    "No managed relay credential is configured. Enable relay access from a phone with Volt Pro.",
                );
            }
            if tickets.address.is_none() {
                return unavailable("Phone transport is not running. Run `volt daemon status`.");
            }
            if broker.verdict == Some("revoked") {
                return unavailable(REVOKED_MESSAGE);
            }
            if broker.verdict.is_none() && tickets.network.access(&self.state).is_some() {
                return unavailable(
                    if settings.get(CLAIM).is_some_and(|claim| {
                        number(claim, "expiresAt").is_none_or(|end| end > now())
                    }) {
                        "A phone pairing or relay setup is in progress. Finish it before checking relay access."
                    } else {
                        "Relay access is active; there is nothing to check."
                    },
                );
            }
        }
        if let Some(job) = &mut broker.job {
            if !reset && matches!(job.action, Action::Refresh) && job.replies.len() < 64 {
                job.replies.push((from, id.into()));
                return;
            }
            return peer.send(error(
                id,
                if reset {
                    "relay_credential_revoke_failed"
                } else {
                    "relay_credential_check_unavailable"
                },
                "Relay operation already in progress. Retry shortly.",
            ));
        }
        if reset {
            if self
                .state
                .update_relay(|fields, tickets| {
                    if let Some(credential) = fields.remove(CREDENTIAL) {
                        fields.entry(REVOKE.into()).or_insert(credential);
                    }
                    fields.remove(CLAIM);
                    if !fields.contains_key(REVOKE) {
                        fields.remove(ENDPOINTS);
                    }
                    fields.remove("relayAuthToken");
                    tickets.cancel_managed();
                })
                .is_err()
            {
                return peer.send(error(
                    id,
                    "relay_credential_revoke_failed",
                    "Could not stage relay reset.",
                ));
            }
            broker.verdict = None;
            broker.refresh_failures = 0;
            broker.refresh_at = 0;
            self.phones.tickets.reset_managed(&self.peers);
            if self.state.settings.get(REVOKE).is_none() {
                return peer.send(object! {"type":"ok","id":id});
            }
            self.begin_broker(Action::Reset, Some((from, id.into())));
        } else {
            if now() - broker.last_refresh < 5_000 {
                return peer.send(object! {"type":"ok","id":id});
            }
            self.begin_broker(Action::Refresh, Some((from, id.into())));
        }
    }

    fn install_relay(&mut self, output: &Value) -> Result<(), &'static str> {
        let credential = output.get("credential").ok_or("missing_credential")?;
        if number(credential, "accessTokenExpiresAt").is_none_or(|end| end <= now()) {
            return Err("expired_credential");
        }
        let mut list = endpoints(&self.state.settings).to_vec();
        if let Some(endpoint) = output.get("endpoint") {
            let claim = self.state.settings.get(CLAIM).ok_or("missing_claim")?;
            if claim.string("claimId").is_none()
                || claim.string("claimId") != endpoint.string("claimId")
            {
                return Err("wrong_claim");
            }
            if list.iter().any(|e| {
                e.string("claimId") == endpoint.string("claimId")
                    || (e.string("endpointId") == endpoint.string("endpointId")
                        && e.string("nodeId") != endpoint.string("nodeId"))
            }) {
                return Err("duplicate_endpoint");
            }
            list.retain(|e| e.string("endpointId") != endpoint.string("endpointId"));
            let mut new = endpoint.clone();
            if let Some(node) = claim.string("clientNodeId") {
                if new.string("nodeId") != Some(node)
                    || !self
                        .state
                        .devices
                        .clients()
                        .iter()
                        .any(|c| c.string("nodeId") == Some(node))
                {
                    new.set("revocationPending", true);
                } else {
                    for old in list.iter_mut().filter(|e| e.string("nodeId") == Some(node)) {
                        old.set("revocationPending", true);
                    }
                }
            }
            list.push(new);
        }
        self.state.update_relay(|s, _| {
            s.insert(CREDENTIAL.into(), credential.clone());
            s.remove("relayAuthToken");
            if output.get("endpoint").is_some() {
                // Keep the exchanged claim durable until a registration with
                // this credential is confirmed, including across a restart.
                s.insert(ENDPOINTS.into(), Value::Array(list));
            }
        })?;
        self.phones.tickets.connected = false;
        self.phones.broker.reconnect = true;
        self.phones.broker.verdict = None;
        self.phones.broker.refresh_failures = 0;
        self.phones.broker.refresh_at = number(output, "refreshAt").unwrap_or(0).max(now() + 1000);
        Ok(())
    }

    fn settle_broker(&mut self, action: Action, output: &Value) -> bool {
        let t = now();
        let retry = number(output, "retry")
            .unwrap_or(30_000)
            .clamp(1000, 86_400_000);
        if matches!(
            action,
            Action::Pair(..) | Action::Enroll(_) | Action::Refresh
        ) && output.string("status") == Some("denied")
        {
            let broker = &mut self.phones.broker;
            broker.verdict = Some("revoked");
            broker.refresh_at = i64::MAX;
            broker.refresh_failures = 0;
        }
        match action {
            Action::Pair(..) | Action::Enroll(_) => {
                let valid = match &action {
                    Action::Pair(from, request, generation) => {
                        self.peers.contains_key(from)
                            && self.state.validate_pairing(request) == Ok(*generation)
                    }
                    Action::Enroll(request) => request.current(self).is_some(),
                    _ => unreachable!(),
                };
                let created = output.get("claim").filter(|c| {
                    valid
                        && c.string("claimId").is_some()
                        && number(c, "expiresAt").is_some_and(|e| e > t)
                });
                let saved = self
                    .state
                    .update_relay(|s, _| {
                        s.remove(CLAIM);
                        if let Some(c) = created {
                            s.insert(CLAIM.into(), c.clone());
                        }
                    })
                    .is_ok();
                let claim = created.filter(|_| saved);
                self.phones.broker.poll_at = t;
                self.phones.broker.attempt = 0;
                self.phones.broker.exchange_failures = 0;
                self.phones.broker.direct_through = None;
                self.phones.broker.retry_after = 0;
                match action {
                    Action::Pair(from, request, _) => {
                        if let Some(peer) = self.peers.get(&from) {
                            if valid {
                                self.phones.tickets.start(
                                    &mut self.state,
                                    from,
                                    peer,
                                    &request,
                                    claim,
                                );
                            } else {
                                peer.send(error(
                                    request.string("id").unwrap(),
                                    "pair_failed",
                                    "Workspace registration changed.",
                                ));
                            }
                        }
                    }
                    Action::Enroll(request) => {
                        self.enrollment_reply(request, claim.ok_or("unavailable"))
                    }
                    _ => unreachable!(),
                }
                claim.is_some()
            }
            Action::Exchange(started) => {
                let broker = &mut self.phones.broker;
                broker.poll_at = t + retry;
                if output.string("status") == Some("pending") {
                    broker.attempt += 1;
                    broker.exchange_failures = 0;
                    if broker
                        .waiting
                        .iter()
                        .any(|(since, a)| *since <= started && a.awaits_claim(&self.state))
                    {
                        return self
                            .state
                            .update_relay(|s, pairings| {
                                if let Some(claim) = s.remove(CLAIM) {
                                    pairings.release_claim(claim.string("claimId").unwrap());
                                }
                            })
                            .is_ok();
                    }
                    if !broker.waiting.is_empty() {
                        broker.poll_at = t;
                    }
                    return true;
                }
                if output.get("endpoint").is_some() {
                    return self.install_relay(output).is_ok();
                }
                // Only an exchange started after the hello answers it. A timeout
                // or rate limit leaves the claim intact for a later approval.
                broker.direct_through = Some(started);
                broker.retry_after = broker.poll_at;
                let limited = output.string("status") == Some("rate_limited");
                broker.exchange_failures = if limited {
                    0
                } else {
                    (broker.exchange_failures + 1).min(5)
                };
                limited
            }
            Action::Refresh => {
                if output.string("status") == Some("denied") {
                    return false;
                }
                let broker = &mut self.phones.broker;
                broker.refresh_at = t + retry;
                if output.string("status") == Some("subscription_inactive") {
                    broker.verdict = Some("subscription_inactive");
                    broker.refresh_failures = 0;
                    return true;
                }
                broker.refresh_failures = (broker.refresh_failures + 1).min(5);
                self.install_relay(output).is_ok()
            }
            Action::Reset => {
                self.phones.broker.cleanup_at = t + retry;
                output.string("status") == Some("revoked")
                    && self
                        .state
                        .update_relay(|s, _| {
                            s.remove(REVOKE);
                            s.remove(ENDPOINTS);
                        })
                        .is_ok()
            }
            Action::Remove(endpoint) => {
                let ok = output.string("status") == Some("removed")
                    && endpoints(&self.state.settings).contains(&endpoint)
                    && self
                        .state
                        .update_relay(|s, _| {
                            if let Some(Value::Array(records)) = s.get_mut(ENDPOINTS) {
                                records.retain(|e| *e != endpoint);
                            }
                            // Revocation can finish before the initial registration.
                            // Do not exchange the removed endpoint's claim again.
                            if let Some(id) = endpoint.string("claimId")
                                && s.get(CLAIM).and_then(|c| c.string("claimId")) == Some(id)
                            {
                                s.remove(CLAIM);
                            }
                        })
                        .is_ok();
                // A sibling's success must not cancel backoff on a failed endpoint.
                if !ok {
                    self.phones.broker.cleanup_at = t + retry;
                }
                ok
            }
        }
    }

    pub fn admit_stream(&mut self, event: Admission) {
        if event.awaits_claim(&self.state)
            && self.phones.tickets.managed()
            && self.phones.broker.waiting.len() < 64
        {
            let broker = &mut self.phones.broker;
            if broker.waiting.is_empty() {
                broker.poll_at = now().max(broker.retry_after);
            }
            broker.waiting.push((Instant::now(), event));
        } else if let Some(open) = self.phones.handle(event, &mut self.state, &self.peers) {
            self.workers
                .open_phone(&self.instance, &self.state, &self.policy, open);
        }
    }

    // Snapshot the committed records before waiting for workers and push cleanup.
    // The same node can have a new pairing by the time those operations finish.
    pub(crate) fn stage_endpoint_revocation(&mut self, node: &str) -> Vec<Value> {
        let mut staged = Vec::new();
        for record in endpoints(&self.state.settings) {
            if record.string("nodeId") == Some(node)
                && record.get("revocationPending") == Some(&Value::Bool(true))
            {
                self.phones.broker.draining.push(HeldEndpoint {
                    record: record.clone(),
                    attempted: false,
                });
                staged.push(record.clone());
            }
        }
        staged
    }

    fn can_remove_endpoint(&self) -> bool {
        let network = &self.phones.tickets.network;
        !network.mode.is_empty()
            && !network.loopback
            && !self.workers.command.is_empty()
            && self.state.settings.get(REVOKE).is_none()
            && self.state.settings.get(CREDENTIAL).is_some()
    }

    pub(crate) fn finish_revocation(&mut self, from: Id, id: String, mut remaining: Vec<Value>) {
        let eligible = self.can_remove_endpoint();
        let broker = &mut self.phones.broker;
        remaining.retain(|record| {
            let Some(i) = broker.draining.iter().position(|h| h.record == *record) else {
                return false;
            };
            !broker.draining.swap_remove(i).attempted && eligible
        });
        if !remaining.is_empty() {
            broker.removals.push(ClientRemoval {
                from,
                id,
                remaining,
            });
        } else if let Some(peer) = self.peers.get(&from) {
            peer.send(object! {"type":"ok","id":id});
        }
    }

    // A control request waits for attempts, not successful deletion or retry
    // backoff. Re-check the exact record before each call, including after reset.
    fn advance_removals(&mut self) {
        let eligible = self.can_remove_endpoint();
        let current = endpoints(&self.state.settings);
        let broker = &mut self.phones.broker;
        broker.removals.retain_mut(|request| {
            request
                .remaining
                .retain(|e| eligible && current.contains(e));
            if !request.remaining.is_empty() {
                return true;
            }
            if let Some(peer) = self.peers.get(&request.from) {
                peer.send(object! {"type":"ok","id":request.id.as_str()});
            }
            false
        });
        if let Some(request) = broker.removals.first() {
            let endpoint = request.remaining[0].clone();
            self.begin_broker(Action::Remove(endpoint), None);
        }
    }

    pub fn tick_broker(&mut self) {
        let connected = self.phones.tickets.connected;
        let superseded = self.state.settings.get(CREDENTIAL).is_none();
        self.phones.broker.checks.retain(|(started, from, id)| {
            let Some(peer) = self.peers.get(from) else {
                return false;
            };
            if superseded {
                peer.send(error(
                    id,
                    "relay_credential_check_unavailable",
                    "Relay credentials changed during the check. Refresh status.",
                ));
            } else if connected {
                peer.send(object! {"type":"ok","id":id.as_str()});
            } else if started.elapsed() >= Duration::from_secs(15) {
                peer.send(error(
                    id,
                    "relay_credential_check_failed",
                    "Iroh relay reconnect was not confirmed.",
                ));
            } else {
                return true;
            }
            false
        });
        if self
            .phones
            .broker
            .job
            .as_ref()
            .is_some_and(|j| j.task.is_finished())
        {
            let Job {
                action,
                input,
                task,
                replies,
            } = self.phones.broker.job.take().unwrap();
            let output = task.join().ok().flatten().unwrap_or(Value::Null);
            let reset = matches!(action, Action::Reset);
            let refreshing = matches!(action, Action::Refresh);
            let current = [
                ("credential", CREDENTIAL),
                ("claim", CLAIM),
                ("revocation", REVOKE),
            ]
            .iter()
            .all(|(key, field)| input.get(key) == self.state.settings.get(field));
            // Join a matching background call even if its result arrives while
            // the local writer is still releasing. Retire only this exact attempt.
            if let Action::Remove(record) = &action {
                let broker = &mut self.phones.broker;
                for held in &mut broker.draining {
                    if held.record == *record {
                        held.attempted = true;
                    }
                }
                for request in &mut broker.removals {
                    request.remaining.retain(|e| e != record);
                }
            }
            let success = if current {
                self.settle_broker(action, &output)
            } else {
                match action {
                    Action::Pair(from, request, _) => {
                        if let Some(peer) = self.peers.get(&from) {
                            peer.send(error(
                                request.string("id").unwrap(),
                                "pair_failed",
                                "Relay setup changed. Retry pairing.",
                            ));
                        }
                    }
                    Action::Enroll(request) => self.enrollment_reply(request, Err("unavailable")),
                    _ => (),
                }
                false
            };
            if !success {
                journal::log(
                    &self.instance.dir,
                    "warn",
                    "Managed relay operation failed or superseded",
                );
            }
            for (from, id) in replies {
                if refreshing && success && output.get("credential").is_some() {
                    self.phones.broker.checks.push((Instant::now(), from, id));
                    continue;
                }
                if let Some(peer) = self.peers.get(&from) {
                    peer.send(if success {
                        object! {"type":"ok","id":id}
                    } else {
                        error(
                            &id,
                            if reset {
                                "relay_credential_revoke_failed"
                            } else {
                                "relay_credential_check_failed"
                            },
                            if !reset && self.phones.broker.verdict == Some("revoked") {
                                REVOKED_MESSAGE
                            } else {
                                "Managed relay operation failed."
                            },
                        )
                    });
                }
            }
        }
        // Explicit device revocation can use a dormant stored credential even
        // without a live binding. Pairing and refresh still require managed mode.
        if self.phones.broker.job.is_none() && !self.phones.broker.removals.is_empty() {
            self.advance_removals();
        }
        if !self.phones.tickets.managed() {
            return;
        }
        let bound = self.phones.tickets.address.is_some();
        let t = now();
        let broker = &mut self.phones.broker;
        let mut i = 0;
        while bound && i < broker.waiting.len() {
            let (since, event) = &mut broker.waiting[i];
            if event.awaits_claim(&self.state) {
                if since.elapsed() < Duration::from_secs(10)
                    && broker.direct_through.is_none_or(|start| start < *since)
                {
                    i += 1;
                    continue;
                }
                event.direct_only();
            }
            let (_, event) = broker.waiting.swap_remove(i);
            self.admit_stream(event);
            return;
        }
        if broker.job.is_some() {
            return;
        }
        let settings = &self.state.settings;
        if settings.get(REVOKE).is_some() {
            if bound && t >= broker.cleanup_at {
                self.begin_broker(Action::Reset, None);
            }
            return;
        }
        if bound && let Some(claim) = settings.get(CLAIM) {
            let installed = claim
                .string("claimId")
                .is_some_and(|id| exchanged(settings, id));
            if number(claim, "expiresAt").is_none_or(|end| end <= t)
                || (installed && self.phones.tickets.connected)
            {
                let _ = self.state.update_relay(|s, _| {
                    s.remove(CLAIM);
                });
                return;
            }
            if !installed && t >= broker.poll_at {
                return self.begin_broker(Action::Exchange(Instant::now()), None);
            }
        }
        if settings.get(CREDENTIAL).is_none() {
            return;
        }
        if t >= broker.cleanup_at
            && let Some(ep) = endpoints(settings).iter().find(|e| {
                e.get("revocationPending") == Some(&Value::Bool(true))
                    && !broker.draining.iter().any(|held| held.record == **e)
            })
        {
            self.begin_broker(Action::Remove(ep.clone()), None);
        } else if bound && t >= broker.refresh_at {
            self.begin_broker(Action::Refresh, None);
        }
    }
}
