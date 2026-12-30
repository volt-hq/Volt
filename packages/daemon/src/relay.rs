//! A TUI redeems its ticket first. Only then is a different, single-use
//! offer issued to the worker. Neither end ever sees the other end's token.
use crate::{
    control::{Event, Id, Input, Peer, Sender},
    devices::pairing::Authority,
    iroh_transport::Conversation,
    journal, proof,
    transport::Stream,
    wire::{Value, object},
};
use std::{
    collections::HashMap,
    io::{self, Read, Write},
    sync::{
        Arc, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

const LIFETIME: Duration = Duration::from_secs(10);

#[derive(Default)]
struct Traffic {
    up: AtomicU64,
    down: AtomicU64,
    reason: OnceLock<&'static str>,
}

mod bridge;
pub use bridge::Bridge;

enum Client {
    Tui(Stream),
    Phone(tokio::sync::oneshot::Sender<()>),
}

impl Client {
    fn shutdown(&self) {
        // Dropping the phone sender cancels both async directions.
        if let Self::Tui(stream) = self {
            stream.shutdown();
        }
    }
}

enum Phase {
    Ticket {
        token: String,
        owner: Id,
    },
    Offered {
        token: String,
        terminal: Input,
    },
    PhoneOffered {
        token: String,
        reply: tokio::sync::oneshot::Sender<Result<Bridge, Value>>,
    },
    Connected {
        terminal: Client,
        worker: Stream,
        traffic: Arc<Traffic>,
        started: Instant,
        exited: Option<Instant>,
    },
}

pub struct Relay {
    pub worker: Id,
    worker_id: String,
    pub session: String,
    workspace: String,
    phone: Option<Authority>,
    preamble: Value,
    phase: Phase,
    deadline: Instant,
}

#[derive(Default)]
pub struct Relays {
    entries: HashMap<String, Relay>,
    pub journal_dir: std::path::PathBuf,
}

impl Relay {
    fn end_phone(
        &self,
        dir: &std::path::Path,
        id: &str,
        peers: &HashMap<Id, Peer>,
        reason: &'static str,
    ) {
        if let Phase::Connected { worker, .. } = &self.phase {
            worker.shutdown();
        }
        self.event(dir, "relay_closed", id, Some(reason));
        if let Some(peer) = peers.get(&self.worker) {
            peer.send(object! {"type":"relay_closed","relayId":id,"reason":reason});
        }
    }
    // Record only the daemon-resolved target, once the worker has an offer.
    // Failed lookups and duplicate streams never selected a session.
    fn audit_selection(&self, dir: &std::path::Path) {
        let (Some(auth), Some(target)) = (&self.phone, self.preamble.get("resolvedTarget")) else {
            return;
        };
        let record = |kind, mut details: Value, error| {
            details.set("clientNodeId", auth.node.as_str());
            journal::activity(dir, kind, Some(&self.workspace), Some(details), error);
        };
        let session = self.session.as_str();
        let reason = match (
            target.string("selection"),
            target.string("requestedSessionId"),
        ) {
            (Some("resumed"), Some(id)) => {
                return record(
                    "session_resumed",
                    object! {"requestedSessionId":id,"sessionId":session},
                    None,
                );
            }
            (Some("created_after_missing"), Some(id)) => {
                record(
                    "session_missing_on_resume",
                    object! {"requestedSessionId":id},
                    Some("session not found"),
                );
                "missing_on_resume"
            }
            (Some("created"), _) => "new_client_connection",
            _ => return,
        };
        record(
            "session_created",
            object! {"reason":reason,"sessionId":session},
            None,
        );
    }

    fn event(&self, dir: &std::path::Path, kind: &'static str, key: &str, failure: Option<&str>) {
        let mut details = object! {"workerId": self.worker_id.as_str(), "sessionId":self.session.as_str(), "relayId":key, "client":if self.phone.is_some() {"phone"} else {"tui"}};
        if let Some(auth) = &self.phone {
            details.set("clientNodeId", auth.node.as_str());
            if failure.is_none() {
                details.set("workspaceName", self.workspace.as_str());
                for key in ["connectionId", "streamId"] {
                    if let Some(id) = self.preamble.string(key) {
                        details.set(key, id);
                    }
                }
            }
        }
        let mut error = None;
        if let Some(reason) = failure {
            let (up, down, elapsed) = if let Phase::Connected {
                traffic, started, ..
            } = &self.phase
            {
                (
                    traffic.up.load(Ordering::Relaxed),
                    traffic.down.load(Ordering::Relaxed),
                    started.elapsed(),
                )
            } else {
                (0, 0, Duration::ZERO)
            };
            details.set("reason", reason);
            details.set("bytesUp", up as i64);
            details.set("bytesDown", down as i64);
            details.set("durationMs", elapsed.as_millis() as i64);
            error = (reason == "error").then_some("relay_io");
        }
        journal::activity(dir, kind, Some(&self.workspace), Some(details), error);
    }
}

impl Relays {
    pub fn ticket(
        &mut self,
        owner: Id,
        (worker, worker_id): (Id, &str),
        workspace: &str,
        session: &str,
        preamble: Value,
        response: &mut Value,
    ) -> io::Result<()> {
        let key = format!("rl-{}", proof::uuid()?);
        let token = proof::token()?;
        response.set("relayId", key.as_str());
        response.set("relayToken", token.as_str());
        self.entries.insert(
            key,
            Relay {
                worker,
                worker_id: worker_id.to_owned(),
                session: session.to_owned(),
                workspace: workspace.to_owned(),
                preamble,
                phone: None,
                phase: Phase::Ticket { token, owner },
                deadline: Instant::now() + LIFETIME,
            },
        );
        Ok(())
    }
    pub fn offer_phone(
        &mut self,
        worker: Id,
        worker_id: &str,
        peers: &HashMap<Id, Peer>,
        session: &str,
        open: Conversation,
    ) -> Option<()> {
        let key = format!("rl-{}", proof::uuid().ok()?);
        let token = proof::token().ok()?;
        let peer = peers.get(&worker)?;
        let connection = open.preamble.string("connectionId")?;
        let existing = self.entries.iter().find(|(_, r)| {
            r.session == session
                && r.phone
                    .as_ref()
                    .is_some_and(|auth| auth.node == open.auth.node)
        });
        if let Some((id, previous)) = existing {
            if previous.preamble.string("connectionId") == Some(connection) {
                open.send_rejection("duplicate_conversation_connection");
                return None;
            }
            let id = id.clone();
            let previous = self.entries.remove(&id)?;
            previous.end_phone(&self.journal_dir, &id, peers, "error");
        }
        peer.send(object! {"type":"relay_offer","clientKind":"phone","relayId":key.as_str(),"relayToken":token.as_str(),
            "workspaceName":open.auth.workspace.as_str(),"sessionId":session,"clientNodeId":open.auth.node.as_str(),
            "connectionId":connection,"streamId":open.preamble.string("streamId")?});
        let relay = Relay {
            worker,
            worker_id: worker_id.to_owned(),
            session: session.to_owned(),
            workspace: open.auth.workspace.clone(),
            phone: Some(open.auth),
            preamble: open.preamble,
            phase: Phase::PhoneOffered {
                token,
                reply: open.reply,
            },
            deadline: Instant::now() + LIFETIME,
        };
        relay.audit_selection(&self.journal_dir);
        relay.event(&self.journal_dir, "relay_opened", &key, None);
        self.entries.insert(key, relay);
        Some(())
    }
    pub fn served_phone(&self, id: &str) -> Option<(Id, &str, &Authority)> {
        let relay = self.entries.get(id)?;
        let (auth, sid) = self.authority(relay.worker, id)?;
        Some((relay.worker, sid, auth))
    }
    pub fn authority(&self, worker: Id, id: &str) -> Option<(&Authority, &str)> {
        let relay = self.entries.get(id)?;
        if relay.worker != worker
            || !matches!(&relay.phase, Phase::Connected { terminal:Client::Phone(cancel), .. } if !cancel.is_closed())
        {
            return None;
        }
        Some((relay.phone.as_ref()?, &relay.session))
    }
    pub fn remote_count(&self, worker: Id, session: Option<&str>) -> usize {
        self.entries
            .values()
            .filter(|r| {
                r.worker == worker && r.phone.is_some() && session.is_none_or(|s| s == r.session)
            })
            .count()
    }
    pub fn attached(&self, worker: Id, sid: &str) -> bool {
        self.entries.values().any(|relay| {
            relay.worker == worker
                && relay.session == sid
                && !matches!(relay.phase, Phase::Ticket { .. })
        })
    }
    pub fn connected(&self) -> bool {
        self.entries
            .values()
            .any(|r| matches!(r.phase, Phase::Connected { .. }))
    }
    pub fn count(&self, worker: Id, session: Option<&str>) -> usize {
        self.entries
            .values()
            .filter(|r| r.worker == worker && session.is_none_or(|s| s == r.session))
            .count()
    }
    pub fn admit(
        &mut self,
        peer: Peer,
        input: Input,
        hello: &Value,
        socket: &str,
        peers: &HashMap<Id, Peer>,
        events: &Sender,
    ) -> io::Result<()> {
        let id = hello.string("relayId").unwrap_or_default();
        let verified = self.entries.get(id).and_then(|r| {
            if r.deadline <= Instant::now() || !peers.contains_key(&r.worker) {
                return None;
            }
            let token = match &r.phase {
                Phase::Ticket { token, .. } | Phase::Offered { token, .. } => token,
                Phase::PhoneOffered { token, reply } => {
                    if reply.is_closed() {
                        return None;
                    }
                    token
                }
                Phase::Connected { .. } => return None,
            };
            proof::answer(
                token,
                "relay",
                socket,
                &peer.challenge,
                hello.get("relayProof")?,
            )
        });
        let Some(mac) = verified else {
            peer.send(object! {"type":"hello_ack","ok":false,"error":"bad_relay_token"});
            peer.finish();
            return Ok(());
        };
        // Remove before the acknowledgement: a second hello cannot redeem it.
        let mut relay = self.entries.remove(id).unwrap();
        peer.send(object! {"type":"hello_ack","ok":true,"daemonProof":mac});
        let key = match relay.phase {
            Phase::Ticket { .. } => {
                peer.finish();
                let key = format!("rl-{}", proof::uuid()?);
                let token = proof::token()?;
                peers[&relay.worker].send(object!{"type":"relay_offer","clientKind":"local", "relayId":key.as_str(),
                    "relayToken":token.as_str(), "workspaceName":relay.workspace.as_str(), "sessionId":relay.session.as_str()});
                relay.event(&self.journal_dir, "relay_opened", &key, None);
                relay.phase = Phase::Offered {
                    token,
                    terminal: input,
                };
                relay.deadline = Instant::now() + LIFETIME;
                key
            }
            Phase::Offered { terminal, .. } => {
                relay.preamble.set("relayId", id);
                peer.send(relay.preamble.clone());
                peer.finish();
                let a = terminal.get_ref().try_clone()?;
                let b = input.get_ref().try_clone()?;
                let to_worker = b.try_clone()?;
                let to_terminal = a.try_clone()?;
                let traffic = Arc::new(Traffic::default());
                let started = Instant::now();
                pump(
                    terminal,
                    to_worker,
                    id.to_owned(),
                    events.clone(),
                    traffic.clone(),
                    false,
                );
                pump(
                    input,
                    to_terminal,
                    id.to_owned(),
                    events.clone(),
                    traffic.clone(),
                    true,
                );
                relay.phase = Phase::Connected {
                    terminal: Client::Tui(a),
                    worker: b,
                    traffic,
                    started,
                    exited: None,
                };
                id.to_owned()
            }
            Phase::PhoneOffered { reply, .. } => {
                relay.preamble.set("relayId", id);
                peer.send(relay.preamble.clone());
                peer.finish();
                let worker = input.get_ref().try_clone()?;
                let traffic = Arc::new(Traffic::default());
                let (cancel, stopped) = tokio::sync::oneshot::channel();
                let bridge = Bridge::new(input, traffic.clone(), stopped);
                reply
                    .send(Ok(bridge))
                    .map_err(|_| io::ErrorKind::ConnectionAborted)?;
                relay.phase = Phase::Connected {
                    terminal: Client::Phone(cancel),
                    worker,
                    traffic,
                    started: Instant::now(),
                    exited: None,
                };
                id.to_owned()
            }
            Phase::Connected { .. } => unreachable!(),
        };
        self.entries.insert(key, relay);
        Ok(())
    }
    pub fn revoke_phone(&mut self, node: &str, peers: &HashMap<Id, Peer>) -> (i64, i64) {
        let (mut active, mut pending) = (0, 0);
        self.entries.retain(|id, relay| {
            if relay.phone.as_ref().is_none_or(|auth| auth.node != node) {
                return true;
            }
            match relay.phase {
                Phase::Connected { .. } => active += 1,
                Phase::PhoneOffered { .. } => pending += 1,
                _ => unreachable!("phone relays are offered or connected"),
            }
            relay.end_phone(&self.journal_dir, id, peers, "error");
            false
        });
        (active, pending)
    }
    // Stop accepting both halves of an outstanding offer at the instant
    // authority is lost. The worker closes established local streams.
    pub fn fence(&mut self, worker: Id, peers: &HashMap<Id, Peer>, keep: Option<&str>) {
        self.entries.retain(|id, r| {
            if r.worker != worker || keep == Some(id) {
                return true;
            }
            if r.phone.is_some() {
                r.end_phone(&self.journal_dir, id, peers, "workspace_unregistered");
                return false;
            }
            if matches!(r.phase, Phase::Connected { .. }) {
                return true;
            }
            if matches!(r.phase, Phase::Offered { .. }) {
                r.event(
                    &self.journal_dir,
                    "relay_closed",
                    id,
                    Some("workspace_unregistered"),
                );
            }
            false
        });
    }
    pub fn expire(&mut self, peers: &HashMap<Id, Peer>, ended: Option<&str>) {
        self.entries.retain(|id, r| {
            let lost = !peers.contains_key(&r.worker);
            let reason = match &mut r.phase {
                Phase::Ticket { owner, .. } => {
                    return !lost && peers.contains_key(owner) && r.deadline > Instant::now();
                }
                Phase::PhoneOffered { reply, .. } if reply.is_closed() => "phone_disconnected",
                Phase::Offered { .. } | Phase::PhoneOffered { .. } if lost => "worker_exited",
                Phase::Offered { .. } | Phase::PhoneOffered { .. }
                    if r.deadline <= Instant::now() =>
                {
                    "error"
                }
                Phase::Offered { .. } | Phase::PhoneOffered { .. } => return true,
                Phase::Connected {
                    terminal,
                    worker,
                    traffic,
                    exited,
                    ..
                } => {
                    // Give final worker frames a bounded chance to drain after control EOF.
                    if lost {
                        let _ = traffic.reason.set("worker_exited");
                        exited.get_or_insert_with(Instant::now);
                    }
                    if ended != Some(id)
                        && !matches!(terminal, Client::Phone(cancel) if cancel.is_closed())
                        && exited.is_none_or(|t| t.elapsed() < Duration::from_secs(2))
                    {
                        return true;
                    }
                    terminal.shutdown();
                    worker.shutdown();
                    *traffic.reason.get().unwrap_or(&"error")
                }
            };
            r.event(&self.journal_dir, "relay_closed", id, Some(reason));
            if let Some(worker) = peers.get(&r.worker) {
                worker
                    .send(object! {"type":"relay_closed", "relayId":id.as_str(), "reason":reason});
            }
            false
        });
    }
    pub fn shutdown(&mut self) {
        for (id, relay) in self.entries.drain() {
            if let Phase::Connected {
                terminal, worker, ..
            } = &relay.phase
            {
                terminal.shutdown();
                worker.shutdown();
            }
            if !matches!(relay.phase, Phase::Ticket { .. }) {
                relay.event(
                    &self.journal_dir,
                    "relay_closed",
                    &id,
                    Some("host_shutdown"),
                );
            }
        }
    }
}

fn pump(
    mut input: Input,
    mut output: Stream,
    id: String,
    events: Sender,
    traffic: Arc<Traffic>,
    up: bool,
) {
    thread::spawn(move || {
        // Count forwarded protocol bytes only, excluding the proof and preamble.
        let count = if up { &traffic.up } else { &traffic.down };
        let disconnected = if up {
            "worker_disconnected"
        } else {
            "phone_disconnected"
        };
        let mut buffer = [0u8; 16384];
        let reason = loop {
            match input.read(&mut buffer) {
                Ok(0) => break disconnected,
                Ok(n) => {
                    if output.write_all(&buffer[..n]).is_err() {
                        break "error";
                    }
                    count.fetch_add(n as u64, Ordering::Relaxed);
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::BrokenPipe | io::ErrorKind::ConnectionReset
                    ) =>
                {
                    break disconnected;
                }
                Err(_) => break "error",
            }
        };
        let _ = traffic.reason.set(reason);
        let _ = events.send(Event::RelayEnded(id));
    });
}
