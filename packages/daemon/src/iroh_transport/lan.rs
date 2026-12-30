//! Paired profiles may advertise only live private IPv4 candidates. The
//! source adapter checks the workstation interfaces and owns mDNS probing.
use crate::{
    Host, journal, policy, store,
    wire::{self, Value},
};
use iroh::EndpointAddr;
use std::{
    env, fs,
    io::ErrorKind,
    net::IpAddr,
    path::Path,
    process::{Child, Stdio},
    thread,
    time::{Duration, Instant},
};

#[derive(Default)]
pub struct Lan {
    enabled: bool,
    advertised: Vec<String>,
    child: Option<Child>,
    withdrawing: Option<Instant>,
}

fn candidates(address: Option<&EndpointAddr>, port: u16, paired: bool) -> Vec<String> {
    let Some(address) = address.filter(|_| paired && port != 0) else {
        return vec![];
    };
    let mut sockets: Vec<_> = address
        .ip_addrs()
        .filter(|s| s.port() == port && matches!(s.ip(), IpAddr::V4(ip) if ip.is_private()))
        .map(ToString::to_string)
        .collect();
    sockets.sort_unstable();
    sockets
}

impl Lan {
    pub fn configure(&mut self, dir: &Path) {
        if env::var("VOLT_DISABLE_LAN_DISCOVERY").as_deref() == Ok("1")
            || env::var("VOLT_OFFLINE").as_deref() == Ok("1")
        {
            return;
        }
        self.enabled = match fs::read_to_string(dir.parent().unwrap().join("settings.json")) {
            Ok(data) => wire::parse(&data).is_some_and(|settings| {
                matches!(
                    policy::discovery(&settings, "lanDiscovery"),
                    None | Some(Value::Bool(true))
                )
            }),
            Err(e) => e.kind() == ErrorKind::NotFound,
        };
    }

    pub fn update(&mut self, host: &Host) {
        if !self.enabled {
            return;
        }
        let port = host.state.iroh_port().unwrap_or_default();
        let address = host.phones.tickets.address.as_ref();
        let desired = candidates(address, port, host.state.devices.has_clients());
        let dir = &host.instance.dir;
        if let Some(child) = &mut self.child {
            if let Ok(Some(status)) = child.try_wait() {
                if !status.success() {
                    journal::log(dir, "warn", "LAN announcement failed");
                }
                self.child = None;
                self.withdrawing = None;
            } else if self.advertised != desired || self.withdrawing.is_some() {
                child.stdin.take();
                self.advertised.clear();
                if self.withdrawing.get_or_insert_with(Instant::now).elapsed()
                    >= Duration::from_secs(2)
                {
                    let _ = child.kill();
                }
                return;
            }
        }
        if self.advertised == desired {
            return;
        }
        self.advertised = desired;
        if self.advertised.is_empty() {
            return;
        }
        if let Some(mut cmd) = store::source_runtime(
            &host.workers.command,
            dir.parent().unwrap(),
            include_str!("../lan.mjs"),
        ) {
            self.child = cmd
                .arg(address.unwrap().id.to_string())
                .arg(port.to_string())
                .args(&self.advertised)
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .spawn()
                .ok();
        }
        if self.child.is_none() {
            journal::log(dir, "warn", "Could not start LAN announcement");
        }
    }
}

impl Drop for Lan {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            child.stdin.take();
            let start = Instant::now();
            while start.elapsed() < Duration::from_secs(2) {
                if let Ok(Some(_)) = child.try_wait() {
                    return;
                }
                thread::sleep(Duration::from_millis(10));
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

#[test]
fn only_paired_live_private_ipv4_candidates_are_announced() {
    let mut addr = EndpointAddr::new(iroh::SecretKey::generate().public());
    for address in [
        "127.0.0.1:5000",
        "10.0.0.3:5000",
        "10.0.0.3:5001",
        "[::1]:5000",
        "203.0.113.10:5000",
    ] {
        addr = addr.with_ip_addr(address.parse().unwrap());
    }
    assert!(candidates(Some(&addr), 5000, false).is_empty());
    assert!(candidates(None, 5000, true).is_empty());
    assert_eq!(candidates(Some(&addr), 5000, true), ["10.0.0.3:5000"]);
}
