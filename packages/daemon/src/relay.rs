//! A TUI redeems its ticket first. Only then is a different, single-use
//! offer issued to the worker. Neither end ever sees the other end's token.
use crate::{
    control::{Event, Id, Input, Peer, Sender},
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

enum Phase {
    Ticket {
        token: String,
        owner: Id,
    },
    Offered {
        token: String,
        terminal: Input,
    },
    Connected {
        terminal: Stream,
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
    fn event(&self, dir: &std::path::Path, kind: &'static str, key: &str, failure: Option<&str>) {
        let mut details = object! {"workerId": self.worker_id.as_str(), "sessionId":self.session.as_str(), "relayId":key, "client":"tui"};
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
                phase: Phase::Ticket { token, owner },
                deadline: Instant::now() + LIFETIME,
            },
        );
        Ok(())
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
                    terminal: a,
                    worker: b,
                    traffic,
                    started,
                    exited: None,
                };
                id.to_owned()
            }
            Phase::Connected { .. } => unreachable!(),
        };
        self.entries.insert(key, relay);
        Ok(())
    }
    // Stop accepting both halves of an outstanding offer at the instant
    // authority is lost. The worker closes already established streams.
    pub fn fence(&mut self, worker: Id) {
        self.entries.retain(|id, r| {
            if r.worker != worker || matches!(r.phase, Phase::Connected { .. }) {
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
                Phase::Offered { .. } if lost => "worker_exited",
                Phase::Offered { .. } if r.deadline <= Instant::now() => "error",
                Phase::Offered { .. } => return true,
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
