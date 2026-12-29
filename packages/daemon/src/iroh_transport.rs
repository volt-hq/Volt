//! A successful QUIC handshake grants no Volt access. Authenticate each stream.
use crate::{
    control::{Event, Sender},
    journal,
    state::State,
};
use iroh::{
    Endpoint, EndpointAddr, SecretKey,
    endpoint::{QuicTransportConfig, presets},
};
use std::{io, net::Ipv4Addr, path::Path, sync::Arc, thread, time::Duration};
use tokio::{
    runtime,
    sync::{Semaphore, oneshot},
    task::JoinSet,
    time,
};

mod discovery;
mod handshake;
mod tickets;
pub use handshake::{Admission, Conversation, Phones};

#[cfg(test)]
mod tests;

const ALPN: &[u8] = b"volt/1";
const MAX_CONNECTION_TASKS: usize = 128;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);

pub struct Transport {
    stop: oneshot::Sender<()>,
    thread: thread::JoinHandle<()>,
}

pub fn start(state: &State, dir: &Path, events: Sender) -> Option<Transport> {
    // Only the existing relay-disabled mode is supported. Never silently
    // downgrade a production or development relay configuration to direct.
    if std::env::var("VOLT_IROH_RELAY_MODE").ok()?.trim() != "disabled" {
        return None;
    }
    Transport::spawn(state, dir, events)
        .inspect_err(|_| journal::log(dir, "warn", "Iroh transport could not start"))
        .ok()
}

impl Transport {
    fn spawn(state: &State, dir: &Path, events: Sender) -> io::Result<Self> {
        let key = state.iroh_key()?;
        let port = state.iroh_port();
        let dir = dir.to_owned();
        let runtime = runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let (stop, stopped) = oneshot::channel();
        let thread = thread::Builder::new()
            .name("voltd-iroh".into())
            .spawn(move || {
                if let Err(reason) = runtime.block_on(run(key, port, events, stopped)) {
                    journal::log(&dir, "warn", reason);
                }
                runtime.shutdown_timeout(Duration::from_secs(1));
            })?;
        Ok(Self { stop, thread })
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
) -> Result<(), &'static str> {
    let endpoint = tokio::select! {
        biased;
        _ = &mut stopped => return Ok(()),
        result = bind(key, port) => result.map_err(|_| "Iroh loopback bind failed")?,
    };
    let outcome = tokio::select! {
        biased;
        _ = stopped => Ok(()),
        result = serve(&endpoint, events) => result,
    };
    let _ = time::timeout(Duration::from_secs(2), endpoint.close()).await;
    outcome
}

async fn bind(key: SecretKey, saved: Option<u16>) -> io::Result<Endpoint> {
    let bind_port = |port| {
        // Minimal has no DNS discovery or relay. Remove *both* wildcard
        // sockets before adding loopback, including the optional IPv6 one.
        let builder = Endpoint::builder(presets::Minimal)
            .clear_ip_transports()
            .bind_addr((Ipv4Addr::LOCALHOST, port))
            .expect("a literal IPv4 address")
            .secret_key(key.clone())
            .transport_config(
                QuicTransportConfig::builder()
                    .max_concurrent_bidi_streams(8u8.into())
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
    key: SecretKey,
    port: u16,
    activate: oneshot::Sender<()>,
}

impl Binding {
    pub fn publish(self, state: &mut State, dir: &Path) -> Option<EndpointAddr> {
        let changed = state.iroh_port().is_some_and(|port| port != self.port);
        let host = self.key.public();
        if state.persist_iroh(self.key, self.port).is_err() {
            journal::log(dir, "warn", "Iroh endpoint state could not be saved");
            return None;
        }
        if changed {
            journal::log(dir, "warn", "Iroh could not reuse the saved direct port");
        }
        self.activate.send(()).ok()?;
        Some(EndpointAddr::new(host).with_ip_addr((Ipv4Addr::LOCALHOST, self.port).into()))
    }
}

async fn serve(endpoint: &Endpoint, events: Sender) -> Result<(), &'static str> {
    let sockets = endpoint.bound_sockets();
    let [addr] = sockets.as_slice() else {
        return Err("unexpected Iroh socket count");
    };
    if !addr.ip().is_loopback() || addr.port() == 0 {
        return Err("unexpected Iroh bind address");
    }
    // Only the control loop writes V1 state. Never block this thread on
    // its queue: shutdown may already be joining us.
    let (activate, published) = oneshot::channel();
    events
        .try_send(Event::IrohBound(Binding {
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
    let handshakes = Arc::new(Semaphore::new(64));
    let mut tasks = JoinSet::new();
    loop {
        tokio::select! {
            biased;
            _ = tasks.join_next(), if !tasks.is_empty() => (),
            incoming = endpoint.accept() => {
                let Some(incoming) = incoming else { return Ok(()) };
                if tasks.len() >= MAX_CONNECTION_TASKS {
                    incoming.refuse();
                    continue;
                }
                let events = events.clone();
                let handshakes = handshakes.clone();
                tasks.spawn(async move {
                    if let Ok(Ok(connection)) = time::timeout(HANDSHAKE_TIMEOUT, incoming).await {
                        handshake::serve(connection, host, events, handshakes).await;
                    }
                });
            }
        }
    }
}
