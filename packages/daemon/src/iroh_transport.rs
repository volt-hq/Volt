//! A successful QUIC handshake grants no Volt access. Authenticate each stream.
use crate::{
    control::{Event, Sender},
    journal,
    state::State,
};
use iroh::{
    Endpoint, EndpointId, RelayMode, SecretKey,
    endpoint::{
        AuthenticationError, ConnectingError, ConnectionError, IncomingAddr, QuicTransportConfig,
        TransportErrorCode, presets,
    },
};
use std::{
    collections::HashMap,
    io,
    net::Ipv4Addr,
    path::Path,
    sync::{Arc, Mutex, Weak},
    thread,
    time::Duration,
};
use tokio::{
    runtime,
    sync::{OwnedSemaphorePermit, Semaphore, oneshot, watch},
    task::JoinSet,
    time,
};

mod broker;
mod discovery;
mod handshake;
mod lan;
mod network;
mod recovery;
mod tickets;
pub use handshake::{Admission, Conversation, Phones};
use network::Network;

#[cfg(test)]
mod tests;

const ALPN: &[u8] = b"volt/1";
const STORAGE_FULL: &str = "Computer storage is full. Free space on the computer, then retry.";
const MAX_CONNECTION_TASKS: usize = 128;
const MAX_ACTIVE_STREAMS: usize = 128;
const MAX_ACTIVE_STREAMS_PER_NODE: usize = 16;
const MAX_CONCURRENT_HANDSHAKES: usize = 64;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);

struct StreamLimits {
    active: Arc<Semaphore>,
    nodes: Mutex<HashMap<EndpointId, Weak<Semaphore>>>,
    handshakes: Arc<Semaphore>,
}

impl StreamLimits {
    fn new() -> Self {
        Self {
            active: Arc::new(Semaphore::new(MAX_ACTIVE_STREAMS)),
            nodes: Mutex::new(HashMap::new()),
            handshakes: Arc::new(Semaphore::new(MAX_CONCURRENT_HANDSHAKES)),
        }
    }

    fn try_acquire(
        &self,
        node: EndpointId,
    ) -> Result<(OwnedSemaphorePermit, OwnedSemaphorePermit), (&'static str, usize)> {
        let global = self
            .active
            .clone()
            .try_acquire_owned()
            .map_err(|_| ("global", MAX_ACTIVE_STREAMS))?;
        let mut nodes = self.nodes.lock().unwrap();
        // The permits own the node budget across all connections. Prune dead
        // entries before inserting so rotating node IDs cannot grow this map.
        let local = nodes.get(&node).and_then(Weak::upgrade).unwrap_or_else(|| {
            nodes.retain(|_, entry| entry.strong_count() > 0);
            let permits = Arc::new(Semaphore::new(MAX_ACTIVE_STREAMS_PER_NODE));
            nodes.insert(node, Arc::downgrade(&permits));
            permits
        });
        let local = local
            .try_acquire_owned()
            .map_err(|_| ("node", MAX_ACTIVE_STREAMS_PER_NODE))?;
        Ok((global, local))
    }
}

pub struct Transport {
    lan: lan::Lan,
    recovery: recovery::Monitor,
    // Only a relay actor that has applied this generation can confirm a token.
    access: watch::Sender<(u64, Option<String>)>,
    applied: watch::Receiver<u64>,
    stop: oneshot::Sender<()>,
    thread: thread::JoinHandle<()>,
}

impl crate::Host {
    pub fn start_transport(&mut self) -> Option<Transport> {
        let dir = &self.instance.dir;
        let (network, refresh) = match Network::resolve(&mut self.state, dir, &self.workers.command)
        {
            Ok(Some(pair)) => pair,
            Ok(None) => return None,
            Err(reason) => {
                self.phones.tickets.failed = true;
                journal::log(dir, "warn", reason);
                return None;
            }
        };
        self.phones.broker.refresh_at = refresh;
        self.phones.tickets.network = network.clone();
        match Transport::spawn(&self.state, dir, self.events.clone(), network) {
            Ok(mut transport) => {
                self.phones.host_name = network::host_display_name();
                if !self.phones.tickets.network.loopback {
                    transport.lan.configure(dir);
                }
                Some(transport)
            }
            Err(_) => {
                self.phones.tickets.failed = true;
                journal::log(dir, "warn", "Iroh transport could not start");
                None
            }
        }
    }
}

impl Transport {
    fn spawn(state: &State, dir: &Path, events: Sender, network: Network) -> io::Result<Self> {
        let key = state.iroh_key()?;
        let token = network.access(state);
        let recovery = if token.is_some() {
            recovery::Monitor::Confirm(std::time::Instant::now() + Duration::from_secs(15))
        } else {
            recovery::Monitor::Initial
        };
        let (access, changes) = watch::channel((0, token));
        let (acknowledge, applied) = watch::channel(0);
        let port = state.iroh_port();
        let dir = dir.to_owned();
        let runtime = runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let (stop, stopped) = oneshot::channel();
        let thread = thread::Builder::new()
            .name("voltd-iroh".into())
            .spawn(move || {
                if let Err(reason) = runtime.block_on(run(
                    key,
                    port,
                    events,
                    stopped,
                    network,
                    changes,
                    acknowledge,
                )) {
                    journal::log(&dir, "warn", reason);
                }
                runtime.shutdown_timeout(Duration::from_secs(1));
            })?;
        Ok(Self {
            lan: Default::default(),
            recovery,
            access,
            applied,
            stop,
            thread,
        })
    }

    pub fn update(&mut self, host: &mut crate::Host) {
        let tickets = &mut host.phones.tickets;
        tickets.connected = false;
        if self.stopped() {
            tickets.failed = true;
            tickets.address = None;
            tickets.endpoint = Default::default();
        } else if !tickets.network.loopback {
            // Sample status after observing the actor acknowledgement. The
            // previous generation may still be connected before that point.
            let applied = *self.applied.borrow();
            let connected = tickets.refresh_address();
            if tickets.network.mode == "production" {
                let token = tickets.network.access(&host.state);
                let active = !tickets.managed() || token.is_some();
                let generation = self.access.borrow().0;
                let changed = std::mem::take(&mut host.phones.broker.reconnect)
                    || self.access.borrow().1 != token;
                tickets.connected = active && !changed && applied == generation && connected;
                let now = std::time::Instant::now();
                if changed && active {
                    self.recovery = recovery::Monitor::Confirm(now + Duration::from_secs(15));
                }
                let retry =
                    self.recovery
                        .observe(active, tickets.connected, now, &host.instance.dir);
                if retry || changed {
                    self.access.send_replace((generation + 1, token));
                }
            }
        }
        self.lan.update(host);
    }

    pub fn stopped(&self) -> bool {
        self.stop.is_closed()
    }

    pub fn shutdown(self) {
        let _ = self.stop.send(());
        let _ = self.thread.join();
    }
}

async fn run(
    key: SecretKey,
    port: Option<u16>,
    events: Sender,
    mut stopped: oneshot::Receiver<()>,
    network: Network,
    mut access: watch::Receiver<(u64, Option<String>)>,
    applied: watch::Sender<u64>,
) -> Result<(), &'static str> {
    let relays = network.relays(access.borrow().1.as_deref());
    let endpoint = tokio::select! {
        biased;
        _ = &mut stopped => return Ok(()),
        result = bind(key, port, network.loopback, relays) => result.map_err(|_| "Iroh bind failed")?,
    };
    let endpoint = Arc::new(endpoint);
    let outcome = tokio::select! {
        biased;
        _ = stopped => Ok(()),
        result = serve(&endpoint, events, network.loopback) => result,
        _ = async {
            while access.changed().await.is_ok() {
                let (generation, token) = access.borrow_and_update().clone();
                let map = network.relays(token.as_deref()).relay_map();
                let mut replaced = true;
                for url in network.urls.iter().map(|s|s.parse().expect("validated URL")) {
                    if let Some(config) = map.get(&url) {
                        // The fork replaces the map entry, discards the old builder
                        // and sets home to Connecting before acknowledging restart.
                        replaced &= endpoint.reconnect_relay(url, config).await.is_ok();
                    } else {
                        endpoint.remove_relay(&url).await;
                    }
                }
                if replaced {
                    applied.send_replace(generation);
                }
            }
        } => Ok(()),
    };
    let _ = time::timeout(Duration::from_secs(2), endpoint.close()).await;
    outcome
}

async fn bind(
    key: SecretKey,
    saved: Option<u16>,
    loopback: bool,
    relays: RelayMode,
) -> io::Result<Endpoint> {
    let bind_port = |port| {
        let builder = Endpoint::builder(presets::Minimal).relay_mode(relays.clone());
        // Never leave a default IPv6 wildcard socket in offline profiles.
        let (builder, ip) = if loopback {
            (builder.clear_ip_transports(), Ipv4Addr::LOCALHOST)
        } else {
            (builder, Ipv4Addr::UNSPECIFIED)
        };
        let builder = builder
            .bind_addr((ip, port))
            .expect("a literal IPv4 address")
            .secret_key(key.clone())
            .transport_config(
                QuicTransportConfig::builder()
                    // Leave room to accept and reset excess streams at the node limit.
                    .max_concurrent_bidi_streams(64u8.into())
                    .max_concurrent_uni_streams(0u8.into())
                    .datagram_receive_buffer_size(None)
                    .build(),
            );
        builder.bind()
    };
    if let Some(port) = saved {
        // A previous daemon may still be releasing the saved UDP socket.
        for attempt in 0..3 {
            if attempt > 0 {
                time::sleep(Duration::from_millis(250)).await;
            }
            if let Ok(endpoint) = bind_port(port).await {
                return Ok(endpoint);
            }
        }
    }
    bind_port(0).await.map_err(io::Error::other)
}

pub struct Binding {
    endpoint: std::sync::Weak<Endpoint>,
    key: SecretKey,
    port: u16,
    activate: oneshot::Sender<()>,
}

// Never format the error: even a QUIC close reason can contain arbitrary peer text.
fn error_class(error: &ConnectionError) -> &'static str {
    let code = match error {
        ConnectionError::TimedOut => return "timeout",
        ConnectionError::ApplicationClosed(_) | ConnectionError::Reset => return "closed",
        ConnectionError::ConnectionClosed(close) => close.error_code,
        ConnectionError::TransportError(error) => error.code,
        _ => return "other",
    };
    if code == TransportErrorCode::crypto(120) {
        "alpn" // TLS no_application_protocol
    } else if (0x100..=0x1ff).contains(&u64::from(code)) {
        "tls"
    } else if matches!(error, ConnectionError::ConnectionClosed(_)) {
        "closed"
    } else {
        "other"
    }
}

async fn serve(
    endpoint: &Arc<Endpoint>,
    events: Sender,
    loopback: bool,
) -> Result<(), &'static str> {
    let sockets = endpoint.bound_sockets();
    let Some(addr) = sockets.iter().find(|s| s.is_ipv4()) else {
        return Err("missing Iroh IPv4 socket");
    };
    if (loopback && (sockets.len() != 1 || !addr.ip().is_loopback())) || addr.port() == 0 {
        return Err("unexpected Iroh bind address");
    }
    // Only the control loop writes V1 state. Never block this thread on
    // its queue: shutdown may already be joining us.
    let (activate, published) = oneshot::channel();
    events
        .try_send(Event::IrohBound(Binding {
            endpoint: Arc::downgrade(endpoint),
            key: endpoint.secret_key().clone(),
            port: addr.port(),
            activate,
        }))
        .map_err(|_| "could not notify control loop of Iroh bind")?;
    if published.await.is_err() {
        return Ok(());
    }
    endpoint.set_alpns(vec![ALPN.to_vec()]);
    let host = endpoint.id();
    let limits = Arc::new(StreamLimits::new());
    let mut tasks = JoinSet::new();
    loop {
        tokio::select! {
            biased;
            _ = tasks.join_next(), if !tasks.is_empty() => (),
            incoming = endpoint.accept() => {
                let Some(incoming) = incoming else { return Ok(()) };
                if tasks.len() >= MAX_CONNECTION_TASKS {
                    incoming.refuse();
                    // No transport identity is known at the task limit.
                    let _ = events.try_send(Event::Phone(Admission::ConnectionTaskLimit));
                    continue;
                }
                let events = events.clone();
                let limits = limits.clone();
                tasks.spawn(async move {
                    let relay_endpoint = match incoming.remote_addr() {
                        IncomingAddr::Relay { endpoint_id, .. } => Some(endpoint_id),
                        _ => None,
                    };
                    let class = match time::timeout(HANDSHAKE_TIMEOUT, incoming).await {
                        Ok(Ok(connection)) => return handshake::serve(connection, host, events, limits, HANDSHAKE_TIMEOUT).await,
                        Err(_) => "timeout",
                        Ok(Err(ConnectingError::ConnectionError { source: ConnectionError::LocallyClosed, .. })) => return,
                        Ok(Err(ConnectingError::ConnectionError { source, .. })) => error_class(&source),
                        Ok(Err(ConnectingError::HandshakeFailure { source: AuthenticationError::NoAlpn { .. }, .. })) => "alpn",
                        Ok(Err(ConnectingError::HandshakeFailure { .. })) => "tls",
                        Ok(Err(_)) => "other",
                    };
                    let _ = events.try_send(Event::Phone(Admission::TransportRejected { relay_endpoint, class }));
                });
            }
        }
    }
}
