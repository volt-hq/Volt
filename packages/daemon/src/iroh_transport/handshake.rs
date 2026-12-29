//! One bounded volt/1 hello per stream. A connection is not a reusable
//! authorization: every stream consults the current control-loop state.
use super::{HANDSHAKE_TIMEOUT, tickets::Tickets};
use crate::{
    control::{Event, Id, Peer, Sender},
    devices::pairing::{self, Request},
    lifecycle,
    state::{self, State},
    wire::{self, Value, object},
};
use iroh::{
    EndpointId,
    endpoint::{Connection, RecvStream, WeakConnectionHandle},
};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};
use tokio::{
    sync::{Semaphore, oneshot},
    time::{Instant, timeout_at},
};

const MAX_LINE: usize = 16 * 1024;
const INVALID: &str = "invalid_conversation_target";
const TYPE: &str = "volt_iroh_handshake";

pub struct Hello {
    request: Request,
    mode: &'static str,
    purpose: String,
}

impl Hello {
    fn parse(line: &str) -> Result<Self, &'static str> {
        let value = wire::parse(line).ok_or(INVALID)?;
        if value.string("type") != Some("volt_iroh_hello") {
            return Err(INVALID);
        }
        if value.string("protocol") != Some("volt/1") {
            return Err("protocol_mismatch");
        }
        let workspace = value
            .string("workspace")
            .filter(|name| state::valid_name(name))
            .ok_or("invalid_workspace")?;
        for key in ["clientLabel", "clientNodeId", "secret"] {
            if value
                .get(key)
                .is_some_and(|v| v.text().is_none_or(str::is_empty))
            {
                return Err(INVALID);
            }
        }
        // Ignore unknown envelope fields, including a self-declared mode.
        // Each target is closed and exactly one may be present.
        let (mode, target) = match (
            value.get("workspaceDiscovery"),
            value.get("workspaceManagement"),
            value.get("conversation"),
        ) {
            (Some(t), None, None) => ("workspaceDiscovery", t),
            (None, Some(t), None) => ("workspaceManagement", t),
            (None, None, Some(t)) if valid_conversation(t) => {
                // Never spend a ticket or advertise a session before worker admission exists.
                return Err("conversation_streams_unsupported");
            }
            _ => return Err(INVALID),
        };
        if !target.only(&["purpose"]) {
            return Err(INVALID);
        }
        let purpose = target.string("purpose").ok_or(INVALID)?;
        let capability = match (mode, purpose) {
            (
                "workspaceDiscovery",
                "list_sessions" | "session_contexts" | "review" | "extensions",
            )
            | ("workspaceManagement", "list_workspace_directories") => {
                Some("conversation.observe.v1")
            }
            ("workspaceDiscovery", "agent_options") => Some("model.select.v1"),
            ("workspaceManagement", "unregister_workspace") => Some("workspace.manage.v1"),
            ("workspaceManagement", "code_host") => Some("code_host.write.v1"),
            // Worktree authority is per command. This slice executes no commands.
            ("workspaceManagement", "manage_worktrees") => None,
            _ => return Err(INVALID),
        };
        Ok(Self {
            mode,
            purpose: purpose.to_owned(),
            request: Request {
                workspace: workspace.to_owned(),
                label: value.string("clientLabel").map(str::to_owned),
                secret_hash: value.string("secret").map(pairing::secret_hash),
                capability,
            },
        })
    }

    fn success(&self, host: &str, node: &str, grant: pairing::Grant) -> Value {
        let workspace = self.request.workspace.as_str();
        // Protocol 1 requires both features on any mode-specific success.
        let features = vec![
            Value::from("multi_streams.v1"),
            Value::from("conversation_streams.v1"),
        ];
        let metadata = object! {"workspace":workspace, "hostNodeId":host, "cwd":"/workspace",
        "relayMode":"disabled", "features":features.clone(), "workspaceNames":grant.names, "workspaces":grant.catalog};
        let mut response = object! {"type":TYPE, "success":true, "hostNodeId":host, "clientNodeId":node,
        "workspace":workspace, "features":features, "remoteHost":metadata};
        response.set(self.mode, object! {"purpose":self.purpose.as_str()});
        response
    }
}

fn valid_conversation(target: &Value) -> bool {
    let valid_session = target.string("sessionId").is_some_and(|id| {
        (1..=128).contains(&id.len())
            && id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_-".contains(&b))
    });
    match target.string("target") {
        Some("last") => target.only(&["target"]),
        Some("session") => valid_session && target.only(&["target", "sessionId"]),
        Some("new") => {
            valid_session
                && target.only(&["target", "sessionId", "worktreeId", "workingDirectory"])
                && target
                    .get("worktreeId")
                    .is_none_or(|v| v.text().is_some_and(state::valid_id))
                && target
                    .get("workingDirectory")
                    .is_none_or(|v| v.text().is_some_and(state::valid_source_root))
        }
        _ => false,
    }
}

fn failure(host: &str, code: &'static str) -> Value {
    // Never echo the input line, a pairing secret, or a filesystem error.
    let mut response = object! {"type":TYPE, "success":false, "hostNodeId":host, "error":code};
    match code {
        "storage_error" | "cancelled" => return response,
        "protocol_mismatch" => response.set("supportedProtocols", vec![Value::from("volt/1")]),
        "workspace_unavailable" => response.set("retryAfterMs", 5000),
        _ => (),
    }
    response.set("outcome", code);
    response
}

pub enum Admission {
    Open(WeakConnectionHandle, oneshot::Sender<bool>),
    Stream {
        connection: WeakConnectionHandle,
        host: EndpointId,
        hello: Hello,
        deadline: Instant,
        reply: oneshot::Sender<Value>,
    },
}

struct Session {
    handle: WeakConnectionHandle,
    authenticated: bool,
}

#[derive(Default)]
pub struct Phones {
    pub tickets: Tickets,
    sessions: Vec<Session>,
}

impl Phones {
    fn live(&self) -> impl Iterator<Item = (&Session, Connection)> {
        self.sessions.iter().filter_map(|session| {
            let connection = session.handle.upgrade()?;
            connection
                .close_reason()
                .is_none()
                .then_some((session, connection))
        })
    }

    pub fn count(&self) -> i64 {
        self.live()
            .filter(|(session, _)| session.authenticated)
            .map(|(_, conn)| conn.remote_id())
            .collect::<HashSet<_>>()
            .len() as i64
    }

    pub fn disconnect(&self, node: &str) {
        for (_, connection) in self.live() {
            if connection.remote_id().to_string() == node {
                connection.close(0u8.into(), b"device_access_changed");
            }
        }
    }

    pub fn handle(&mut self, event: Admission, state: &mut State, peers: &HashMap<Id, Peer>) {
        match event {
            Admission::Open(handle, reply) => {
                let Some(connection) = handle.upgrade() else {
                    return;
                };
                self.sessions.retain(|s| {
                    s.handle
                        .upgrade()
                        .is_some_and(|c| c.close_reason().is_none())
                });
                let mut pending = 0;
                let mut same = 0;
                let mut same_pending = 0;
                for (session, other) in self.live() {
                    let unauthenticated = usize::from(!session.authenticated);
                    pending += unauthenticated;
                    if other.remote_id() == connection.remote_id() {
                        same += 1;
                        same_pending += unauthenticated;
                    }
                }
                let allowed = pending < 32 && same < 16 && same_pending < 4;
                if reply.send(allowed).is_ok() && allowed {
                    self.sessions.push(Session {
                        handle,
                        authenticated: false,
                    });
                }
            }
            Admission::Stream {
                connection,
                host,
                hello,
                deadline,
                reply,
            } => {
                let Some(connection) = connection.upgrade() else {
                    return;
                };
                let Some(session) = self.sessions.iter_mut().find(|s| {
                    s.handle
                        .upgrade()
                        .is_some_and(|c| c.stable_id() == connection.stable_id())
                }) else {
                    return;
                };
                let current = || {
                    Instant::now() < deadline
                        && !reply.is_closed()
                        && connection.close_reason().is_none()
                        && !lifecycle::stopping()
                };
                if !current() {
                    return;
                }
                let node = connection.remote_id().to_string();
                let host = host.to_string();
                let response = match state.admit_phone(&node, &hello.request, current) {
                    Ok(grant) => {
                        session.authenticated = true;
                        if grant.consumed {
                            self.tickets.completed(
                                peers,
                                hello.request.secret_hash.as_deref().unwrap(),
                                &node,
                            );
                        }
                        hello.success(&host, &node, grant)
                    }
                    Err("rpc_capability_denied") => object! {
                        "type":TYPE, "success":false, "hostNodeId":host,
                        "workspace":hello.request.workspace,
                        "error":format!("rpc_capability_denied: {}", hello.request.capability.unwrap())
                    },
                    Err(code) => failure(&host, code),
                };
                let _ = reply.send(response);
            }
        }
    }
}

async fn read_hello(recv: &mut RecvStream) -> Result<Hello, &'static str> {
    let mut line = Vec::new();
    while let Ok(Some(chunk)) = recv.read_chunk(MAX_LINE + 2 - line.len()).await {
        if let Some(end) = chunk.iter().position(|b| *b == b'\n') {
            line.extend_from_slice(&chunk[..end]);
            let line = line.strip_suffix(b"\r").unwrap_or(&line);
            if line.len() > MAX_LINE {
                return Err(INVALID);
            }
            return Hello::parse(std::str::from_utf8(line).map_err(|_| INVALID)?);
        }
        line.extend_from_slice(&chunk);
        if line.len() > MAX_LINE && !(line.len() == MAX_LINE + 1 && line.last() == Some(&b'\r')) {
            break;
        }
    }
    Err(INVALID)
}

pub(super) async fn serve(
    connection: Connection,
    host: EndpointId,
    events: Sender,
    handshakes: Arc<Semaphore>,
) {
    let first = Instant::now() + HANDSHAKE_TIMEOUT;
    let (reply, allowed) = oneshot::channel();
    if events
        .try_send(Event::Phone(Admission::Open(
            connection.weak_handle(),
            reply,
        )))
        .is_err()
        || !matches!(timeout_at(first, allowed).await, Ok(Ok(true)))
    {
        connection.close(0u8.into(), b"connection_limit");
        return;
    }
    let mut authenticated = false;
    loop {
        let (mut send, mut recv) = tokio::select! {
            biased;
            _ = tokio::time::sleep_until(first), if !authenticated => break,
            result = connection.accept_bi() => match result {
                Ok(stream) => stream,
                Err(_) => return,
            },
        };
        let Ok(_permit) = handshakes.try_acquire() else {
            break;
        };
        let deadline = if authenticated {
            Instant::now() + HANDSHAKE_TIMEOUT
        } else {
            first
        };
        let exchange = async {
            let response = match read_hello(&mut recv).await {
                Err(code) => failure(&host.to_string(), code),
                Ok(hello) => {
                    let (reply, result) = oneshot::channel();
                    events
                        .try_send(Event::Phone(Admission::Stream {
                            connection: connection.weak_handle(),
                            host,
                            hello,
                            deadline,
                            reply,
                        }))
                        .ok()?;
                    result.await.ok()?
                }
            };
            let line = format!("{response}\n");
            send.write_all(line.as_bytes()).await.ok()?;
            send.finish().ok()?;
            Some(response.get("success") == Some(&Value::Bool(true)))
        };
        match timeout_at(deadline, exchange).await {
            Ok(Some(success)) => authenticated |= success,
            _ => break,
        }
        // This milestone ends the stream after the handshake. Never dispatch
        // trailing bytes as local control, RPCs or conversation commands.
    }
    connection.close(0u8.into(), b"handshake_unavailable");
}
