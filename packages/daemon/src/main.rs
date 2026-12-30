mod changes;
mod checkout;
mod control;
mod devices;
mod environment;
mod instance;
mod iroh_transport;
mod journal;
mod lifecycle;
mod lock;
mod policy;
mod proof;
mod push;
#[cfg(test)]
mod regressions;
mod relay;
mod removal;
mod scratch;
mod sessions;
mod settings;
mod spawn;
mod state;
mod store;
mod transport;
mod wire;
mod workers;

use control::{Event, Id, Input, Peer, Sender, error};
use instance::Instance;
use std::{
    collections::HashMap,
    env, io,
    path::PathBuf,
    process::{self, ExitCode},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};
use wire::{Value, object};

const NO_TRANSPORT: &str = "Phone transport is not enabled in this daemon.";

struct Host {
    instance: Instance,
    state: state::State,
    changes: changes::Service,
    workers: workers::Registry,
    peers: HashMap<Id, Peer>,
    phones: iroh_transport::Phones,
    readings: Vec<sessions::Reading>,
    inventory: Vec<sessions::Inventory>,
    removals: Vec<removal::Removal>,
    reviews: Vec<state::review::Preparation>,
    events: Sender,
    stopping: Option<&'static str>,
    awake: settings::Awake,
    environment: Value,
    policy: Value,
}

#[derive(Debug, PartialEq)]
enum Shutdown {
    Run,
    Drain(&'static str),
    Force,
}

fn shutdown_action(stopping: bool, service: bool, idle: bool, signals: usize) -> Shutdown {
    if signals > 1 || (stopping && signals > 0) {
        Shutdown::Force
    } else if signals > 0 {
        Shutdown::Drain("signal")
    } else if !stopping && idle && !service {
        Shutdown::Drain("idle")
    } else {
        Shutdown::Run
    }
}

fn serving(stopping: Option<Duration>, has_workers: bool) -> bool {
    stopping.is_none_or(|elapsed| {
        has_workers && elapsed < workers::EXIT_TIMEOUT + Duration::from_secs(11)
    })
}

fn needed_now(state: &state::State, active: bool) -> bool {
    active || state.devices.has_clients()
}

impl Host {
    fn shares_theme(&self) -> bool {
        self.state.settings.get("themeTokenPush") == Some(&Value::Bool(true))
            || env::var("VOLT_HOST_THEME_TOKENS").as_deref() == Ok("1")
    }
    fn broadcast(&self, event: Value) {
        if event.string("type") == Some("keep_awake_changed")
            || (event.string("type") == Some("theme_snapshot") && self.shares_theme())
        {
            self.phones.host_changed.send_replace(());
        }
        for peer in self
            .peers
            .values()
            .filter(|p| matches!(p.role.as_deref(), Some("tui" | "cli")))
        {
            peer.send(event.clone());
        }
    }
    fn status(&self, id: &str, session: Option<&str>) -> Value {
        let mut status = object! {
            "type":"status_result", "id":id, "pid":i64::from(process::id()), "startedAtMs":self.instance.started,
            "protocolVersion":wire::VERSION, "version":self.instance.version.as_str(), "environment":self.environment.clone(),
            "phoneConnections":self.phones.count(), "clients":self.state.devices.clients(), "revokedClients":self.state.devices.revoked(), "workspaces":self.state.list(), "workers":self.workers.status_for(session),
            "remoteTransport":object!{"state":"unavailable", "reasonCode":"extension_missing", "message":NO_TRANSPORT},
            "remotePolicy":self.policy.clone(),
            "keepAwake":self.awake.status()
        };
        self.transport_status(&mut status);
        status
    }
    fn hello(&mut self, id: Id, input: Input, hello: Value) {
        let Some(mut peer) = self.peers.remove(&id) else {
            return;
        };
        let role = hello.string("role");
        let version = hello.get("protocolVersion");
        if hello.string("type") != Some("hello")
            || !matches!(version, Some(Value::Number(_)))
            || !matches!(role, Some("worker" | "control" | "relay"))
            || (role == Some("control") && !matches!(hello.string("client"), Some("tui" | "cli")))
            || (role != Some("relay")
                && (hello.string("version").is_none()
                    || !matches!(hello.get("pid"), Some(Value::Number(_)))))
        {
            peer.send(object! {"type":"fatal","error":"invalid_hello"});
            return peer.finish();
        }
        let accepting = self.stopping.is_none() && version == Some(&Value::Number(wire::VERSION));
        if role == Some("relay") && accepting {
            let _ = self.workers.relays.admit(
                peer,
                input,
                &hello,
                &self.instance.socket,
                &self.peers,
                &self.events,
            );
            if let Some((worker, sid, auth)) = hello
                .string("relayId")
                .and_then(|id| self.workers.relays.served_phone(id))
            {
                self.phones.push.served(worker, sid, auth);
            }
            return;
        }
        let mut first_open = None;
        let proof = match role {
            Some("control") => hello.get("controlProof").and_then(|p| {
                proof::answer(
                    &self.instance.token,
                    "control",
                    &self.instance.socket,
                    &peer.challenge,
                    p,
                )
            }),
            Some("worker") if accepting => self
                .workers
                .admit(&hello, &self.instance.socket, &peer, id)
                .map(|(mac, spec)| {
                    first_open = Some(spec);
                    mac
                }),
            _ => None,
        };
        let rejection = if self.stopping.is_some() {
            Some("shutting_down")
        } else if hello.get("protocolVersion") != Some(&Value::Number(wire::VERSION)) {
            Some("protocol_mismatch")
        } else if proof.is_none() {
            Some("auth_failed")
        } else {
            None
        };
        let mut ack = object! {"type":"hello_ack", "ok":rejection.is_none(), "version":self.instance.version.as_str(), "protocolVersion":wire::VERSION};
        if let Some(mac) = proof {
            ack.set("daemonProof", mac);
        }
        if let Some(reason) = rejection {
            ack.set("error", reason);
            peer.send(ack);
            return peer.finish();
        }
        peer.role = if first_open.is_some() {
            Some("worker".to_owned())
        } else {
            hello.string("client").map(str::to_owned)
        };
        ack.set("connectionId", format!("c-{id}"));
        peer.send(ack);
        if let Some(open) = first_open {
            self.phones.push.worker_opened(id, &open);
            peer.send(open);
        }
        self.peers.insert(id, peer);
        control::requests(id, input, self.events.clone());
    }
    fn request(&mut self, from: Id, request: Value) {
        let Some(peer) = self.peers.get(&from) else {
            return;
        };
        let id = request.string("id").unwrap_or_default();
        let invalid = || error(id, "invalid_request", "unrecognized control request");
        if request.string("id").is_none() {
            return peer.send(invalid());
        }
        if self.stopping.is_some() && request.string("type") != Some("worker_exit") {
            return peer.send(error(id, "shutting_down", "daemon is shutting down"));
        }
        if peer.role.as_deref() == Some("worker") {
            if request.string("type") == Some("worker_notification_delivery") {
                return self.notify(from, request);
            }
            if request.string("type") == Some("worker_forward") {
                return self.forward(from, &request);
            }
            if request.string("type") == Some("worker_host_request") {
                if let Some(refusal) = self.workers.ask(&self.peers, from, &request) {
                    peer.send(refusal);
                }
                return;
            }
            return peer.send(self.workers.report(
                &mut self.state,
                &mut self.changes,
                &self.peers,
                from,
                &request,
            ));
        }
        match request.string("type") {
            Some(kind) if kind.starts_with("worker_") || kind == "change_observe" => peer.send(
                error(id, "forbidden", "Only a worker may send this request"),
            ),
            Some(
                "conversation_open" | "conversation_host_response" | "project_trust_preflight",
            ) if peer.role.as_deref() != Some("tui") => {
                peer.send(error(id, "forbidden", "Only a TUI can open a conversation"))
            }
            Some("conversation_host_response") => {
                peer.send(self.workers.answer(&self.peers, from, &request))
            }
            Some("conversation_open" | "project_trust_preflight") => {
                if let Err(e) =
                    self.workers
                        .open(&self.instance, &mut self.state, &self.peers, from, &request)
                {
                    peer.send(e);
                }
            }
            Some("pair_request") => self.pair(from, request),
            Some("pair_cancel") if request.only(&["type", "id", "requestId"]) => {
                peer.send(self.phones.tickets.cancel(&mut self.state, from, &request))
            }
            Some("relay_credential_check" | "relay_credential_revoke")
                if request.only(&["type", "id"]) =>
            {
                self.relay_control(from, &request)
            }
            Some("theme_set") if request.only(&["type", "id", "theme"]) => {
                let Some(name) = request.string("theme") else {
                    return peer.send(invalid());
                };
                let Some(tokens) = settings::theme(self.instance.dir.parent().unwrap(), name)
                else {
                    return peer.send(error(id, "invalid_theme", "Unknown theme"));
                };
                if let Err(code) = self.state.setting("themeName", name) {
                    return peer.send(error(id, code, "Unable to save theme"));
                }
                self.broadcast(object! {"type":"theme_snapshot","themeName":name,"tokens":tokens});
                peer.send(object! {"type":"ok","id":id});
            }
            Some("keep_awake_set") if request.only(&["type", "id", "enabled"]) => {
                let Some(Value::Bool(value)) = request.get("enabled") else {
                    return peer.send(invalid());
                };
                if let Err(code) = self.state.setting("keepAwakeEnabled", *value) {
                    return peer.send(error(id, code, "Unable to save setting"));
                }
                if self.awake.set(*value) {
                    self.broadcast(
                        object! {"type":"keep_awake_changed","keepAwake":self.awake.status()},
                    );
                }
                peer.send(
                    object! {"type":"keep_awake_result","id":id,"keepAwake":self.awake.status()},
                );
            }
            Some(kind @ ("client_revoke" | "client_access_update" | "client_approve_repair")) => {
                // Push cleanup uses the launcher, not the Iroh endpoint. Keep the
                // state-only guard when no dispatcher is configured.
                let revoke = kind == "client_revoke" && !self.workers.command.is_empty();
                let targets = if revoke {
                    self.state
                        .devices
                        .targets(request.string("clientNodeId").unwrap_or_default())
                        .to_vec()
                } else {
                    vec![]
                };
                let result = if revoke {
                    self.state.revoke(&request)
                } else {
                    self.state.administer(&request)
                };
                self.state.devices.audit_update(
                    &self.instance.dir,
                    &request,
                    result.as_ref().err().copied(),
                );
                match result {
                    Err(code) => peer.send(error(id, code, "Could not update device")),
                    Ok(reply) if kind == "client_approve_repair" => peer.send(reply),
                    Ok(reply) => self.drain_access(from, request, reply, targets),
                }
            }
            Some("worktree_prune") => peer.send(
                self.state
                    .prune(&request)
                    .unwrap_or_else(|code| error(id, code, "Could not prune checkouts")),
            ),
            Some("worktree_create" | "worktree_adopt") => {
                match self.state.provision_for(&request, None, &self.workers) {
                    Ok(tree) => {
                        peer.send(object! {"type":"worktree_result","id":id,"worktree":tree})
                    }
                    Err(code) => peer.send(error(id, code, "Could not provision checkout")),
                }
            }
            Some("worktree_restore") if request.only(&["type", "id", "path", "sessionRef"]) => {
                match self.state.pin_checkout(&request, &self.workers) {
                    Ok((path, lease)) => {
                        let peer = self.peers.get_mut(&from).unwrap();
                        peer.checkouts.insert(path, lease);
                        peer.send(object! {"type":"ok","id":id});
                    }
                    Err(code) => peer.send(error(id, code, "Could not pin checkout")),
                }
            }
            Some("worktree_remove")
                if request.only(&["type", "id", "workspaceName", "worktreeId", "force"]) =>
            {
                let (Some(workspace), Some(tree)) = (
                    request.string("workspaceName"),
                    request.string("worktreeId"),
                ) else {
                    return peer.send(invalid());
                };
                if !matches!(request.get("force"), None | Some(Value::Bool(_))) {
                    return peer.send(invalid());
                }
                self.remove_tree(
                    removal::Caller::Local(from, id.to_owned()),
                    workspace,
                    tree,
                    request.get("force") == Some(&Value::Bool(true)),
                );
            }
            Some("worktree_bind")
                if request.only(&["type", "id", "workspaceName", "worktreeId", "sessionId"]) =>
            {
                match self.state.bind_id(&request) {
                    Ok(()) => peer.send(object! {"type":"ok","id":id}),
                    Err(code) => peer.send(error(id, code, "Could not bind checkout")),
                }
            }
            Some("worktree_list") if request.only(&["type", "id", "workspaceName"]) => {
                if request
                    .get("workspaceName")
                    .is_some_and(|v| v.text().is_none())
                {
                    return peer.send(invalid());
                }
                match self
                    .state
                    .trees(request.string("workspaceName"), &self.workers.command)
                {
                    Some(trees) => {
                        peer.send(object! {"type":"worktrees_result","id":id,"worktrees":trees})
                    }
                    None => peer.send(error(id, "not_found", "Workspace not registered")),
                }
            }
            Some("worktree_resolve") if request.only(&["type", "id", "path"]) => {
                let Some(path) = request.string("path") else {
                    return peer.send(invalid());
                };
                let cwd = state::directory(path);
                let resolved = self.state.resolve(id, cwd.as_deref().unwrap_or(path));
                peer.send(resolved.unwrap_or_else(|| {
                    error(
                        id,
                        "not_found",
                        "Path is not inside a daemon-managed worktree",
                    )
                }));
            }
            Some("workspace_register")
                if request
                    .string("name")
                    .is_some_and(|name| self.workers.fenced(name)) =>
            {
                peer.send(error(id, "workspace_unregistered", "Workspace is retiring"))
            }
            Some("workspace_register") if request.only(&["type", "id", "name", "path"]) => {
                let (Some(name), Some(path)) = (request.string("name"), request.string("path"))
                else {
                    return peer.send(invalid());
                };
                let previous = self
                    .state
                    .workspaces
                    .iter()
                    .find(|ws| ws.name == name)
                    .cloned();
                match self.state.register(name, path, false) {
                    Ok(ws) => {
                        if let Some(old) = previous.filter(|old| old.generation != ws.generation) {
                            self.phones.retire_workspace(old.generation, None);
                            self.phones.tickets.unregister(&self.peers, name);
                            return self.workers.unregister(&self.peers, from, id, &old);
                        }
                        self.workers.registered(&ws);
                        peer.send(object! {"type":"ok","id":id});
                    }
                    Err(code) => peer.send(error(id, code, "Could not register workspace")),
                }
            }
            Some("workspace_unregister") if request.only(&["type", "id", "name"]) => {
                let Some(name) = request.string("name") else {
                    return peer.send(invalid());
                };
                match self.state.remove(name) {
                    Ok(workspace) => {
                        self.phones.retire_workspace(workspace.generation, None);
                        self.phones.tickets.unregister(&self.peers, name);
                        self.workers.unregister(&self.peers, from, id, &workspace)
                    }
                    Err(code) => peer.send(error(id, code, "Could not unregister workspace")),
                }
            }
            Some("status")
                if request.only(&["type", "id", "sessionId"])
                    && request
                        .get("sessionId")
                        .is_none_or(|v| v.text().is_some_and(workers::valid_session)) =>
            {
                peer.send(self.status(id, request.string("sessionId")))
            }
            _ if !request.only(&["type", "id"]) => peer.send(invalid()),
            Some("clients_list") => peer.send(
                object! {"type":"clients_result", "id":id, "clients":self.state.devices.clients()},
            ),
            Some("shutdown") => {
                peer.send(object! {"type":"ok", "id":id});
                self.begin_stopping("cli");
            }
            _ => peer.send(invalid()),
        }
    }
    fn begin_stopping(&mut self, reason: &'static str) {
        self.stopping = Some(reason);
        self.phones
            .tickets
            .close(&mut self.state, None, &self.instance.dir);
        for peer in self.peers.values() {
            if matches!(peer.role.as_deref(), Some("tui" | "cli")) {
                peer.send(object! {"type":"daemon_shutdown"});
            }
        }
        self.workers.shutdown(&self.peers);
    }
    fn run(&mut self, inbox: mpsc::Receiver<Event>, service: bool) -> io::Result<()> {
        let mut next = 0;
        let mut handled_signals = 0;
        let mut needed = Instant::now();
        let mut last_sweep = Instant::now();
        let mut last_checkout_sweep = Instant::now();
        let mut drain = None;
        let mut iroh = self.start_transport();
        self.phones
            .push
            .configure(env::var_os("VOLT_PUSH_RELAY_URL"));
        let mut delivery = self.visible_push_delivery();
        while serving(
            drain.map(|t: Instant| t.elapsed()),
            !self.workers.empty()
                || !self.readings.is_empty()
                || !self.reviews.is_empty()
                || !self.inventory.is_empty()
                || self.phones.push.busy(),
        ) {
            if let Some(transport) = &mut iroh {
                transport.update(self);
            }
            if self.stopping.is_none() && last_sweep.elapsed() >= scratch::INTERVAL {
                scratch::sweep(self.instance.dir.parent().unwrap());
                last_sweep = Instant::now();
            }
            if self.stopping.is_none() && last_checkout_sweep.elapsed() >= Duration::from_secs(60) {
                self.state.sweep_checkouts(&self.workers);
                last_checkout_sweep = Instant::now();
            }
            match inbox.recv_timeout(Duration::from_millis(100)) {
                Ok(Event::Incoming(socket)) if self.peers.len() < 240 => {
                    next += 1;
                    if let Ok(peer) = Peer::greet(next, socket, self.events.clone()) {
                        self.peers.insert(next, peer);
                    }
                }
                Ok(Event::Incoming(_)) => (),
                Ok(Event::Hello(id, input, hello)) => self.hello(id, input, hello),
                Ok(Event::Request(id, request)) => {
                    self.request(id, request);
                }
                Ok(Event::InvalidFrame(id)) => {
                    if let Some(peer) = self.peers.get(&id) {
                        peer.send(object! {"type":"fatal", "error":"frame_too_large"});
                    }
                }
                Ok(Event::Closed(id)) => {
                    self.phones.push.worker_closed(id);
                    self.phones
                        .tickets
                        .close(&mut self.state, Some(id), &self.instance.dir);
                    if let Some(peer) = self.peers.remove(&id) {
                        peer.finish();
                    }
                }
                Ok(Event::RelayEnded(id)) => self.workers.relays.expire(&self.peers, Some(&id)),
                Ok(Event::IrohBound(binding)) => {
                    if self.stopping.is_none() && !lifecycle::stopping() {
                        self.phones
                            .tickets
                            .publish(binding, &mut self.state, &self.instance.dir);
                    }
                }
                Ok(Event::Browse(request, frame)) => self.browse(*request, &frame),
                Ok(Event::Phone(event)) => {
                    if self.stopping.is_none() && !lifecycle::stopping() {
                        self.admit_stream(event);
                    }
                }
                Ok(Event::Failure(e)) => {
                    self.phones
                        .tickets
                        .close(&mut self.state, None, &self.instance.dir);
                    if let Some(transport) = iroh {
                        transport.shutdown();
                    }
                    return Err(e);
                }
                Err(mpsc::RecvTimeoutError::Timeout) => (),
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
            let ttl = Duration::from_millis(self.state.ttl as u64);
            self.workers
                .tick(&self.instance, &mut self.state, &mut self.peers, ttl);
            self.finish_access_changes();
            self.finish_removals();
            self.finish_reads();
            self.finish_inventory();
            self.finish_reviews();
            self.finish_pushes();
            if needed_now(
                &self.state,
                !self.workers.empty() || self.peers.values().any(|p| p.role.is_some()),
            ) {
                needed = Instant::now();
            }
            if self.stopping.is_none() {
                self.tick_broker();
                let current = self.visible_push_delivery();
                if delivery != current {
                    delivery = current;
                    self.phones.host_changed.send_replace(());
                }
                self.phones
                    .tickets
                    .tick(&mut self.state, &self.peers, &self.instance.dir);
                self.changes.set_client_activity(
                    self.workers.relays.connected()
                        || self.phones.host_changed.receiver_count() != 0,
                );
                self.changes
                    .tick(|worker, sid| self.workers.hosts(worker, sid));
            }
            if self.stopping.is_none() && self.awake.tick() {
                self.broadcast(
                    object! {"type":"keep_awake_changed","keepAwake":self.awake.status()},
                );
            }
            let signals = lifecycle::signal_count();
            match shutdown_action(
                self.stopping.is_some(),
                service,
                needed.elapsed() >= Duration::from_secs(300),
                signals - handled_signals,
            ) {
                Shutdown::Drain(reason) => {
                    handled_signals = signals;
                    self.begin_stopping(reason);
                }
                Shutdown::Force => {
                    journal::log(
                        &self.instance.dir,
                        "warn",
                        "shutdown signal received during shutdown; forcing process exit",
                    );
                    process::exit(1);
                }
                Shutdown::Run => (),
            }
            if self.stopping.is_some() {
                drain.get_or_insert_with(Instant::now);
                if let Some(transport) = iroh.take() {
                    transport.shutdown();
                }
            }
        }
        self.workers.relays.shutdown();
        for (_, peer) in self.peers.drain() {
            peer.finish();
        }
        if let Some(reason) = self.stopping {
            // This host has no in-process daemon extensions to dispose.
            journal::outcome(
                &self.instance.dir,
                "daemon_shutdown",
                None,
                Some(object! {"reason":reason,"extensionDisposalTimedOut":false}),
                self.workers.empty(),
                None,
            );
        }
        Ok(())
    }
}

fn main() -> io::Result<ExitCode> {
    let mut args = env::args_os().skip(1);
    if args.next().as_deref() != Some("--agent-dir".as_ref()) || args.len() == 0 {
        return Err(io::Error::other(
            "usage: voltd --agent-dir <new-absolute-path> [--service] [-- <absolute-volt-command> [args...]]",
        ));
    }
    let agent = PathBuf::from(args.next().unwrap());
    let mut workers = workers::Registry::default();
    let mut args = args.peekable();
    let service = args.next_if(|arg| arg == "--service").is_some();
    if let Some(separator) = args.next() {
        workers.command = args.collect();
        if separator != "--"
            || !workers
                .command
                .first()
                .is_some_and(|p| std::path::Path::new(p).is_absolute())
        {
            return Err(io::Error::other(
                "expected -- and an absolute worker executable path",
            ));
        }
    }
    let Some(instance) = Instance::claim(&agent)? else {
        return Ok(instance::contended_exit(&agent));
    };
    if !instance.wait_for_workers()? {
        return Ok(ExitCode::from(7));
    }
    lifecycle::install()?;
    let environment = environment::resolve(service);
    let mut state = state::State::load(&instance.dir)?;
    let policy = match policy::load(&instance.dir, state.ttl) {
        Ok(policy) => policy,
        Err(reason) => {
            journal::log(&instance.dir, "error", &format!("daemon {reason}"));
            return Ok(ExitCode::FAILURE);
        }
    };
    let changes = changes::Service::load(&instance.dir, &workers.command)?;
    let mut awake = settings::Awake::default();
    awake.set(state.settings.get("keepAwakeEnabled") == Some(&Value::Bool(true)));
    workers.relays.journal_dir = instance.dir.clone();
    let listener = transport::Listener::bind(&instance.socket)?;
    if lifecycle::stopping() {
        return Ok(ExitCode::FAILURE);
    }
    // Announce the endpoint only once the loop can answer a probe. The
    // synchronous startup sweeps can exceed a contender's entire budget.
    state.prune_on_start(&agent);
    scratch::sweep(&agent);
    state.sweep_checkouts(&workers);
    if lifecycle::stopping() {
        return Ok(ExitCode::FAILURE);
    }
    instance.ready()?;
    let (events, inbox) = mpsc::sync_channel(64);
    let done = Arc::new(AtomicBool::new(false));
    let accept = control::listen(listener, events.clone(), done.clone());
    let mut host = Host {
        instance,
        changes,
        state,
        workers,
        events,
        peers: HashMap::new(),
        phones: Default::default(),
        readings: vec![],
        inventory: vec![],
        removals: vec![],
        reviews: vec![],
        stopping: None,
        environment,
        policy,
        awake,
    };
    let result = host.run(inbox, service);
    // Unblock accept so the listener drops its own socket before the pidfile.
    done.store(true, Ordering::Release);
    #[cfg(unix)]
    let wake = std::os::unix::net::UnixStream::connect(&host.instance.socket);
    #[cfg(windows)]
    let wake = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&host.instance.socket);
    if wake.is_ok() {
        let _ = accept.join();
    }
    result.map(|()| ExitCode::SUCCESS)
}
