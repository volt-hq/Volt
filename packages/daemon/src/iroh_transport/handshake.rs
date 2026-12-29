//! One bounded volt/1 hello per stream. A connection is not a reusable
//! authorization: every stream consults the current control-loop state.
use super::{HANDSHAKE_TIMEOUT, discovery, tickets::Tickets};
use crate::{
    control::{Event, Id, Peer, Sender},
    devices::pairing::{self, Authority, Request},
    lifecycle, proof,
    relay::Bridge,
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
    target: Value,
    initial_input: Vec<u8>,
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
            (None, None, Some(t)) if valid_conversation(t) => ("conversation", t),
            _ => return Err(INVALID),
        };
        if mode != "conversation" && !target.only(&["purpose"]) {
            return Err(INVALID);
        }
        let capability = match (mode, target.string("purpose").unwrap_or_default()) {
            ("conversation", _)
            | (
                "workspaceDiscovery",
                "list_sessions" | "session_contexts" | "review" | "extensions",
            )
            | ("workspaceManagement", "list_workspace_directories") => {
                Some("conversation.observe.v1")
            }
            ("workspaceDiscovery", "agent_options") => Some("model.select.v1"),
            ("workspaceManagement", "unregister_workspace") => Some("workspace.manage.v1"),
            ("workspaceManagement", "code_host") => Some("code_host.write.v1"),
            // Worktree authority is checked on each management command.
            ("workspaceManagement", "manage_worktrees") => None,
            _ => return Err(INVALID),
        };
        Ok(Self {
            mode,
            target: target.clone(),
            initial_input: Vec::new(),
            request: Request {
                workspace: workspace.to_owned(),
                label: value.string("clientLabel").map(str::to_owned),
                secret_hash: value.string("secret").map(pairing::secret_hash),
                capability,
            },
        })
    }

    fn success(&self, host: &str, node: &str, grant: &pairing::Grant) -> Value {
        let workspace = self.request.workspace.as_str();
        // Protocol 1 requires both features on any mode-specific success.
        let features = vec![
            Value::from("multi_streams.v1"),
            Value::from("conversation_streams.v1"),
        ];
        let metadata = object! {"workspace":workspace, "hostNodeId":host, "cwd":"/workspace",
        "relayMode":"disabled", "features":features.clone(), "workspaceNames":grant.names.clone(), "workspaces":grant.catalog.clone()};
        let mut response = object! {"type":TYPE, "success":true, "hostNodeId":host, "clientNodeId":node,
        "workspace":workspace, "features":features, "remoteHost":metadata};
        if self.mode != "conversation" {
            response.set(self.mode, self.target.clone());
        }
        response
    }
}

fn valid_conversation(target: &Value) -> bool {
    let valid_session = target
        .string("sessionId")
        .is_some_and(state::phone_session_id);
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

pub enum Reply {
    Handshake(Value),
    Discovery(Value, Box<discovery::Stream>),
    Opening(oneshot::Receiver<Result<Bridge, Value>>),
}

pub struct Conversation {
    pub auth: Authority,
    pub target: Value,
    pub preamble: Value,
    pub reply: oneshot::Sender<Result<Bridge, Value>>,
}

impl Conversation {
    pub fn cancelled(&self) -> bool {
        self.reply.is_closed()
    }

    pub fn reject(self, outcome: &'static str) {
        let mut response = failure(self.preamble.string("hostNodeId").unwrap(), outcome);
        response.set("workspace", self.auth.workspace);
        if let Some(sid) = self
            .preamble
            .get("resolvedTarget")
            .and_then(|t| t.string("sessionId"))
            .or_else(|| self.target.string("sessionId"))
        {
            response.set("sessionId", sid);
        }
        if outcome == "duplicate_conversation_connection" {
            response.set("retryAfterMs", 500);
        }
        let _ = self.reply.send(Err(response));
    }
}

pub enum Admission {
    Open(WeakConnectionHandle, oneshot::Sender<bool>),
    Stream {
        connection: WeakConnectionHandle,
        host: EndpointId,
        hello: Box<Hello>,
        deadline: Instant,
        reply: oneshot::Sender<Reply>,
    },
}

struct Session {
    id: String,
    handle: WeakConnectionHandle,
    authenticated: bool,
}

#[derive(Default)]
pub struct Phones {
    pub tickets: Tickets,
    sessions: Vec<Session>,
    discovery: Vec<(i64, oneshot::Sender<()>)>,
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

    pub fn retire_workspace(&mut self, generation: i64) {
        self.discovery
            .retain(|(g, stopped)| *g != generation && !stopped.is_closed());
    }

    pub fn disconnect(&self, node: &str) {
        for (_, connection) in self.live() {
            if connection.remote_id().to_string() == node {
                connection.close(0u8.into(), b"device_access_changed");
            }
        }
    }

    pub fn handle(
        &mut self,
        event: Admission,
        state: &mut State,
        peers: &HashMap<Id, Peer>,
    ) -> Option<Conversation> {
        match event {
            Admission::Open(handle, reply) => {
                let connection = handle.upgrade()?;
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
                        id: proof::uuid().ok()?,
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
                let connection = connection.upgrade()?;
                let session = self.sessions.iter_mut().find(|s| {
                    s.handle
                        .upgrade()
                        .is_some_and(|c| c.stable_id() == connection.stable_id())
                })?;
                let current = || {
                    Instant::now() < deadline
                        && !reply.is_closed()
                        && connection.close_reason().is_none()
                        && !lifecycle::stopping()
                };
                if !current() {
                    return None;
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
                        let response = hello.success(&host, &node, &grant);
                        let route = match hello.target.string("purpose") {
                            Some("list_sessions") => Some(discovery::Route::Query("sessions")),
                            Some("session_contexts") => {
                                Some(discovery::Route::Query("session_contexts"))
                            }
                            Some("review") => Some(discovery::Route::Review),
                            Some("manage_worktrees") => Some(discovery::Route::Prepare),
                            _ => None,
                        };
                        if hello.mode == "conversation" || route.is_some() {
                            let ws = state
                                .workspaces
                                .iter()
                                .find(|ws| ws.name == hello.request.workspace)?;
                            let Some(auth) = state.devices.authority(&node, ws) else {
                                let _ = reply.send(Reply::Handshake(failure(
                                    &host,
                                    "workspace_unregistered",
                                )));
                                return None;
                            };
                            if let Some(route) = route {
                                self.discovery.retain(|(_, stop)| !stop.is_closed());
                                if self.discovery.len() >= 64 {
                                    let _ = reply.send(Reply::Handshake(failure(
                                        &host,
                                        "workspace_unavailable",
                                    )));
                                    return None;
                                }
                                let (stop, stopped) = oneshot::channel();
                                self.discovery.push((ws.generation, stop));
                                let stream = discovery::Stream {
                                    auth,
                                    route,
                                    input: hello.initial_input,
                                    stopped,
                                };
                                let _ = reply.send(Reply::Discovery(response, Box::new(stream)));
                                return None;
                            }
                            // Reconstruct the closed worker envelope. Neither an advisory ID
                            // nor the one-time pairing secret belongs beyond admission.
                            let parsed = object! {"type":"volt_iroh_hello","protocol":"volt/1","mode":"conversation",
                            "workspace":ws.name.as_str(),"conversation":hello.target.clone()};
                            let initial = hello
                                .initial_input
                                .into_iter()
                                .map(|b| Value::Number(i64::from(b)))
                                .collect::<Vec<_>>();
                            let preamble = object! {"type":"relay_preamble","kind":"phone","hostNodeId":host,"relayMode":"disabled",
                            "connectionId":session.id.as_str(),"streamId":proof::uuid().ok()?,
                            "handshake":object!{"hello":parsed,"response":response,"initialInput":initial},
                            "authorization":object!{"clientNodeId":node,"allowedTools":auth.allowed_tools(),"rpcGrant":auth.rpc.clone(),
                                "workspaceName":ws.name.as_str(),"workspacePath":ws.path.as_str(),"workspaceNames":grant.names,"workspaces":grant.catalog}};
                            // End the unauthenticated deadline now. Store preparation,
                            // worker readiness and offer redemption have their own limits.
                            let (ready, opening) = oneshot::channel();
                            reply.send(Reply::Opening(opening)).ok()?;
                            return Some(Conversation {
                                auth,
                                target: hello.target,
                                preamble,
                                reply: ready,
                            });
                        }
                        response
                    }
                    Err("rpc_capability_denied") => object! {
                        "type":TYPE, "success":false, "hostNodeId":host,
                        "workspace":hello.request.workspace,
                        "error":format!("rpc_capability_denied: {}", hello.request.capability.unwrap())
                    },
                    Err(code) => failure(&host, code),
                };
                let _ = reply.send(Reply::Handshake(response));
            }
        }
        None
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
            let mut hello = Hello::parse(std::str::from_utf8(line).map_err(|_| INVALID)?)?;
            hello.initial_input.extend_from_slice(&chunk[end + 1..]);
            return Ok(hello);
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
    let mut streams = tokio::task::JoinSet::new();
    loop {
        let (mut send, mut recv) = tokio::select! {
            biased;
            _ = streams.join_next(), if !streams.is_empty() => continue,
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
                Err(code) => Reply::Handshake(failure(&host.to_string(), code)),
                Ok(hello) => {
                    let (reply, result) = oneshot::channel();
                    events
                        .try_send(Event::Phone(Admission::Stream {
                            connection: connection.weak_handle(),
                            host,
                            hello: Box::new(hello),
                            deadline,
                            reply,
                        }))
                        .ok()?;
                    tokio::select! {
                        _ = send.stopped() => return None,
                        result = result => result.ok()?,
                    }
                }
            };
            match response {
                Reply::Handshake(response) => {
                    let line = format!("{response}\n");
                    send.write_all(line.as_bytes()).await.ok()?;
                    send.finish().ok()?;
                    Some(response.get("success") == Some(&Value::Bool(true)))
                }
                Reply::Discovery(response, stream) => {
                    send.write_all(format!("{response}\n").as_bytes())
                        .await
                        .ok()?;
                    streams.spawn(stream.run(send, recv, events.clone()));
                    Some(true)
                }
                Reply::Opening(opening) => {
                    streams.spawn(async move {
                        let opened = tokio::select! {
                            _ = send.stopped() => return,
                            result = opening => result,
                        };
                        // The worker, not this endpoint, writes conversation success.
                        let response = match opened {
                            Ok(Ok(bridge)) => return bridge.run(send, recv).await,
                            Ok(Err(response)) => response,
                            Err(_) => failure(&host.to_string(), "session_unavailable"),
                        };
                        let _ = send.write_all(format!("{response}\n").as_bytes()).await;
                        let _ = send.finish();
                    });
                    Some(true)
                }
            }
        };
        match timeout_at(deadline, exchange).await {
            Ok(Some(success)) => authenticated |= success,
            _ => break,
        }
    }
    connection.close(0u8.into(), b"handshake_unavailable");
}
