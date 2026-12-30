//! One bounded volt/1 hello per stream. A connection is not a reusable
//! authorization: every stream consults the current control-loop state.
use super::{
    MAX_CONCURRENT_HANDSHAKES, MAX_CONNECTION_TASKS, StreamLimits, discovery, error_class,
    tickets::Tickets,
};
use crate::{
    control::{Event, Id, Peer, Sender},
    devices::pairing::{self, Authority, Request},
    journal, lifecycle, proof,
    relay::Bridge,
    state::{self, State},
    wire::{self, Value, object},
};
use iroh::{
    EndpointId,
    endpoint::{
        Connection, ConnectionError, ReadError, RecvStream, WeakConnectionHandle, WriteError,
    },
};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::Arc,
    time::Duration,
};
use tokio::{
    sync::oneshot,
    time::{Instant, timeout, timeout_at},
};

const MAX_LINE: usize = 16 * 1024;
const MAX_CONNECTIONS_PER_NODE: usize = 16;
const MAX_PENDING: usize = 32;
const MAX_PENDING_PER_NODE: usize = 4;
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
                direct_only: false,
                capability,
            },
        })
    }

    fn success(
        &self,
        host: &str,
        node: &str,
        grant: &pairing::Grant,
        network: &super::Network,
        host_name: Option<&str>,
    ) -> Value {
        let workspace = self.request.workspace.as_str();
        // Protocol 1 uses the same feature set on the response and remote host.
        let features = vec![
            Value::from("multi_streams.v1"),
            Value::from("conversation_streams.v1"),
            Value::from("worktrees.v1"),
            Value::from("working_directories.v1"),
            Value::from("session_runtime_state.v1"),
            Value::from("agent_options.v1"),
            Value::from("work_directory.v1"),
        ];
        let mut metadata = object! {"workspace":workspace, "hostNodeId":host, "cwd":"/workspace",
        "features":features.clone(), "workspaceNames":grant.names.clone(), "workspaces":grant.catalog.clone()};
        network.set_relay_metadata(&mut metadata);
        if let Some(name) = host_name {
            metadata.set("hostName", name);
        }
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
        "host_storage_full" => response.set("error", super::STORAGE_FULL),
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
    journal_dir: PathBuf,
    pub auth: Authority,
    pub fresh_pairing: bool,
    pub target: Value,
    pub preamble: Value,
    pub reply: oneshot::Sender<Result<Bridge, Value>>,
}

impl Conversation {
    #[cfg(test)]
    pub fn for_queue_test(
        state: &State,
        auth: Authority,
        target: Value,
        reply: oneshot::Sender<Result<Bridge, Value>>,
    ) -> Self {
        Self {
            journal_dir: state.journal_dir().to_owned(),
            auth,
            fresh_pairing: false,
            target,
            preamble: object! {"hostNodeId":"host"},
            reply,
        }
    }

    pub fn cancelled(&self) -> bool {
        self.reply.is_closed()
    }

    pub fn reject(self, outcome: &'static str) {
        // The control loop rejects an open before replying. Only the validated
        // target kind and public outcome belong here, not the ID, path or worker error.
        if !self.cancelled() && !lifecycle::stopping() {
            journal::activity(
                &self.journal_dir,
                "runtime_failure",
                Some(&self.auth.workspace),
                Some(
                    object! {"clientNodeId":self.auth.node.as_str(),"runtime":"worker",
                    "target":self.target.string("target").unwrap()},
                ),
                Some(outcome),
            );
        }
        self.send_rejection(outcome);
    }

    // A duplicate in the relay registry is not a failed worker open.
    pub fn send_rejection(self, outcome: &'static str) {
        let mut response = failure(self.preamble.string("hostNodeId").unwrap(), outcome);
        response.set("workspace", self.auth.workspace);
        // A workspace-wide failure says nothing about the identity of a saved pin.
        if outcome != "workspace_unavailable"
            && let Some(sid) = self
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
    Open {
        handle: WeakConnectionHandle,
        reply: oneshot::Sender<Option<String>>,
        authenticated: oneshot::Sender<()>,
    },
    ConnectionTaskLimit,
    TransportRejected {
        relay_endpoint: Option<EndpointId>,
        class: &'static str,
    },
    StreamRejected {
        node: EndpointId,
        connection_id: String,
        first: bool,
        class: &'static str,
    },
    HandshakeLimit {
        node: EndpointId,
        connection_id: String,
    },
    ClosedBeforeStream {
        node: EndpointId,
        connection_id: String,
    },
    Disconnected {
        node: EndpointId,
        connection_id: String,
    },
    HandshakeTimeout {
        node: EndpointId,
        connection_id: String,
        deadline: Option<Duration>,
    },
    StreamLimit {
        node: EndpointId,
        connection_id: String,
        scope: &'static str,
        limit: usize,
    },
    Stream {
        connection: WeakConnectionHandle,
        host: EndpointId,
        hello: Box<Hello>,
        deadline: Instant,
        reply: oneshot::Sender<Reply>,
    },
}

impl Admission {
    pub fn awaits_claim(&self, state: &State) -> bool {
        let Self::Stream {
            hello,
            reply,
            deadline,
            ..
        } = self
        else {
            return false;
        };
        !hello.request.direct_only
            && !reply.is_closed()
            && Instant::now() < *deadline
            && hello
                .request
                .secret_hash
                .as_deref()
                .and_then(|hash| state.pairing_claim(hash))
                .is_some_and(|claim| {
                    !super::broker::exchanged(&state.settings, claim)
                        && state
                            .settings
                            .get("relayCredentialClaim")
                            .and_then(|c| c.string("claimId"))
                            == Some(claim)
                })
    }

    pub(super) fn direct_only(&mut self) {
        if let Self::Stream { hello, .. } = self {
            hello.request.direct_only = true;
        }
    }
}

struct Session {
    id: String,
    handle: WeakConnectionHandle,
    pending: Option<oneshot::Sender<()>>,
}

struct WorkspaceStream {
    generation: i64,
    node: String,
    workspace: String,
    id: String,
    stop: oneshot::Sender<&'static str>,
}

#[derive(Default)]
pub struct Phones {
    pub(super) host_name: Option<String>,
    pub tickets: Tickets,
    pub push: crate::push::Push,
    pub broker: super::broker::Broker,
    pub host_changed: tokio::sync::watch::Sender<()>,
    sessions: Vec<Session>,
    discovery: Vec<WorkspaceStream>,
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
            .filter(|(session, _)| session.pending.is_none())
            .map(|(_, conn)| conn.remote_id())
            .collect::<HashSet<_>>()
            .len() as i64
    }

    pub fn retire_workspace(&mut self, generation: i64, keep: Option<&str>) -> i64 {
        let mut closed = 0;
        for stream in self
            .discovery
            .extract_if(.., |s| s.generation == generation && keep != Some(&s.id))
        {
            closed += i64::from(stream.stop.send("workspace_unregistered").is_ok());
        }
        closed
    }

    // Capture the admitted workspace and stream ID before closing the transport
    // drops the receivers. Only streams still active at retirement count.
    pub fn revoke_streams(&mut self, node: &str) -> Vec<(String, String)> {
        self.discovery
            .extract_if(.., |s| s.node == node)
            .filter_map(|s| s.stop.send("revoked").ok().map(|()| (s.workspace, s.id)))
            .collect()
    }

    pub fn disconnect(&self, node: &str) -> i64 {
        let mut closed = 0;
        for (_, connection) in self.live() {
            if connection.remote_id().to_string() == node {
                connection.close(0u8.into(), b"device_access_changed");
                closed += 1;
            }
        }
        closed
    }

    pub fn handle(
        &mut self,
        event: Admission,
        state: &mut State,
        peers: &HashMap<Id, Peer>,
    ) -> Option<Conversation> {
        match event {
            Admission::ConnectionTaskLimit => journal::activity(
                state.journal_dir(),
                "iroh_security_connection_limit",
                None,
                Some(object! {"limit":MAX_CONNECTION_TASKS as i64,"refused":true,"scope":"global"}),
                Some("incoming connection refused at daemon connection-task limit"),
            ),
            Admission::TransportRejected {
                relay_endpoint,
                class,
            } => {
                let mut details = object! {"phase":"transport_connect","errorClass":class};
                if let Some(endpoint) = relay_endpoint {
                    details.set("relayEndpointId", endpoint.to_string());
                }
                journal::activity(
                    state.journal_dir(),
                    "iroh_security_transport_rejected",
                    None,
                    Some(details),
                    Some("incoming transport handshake failed"),
                );
            }
            Admission::StreamRejected {
                node,
                connection_id,
                first,
                class,
            } => {
                let (phase, error) = if first {
                    (
                        "first_stream",
                        "connection failed before opening a handshake stream",
                    )
                } else {
                    ("stream_handshake", "unauthenticated stream failed")
                };
                journal::activity(
                    state.journal_dir(),
                    "iroh_security_transport_rejected",
                    None,
                    Some(
                        object! {"clientNodeId":node.to_string(),"connectionId":connection_id,
                        "phase":phase,"errorClass":class},
                    ),
                    Some(error),
                );
            }
            Admission::HandshakeLimit {
                node,
                connection_id,
            } => journal::activity(
                state.journal_dir(),
                "iroh_security_handshake_limit",
                None,
                Some(
                    object! {"clientNodeId":node.to_string(),"connectionId":connection_id,
                    "scope":"global","limit":MAX_CONCURRENT_HANDSHAKES as i64},
                ),
                Some("stream refused at concurrent handshake limit"),
            ),
            Admission::ClosedBeforeStream {
                node,
                connection_id,
            } => journal::activity(
                state.journal_dir(),
                "iroh_security_closed_before_stream",
                None,
                Some(object! {"clientNodeId":node.to_string(),"connectionId":connection_id}),
                Some("connection closed by the peer before opening a handshake stream"),
            ),
            Admission::Disconnected {
                node,
                connection_id,
            } => {
                self.sessions.retain(|session| session.id != connection_id);
                journal::activity(
                    state.journal_dir(),
                    "client_disconnected",
                    None,
                    Some(object! {"clientNodeId":node.to_string(),"connectionId":connection_id}),
                    None,
                );
            }
            Admission::HandshakeTimeout {
                node,
                connection_id,
                deadline,
            } => {
                let mut details =
                    object! {"clientNodeId":node.to_string(),"connectionId":connection_id};
                let error = if let Some(duration) = deadline {
                    details.set("timeoutMs", duration.as_millis() as i64);
                    "connection did not authenticate before the handshake deadline"
                } else {
                    "connection timed out before opening a handshake stream"
                };
                journal::activity(
                    state.journal_dir(),
                    "iroh_security_handshake_timeout",
                    None,
                    Some(details),
                    Some(error),
                );
            }
            Admission::Open {
                handle,
                reply,
                authenticated,
            } => {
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
                    let unauthenticated = usize::from(session.pending.is_some());
                    pending += unauthenticated;
                    if other.remote_id() == connection.remote_id() {
                        same += 1;
                        same_pending += unauthenticated;
                    }
                }
                if same >= MAX_CONNECTIONS_PER_NODE {
                    let _ = reply.send(None);
                    journal::activity(
                        state.journal_dir(),
                        "iroh_security_connection_limit",
                        None,
                        Some(object! {"clientNodeId":connection.remote_id().to_string(),
                        "limit":MAX_CONNECTIONS_PER_NODE as i64,"scope":"node"}),
                        Some("connection refused at per-node connection limit"),
                    );
                    return None;
                }
                let id = proof::uuid().ok()?;
                if pending >= MAX_PENDING || same_pending >= MAX_PENDING_PER_NODE {
                    let _ = reply.send(None);
                    let (scope, limit) = if pending >= MAX_PENDING {
                        ("global", MAX_PENDING)
                    } else {
                        ("node", MAX_PENDING_PER_NODE)
                    };
                    journal::activity(
                        state.journal_dir(),
                        "iroh_security_unauthenticated_connection_limit",
                        None,
                        Some(
                            object! {"clientNodeId":connection.remote_id().to_string(), "connectionId":id,
                            "limit":limit as i64,"scope":scope},
                        ),
                        Some("unauthenticated connection refused at admission limit"),
                    );
                    return None;
                }
                if reply.send(Some(id.clone())).is_ok() {
                    self.sessions.push(Session {
                        id,
                        handle,
                        pending: Some(authenticated),
                    });
                }
            }
            Admission::StreamLimit {
                node,
                connection_id,
                scope,
                limit,
            } => {
                state.record_stream_limit(&node.to_string(), &connection_id, scope, limit);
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
                // An existing client can spend another ticket without pairing again.
                // Snapshot its authority before admit_phone publishes a new grant.
                let pairing = hello.mode == "conversation"
                    && hello.request.secret_hash.is_some()
                    && state
                        .workspaces
                        .iter()
                        .find(|ws| ws.name == hello.request.workspace)
                        .is_some_and(|ws| state.devices.authority(&node, ws).is_none());
                let response = match state.admit_phone(&node, &hello.request, current) {
                    Ok(grant) => {
                        // End the connection deadline once, before journaling or
                        // publishing any discovery stream or worker open.
                        if current()
                            && let Some(authenticated) = session.pending.take()
                            && authenticated.send(()).is_ok()
                        {
                            journal::activity(
                                state.journal_dir(),
                                "client_connected",
                                None,
                                Some(
                                    object! {"clientNodeId":node.as_str(),"connectionId":session.id.as_str()},
                                ),
                                None,
                            );
                        }
                        if grant.consumed {
                            self.tickets.completed(
                                peers,
                                hello.request.secret_hash.as_deref().unwrap(),
                                &node,
                            );
                        }
                        let response = hello.success(
                            &host,
                            &node,
                            &grant,
                            &self.tickets.network,
                            self.host_name.as_deref(),
                        );
                        let route = match hello.target.string("purpose") {
                            Some("list_sessions") => Some(discovery::Route::Query("sessions")),
                            Some("session_contexts") => {
                                Some(discovery::Route::Query("session_contexts"))
                            }
                            Some("review") => Some(discovery::Route::Review),
                            Some("manage_worktrees") => Some(discovery::Route::Worktrees),
                            Some("agent_options") => Some(discovery::Route::Query("agent_options")),
                            Some("extensions") => {
                                Some(discovery::Route::Query("extension_inventory"))
                            }
                            Some("list_workspace_directories") => {
                                Some(discovery::Route::Query("workspace_directories"))
                            }
                            Some("unregister_workspace") => {
                                Some(discovery::Route::Intent("unregister_workspace"))
                            }
                            Some("code_host") => {
                                Some(discovery::Route::Intent("merge_pull_request"))
                            }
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
                                self.discovery.retain(|s| !s.stop.is_closed());
                                let (stop, stopped) = oneshot::channel();
                                let stream_id = proof::uuid().ok()?;
                                self.discovery.push(WorkspaceStream {
                                    generation: ws.generation,
                                    node,
                                    workspace: ws.name.clone(),
                                    id: stream_id.clone(),
                                    stop,
                                });
                                let stream = discovery::Stream {
                                    stream_id,
                                    auth,
                                    route,
                                    input: hello.initial_input,
                                    host_changed: self.host_changed.subscribe(),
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
                            let mut preamble = object! {"type":"relay_preamble","kind":"phone","hostNodeId":host,
                            "connectionId":session.id.as_str(),"streamId":proof::uuid().ok()?,
                            "handshake":object!{"hello":parsed,"response":response,"initialInput":initial},
                            "authorization":object!{"clientNodeId":node,"allowedTools":auth.allowed_tools(),"rpcGrant":auth.rpc.clone(),
                                "workspaceName":ws.name.as_str(),"workspacePath":ws.path.as_str(),"workspaceNames":grant.names,"workspaces":grant.catalog}};
                            self.tickets.network.set_relay_metadata(&mut preamble);
                            // Store preparation, worker readiness and offer
                            // redemption have their own limits.
                            let (ready, opening) = oneshot::channel();
                            reply.send(Reply::Opening(opening)).ok()?;
                            return Some(Conversation {
                                journal_dir: state.journal_dir().to_owned(),
                                auth,
                                fresh_pairing: pairing && grant.consumed,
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

enum HelloError {
    Invalid(&'static str),
    Read(ReadError),
}

async fn read_hello(recv: &mut RecvStream) -> Result<Hello, HelloError> {
    let mut line = Vec::new();
    while let Some(chunk) = recv
        .read_chunk(MAX_LINE + 2 - line.len())
        .await
        .map_err(HelloError::Read)?
    {
        if let Some(end) = chunk.iter().position(|b| *b == b'\n') {
            line.extend_from_slice(&chunk[..end]);
            let line = line.strip_suffix(b"\r").unwrap_or(&line);
            if line.len() > MAX_LINE {
                return Err(HelloError::Invalid(INVALID));
            }
            let mut hello = std::str::from_utf8(line)
                .map_err(|_| INVALID)
                .and_then(Hello::parse)
                .map_err(HelloError::Invalid)?;
            hello.initial_input.extend_from_slice(&chunk[end + 1..]);
            return Ok(hello);
        }
        line.extend_from_slice(&chunk);
        if line.len() > MAX_LINE && !(line.len() == MAX_LINE + 1 && line.last() == Some(&b'\r')) {
            break;
        }
    }
    Err(HelloError::Invalid(INVALID))
}

pub(super) async fn serve(
    connection: Connection,
    host: EndpointId,
    events: Sender,
    limits: Arc<StreamLimits>,
    handshake_timeout: Duration,
) {
    let (reply, allowed) = oneshot::channel();
    let (authenticated, mut confirmed) = oneshot::channel();
    let _ = events.try_send(Event::Phone(Admission::Open {
        handle: connection.weak_handle(),
        reply,
        authenticated,
    }));
    let Ok(Ok(Some(connection_id))) = timeout(handshake_timeout, allowed).await else {
        connection.close(0u8.into(), b"connection_limit");
        return;
    };
    let first = Instant::now() + handshake_timeout;
    let node = connection.remote_id();
    let mut pending = true;
    let mut accepted_stream = false;
    let mut close_when_idle = false;
    let mut streams = tokio::task::JoinSet::<Option<&'static str>>::new();
    // None is reserved for Volt's deadline; transport timeouts carry a typed reason.
    let reason = loop {
        if close_when_idle && streams.is_empty() {
            connection.close(0u8.into(), b"done");
            break Some(ConnectionError::LocallyClosed);
        }
        let (mut send, mut recv) = tokio::select! {
            biased;
            result = &mut confirmed, if pending => {
                if result.is_err() {
                    // The control loop may have pruned a closed connection on a new accept.
                    break Some(connection.close_reason().unwrap_or(ConnectionError::LocallyClosed));
                }
                pending = false;
                continue;
            }
            result = streams.join_next(), if !streams.is_empty() => {
                if pending && let Some(Ok(Some(class))) = result {
                    let _ = events.try_send(Event::Phone(Admission::StreamRejected {
                        node, connection_id: connection_id.clone(), first: false, class,
                    }));
                }
                continue;
            }
            _ = tokio::time::sleep_until(first), if pending => {
                // The control loop can authenticate between the two polls. Seal
                // its sender before deciding which of the two events won.
                confirmed.close();
                if confirmed.try_recv().is_ok() {
                    pending = false;
                    continue;
                }
                break connection.close_reason();
            }
            result = connection.accept_bi() => match result {
                Ok(stream) => stream,
                Err(error) => break Some(error),
            },
        };
        accepted_stream = true;
        let permit = match limits.try_acquire(node) {
            Ok(permit) => permit,
            Err((scope, limit)) => {
                let _ = send.reset(0u8.into());
                let _ = recv.stop(0u8.into());
                // Use the same connection ID as accepted streams, even when this
                // was the last stream and the connection closes before dispatch.
                let _ = events.try_send(Event::Phone(Admission::StreamLimit {
                    node,
                    connection_id: connection_id.clone(),
                    scope,
                    limit,
                }));
                close_when_idle = true;
                continue;
            }
        };
        let Ok(handshake) = limits.handshakes.clone().try_acquire_owned() else {
            let _ = send.reset(0u8.into());
            let _ = recv.stop(0u8.into());
            let _ = events.try_send(Event::Phone(Admission::HandshakeLimit {
                node,
                connection_id: connection_id.clone(),
            }));
            continue;
        };
        let deadline = if pending {
            first
        } else {
            Instant::now() + handshake_timeout
        };
        let connection = connection.weak_handle();
        let events = events.clone();
        // A slow hello must not hide sibling streams from admission. One task
        // owns both stream permits through discovery, worker opening and relay.
        streams.spawn(async move {
            let _active = permit;
            // Connection loss is reported by accept_bi, not once per sibling.
            // Keep the invalid-hello reply for a reset of just the read half.
            let mut failed = None;
            let exchange = async {
                let hello = match read_hello(&mut recv).await {
                    Ok(hello) => hello,
                    Err(error) => {
                        let code = match error {
                            HelloError::Invalid(code) => code,
                            HelloError::Read(error) => {
                                failed = match error {
                                    ReadError::Reset(code) if code != 0u8.into() => Some("closed"),
                                    ReadError::ZeroRttRejected => Some("other"),
                                    _ => None,
                                };
                                INVALID
                            }
                        };
                        return Some(Reply::Handshake(failure(&host.to_string(), code)));
                    }
                };
                let (reply, result) = oneshot::channel();
                events
                    .try_send(Event::Phone(Admission::Stream {
                        connection,
                        host,
                        hello: Box::new(hello),
                        deadline,
                        reply,
                    }))
                    .ok()?;
                result.await.ok()
            };
            let response = tokio::select! {
                stop = send.stopped() => return match stop {
                    Ok(Some(code)) if code != 0u8.into() => Some("closed"),
                    _ => None,
                },
                result = timeout_at(deadline, exchange) => result.ok().flatten()?,
            };
            drop(handshake);
            if let Reply::Handshake(line) | Reply::Discovery(line, _) = &response {
                match timeout_at(deadline, send.write_all(format!("{line}\n").as_bytes())).await {
                    Ok(Ok(())) => (),
                    Ok(Err(WriteError::Stopped(code))) if code != 0u8.into() => {
                        return Some("closed");
                    }
                    Ok(Err(WriteError::ZeroRttRejected)) => return Some("other"),
                    _ => return failed,
                }
            }
            match response {
                Reply::Handshake(_) => {
                    let _ = send.finish();
                }
                Reply::Discovery(_, stream) => stream.run(send, recv, events).await,
                Reply::Opening(opening) => {
                    let opened = tokio::select! {
                        _ = send.stopped() => return None,
                        result = opening => result,
                    };
                    // The worker, not this endpoint, writes conversation success.
                    let response = match opened {
                        Ok(Ok(bridge)) => {
                            bridge.run(send, recv).await;
                            return None;
                        }
                        Ok(Err(response)) => response,
                        Err(_) => failure(&host.to_string(), "session_unavailable"),
                    };
                    let _ = send.write_all(format!("{response}\n").as_bytes()).await;
                    let _ = send.finish();
                }
            }
            failed
        });
    };
    // A successful authentication send always has a matching client_connected,
    // even when accept_bi finished before we could poll the receiver again.
    if pending && !confirmed.is_terminated() {
        confirmed.close();
        pending = confirmed.try_recv().is_err();
    }
    if reason.is_none() {
        connection.close(0u8.into(), b"handshake_timeout");
    }
    streams.shutdown().await;
    let terminal = match reason {
        _ if !pending => Admission::Disconnected {
            node,
            connection_id,
        },
        None => Admission::HandshakeTimeout {
            node,
            connection_id,
            deadline: Some(handshake_timeout),
        },
        Some(ConnectionError::LocallyClosed) => return,
        Some(ConnectionError::TimedOut) if !accepted_stream => Admission::HandshakeTimeout {
            node,
            connection_id,
            deadline: None,
        },
        Some(error) if !accepted_stream && error_class(&error) == "closed" => {
            Admission::ClosedBeforeStream {
                node,
                connection_id,
            }
        }
        Some(ConnectionError::ApplicationClosed(close)) if close.error_code == 0u8.into() => return,
        Some(error) => Admission::StreamRejected {
            node,
            connection_id,
            first: !accepted_stream,
            class: error_class(&error),
        },
    };
    if !lifecycle::stopping() {
        let _ = events.try_send(Event::Phone(terminal));
    }
}
