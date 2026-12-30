//! Only paired profiles announce live, local, private IPv4 candidates. The
//! opaque DNS-SD instance is a correlation hint; Iroh authenticates the peer.
use crate::{
    Host,
    instance::{digest, hex_string},
    journal, policy, proof,
    wire::{self, Value},
};
use iroh::EndpointAddr;
use mdns_sd::{
    DaemonEvent, DaemonStatus, IfKind, IfPredicate, Receiver, ServiceDaemon, ServiceInfo,
};
use std::{
    env, fs,
    io::ErrorKind,
    net::IpAddr,
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};
use tokio::sync::watch;

const SERVICE: &str = "_volt._udp.local.";
const WAIT: Duration = Duration::from_secs(1);

#[derive(Clone, PartialEq, Eq)]
struct Binding {
    node: String,
    port: u16,
    addresses: Vec<IpAddr>,
}
impl Binding {
    fn candidates(address: Option<&EndpointAddr>, port: u16, paired: bool) -> Option<Self> {
        let address = address.filter(|_| paired && port != 0)?;
        let mut addresses: Vec<_> = address
            .ip_addrs()
            .filter(|s| s.port() == port && matches!(s.ip(), IpAddr::V4(ip) if ip.is_private()))
            .map(|s| s.ip())
            .collect();
        addresses.sort_unstable();
        addresses.dedup();
        (!addresses.is_empty()).then(|| Self {
            node: address.id.to_string(),
            port,
            addresses,
        })
    }
    fn interfaces(&self) -> IfKind {
        let candidates = self.addresses.clone();
        IfKind::Predicate(IfPredicate::new(move |iface| {
            iface.is_oper_up() && !iface.is_loopback() && candidates.contains(&iface.ip())
        }))
    }
    fn record(&self, local: &[IpAddr], nonce: &str) -> Option<ServiceInfo> {
        let addresses: Vec<_> = self
            .addresses
            .iter()
            .copied()
            .filter(|addr| local.contains(addr))
            .collect();
        if addresses.is_empty() {
            return None;
        }
        let hash =
            digest(format!("volt-lan-v1:{nonce}:{}", self.node.to_ascii_lowercase()).as_bytes());
        let name = format!("v1-{nonce}-{}", &hash[..32]);
        let hostname = format!("volt-{}.local.", hex_string(&proof::random::<8>().ok()?));
        let mut info = ServiceInfo::new(
            SERVICE,
            &name,
            &hostname,
            addresses.as_slice(),
            self.port,
            None,
        )
        .ok()?;
        info.set_interfaces(addresses.into_iter().map(IfKind::Addr).collect());
        info.set_requires_probe(true);
        Some(info)
    }
}

struct Announcement {
    daemon: ServiceDaemon,
    name: String,
    events: Receiver<DaemonEvent>,
}
impl Announcement {
    fn start(binding: &Binding, port: u16) -> Option<Self> {
        let daemon = ServiceDaemon::new_with_port(port).ok()?;
        let setup = || {
            // Apply the predicate to local interface addresses, not subnets.
            // Ask for status after filtering, before any service is registered.
            daemon.disable_interface(IfKind::All).ok()?;
            daemon.enable_interface(binding.interfaces()).ok()?;
            let DaemonStatus::Running(status) = daemon.status().ok()?.recv_timeout(WAIT).ok()?
            else {
                return None;
            };
            let local: Vec<_> = status
                .enabled_intfs()
                .iter()
                .filter_map(|i| i.ipv4())
                .filter(|m| m.is_joined())
                .flat_map(|m| m.addrs().iter().copied())
                .collect();
            let info = binding.record(&local, &hex_string(&proof::random::<8>().ok()?))?;
            let name = info.get_fullname().to_owned();
            let events = daemon.monitor().ok()?;
            daemon.register(info).ok()?;
            Some((name, events))
        };
        let Some((name, events)) = setup() else {
            if let Ok(done) = daemon.shutdown() {
                let _ = done.recv_timeout(WAIT);
            }
            return None;
        };
        Some(Self {
            daemon,
            name,
            events,
        })
    }
}
impl Drop for Announcement {
    fn drop(&mut self) {
        if let Ok(done) = self.daemon.unregister(&self.name) {
            let _ = done.recv_timeout(WAIT);
        }
        if let Ok(done) = self.daemon.shutdown() {
            let _ = done.recv_timeout(WAIT);
        }
    }
}

#[derive(Default)]
pub struct Lan {
    dir: Option<PathBuf>,
    worker: Option<(watch::Sender<Option<Binding>>, thread::JoinHandle<()>)>,
    retry: Backoff,
}
impl Lan {
    pub fn configure(&mut self, dir: &Path) {
        if env::var("VOLT_DISABLE_LAN_DISCOVERY").as_deref() == Ok("1")
            || env::var("VOLT_OFFLINE").as_deref() == Ok("1")
        {
            return;
        }
        let enabled = match fs::read_to_string(dir.parent().unwrap().join("settings.json")) {
            Ok(data) => wire::parse(&data).is_some_and(|settings| {
                matches!(
                    policy::discovery(&settings, "lanDiscovery"),
                    None | Some(Value::Bool(true))
                )
            }),
            Err(e) => e.kind() == ErrorKind::NotFound,
        };
        self.dir = enabled.then(|| dir.to_owned());
    }
    pub fn update(&mut self, host: &Host) {
        let Some(dir) = self.dir.as_ref() else {
            return;
        };
        let desired = Binding::candidates(
            host.phones.tickets.address.as_ref(),
            host.state.iroh_port().unwrap_or_default(),
            host.state.devices.has_clients(),
        );
        let now = Instant::now();
        if self
            .worker
            .as_ref()
            .is_some_and(|(_, handle)| handle.is_finished())
        {
            self.worker = None;
            self.retry.fail(now);
        }
        if let Some((send, handle)) = &self.worker {
            if *send.borrow() != desired {
                send.send_replace(desired);
                handle.thread().unpark();
            }
        } else if desired.is_some() && self.retry.ready(now) {
            let (send, receive) = watch::channel(desired);
            let dir = dir.clone();
            if let Ok(handle) = thread::Builder::new()
                .name("volt-lan".into())
                .spawn(move || run(receive, &dir))
            {
                self.worker = Some((send, handle));
                self.retry = Backoff::default();
            } else {
                self.retry.fail(now);
            }
        }
    }
}
impl Drop for Lan {
    fn drop(&mut self) {
        if let Some((send, handle)) = self.worker.take() {
            drop(send);
            handle.thread().unpark();
            let _ = handle.join();
        }
    }
}
#[derive(Default)]
struct Backoff {
    until: Option<Instant>,
    failures: u32,
}
impl Backoff {
    fn fail(&mut self, now: Instant) {
        self.until = Some(now + Duration::from_secs((1u64 << self.failures).min(60)));
        self.failures = (self.failures + 1).min(6);
    }
    fn ready(&self, now: Instant) -> bool {
        self.until.is_none_or(|until| now >= until)
    }
}

enum Health {
    Probing,
    Announced,
    Lost,
}
impl Announcement {
    fn health(&self) -> Health {
        let mut status = Health::Probing;
        for event in self.events.try_iter() {
            match event {
                DaemonEvent::Announce(name, _) if name.eq_ignore_ascii_case(&self.name) => {
                    status = Health::Announced
                }
                DaemonEvent::Error(_)
                | DaemonEvent::NameChange(_)
                | DaemonEvent::IpDel(_)
                | DaemonEvent::IpAdd(_) => return Health::Lost,
                _ => (),
            }
        }
        if self.events.is_disconnected() {
            Health::Lost
        } else {
            status
        }
    }
}

// Registration is asynchronous: only Announce confirms a successful probe.
// Each driver belongs to one desired binding and dies before its replacement.
struct Driver<A> {
    active: Option<A>,
    probing_until: Option<Instant>,
    retry: Backoff,
}
impl<A> Driver<A> {
    fn new() -> Self {
        Self {
            active: None,
            probing_until: None,
            retry: Backoff::default(),
        }
    }
    fn tick(
        &mut self,
        now: Instant,
        start: impl FnOnce() -> Option<A>,
        health: impl FnOnce(&A) -> Health,
    ) -> bool {
        if let Some(active) = &self.active {
            match health(active) {
                Health::Announced => {
                    self.probing_until = None;
                    self.retry = Backoff::default();
                    return true;
                }
                Health::Probing if self.probing_until.is_none_or(|until| now < until) => {
                    return true;
                }
                _ => self.active = None,
            }
        } else if !self.retry.ready(now) {
            return true;
        } else if let Some(active) = start() {
            self.active = Some(active);
            self.probing_until = Some(now + Duration::from_secs(8));
            return true;
        }
        self.probing_until = None;
        self.retry.fail(now);
        false
    }
}
fn run(mut receive: watch::Receiver<Option<Binding>>, dir: &Path) {
    while receive.has_changed().is_ok() {
        let desired = receive.borrow_and_update().clone();
        let mut driver = Driver::new();
        while matches!(receive.has_changed(), Ok(false)) {
            if let Some(binding) = &desired {
                if !driver.tick(
                    Instant::now(),
                    || Announcement::start(binding, mdns_sd::MDNS_PORT),
                    Announcement::health,
                ) && driver.retry.failures == 1
                {
                    journal::log(dir, "warn", "LAN announcement unavailable; retrying");
                }
                thread::park_timeout(WAIT);
            } else {
                thread::park();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unchanged_binding_retries_failed_lost_and_stuck_probes() {
        let start = Instant::now();
        let at = |secs| start + Duration::from_secs(secs);
        let mut driver = Driver::new();
        assert!(!driver.tick(at(0), || None, |_| unreachable!()));
        assert!(driver.tick(at(0), || panic!("retry too early"), |_| unreachable!()));
        assert!(!driver.tick(at(1), || None, |_| unreachable!()));
        assert!(driver.tick(at(3), || Some(1), |_| unreachable!()));
        assert!(driver.probing_until.is_some());
        assert!(!driver.tick(at(11), || unreachable!(), |_| Health::Probing));
        assert!(driver.tick(at(15), || Some(2), |_| unreachable!()));
        assert!(driver.tick(at(16), || unreachable!(), |_| Health::Announced));
        assert!(driver.probing_until.is_none());
        assert!(!driver.tick(at(17), || unreachable!(), |_| Health::Lost));
        assert!(driver.tick(at(18), || Some(3), |_| unreachable!()));
        assert_eq!(driver.active, Some(3));
        let mut retry = Backoff::default();
        for n in 0..100 {
            retry.fail(at(n));
        }
        assert!(!retry.ready(at(158)) && retry.ready(at(159)));
    }
    #[test]
    #[ignore = "requires VOLT_TEST_LAN_IPV4 on a controlled multicast interface"]
    fn browse_and_withdraw_on_private_interface() {
        use mdns_sd::ServiceEvent;
        let ip: IpAddr = env::var("VOLT_TEST_LAN_IPV4").unwrap().parse().unwrap();
        assert!(matches!(ip,IpAddr::V4(addr) if addr.is_private()));
        let port = std::net::UdpSocket::bind((ip, 0))
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let mut binding = Binding {
            node: "0".repeat(64),
            port: 47000,
            addresses: vec![ip],
        };
        let browser = ServiceDaemon::new_with_port(port).unwrap();
        browser.disable_interface(IfKind::All).unwrap();
        browser.enable_interface(binding.interfaces()).unwrap();
        let events = browser.browse(SERVICE).unwrap();
        for i in 0..8 {
            binding.port = 47000 + i;
            let ad = Announcement::start(&binding, port).expect("join selected IPv4 interface");
            let deadline = Instant::now() + Duration::from_secs(8);
            loop {
                let event = events.recv_deadline(deadline).unwrap();
                if let ServiceEvent::ServiceResolved(found) = event
                    && found.get_fullname() == ad.name
                {
                    assert_eq!(found.get_port(), binding.port);
                    assert!(found.get_properties().is_empty());
                    assert_eq!(found.get_addresses().len(), 1);
                    assert!(found.get_addresses().iter().all(|a| a.to_ip_addr() == ip));
                    break;
                }
            }
            let name = ad.name.clone();
            // The browser can resolve the packet before the sender notifies its monitor.
            let confirmation = ad.events.recv_deadline(deadline).unwrap();
            assert!(
                matches!(confirmation, DaemonEvent::Announce(n, _) if n.eq_ignore_ascii_case(&name))
            );
            drop(ad);
            loop {
                let event = events.recv_deadline(deadline).unwrap();
                if matches!(event,ServiceEvent::ServiceRemoved(_,removed) if removed==name) {
                    break;
                }
            }
        }
        browser.shutdown().unwrap().recv_timeout(WAIT).unwrap();
    }
    #[test]
    fn require_paired_live_private_local_ipv4_on_bound_port() {
        let mut addr = EndpointAddr::new(iroh::SecretKey::generate().public());
        for socket in [
            "127.0.0.1:5000",
            "10.0.0.3:5000",
            "10.0.0.4:5001",
            "[fd00::2]:5000",
            "203.0.113.10:5000",
            "172.15.0.1:5000",
            "172.32.0.1:5000",
            "169.254.0.2:5000",
            "192.168.1.3:5000",
        ] {
            addr = addr.with_ip_addr(socket.parse().unwrap());
        }
        assert!(Binding::candidates(Some(&addr), 5000, false).is_none());
        assert!(Binding::candidates(Some(&addr), 0, true).is_none());
        assert!(Binding::candidates(None, 5000, true).is_none());
        let binding = Binding::candidates(Some(&addr), 5000, true).unwrap();
        assert_eq!(binding.addresses.len(), 2);
        let local: IpAddr = "10.0.0.3".parse().unwrap();
        assert!(binding.record(&[], "0123456789abcdef").is_none());
        let info = binding
            .record(&[local, "10.0.0.4".parse().unwrap()], "0123456789abcdef")
            .unwrap();
        assert_eq!(info.get_addresses(), &[local].into());
    }
    #[test]
    fn swift_matching_vector_and_no_txt_payload() {
        let binding = Binding {
            node: "0".repeat(64),
            port: 47000,
            addresses: vec!["192.168.1.15".parse().unwrap()],
        };
        let record = |nonce| binding.record(&binding.addresses, nonce).unwrap();
        let info = record("0123456789abcdef");
        assert_eq!(
            info.get_fullname(),
            "v1-0123456789abcdef-a16a98940e8023fc66026ed9d4c6b73a._volt._udp.local."
        );
        assert_eq!(info.get_port(), 47000);
        assert!(info.get_properties().is_empty() && !info.is_addr_auto() && info.requires_probe());
        let hostname = info
            .get_hostname()
            .strip_prefix("volt-")
            .unwrap()
            .strip_suffix(".local.")
            .unwrap();
        assert_eq!(hostname.len(), 16);
        assert!(hostname.bytes().all(|c| c.is_ascii_hexdigit()));
        let next = record("0123456789abcdee");
        assert_ne!(info.get_hostname(), next.get_hostname());
        assert_ne!(info.get_fullname(), next.get_fullname());
    }
}
