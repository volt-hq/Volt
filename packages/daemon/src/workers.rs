//! The event loop is the sole owner of worker, open and relay assignments.
//! Keep a retiring assignment until the process exits, not just until EOF.
use crate::{
    control::{Id, Peer, error},
    instance::{self, Instance},
    journal,
    lifecycle::Tree,
    proof,
    relay::Relays,
    spawn::{self, Environment, Spawn},
    state::{State, Workspace, directory, valid_reference},
    store,
    wire::{Value, object, send},
};
use std::{
    collections::{HashMap, HashSet},
    ffi::OsString,
    io,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

mod access;
mod findings;
pub(crate) mod jobs;
mod phone;
mod placement;
use placement::{Handoff, Retry, Waiting};
#[cfg(test)]
mod tests;
mod worktrees;

const CAPACITY: usize = 6;
const MAX_HOSTED: usize = 256;
const OPEN_TIMEOUT: Duration = Duration::from_secs(90);
pub const EXIT_TIMEOUT: Duration = Duration::from_secs(75);

type Peers = HashMap<Id, Peer>;

pub fn valid_session(s: &str) -> bool {
    let bytes = s.as_bytes();
    s.len() <= 512
        && bytes.first().is_some_and(u8::is_ascii_alphanumeric)
        && bytes.last().is_some_and(u8::is_ascii_alphanumeric)
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(b))
}

fn place(
    instance: &Instance,
    state: &mut State,
    cwd: &str,
    request: &Value,
    env: &Environment,
) -> Result<Workspace, Value> {
    let id = request.string("id").unwrap_or_default();
    let dir = Path::new(cwd);
    if let Some(ws) = state.placement(cwd) {
        return Ok(ws.clone());
    }
    let agent = instance.dir.parent().unwrap();
    let real = agent.canonicalize().ok();
    let agents = [Some(agent), real.as_deref()];
    let home = std::env::home_dir();
    let homes = [
        home.as_deref(),
        env.get("HOME").map(Path::new),
        env.get("USERPROFILE").map(Path::new),
    ];
    let reason = if dir.parent().is_none() {
        Some("root")
    } else if agents.iter().flatten().any(|p| p.starts_with(dir)) {
        Some("contains_agent_dir")
    } else if agents.iter().flatten().any(|p| dir.starts_with(p)) {
        Some("inside_agent_dir")
    } else if homes.iter().flatten().any(|p| p.starts_with(dir)) {
        Some("home")
    } else {
        None
    };
    let local = match request.get("workspaceRegistration") {
        Some(Value::String(v)) if v == "local" => true,
        Some(Value::String(v)) if v == "shared" => false,
        None => {
            if let Some(reason) = reason {
                return Err(
                    object! {"type":"workspace_confirmation_required","id":id,"directory":cwd,"reason":reason},
                );
            }
            false
        }
        _ => return Err(error(id, "invalid_request", "Invalid registration")),
    };
    let base = dir
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("workspace");
    let mut name = base.to_owned();
    for i in 2.. {
        if !state
            .workspaces
            .iter()
            .any(|ws| ws.name.to_lowercase() == name.to_lowercase())
        {
            break;
        }
        name = format!("{base}-{i}");
    }
    state
        .register(&name, cwd, local)
        .map_err(|code| error(id, code, "Could not register workspace"))
}

struct Open {
    from: Id,
    id: String,
    client_key: String,
    session_id: String,
    requested_store: Option<RequestedStore>,
    spawned: bool,
    attached: bool,
    resumed: bool,
    session_options: Value,
    config: Value,
    model_scope: Option<Value>,
    // Prompt id seen by the TUI -> request id on this worker connection.
    questions: HashMap<String, String>,
}
// Explicit stores are constraints, not hints. A pending create may only learn
// its final store from the worker after resolving project settings.
struct RequestedStore {
    path: PathBuf,
    reference: Option<Value>,
    create: bool,
}

impl Open {
    fn check_store(&self, session: &Session) -> Result<(), Value> {
        let Some(expected) = &self.requested_store else {
            return Ok(());
        };
        let reference = session.reference(&self.session_id);
        let pending = session.opening() && session.id == self.session_id;
        let actual = reference
            .and_then(|r| r.string("sessionDirectory"))
            .or_else(|| {
                pending
                    .then(|| session.spec.get("session")?.string("sessionDir"))
                    .flatten()
            });
        let same_path = actual.is_some_and(|dir| {
            let path = Path::new(dir);
            path == expected.path
                || path
                    .canonicalize()
                    .is_ok_and(|p| expected.path.canonicalize().as_ref().ok() == Some(&p))
        });
        if (same_path || (pending && actual.is_none()))
            && reference
                .zip(expected.reference.as_ref())
                .is_none_or(|(a, b)| {
                    a.get("storeId") == b.get("storeId")
                        && a.get("sessionGeneration") == b.get("sessionGeneration")
                })
        {
            return Ok(());
        }
        Err(error(
            &self.id,
            if expected.create {
                "session_exists"
            } else {
                "conversation_in_use"
            },
            "This session ID is already hosted from a different store or generation",
        ))
    }
}

struct Claim {
    id: String,
    active: bool,
    // The exact log at admission. A --no-session group may hold both
    // stored claims and sessions present only in the worker's memory.
    reference: Option<Value>,
}
struct Session {
    id: String,
    pending: Option<Open>,
    phones: Vec<crate::iroh_transport::Conversation>,
    // A phone's turn may outlive its stream. Keep its membership until release.
    phone_clients: HashSet<String>,
    phone_drain: Option<access::GroupDrain>,
    _checkout: Option<std::fs::File>,
    dispatched: bool,
    // Client cancellation drains waiters, not the worker's outstanding reply.
    opening: bool,
    waiters: Vec<Open>,
    claims: Vec<Claim>,
    spec: Value,
    started: Instant,
    active: bool,
    idle_since: Option<Instant>,
    closing: Option<(String, Instant, bool)>,
    process_required: bool,
    handoff: Handoff,
}
impl Session {
    fn busy(&self) -> bool {
        self.active || self.claims.iter().any(|claim| claim.active)
    }
    fn opening(&self) -> bool {
        self.opening
    }
    fn released(&self, state: &mut State, workspace: &Workspace, sid: &str) {
        // A forced drain must keep its exact removal snapshot, and a handoff
        // continues in another worker without starting a retention deadline.
        if self.handoff == Handoff::None && !matches!(self.closing, Some((_, _, true))) {
            state.runtime_disposed(workspace, sid, self.spec.string("root"));
        }
    }
    fn ids(&self) -> impl Iterator<Item = &str> {
        std::iter::once(self.id.as_str()).chain(self.claims.iter().map(|c| c.id.as_str()))
    }
    fn owns(&self, id: &str) -> bool {
        self.ids().any(|s| s == id)
    }
    fn reference(&self, id: &str) -> Option<&Value> {
        if self.id == id {
            return self.spec.get("session").filter(|r| valid_reference(r));
        }
        self.claims.iter().find(|c| c.id == id)?.reference.as_ref()
    }
    fn fail(&mut self, peers: &Peers, code: &str, message: &str) {
        for open in self.phones.drain(..) {
            open.reject(phone::failure_outcome(code));
        }
        for open in self
            .pending
            .take()
            .into_iter()
            .chain(self.waiters.drain(..))
        {
            if let Some(peer) = peers.get(&open.from) {
                peer.send(error(&open.id, code, message));
            }
        }
    }
    fn close(&mut self, peer: &Peer, force: bool, dir: &Path) -> bool {
        if self
            .closing
            .as_ref()
            .is_some_and(|(_, _, forced)| *forced || !force)
        {
            return true;
        }
        if force {
            self.handoff = Handoff::None;
        }
        let Ok(id) = proof::uuid() else { return false };
        let reason = if force { "authority" } else { "retention" };
        journal::activity(
            dir,
            "worker_close",
            self.spec.get("workspace").and_then(|ws| ws.string("name")),
            Some(
                object! {"workerId":self.spec.string("workerId").unwrap(),"sessionId":self.id.as_str(),"reason":reason,"force":force,"requested":true},
            ),
            None,
        );
        peer.send(object! {"type":"worker_close","sessionId":self.id.as_str(),"closeId":id.as_str(),"reason":reason,"force":force});
        self.closing = Some((id, Instant::now(), force));
        true
    }
}
struct Worker {
    id: String,
    origin: &'static str,
    token: Option<String>,
    process: Child,
    tree: Tree,
    dir: PathBuf,
    log: String,
    connection: Option<Id>,
    // Readiness belongs to the process, not to its current set of groups.
    ready: bool,
    stopping: Option<Instant>,
    stop_id: Option<String>,
    authority_lost: bool,
    announced: Option<(String, Option<String>)>,
    workspace: Workspace,
    config: Value,
    env: Environment,
    exclusive: Option<String>,
    sessions: Vec<Session>,
    refused_claims: HashSet<String>,
    pins: HashMap<String, std::fs::File>,
}

impl Worker {
    fn launch(
        command: &[OsString],
        instance: &Instance,
        workspace: Workspace,
        origin: &'static str,
        config: Value,
        env: Environment,
        exclusive: Option<String>,
    ) -> io::Result<Self> {
        let Some((exe, args)) = command.split_first() else {
            return Err(io::Error::other("no worker executable configured"));
        };
        let id = format!("w-{}", proof::uuid()?);
        let token = proof::token()?;
        let logs = instance.dir.join("workers");
        instance::private_dir(&logs)?;
        let log = logs.join(format!("{id}.log"));
        let output = instance::file().create_new(true).append(true).open(&log)?;
        let scratch = instance.dir.parent().unwrap().join("tmp");
        instance::private_dir(&scratch)?;
        let mut cmd = Command::new(exe);
        cmd.args(args)
            .args(["daemon", "worker"])
            .current_dir(&workspace.path)
            .env_clear()
            .envs(&env)
            .env("VOLT_CODING_AGENT_DIR", instance.dir.parent().unwrap())
            .env("VOLT_SYSTEM_TEMP_DIR", scratch)
            .env_remove("VOLT_SCRATCH_DIR")
            .stdin(Stdio::piped())
            .stdout(output.try_clone()?)
            .stderr(output);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        let mut process = cmd.spawn()?;
        let tree = Tree::attach(&process).inspect_err(|_| {
            let _ = process.kill();
            let _ = process.wait();
        })?;
        let bootstrap = object! {"workerId":id.as_str(),"workerToken":token.as_str(),"socketPath":instance.socket.as_str()};
        if let Err(e) = send(&mut process.stdin.take().unwrap(), &bootstrap) {
            let _ = process.kill();
            let _ = process.wait();
            return Err(e);
        }
        Ok(Self {
            id,
            origin,
            token: Some(token),
            process,
            tree,
            dir: instance.dir.clone(),
            log: log.to_string_lossy().into_owned(),
            connection: None,
            ready: false,
            stopping: None,
            stop_id: None,
            authority_lost: false,
            announced: None,
            workspace,
            config,
            env,
            exclusive,
            sessions: Vec::new(),
            refused_claims: HashSet::new(),
            pins: HashMap::new(),
        })
    }
    fn event(&self, kind: &'static str, session: Option<&str>, failure: Option<&str>) {
        let mut details = object! {"workerId":self.id.as_str()};
        if let Some(sid) = session {
            details.set("sessionId", sid);
        }
        journal::activity(
            &self.dir,
            kind,
            Some(&self.workspace.name),
            Some(details),
            failure,
        );
    }
    fn live(&self) -> bool {
        self.ready && self.stopping.is_none()
    }
    fn fail_pending(&mut self, peers: &Peers, code: &str, message: &str) {
        for session in &mut self.sessions {
            session.fail(peers, code, message);
        }
    }
    fn force_stop(&mut self) {
        if !self.tree.terminate() {
            let _ = self.process.kill();
        }
    }
    fn stop(&mut self, peers: &Peers, reason: &str) {
        if self.stopping.is_some() && (reason != "authority" || self.authority_lost) {
            return;
        }
        self.authority_lost = reason == "authority";
        self.stopping.get_or_insert_with(Instant::now);
        let force = !self.sessions.is_empty() || reason != "retention";
        journal::activity(
            &self.dir,
            "worker_stop",
            Some(&self.workspace.name),
            Some(object! {"workerId":self.id.as_str(),"reason":reason,"force":force}),
            None,
        );
        self.token = None;
        if let Some(peer) = self.connection.and_then(|id| peers.get(&id)) {
            let stop = proof::uuid().unwrap_or_else(|_| format!("{}-{reason}", self.id));
            peer.send(
                object! {"type":"worker_stop","stopId":stop.as_str(),"force":force,"reason":reason},
            );
            self.stop_id = Some(stop);
        } else {
            self.force_stop();
        }
    }
    fn retain(&mut self, peers: &Peers, relays: &Relays, ttl: Duration) {
        let Some(id) = self.connection else {
            return;
        };
        let Some(peer) = peers.get(&id) else {
            return;
        };
        let ttl = if self.exclusive.is_some() {
            Duration::from_secs(10)
        } else {
            ttl
        };
        let mut hung = false;
        let isolated = self.isolated();
        for session in &mut self.sessions {
            if let Some((_, since, _)) = &session.closing {
                hung |= since.elapsed() >= OPEN_TIMEOUT;
            } else if session.opening() || session.busy() {
                session.idle_since = None;
            } else if isolated && session.process_required && session.claims.is_empty() {
                // Local streams reconnect; a process-scoped resume waits for writer release.
                if session.close(peer, false, &self.dir) {
                    session.handoff = Handoff::Requested;
                }
            } else if session.ids().any(|sid| relays.count(id, Some(sid)) > 0) {
                session.idle_since = None;
            } else if session
                .idle_since
                .get_or_insert_with(Instant::now)
                .elapsed()
                >= ttl
            {
                session.close(peer, false, &self.dir);
            }
        }
        if hung {
            self.stop(peers, "retention");
        }
    }
    fn offer(&self, session: &Session, open: Open, peers: &Peers, relays: &mut Relays) {
        let Some(peer) = peers.get(&open.from) else {
            return;
        };
        let Some(connection) = self.connection else {
            return;
        };
        if let Err(refusal) = open.check_store(session) {
            return peer.send(refusal);
        }
        let mut preamble = object! {"type":"relay_preamble","kind":"local","sessionId":open.session_id.as_str(),"clientKey":open.client_key};
        if let Some(scope) = open.model_scope {
            preamble.set("modelScopePatterns", scope);
        }
        if open.attached
            && open
                .session_options
                .fields()
                .is_some_and(|options| !options.is_empty())
        {
            preamble.set("apply", open.session_options);
        }
        let mut ignored = vec![];
        if open.attached {
            for &key in spawn::CONFIG_KEYS {
                if open.config.get(key) != self.config.get(key) {
                    ignored.push(Value::from(key));
                }
            }
        }
        let mut response = object! {"type":"conversation_opened", "id":open.id.as_str(),"sessionId":open.session_id.as_str(),
        "selection":if open.resumed {"resumed"}else{"created"},"workspaceName":self.workspace.name.as_str(),"spawned":open.spawned,"ignoredOptions":ignored};
        if self.workspace.local {
            response.set("localOnly", true);
        }
        if let Some(dir) = session
            .reference(&open.session_id)
            .and_then(|r| r.string("sessionDirectory"))
        {
            response.set("sessionDir", dir);
        }
        if relays
            .ticket(
                open.from,
                (connection, &self.id),
                &self.workspace.name,
                &open.session_id,
                preamble,
                &mut response,
            )
            .is_err()
        {
            return peer.send(error(
                &open.id,
                "internal_error",
                "Could not issue relay ticket",
            ));
        }
        peer.send(response);
    }
}

// A worker reports the complete identity of a log it created. Keep that
// identity, not the worker's environment or trust, for a later reopen in
// this daemon epoch. The next worker must re-acquire and validate that log.
struct Stored {
    reference: Value,
    cwd: String,
    generation: Option<i64>,
}

struct Retirement {
    reply: Option<(Id, String)>,
    drain: Option<(Id, String, Instant)>,
    name: String,
    generation: i64,
    path: String,
}

#[derive(Default)]
pub struct Registry {
    pub checkouts: jobs::Queue,
    stored: HashMap<String, Stored>,
    chat_leases: Vec<findings::Lease>,
    preparing: Vec<phone::Preparation>,
    deferred_phones: Vec<phone::Deferred>,
    access_changes: Vec<access::AccessChange>,
    retiring: Vec<Retirement>,
    waiting: Vec<Waiting>,
    retries: Vec<Retry>,
    workers: Vec<Worker>,
    pub command: Vec<OsString>,
    pub relays: Relays,
}
impl Registry {
    pub fn empty(&self) -> bool {
        self.workers.is_empty() && self.preparing.is_empty() && self.deferred_phones.is_empty()
    }
    // Resolve a child or moved session to its group. A retention stop keeps
    // the original kill deadline, but does not supersede an authority close.
    pub fn close_conversation(&mut self, peers: &Peers, generation: i64, sid: &str) {
        let Some(worker) = self.workers.iter_mut().find(|w| {
            w.workspace.generation == generation && w.sessions.iter().any(|s| s.owns(sid))
        }) else {
            return;
        };
        if worker.authority_lost {
            return;
        }
        if (worker.live() || worker.stopping.is_some())
            && let Some(peer) = worker.connection.and_then(|id| peers.get(&id))
            && let Some(group) = worker.sessions.iter_mut().find(|s| s.owns(sid))
        {
            group.fail(peers, "not_hosted", "Conversation authority changed");
            if group.close(peer, true, &worker.dir) {
                return;
            }
        }
        worker.fail_pending(peers, "not_hosted", "Conversation authority changed");
        worker.stop(peers, "authority");
    }
    pub fn unregister(&mut self, peers: &Peers, from: Id, id: &str, workspace: &Workspace) {
        self.retire(peers, workspace, Some((from, id.to_owned())), None);
    }
    pub fn retire(
        &mut self,
        peers: &Peers,
        workspace: &Workspace,
        reply: Option<(Id, String)>,
        keep: Option<(Id, String)>,
    ) -> i64 {
        let mut retired = 0;
        self.stored
            .retain(|_, s| s.generation != Some(workspace.generation));
        for worker in self
            .workers
            .iter_mut()
            .filter(|w| w.workspace.generation == workspace.generation)
        {
            retired += 1;
            worker.fail_pending(
                peers,
                "workspace_unregistered",
                "The workspace was unregistered",
            );
            if let Some(connection) = worker.connection {
                let relay = keep
                    .as_ref()
                    .filter(|(id, _)| *id == connection)
                    .map(|(_, key)| key.as_str());
                self.relays.fence(connection, peers, relay);
                if relay.is_some() {
                    // serve-phone ends this stream immediately after writing the acknowledgement.
                    continue;
                }
            }
            worker.stop(peers, "authority");
        }
        self.retiring.push(Retirement {
            reply,
            drain: keep.map(|(id, key)| (id, key, Instant::now())),
            name: workspace.name.clone(),
            generation: workspace.generation,
            path: workspace.path.clone(),
        });
        retired
    }
    pub fn registered(&mut self, workspace: &Workspace) {
        for w in &mut self.workers {
            if w.workspace.generation == workspace.generation {
                w.workspace = workspace.clone();
            }
        }
    }
    // ID-only bindings can block removal, but cannot authorize stopping a
    // conversation in another checkout, even within the same workspace.
    pub fn checkout_groups(&self, generation: i64, path: &str) -> (Vec<String>, usize) {
        let mut groups = Vec::new();
        let mut streams = 0;
        for worker in self
            .workers
            .iter()
            .filter(|w| w.workspace.generation == generation)
        {
            for session in worker
                .sessions
                .iter()
                .filter(|s| s.spec.string("root") == Some(path))
            {
                groups.push(session.id.clone());
                if let Some(connection) = worker.connection {
                    for id in session.ids() {
                        streams += self.relays.remote_count(connection, Some(id));
                    }
                }
            }
        }
        (groups, streams)
    }
    pub fn checkout_busy(&self, path: &str, bound: &[Value]) -> bool {
        self.workers.iter().any(|w| {
            w.sessions.iter().any(|s| {
                s.spec.string("root") == Some(path)
                    || bound
                        .iter()
                        .any(|id| id.text().is_some_and(|sid| s.owns(sid)))
            })
        })
    }
    pub fn fenced(&self, name: &str) -> bool {
        self.retiring.iter().any(|w| w.name == name)
    }
    #[cfg(test)]
    fn status(&self) -> Vec<Value> {
        self.status_for(None)
    }
    pub fn status_for(&self, session: Option<&str>) -> Vec<Value> {
        self.workers.iter().map(|w| {
            let state = if w.stopping.is_some() {"retiring"} else if w.live() {"live"} else {"starting"};
            let counts = |sid: Option<&str>| {
                let remote = w.connection.map_or(0, |id| self.relays.remote_count(id, sid));
                let local = w.connection.map_or(0, |id| self.relays.count(id, sid)) - remote;
                object!{"local":local as i64,"remote":remote as i64}
            };
            let mut row = object!{"workerId":w.id.as_str(),"state":state,"pid":i64::from(w.process.id()),"origin":w.origin,"workspaceName":w.workspace.name.as_str(),
                "sessionIds":w.sessions.iter().flat_map(Session::ids).map(Value::from).collect::<Vec<_>>(), "logPath":w.log.as_str(),"clients":counts(None)};
            if let Some(sid) = session.filter(|sid| w.sessions.iter().any(|s| s.owns(sid))) {
                let mut clients = counts(Some(sid));
                clients.set("sessionId", sid);
                row.set("sessionClients", clients);
            }
            row
        }).collect()
    }
    pub fn open(
        &mut self,
        instance: &Instance,
        state: &mut State,
        peers: &Peers,
        from: Id,
        request: &Value,
    ) -> Result<(), Value> {
        self.open_prepared(instance, state, peers, from, request, None)
    }
    fn open_prepared(
        &mut self,
        instance: &Instance,
        state: &mut State,
        peers: &Peers,
        from: Id,
        request: &Value,
        prepared: Option<(&Value, Option<String>)>,
    ) -> Result<(), Value> {
        let id = request.string("id").unwrap_or_default();
        let invalid = || error(id, "invalid_request", "Invalid conversation open");
        let preflight = request.string("type") == Some("project_trust_preflight");
        let Spawn {
            key,
            cwd,
            env,
            config,
            options,
            persist,
            scope,
            terminal,
        } = Spawn::parse(request, instance.dir.parent().unwrap()).ok_or_else(invalid)?;
        let mut cwd = directory(cwd).ok_or_else(invalid)?;
        let new = object! {"kind":"new"};
        let target = if preflight {
            if !persist
                || !request.only(&["type", "id", "spawn", "clientKey", "workspaceRegistration"])
            {
                return Err(invalid());
            }
            &new
        } else {
            if !request.only(&[
                "type",
                "id",
                "target",
                "spawn",
                "clientKey",
                "workspaceRegistration",
                "projectTrust",
                "cause",
            ]) {
                return Err(invalid());
            }
            request.get("target").ok_or_else(invalid)?
        };
        if let Some(cause) = request.get("cause")
            && (!cause.only(&["reason", "previous"])
                || !matches!(cause.string("reason"), Some("new" | "resume" | "fork"))
                || cause.get("previous").is_some_and(|p| {
                    !p.only(&["sessionId", "sessionDir"])
                        || !p.string("sessionId").is_some_and(valid_session)
                        || p.get("sessionDir")
                            .is_some_and(|v| !v.text().is_some_and(spawn::absolute))
                }))
        {
            return Err(invalid());
        }
        let mut attached = match target.string("kind") {
            Some("new") if target.only(&["kind", "sessionId", "sessionDir"]) => false,
            Some("session")
                if target.only(&["kind", "sessionId", "sessionDir", "cwdOverride"])
                    && target
                        .get("cwdOverride")
                        .is_none_or(|v| v.text().is_some_and(spawn::absolute)) =>
            {
                true
            }
            Some("fork")
                if persist
                    && target.only(&["kind", "sessionId", "sessionDir", "source"])
                    && target.get("source").is_some_and(|s| {
                        s.only(&["sessionId", "sessionDir"])
                            && s.string("sessionId").is_some_and(valid_session)
                            && s.get("sessionDir")
                                .is_none_or(|v| v.text().is_some_and(spawn::absolute))
                    }) =>
            {
                false
            }
            _ => return Err(invalid()),
        };
        let override_dir = target.string("cwdOverride");
        if !attached && !persist && target.get("sessionId").is_some() {
            return Err(invalid());
        }
        if let Some(dir) = target.get("sessionDir")
            && !dir.text().is_some_and(spawn::absolute)
        {
            return Err(invalid());
        }
        let sid = match target.get("sessionId") {
            Some(Value::String(s)) if valid_session(s) => s.clone(),
            None if !attached => proof::uuid().map_err(|_| invalid())?,
            _ => return Err(invalid()),
        };
        let hosted = self
            .workers
            .iter()
            .position(|w| w.sessions.iter().any(|s| s.owns(&sid)));
        let default_dir = instance.dir.parent().unwrap().join("sessions");
        let store_dir = target
            .string("sessionDir")
            .map(Path::new)
            .unwrap_or(&default_dir);
        let fork_source = if let Some(source) = target.get("source") {
            let dir = source
                .string("sessionDir")
                .map(Path::new)
                .unwrap_or(&default_dir);
            let reference =
                store::reference(&self.command, dir, source.string("sessionId").unwrap())
                    .ok_or_else(|| {
                        error(id, "session_not_found", "No such conversation to fork")
                    })?;
            if hosted.is_some() || store::reference(&self.command, store_dir, &sid).is_some() {
                return Err(error(
                    id,
                    "session_exists",
                    "A conversation with that id exists",
                ));
            }
            Some(reference)
        } else {
            None
        };
        let mut review_home = None;
        let cold = if hosted.is_none()
            && fork_source.is_none()
            && override_dir.is_none()
            && (attached
                || (target.get("sessionId").is_some() && target.get("sessionDir").is_some()))
        {
            if let Some(loc) = store::for_restore(&self.command, store_dir, &sid) {
                if attached || loc.cwd == cwd {
                    if let Some((reference, home)) = prepared {
                        if loc.reference != *reference {
                            return Err(error(
                                id,
                                "conversation_in_use",
                                "Session changed during checkout recovery",
                            ));
                        }
                        review_home = home;
                    } else if state.checkout(&loc.cwd).is_some_and(|t| {
                        t.get("checkoutArchive").is_some() || crate::state::review::recorded(t)
                    }) {
                        return self
                            .checkouts
                            .resume(state, loc, from, request)
                            .map_err(|code| error(id, code, "Could not restore checkout"));
                    } else {
                        review_home = state
                            .prepare_checkout(&loc.cwd, &loc, self)
                            .map_err(|code| error(id, code, "Could not restore checkout"))?;
                    }
                }
                Some(Stored {
                    generation: state.placement(&loc.cwd).map(|ws| ws.generation),
                    cwd: loc.cwd,
                    reference: loc.reference,
                })
            } else {
                None
            }
        } else {
            None
        };
        let stored = cold.as_ref().or_else(|| {
            self.stored.get(&sid).filter(|s| {
                s.reference.string("sessionDirectory").map(Path::new) == Some(store_dir)
            })
        });
        if !attached
            && fork_source.is_none()
            && target.get("sessionDir").is_some()
            && let Some(s) = stored
        {
            if s.cwd != cwd {
                return Err(error(
                    id,
                    "session_exists",
                    "That session belongs to another directory",
                ));
            }
            attached = true;
        }
        // An unqualified move may name an in-memory or project-store log.
        // Bind it to the default store only if that log actually exists there.
        let requested_store = hosted.and_then(|_| {
            let reference = store::reference(&self.command, store_dir, &sid);
            (target.get("sessionDir").is_some() || reference.is_some()).then(|| RequestedStore {
                path: store_dir.to_owned(),
                reference,
                create: target.string("kind") == Some("new"),
            })
        });
        let mut open = Open {
            requested_store,
            from,
            id: id.to_owned(),
            session_id: sid.clone(),
            client_key: key.to_owned(),
            spawned: false,
            attached: hosted.is_some(),
            resumed: attached || hosted.is_some(),
            session_options: options.clone(),
            config: config.clone(),
            model_scope: scope.cloned(),
            questions: HashMap::new(),
        };
        if let Some(worker) = hosted {
            let w = &mut self.workers[worker];
            let index = w.sessions.iter().position(|s| s.owns(&sid)).unwrap();
            let s = &mut w.sessions[index];
            if w.exclusive.as_ref().is_some_and(|owner| owner != key)
                || s.spec
                    .get("session")
                    .is_some_and(|session| session.get("trustPreflight").is_some())
            {
                return Err(error(
                    id,
                    "conversation_in_use",
                    "Conversation is unavailable to this client",
                ));
            }
            open.check_store(s)?;
            if w.stopping.is_some() || s.closing.is_some() {
                if self.waiting.len() >= 64 {
                    return Err(error(id, "busy", "Too many concurrent opens"));
                }
                if w.authority_lost {
                    return Err(error(
                        id,
                        "workspace_unregistered",
                        "The workspace was unregistered",
                    ));
                }
                let mut retry = request.clone();
                if let Some(dir) = s.reference(&sid).and_then(|v| v.string("sessionDirectory"))
                    && !attached
                {
                    retry.set(
                        "target",
                        object! {"kind":"session","sessionId":sid.as_str(),"sessionDir":target.string("sessionDir").unwrap_or(dir)},
                    );
                }
                self.waiting.push(Waiting {
                    from,
                    reference: open.requested_store.and_then(|r| r.reference),
                    request: retry,
                    generation: w.workspace.generation,
                });
                return Ok(());
            }
            if s.opening() {
                if s.waiters.len() >= 64 {
                    return Err(error(id, "busy", "Too many concurrent opens"));
                }
                s.waiters.push(open);
                return Ok(());
            }
            w.offer(&w.sessions[index], open, peers, &mut self.relays);
            return Ok(());
        }
        let mut session = object! {"sessionId":sid.as_str()};
        if preflight {
            session.set("trustPreflight", true);
        } else if let Some(path) = override_dir {
            cwd = directory(path).ok_or_else(invalid)?;
            session = store::reference(&self.command, store_dir, &sid)
                .ok_or_else(|| error(id, "session_not_found", "No such conversation"))?;
        } else if attached {
            let unavailable = || error(id, "session_not_found", "No such conversation");
            let stored = stored.ok_or_else(unavailable)?;
            cwd = directory(&stored.cwd).ok_or_else(unavailable)?;
            if state.placement(&cwd).map(|w| w.generation) != stored.generation {
                return Err(unavailable());
            }
            session = stored.reference.clone();
        } else if persist && fork_source.is_none() {
            session.set("create", true);
            if let Some(dir) = target.get("sessionDir") {
                let dir = dir
                    .text()
                    .filter(|p| Path::new(p).is_absolute())
                    .ok_or_else(invalid)?;
                session.set("sessionDir", dir);
            }
        } else if !persist {
            session.set("inMemory", true);
        }
        if self
            .retiring
            .iter()
            .any(|r| Path::new(&cwd).starts_with(&r.path))
        {
            return Err(error(
                id,
                "workspace_unregistered",
                "A workspace is retiring",
            ));
        }
        // Do not load project configuration from a review head. Its source
        // placement must be verified by the review service, not the opener.
        let review = if state
            .checkout(&cwd)
            .is_some_and(crate::state::review::recorded)
            || (store_dir == default_dir && state.review_reserved(&sid))
        {
            let project = cold
                .as_ref()
                .filter(|saved| saved.reference == session)
                .and(review_home)
                .ok_or_else(|| {
                    error(
                        id,
                        "worktree_unavailable",
                        "Review checkout requires its saved session",
                    )
                })?;
            Some(project)
        } else {
            None
        };
        if self.checkouts.busy() && state.placement(&cwd).is_none() {
            return Err(error(id, "worktree_busy", "Checkout operation in progress"));
        }
        let ws = place(instance, state, &cwd, request, &env)?;
        // A replacement is already in state, but may not start serving until
        // the previous generation exits. This includes trust preflights.
        if self.fenced(&ws.name) {
            if self.waiting.len() >= 64 {
                return Err(error(id, "busy", "Too many concurrent opens"));
            }
            self.waiting.push(Waiting {
                from,
                reference: stored.map(|s| s.reference.clone()),
                request: request.clone(),
                generation: ws.generation,
            });
            return Ok(());
        }
        let checkout = state
            .checkout(&cwd)
            .and_then(|tree| tree.string("path"))
            .map(|root| crate::checkout::lease(instance.dir.parent().unwrap(), root, true))
            .transpose()
            .map_err(|code| error(id, code, "Could not pin checkout"))?;
        if attached
            && review.is_none()
            && let Some(tree) = state.checkout(&cwd)
        {
            let root = tree.string("path").unwrap().to_owned();
            state
                .bind(&ws.name, &root, &session)
                .map_err(|_| error(id, "storage_error", "Could not repair worktree binding"))?;
        }
        if let Some(source) = fork_source {
            // Resolve placement and any sensitive-directory confirmation before
            // allowing the store to create a target. Release its writer before
            // opening the exact reference in the conversation worker.
            session = store::fork(
                &self.command,
                instance.dir.parent().unwrap(),
                &source,
                &cwd,
                store_dir,
                &sid,
            )
            .ok_or_else(|| error(id, "storage_error", "Could not fork conversation"))?;
            if let Some(root) = state
                .checkout(&cwd)
                .and_then(|t| t.string("path"))
                .map(str::to_owned)
            {
                state
                    .bind(&ws.name, &root, &session)
                    .map_err(|_| error(id, "storage_error", "Could not bind worktree session"))?;
            }
        }
        let tree = state.checkout(&cwd);
        let root = tree.and_then(|t| t.string("path")).unwrap_or(&ws.path);
        let persistent = attached || persist;
        let isolated = terminal.is_some() && config.get("noExtensions") != Some(&Value::Bool(true));
        let (existing, reason) = if preflight {
            (None, "preflight")
        } else if !persistent {
            (None, "exclusive")
        } else {
            self.choose(&ws, &config, &env, isolated)
        };
        let index = if let Some(index) = existing {
            index
        } else {
            journal::prune_workers(&instance.dir.join("workers"), |id| {
                self.workers.iter().any(|w| w.id == id)
            });
            let w = Worker::launch(
                &self.command,
                instance,
                ws.clone(),
                "tui",
                config.clone(),
                env,
                (!persistent).then(|| key.to_owned()),
            )
            .map_err(|_| error(id, "worker_failed", "Could not launch conversation worker"))?;
            open.spawned = true;
            self.workers.push(w);
            self.workers.len() - 1
        };
        let worker = &mut self.workers[index];
        let mut spec = object! {"workerId":worker.id.as_str(),"origin":"tui","workspace":object!{"name":ws.name,"path":ws.path.as_str(),"generation":ws.generation},
        "cwd":cwd,"root":root,"projectCwd":review.as_deref().unwrap_or(root),"config":config.clone(),"clientKey":key,"sessionOptions":options.clone(),"session":session};
        if let Some(cause) = request.get("cause") {
            let mut start = object! {"reason":cause.string("reason").unwrap()};
            if let Some(previous) = cause.get("previous")
                && let Some(loc) = store::lookup(
                    &self.command,
                    previous
                        .string("sessionDir")
                        .map(Path::new)
                        .unwrap_or(&default_dir),
                    previous.string("sessionId").unwrap(),
                )
                && state
                    .placement(&loc.cwd)
                    .is_some_and(|owner| owner.generation == ws.generation)
            {
                start.set("previousSessionRef", loc.reference);
            }
            spec.set("sessionStart", start);
        }
        if let Some(scope) = &open.model_scope {
            spec.set("modelScopePatterns", scope.clone());
        }
        if let Some(base) = tree.and_then(|t| t.string("baseRef")) {
            spec.set("baseRef", base);
        }
        if let Some(terminal) = terminal {
            spec.set("terminalEnv", terminal);
        }
        if let Some(trust) = request.get("projectTrust") {
            spec.set("projectTrust", trust.clone());
        }
        if worker.live()
            && let Some(peer) = worker.connection.and_then(|id| peers.get(&id))
        {
            peer.send(object! {"type":"worker_open","spec":spec.clone()});
        }
        let dispatched = worker.live() || worker.sessions.is_empty();
        worker.sessions.push(Session {
            id: sid.clone(),
            spec,
            dispatched,
            opening: true,
            pending: Some(open),
            phones: vec![],
            phone_clients: HashSet::new(),
            phone_drain: None,
            _checkout: checkout,
            waiters: vec![],
            claims: vec![],
            started: Instant::now(),
            active: false,
            idle_since: None,
            closing: None,
            process_required: false,
            handoff: Handoff::None,
        });
        if dispatched {
            self.audit_assignment(index, &sid, reason, false);
        }
        Ok(())
    }
    pub fn admit(
        &mut self,
        hello: &Value,
        path: &str,
        peer: &Peer,
        id: Id,
    ) -> Option<(String, Value)> {
        let worker_id = hello.string("workerId")?;
        let w = self
            .workers
            .iter_mut()
            .find(|w| w.id == worker_id && w.stopping.is_none())?;
        if hello.get("pid")? != &Value::Number(i64::from(w.process.id())) {
            return None;
        }
        let mac = proof::answer(
            w.token.as_deref()?,
            "worker",
            path,
            &peer.challenge,
            hello.get("workerProof")?,
        )?;
        w.token = None;
        w.connection = Some(id);
        Some((
            mac,
            object! {"type":"worker_open","spec":w.sessions.first()?.spec.clone()},
        ))
    }
    pub fn ask(&mut self, peers: &Peers, from: Id, request: &Value) -> Option<Value> {
        let id = request.string("id")?;
        let refuse = || {
            Some(error(
                id,
                "unavailable",
                "No terminal waiting for that conversation can be asked",
            ))
        };
        let Some(worker) = self
            .workers
            .iter_mut()
            .find(|w| w.connection == Some(from) && w.stopping.is_none())
        else {
            return refuse();
        };
        let Some(session) = worker
            .sessions
            .iter_mut()
            .find(|s| Some(s.id.as_str()) == request.string("sessionId"))
        else {
            return refuse();
        };
        let Some(open) = &mut session.pending else {
            return refuse();
        };
        let Some(tui) = peers.get(&open.from) else {
            return refuse();
        };
        let Some(prompt) = request.get("request") else {
            return refuse();
        };
        if !matches!(prompt.string("kind"), Some("select" | "confirm" | "input"))
            || prompt.string("title").is_none()
            || open.questions.len() >= 16
        {
            return refuse();
        }
        let Ok(key) = proof::uuid() else {
            return refuse();
        };
        tui.send(object!{"type":"conversation_host_request","requestId":key.as_str(),"sessionId":session.id.as_str(),"request":prompt.clone()});
        open.questions.insert(key, id.to_owned());
        None
    }
    pub fn answer(&mut self, peers: &Peers, from: Id, request: &Value) -> Value {
        let id = request.string("id").unwrap();
        let Some(key) = request.string("requestId").filter(|s| s.len() <= 64) else {
            return error(id, "invalid_request", "Invalid question");
        };
        if !request.only(&["type", "id", "requestId", "response"])
            || request.get("response").is_some_and(|v| {
                !(v.only(&["value"]) && v.string("value").is_some()
                    || v.only(&["confirmed"]) && matches!(v.get("confirmed"), Some(Value::Bool(_)))
                    || v.only(&["cancelled"]) && v.get("cancelled") == Some(&Value::Bool(true)))
            })
        {
            return error(id, "invalid_request", "Invalid answer");
        }
        for worker in &mut self.workers {
            let Some(peer) = worker.connection.and_then(|id| peers.get(&id)) else {
                continue;
            };
            for session in &mut worker.sessions {
                let Some(open) = session.pending.as_mut().filter(|o| o.from == from) else {
                    continue;
                };
                let Some(question) = open.questions.remove(key) else {
                    continue;
                };
                session.started = Instant::now();
                let mut reply = object! {"type":"worker_host_response","id":question};
                if let Some(value) = request.get("response") {
                    reply.set("response", value.clone());
                }
                peer.send(reply);
                return object! {"type":"ok","id":id};
            }
        }
        error(id, "not_found", "No such question")
    }
    // Presence belongs to the exact stored log, not a namesake in a custom
    // store. Activity is per log even though retention is per group.
    pub fn runtime(&self, ws: &Workspace, reference: &Value) -> Option<(Value, Option<Id>)> {
        let sid = reference.string("sessionId")?;
        for worker in &self.workers {
            if worker.workspace.generation != ws.generation || worker.authority_lost {
                continue;
            }
            let Some(group) = worker
                .sessions
                .iter()
                .find(|s| s.reference(sid) == Some(reference))
            else {
                continue;
            };
            let attached = !worker.ready
                || group.opening()
                || worker
                    .connection
                    .is_some_and(|id| self.relays.attached(id, sid));
            let running = if group.id == sid {
                group.active
            } else {
                group
                    .claims
                    .iter()
                    .any(|claim| claim.id == sid && claim.active)
            };
            return Some((
                object! {"state":if attached {"attached"} else {"detached"},
                "activity":if running {"running"} else {"idle"}},
                worker.connection,
            ));
        }
        None
    }
    pub fn hosts(&self, from: Id, sid: &str) -> bool {
        self.workers.iter().any(|w| {
            w.connection == Some(from)
                && w.stopping.is_none()
                && w.sessions
                    .iter()
                    .any(|s| s.owns(sid) && s.closing.is_none())
        })
    }
    pub fn report(
        &mut self,
        state: &mut State,
        changes: &mut crate::changes::Service,
        peers: &Peers,
        from: Id,
        request: &Value,
    ) -> Value {
        if matches!(
            request.string("type"),
            Some(
                "worker_findings_chat_open"
                    | "worker_findings_chat_commit"
                    | "worker_findings_chat_release"
            )
        ) {
            return self
                .findings_chat(state, from, request)
                .unwrap_or_else(|code| {
                    error(
                        request.string("id").unwrap_or_default(),
                        code,
                        "Findings chat request failed",
                    )
                });
        }
        if matches!(
            request.string("type"),
            Some("worker_last_session" | "worker_session_owned")
        ) {
            return self.phone_destination(state, from, request);
        }
        if request.string("type") == Some("worker_authority") {
            let relay = request
                .string("relayId")
                .and_then(|id| self.relays.authority(from, id));
            let authority = match relay {
                Some((auth, sid))
                    if self.hosts(from, sid) && state.phone_workspace(auth).is_some() =>
                {
                    "current"
                }
                Some((auth, _))
                    if !state
                        .workspaces
                        .iter()
                        .any(|w| w.generation == auth.generation) =>
                {
                    "workspace_unregistered"
                }
                _ => "revoked",
            };
            return object! {"type":"worker_authority_result","id":request.string("id").unwrap(),"authority":authority};
        }
        if request
            .string("type")
            .is_some_and(|kind| kind.starts_with("worker_worktree_"))
        {
            return self.release_checkout(from, request).unwrap_or_else(|code| {
                error(
                    request.string("id").unwrap_or_default(),
                    code,
                    "Could not manage checkout",
                )
            });
        }
        if request.string("type") == Some("worker_hosts")
            && (!request.only(&[
                "id",
                "type",
                "sessionId",
                "parentSessionId",
                "kind",
                "inMemory",
            ]) || !request.string("sessionId").is_some_and(valid_session)
                || !request.string("parentSessionId").is_some_and(valid_session)
                || !matches!(request.string("kind"), Some("child" | "sibling" | "moved"))
                || !matches!(request.get("inMemory"), None | Some(Value::Bool(true))))
        {
            return error(
                request.string("id").unwrap_or_default(),
                "invalid_request",
                "Invalid claim",
            );
        }
        let result = self.apply_report(state, changes, peers, from, request);
        if request.string("type") == Some("worker_hosts")
            && let Some(worker) = self.workers.iter_mut().find(|w| w.connection == Some(from))
        {
            let sid = request.string("sessionId").unwrap();
            let kind = request.string("kind").unwrap();
            let parent = request.string("parentSessionId").unwrap();
            if result.string("code").is_some() {
                if worker.refused_claims.contains(sid) {
                    return result;
                }
                if worker.refused_claims.len() < MAX_HOSTED {
                    worker.refused_claims.insert(sid.to_owned());
                }
            }
            let details = object! {"workerId":worker.id.as_str(),"sessionId":sid,"kind":kind,"parentSessionId":parent};
            journal::activity(
                &worker.dir,
                "worker_hosts",
                Some(&worker.workspace.name),
                Some(details),
                result.string("code"),
            );
        }
        result
    }
    fn apply_report(
        &mut self,
        state: &mut State,
        changes: &mut crate::changes::Service,
        peers: &Peers,
        from: Id,
        request: &Value,
    ) -> Value {
        let id = request.string("id").unwrap_or_default();
        let ok = object! {"type":"ok","id":id};
        let invalid = || error(id, "invalid_sessions", "Unexpected worker report");
        if request.string("type") == Some("worker_hosts")
            && let Some(sid) = request.string("sessionId")
            && let Some(owner) = self
                .workers
                .iter()
                .position(|w| w.sessions.iter().any(|s| s.owns(sid)))
        {
            if request.string("kind") == Some("sibling")
                && let Some(parent) = request.string("parentSessionId")
                && self.workers.iter().any(|w| {
                    w.connection == Some(from)
                        && w.live()
                        && w.workspace.generation == self.workers[owner].workspace.generation
                        && w.sessions.iter().any(|s| {
                            s.owns(parent) && !s.owns(sid) && s.closing.is_none() && !s.opening()
                        })
                })
            {
                let worker = &mut self.workers[owner];
                let group = worker.sessions.iter_mut().find(|s| s.owns(sid)).unwrap();
                let detached = worker.connection.filter(|connection| {
                    !group
                        .ids()
                        .any(|id| self.relays.count(*connection, Some(id)) > 0)
                });
                if worker.stopping.is_some()
                    || group.closing.is_some()
                    || (!group.opening()
                        && !group.busy()
                        && detached
                            .and_then(|id| peers.get(&id))
                            .is_some_and(|peer| group.close(peer, false, &worker.dir)))
                {
                    return error(
                        id,
                        "retiring",
                        "Conversation is closing; retry after release",
                    );
                }
            }
            return error(
                id,
                "claimed",
                "Another conversation already hosts that session",
            );
        }
        let Some(worker_index) = self.workers.iter().position(|w| w.connection == Some(from))
        else {
            return invalid();
        };
        let worker = &mut self.workers[worker_index];
        match request.string("type") {
            Some(kind @ ("change_observe" | "worker_change_pull_request")) => {
                let Some(sid) = request.string("sessionId") else {
                    return invalid();
                };
                let denied = || error(id, "not_hosted", "The worker does not host that session");
                let Some(group) = worker
                    .sessions
                    .iter()
                    .find(|s| s.owns(sid) && s.closing.is_none() && s.dispatched)
                else {
                    return denied();
                };
                let ws = &worker.workspace;
                if worker.stopping.is_some()
                    || !state
                        .workspaces
                        .iter()
                        .any(|w| w.generation == ws.generation)
                    || (kind == "change_observe"
                        && request.string("workspaceName") != Some(&ws.name))
                {
                    return denied();
                }
                let location = if kind == "change_observe"
                    && request.get("gitContext").is_some_and(|v| *v != Value::Null)
                {
                    group
                        .reference(sid)
                        .and_then(|reference| {
                            let dir = reference.string("sessionDirectory")?;
                            store::lookup(&self.command, Path::new(dir), sid)
                                .filter(|loc| loc.reference == *reference)
                        })
                        .filter(|loc| {
                            state
                                .placement(&loc.cwd)
                                .is_some_and(|w| w.generation == ws.generation)
                        })
                } else {
                    None
                };
                changes.handle(state, from, ws, location.as_ref(), request)
            }
            Some("worker_ready" | "worker_open_failed" | "worker_trust_preflighted")
                if worker.stopping.is_none() =>
            {
                let Some(index) = worker.sessions.iter().position(|s| {
                    Some(s.id.as_str()) == request.string("sessionId")
                        && s.dispatched
                        && s.opening()
                }) else {
                    return invalid();
                };
                let starting = !worker.live();
                if request.string("type") == Some("worker_open_failed") {
                    let retry = request.get("requiresProcess") == Some(&Value::Bool(true))
                        && worker.sessions[index].closing.is_none()
                        && worker.isolated();
                    let mut s = worker.sessions.remove(index);
                    worker.event("worker_open", Some(&s.id), Some("open_failed"));
                    if retry {
                        self.retries.push(worker.process_retry(s, false));
                        if worker.sessions.is_empty() {
                            worker.stop(peers, "shutdown");
                        }
                        return ok;
                    }
                    s.fail(
                        peers,
                        request.string("outcome").unwrap_or("open_failed"),
                        request.string("message").unwrap_or("Worker failed to open"),
                    );
                    if worker.sessions.is_empty() {
                        worker.stop(peers, "shutdown");
                    }
                    return ok;
                }
                let s = &mut worker.sessions[index];
                if s.closing.is_some() {
                    // The forced close raced a successful open. No relay may be
                    // offered, and the writer still owes us a release.
                    s.opening = false;
                    return ok;
                }
                let preflight = s
                    .spec
                    .get("session")
                    .is_some_and(|v| v.get("trustPreflight").is_some());
                if preflight != (request.string("type") == Some("worker_trust_preflighted")) {
                    return invalid();
                }
                if preflight {
                    let Some(dir) = request.string("sessionDir").filter(|p| spawn::absolute(p))
                    else {
                        return invalid();
                    };
                    if request
                        .get("projectTrust")
                        .is_some_and(|v| !spawn::trust(v))
                    {
                        return invalid();
                    }
                    let open = s.pending.take().unwrap();
                    if let Some(peer) = peers.get(&open.from) {
                        let mut response = object! {"type":"project_trust_preflighted","id":open.id,"sessionDir":dir};
                        if let Some(v) = request.get("projectTrust") {
                            response.set("projectTrust", v.clone());
                        }
                        peer.send(response);
                    }
                    worker.stopping = Some(Instant::now()); // exits after the ack
                    worker.sessions.clear();
                    return ok;
                }
                if s.spec
                    .get("session")
                    .is_some_and(|v| v.get("create").is_some())
                {
                    let Some(reference) = request.get("sessionRef") else {
                        return invalid();
                    };
                    if !valid_reference(reference) || reference.string("sessionId") != Some(&s.id) {
                        return invalid();
                    }
                    if state
                        .bind(
                            &worker.workspace.name,
                            s.spec.string("root").unwrap(),
                            reference,
                        )
                        .is_err()
                    {
                        worker.fail_pending(
                            peers,
                            "storage_error",
                            "Could not bind worktree session",
                        );
                        worker.stop(peers, "shutdown");
                        return error(id, "storage_error", "Could not bind worktree session");
                    }
                    if self.stored.len() >= 4096
                        && let Some(old) = self.stored.keys().next().cloned()
                    {
                        self.stored.remove(&old);
                    }
                    self.stored.insert(
                        s.id.clone(),
                        Stored {
                            reference: reference.clone(),
                            cwd: s.spec.string("cwd").unwrap().to_owned(),
                            generation: Some(worker.workspace.generation),
                        },
                    );
                    s.spec.set("session", reference.clone());
                } else if request.get("sessionRef").is_some() {
                    return invalid();
                }
                if starting {
                    worker.ready = true;
                    journal::activity(
                        &worker.dir,
                        "worker_ready",
                        Some(&worker.workspace.name),
                        Some(object! {"workerId":worker.id.as_str(),"sessionId":s.id.as_str()}),
                        None,
                    );
                }
                s.opening = false;
                s.handoff = Handoff::None;
                let phones = std::mem::take(&mut s.phones);
                let openings = s
                    .pending
                    .take()
                    .into_iter()
                    .chain(std::mem::take(&mut s.waiters));
                // Only a validated primary ready (including durable binding)
                // admits reservations. A malformed ready cannot release them.
                let mut routed = Vec::new();
                if starting && let Some(peer) = peers.get(&from) {
                    for queued in worker.sessions.iter_mut().filter(|s| !s.dispatched) {
                        queued.dispatched = true;
                        queued.started = Instant::now();
                        peer.send(object! {"type":"worker_open","spec":queued.spec.clone()});
                        routed.push(queued.id.clone());
                    }
                }
                for open in phones {
                    worker.offer_phone(index, open, state, peers, &mut self.relays, &self.command);
                }
                for open in openings {
                    worker.offer(&worker.sessions[index], open, peers, &mut self.relays);
                }
                for sid in routed {
                    self.audit_assignment(worker_index, &sid, "shared_startup", true);
                }
                ok
            }
            Some("worker_exit") => {
                let Some(reason @ ("failed" | "stopped")) = request.string("reason") else {
                    return invalid();
                };
                if request
                    .get("error")
                    .is_some_and(|v| v.text().is_none_or(|s| s.chars().count() > 1024))
                {
                    return invalid();
                }
                worker.announced = Some((
                    reason.to_owned(),
                    request.string("error").map(str::to_owned),
                ));
                let ended = worker.tree.end_descendants();
                object! {"type":"worker_exit_result","id":id,"descendantsEnded":ended}
            }
            Some("worker_hosts") => {
                let sid = request.string("sessionId").unwrap();
                let parent = request.string("parentSessionId").unwrap();
                if !worker.live() {
                    return error(id, "not_live", "The worker is not live");
                }
                if !state
                    .workspaces
                    .iter()
                    .any(|ws| ws.generation == worker.workspace.generation)
                {
                    return error(id, "fenced", "The workspace authority changed");
                }
                let in_memory = request.get("inMemory").is_some();
                if in_memory && worker.exclusive.is_none() {
                    return error(id, "not_found", "No such session in the worker's workspace");
                }
                if worker.sessions.iter().flat_map(Session::ids).count() >= MAX_HOSTED {
                    return error(id, "too_many", "The worker hosts too many conversations");
                }
                let Some(s) = worker.sessions.iter_mut().find(|s| s.owns(parent)) else {
                    return error(id, "not_hosted", "The worker does not host the parent");
                };
                if s.opening() || s.closing.is_some() {
                    return error(id, "closing", "The parent is not open");
                }
                let reference = if in_memory {
                    None
                } else {
                    let default = worker.dir.parent().unwrap().join("sessions");
                    let store = s
                        .reference(&s.id)
                        .and_then(|v| v.string("sessionDirectory"))
                        .map(Path::new)
                        .unwrap_or(&default);
                    let Some(location) = store::lookup(&self.command, store, sid) else {
                        return error(id, "not_found", "No such stored session");
                    };
                    if state
                        .placement(&location.cwd)
                        .is_none_or(|owner| owner.generation != worker.workspace.generation)
                    {
                        return error(id, "not_found", "Session is not in this workspace");
                    }
                    if request.string("kind") == Some("sibling")
                        && state
                            .checkout(&location.cwd)
                            .is_some_and(crate::state::review::recorded)
                        && (s.spec.string("cwd") != Some(&location.cwd)
                            || state
                                .stored_review_project(&self.command, &location)
                                .is_none_or(|source| s.spec.string("projectCwd") != Some(source)))
                    {
                        return error(id, "not_found", "Review sibling placement changed");
                    }
                    Some(location.reference)
                };
                s.claims.push(Claim {
                    id: sid.to_owned(),
                    active: false,
                    reference,
                });
                ok
            }
            Some("worker_moved") => {
                let (Some(source), Some(target)) = (request.string("from"), request.string("to"))
                else {
                    return invalid();
                };
                let Some(group) = worker
                    .sessions
                    .iter()
                    .find(|s| s.owns(source) && s.closing.is_none() && worker.stopping.is_none())
                else {
                    return error(id, "not_hosted", "The worker does not host the source");
                };
                let destination = group
                    .spec
                    .get("session")
                    .and_then(|v| v.string("sessionDirectory"))
                    .filter(|_| valid_session(target))
                    .and_then(|dir| store::lookup(&self.command, Path::new(dir), target));
                if !destination.is_some_and(|loc| {
                    state
                        .placement(&loc.cwd)
                        .is_some_and(|ws| ws.generation == worker.workspace.generation)
                }) {
                    return error(
                        id,
                        "invalid_session",
                        "Destination is not stored in this workspace",
                    );
                }
                changes.inherit(
                    &worker.workspace.name,
                    worker.workspace.generation,
                    source,
                    target,
                );
                ok
            }
            Some("worker_activity") => {
                let Some(Value::Array(active)) = request.get("activeSessionIds") else {
                    return invalid();
                };
                let required = match request.get("processRequired") {
                    Some(Value::Array(a)) => a.as_slice(),
                    None => &[],
                    _ => return invalid(),
                };
                if active.iter().chain(required).any(|s| s.text().is_none()) {
                    return invalid();
                }
                let active: HashSet<_> = active.iter().filter_map(Value::text).collect();
                for s in &mut worker.sessions {
                    s.process_required = required.iter().any(|v| v.text() == Some(&s.id));
                    s.active = active.contains(s.id.as_str());
                    for claim in &mut s.claims {
                        claim.active = active.contains(claim.id.as_str());
                    }
                }
                ok
            }
            Some("worker_close_result") => {
                let Some(session) = worker.sessions.iter_mut().find(|s| {
                    s.closing
                        .as_ref()
                        .is_some_and(|(id, _, _)| Some(id.as_str()) == request.string("closeId"))
                }) else {
                    return invalid();
                };
                match request.string("outcome") {
                    Some("refused_active") => {
                        if session.closing.as_ref().is_some_and(|c| !c.2) {
                            journal::activity(
                                &worker.dir,
                                "worker_close",
                                Some(&worker.workspace.name),
                                Some(
                                    object! {"workerId":worker.id.as_str(),"sessionId":session.id.as_str(),"reason":"retention"},
                                ),
                                Some("refused_active"),
                            );
                            session.closing = None;
                            session.handoff = Handoff::None;
                            session.idle_since = None;
                            session.active = true;
                        }
                    }
                    Some("closed") => (), // The worker still holds the lock until worker_released.
                    _ => return invalid(),
                }
                ok
            }
            Some("worker_released") => {
                let Some(sid) = request.string("sessionId") else {
                    return invalid();
                };
                let Some(index) = worker
                    .sessions
                    .iter()
                    .position(|s| s.owns(sid) && !s.opening())
                else {
                    return invalid();
                };
                let group = &mut worker.sessions[index];
                if group.id == sid && !group.claims.is_empty() {
                    return error(id, "group_open", "The group must close first");
                }
                if worker.stopping.is_none() {
                    group.released(state, &worker.workspace, sid);
                }
                if group.id != sid {
                    group.claims.retain(|child| child.id != sid);
                    return ok;
                }
                let session = worker.sessions.remove(index);
                let mut details = object! {"workerId":worker.id.as_str(),"sessionId":sid};
                if let Some((_, _, force)) = &session.closing {
                    details.set("reason", if *force { "authority" } else { "retention" });
                }
                journal::activity(
                    &worker.dir,
                    "worker_close",
                    Some(&worker.workspace.name),
                    Some(details),
                    None,
                );
                if worker.stopping.is_none()
                    && session.handoff == Handoff::Requested
                    && session.spec.get("session").is_some_and(valid_reference)
                {
                    self.retries.push(worker.process_retry(session, true));
                }
                if worker.sessions.is_empty() {
                    worker.stop(peers, "retention");
                }
                ok
            }
            Some("worker_stop_result") => {
                if worker.stop_id.is_none() || worker.stop_id.as_deref() != request.string("stopId")
                {
                    return error(id, "not_found", "No such stop request");
                }
                if !matches!(
                    request.string("outcome"),
                    Some("stopped" | "refused_active")
                ) {
                    return invalid();
                }
                worker.stop_id = None;
                ok
            }
            _ => error(id, "forbidden", "Unsupported worker request"),
        }
    }
    pub fn shutdown(&mut self, peers: &Peers) {
        self.deferred_phones.clear();
        for preparation in &mut self.preparing {
            preparation.open = None;
        }
        for waiting in self.waiting.drain(..) {
            if let Some(p) = peers.get(&waiting.from) {
                p.send(error(
                    waiting.request.string("id").unwrap(),
                    "shutting_down",
                    "The daemon is shutting down",
                ));
            }
        }
        for w in &mut self.workers {
            w.fail_pending(peers, "shutting_down", "The daemon is shutting down");
            w.stop(peers, "shutdown");
        }
    }
    pub fn tick(
        &mut self,
        instance: &Instance,
        state: &mut State,
        peers: &mut Peers,
        ttl: Duration,
    ) {
        self.prepared_phones(instance, state, peers);
        let mut timed_out = Vec::new();
        self.workers.retain_mut(|w| {
            let exited = w.process.try_wait().ok().flatten();
            let lost = w.connection.is_some_and(|id| !peers.contains_key(&id));
            if lost {
                w.pins.clear();
            }
            // Different IDs may share one short wait for the initial launch.
            // Never send them to a failed launcher or hold them through a prompt.
            if w.stopping.is_none()
                && !w.live()
                && let Some(first) = w.sessions.first()
                && (exited.is_some()
                    || lost
                    || !first.dispatched
                    || first.started.elapsed() >= Duration::from_secs(5)
                    || first
                        .pending
                        .as_ref()
                        .is_some_and(|o| !o.questions.is_empty()))
            {
                let start = w.sessions.iter().take_while(|s| s.dispatched).count();
                let reason=if exited.is_some() || lost || !first.dispatched {"startup_failed"} else if first.pending.as_ref().is_some_and(|o|!o.questions.is_empty()) {"startup_prompt"} else {"startup_timeout"};
                let queued = w.sessions.split_off(start);
                if !queued.is_empty() {
                    self.retries.push(Retry { workspace:w.workspace.clone(),config:w.config.clone(),env:w.env.clone(),queued,reason });
                }
                if start == 0 && exited.is_none() {
                    w.stop(peers, "shutdown");
                }
            }
            if let Some(status) = exited {
                if w.stopping.is_none() {
                    for group in w.sessions.iter().filter(|s| !s.opening()) {
                        for sid in group.ids() {
                            group.released(state, &w.workspace, sid);
                        }
                    }
                }
                let (reason,failure)=w.announced.take().unwrap_or_else(|| match status.code() {
                    Some(4)=>("failed".into(),None),
                    Some(5)=>("daemon_lost".into(),None),
                    Some(code)=>("crashed".into(),Some(format!("exit code {code}"))),
                    None=>("crashed".into(),Some(status.to_string())),
                });
                let ids=w.sessions.iter().flat_map(Session::ids).map(Value::from).collect::<Vec<_>>();
                journal::outcome(&w.dir,"worker_exited",Some(&w.workspace.name),Some(object!{"workerId":w.id.as_str(),"sessionIds":ids,"reason":reason.as_str()}),reason=="stopped",failure.as_deref());
                w.fail_pending(peers, "worker_exited", "Conversation worker exited");
                if let Some(peer) = w.connection.and_then(|id| peers.remove(&id)) {
                    peer.finish();
                }
                return false;
            }
            if let Some(worker) = w.connection.and_then(|id| peers.get(&id)) {
                for s in &mut w.sessions {
                    if let Some(o) = &mut s.pending
                        && !o.questions.is_empty()
                        && !peers.contains_key(&o.from)
                    {
                        for (_, id) in o.questions.drain() {
                            worker.send(error(&id, "unavailable", "The terminal disconnected"));
                        }
                        s.started = Instant::now();
                    }
                }
            }
            if let Some(when) = w.stopping {
                if when.elapsed() >= EXIT_TIMEOUT {
                    w.force_stop();
                }
            } else {
                let live = w.live();
                let mut stop = lost;
                for s in &mut w.sessions {
                    if s.dispatched
                        && s.closing.is_none() && s.opening() && s.pending.as_ref().is_none_or(|o| o.questions.is_empty())
                        && s.started.elapsed() >= OPEN_TIMEOUT
                    {
                        s.fail(
                            peers,
                            "worker_failed",
                            "Worker did not open the conversation",
                        );
                        journal::activity(
                            &w.dir,
                            "worker_open",
                            Some(&w.workspace.name),
                            Some(object! {"workerId":w.id.as_str(),"sessionId":s.id.as_str()}),
                            Some("timeout"),
                        );
                        if live && !lost {
                            timed_out.push((w.workspace.generation, s.id.clone()));
                        } else {
                            stop = true;
                        }
                    }
                }
                if stop {
                    w.fail_pending(peers, "worker_failed", "Worker lost or not ready");
                    w.stop(peers, "shutdown");
                }
            }
            true
        });
        // Leases belong to the worker socket, not its shorter-lived phone streams.
        self.chat_leases
            .retain(|lease| peers.contains_key(&lease.owner));
        for (generation, sid) in timed_out {
            self.close_conversation(peers, generation, &sid);
        }
        for worker in self.workers.iter_mut().filter(|w| w.stopping.is_none()) {
            worker.retain(peers, &self.relays, ttl);
        }
        self.retiring.retain_mut(|r| {
            if let Some((id, relay, started)) = &r.drain {
                if started.elapsed() < Duration::from_secs(2)
                    && self.relays.authority(*id, relay).is_some()
                {
                    return true;
                }
                if let Some(worker) = self.workers.iter_mut().find(|w| w.connection == Some(*id)) {
                    self.relays.fence(*id, peers, None);
                    worker.stop(peers, "authority");
                }
                r.drain = None;
            }
            if self
                .workers
                .iter()
                .any(|w| w.workspace.generation == r.generation)
            {
                return true;
            }
            if let Some((from, request)) = &r.reply
                && let Some(peer) = peers.get(from)
            {
                peer.send(object! {"type":"ok","id":request.as_str()});
            }
            false
        });
        self.reassign(instance, state, peers);
        self.relays.expire(peers, None);
    }
}
