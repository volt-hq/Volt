use super::*;
use crate::{instance, proof, wire};
use iroh::{EndpointAddr, endpoint::ConnectionError};
use std::{env, fs, net::UdpSocket, path::PathBuf, sync::mpsc};

const TIMEOUT: Duration = Duration::from_secs(5);

struct Profile(PathBuf);

impl Profile {
    fn new() -> Self {
        let path = env::temp_dir().join(proof::uuid().unwrap());
        instance::private_dir(&path).unwrap();
        Self(path)
    }

    fn bind(&self, state: &State) -> (Transport, Binding) {
        let (events, inbox) = mpsc::sync_channel(1);
        let transport = Transport::spawn(state, &self.0, events).unwrap();
        let Event::IrohBound(binding) = inbox.recv_timeout(TIMEOUT).unwrap() else {
            panic!("expected endpoint bind");
        };
        (transport, binding)
    }

    fn start(&self) -> (Transport, EndpointAddr) {
        let mut state = State::load(&self.0).unwrap();
        let (transport, binding) = self.bind(&state);
        let addr = EndpointAddr::new(binding.key.public())
            .with_ip_addr((Ipv4Addr::LOCALHOST, binding.port).into());
        binding.publish(&mut state, &self.0);
        (transport, addr)
    }
}

impl Drop for Profile {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[tokio::test(flavor = "current_thread")]
async fn negotiates_only_volt_and_refuses_application_access() {
    let profile = Profile::new();
    let (transport, addr) = profile.start();
    let peer = bind(SecretKey::generate(), None).await.unwrap();
    time::timeout(TIMEOUT, async {
        assert!(peer.connect(addr.clone(), b"other/1").await.is_err());
        let conn = peer.connect(addr.clone(), b"volt/1").await.unwrap();
        assert_eq!(conn.alpn(), b"volt/1");
        assert_eq!(conn.remote_id(), addr.id);
        let ConnectionError::ApplicationClosed(reason) = conn.closed().await else {
            panic!("expected an explicit application refusal");
        };
        assert_eq!(&reason.reason[..], b"iroh_unavailable");
        assert!(conn.open_bi().await.is_err());
    })
    .await
    .unwrap();
    peer.close().await;
    transport.shutdown();
}

#[test]
fn reuses_v1_identity_and_port_then_persists_a_busy_port_replacement() {
    let profile = Profile::new();
    let (first, addr) = profile.start();
    let saved = State::load(&profile.0).unwrap();
    let port = saved.iroh_port().unwrap();
    assert_eq!(saved.iroh_key().unwrap().public(), addr.id);
    first.shutdown();
    let (second, reused) = profile.start();
    assert_eq!(reused, addr);
    second.shutdown();
    let held = UdpSocket::bind((Ipv4Addr::LOCALHOST, port)).unwrap();
    let (third, fallback) = profile.start();
    assert_eq!(fallback.id, addr.id);
    assert_ne!(fallback, addr);
    third.shutdown();
    drop(held);
    let (last, latest) = profile.start();
    assert_eq!(latest, fallback);
    last.shutdown();
}

#[test]
fn binding_publishes_against_current_state_not_the_startup_snapshot() {
    let profile = Profile::new();
    let mut state = State::load(&profile.0).unwrap();
    let (transport, binding) = profile.bind(&state);
    state.setting("themeName", "light").unwrap();
    binding.publish(&mut state, &profile.0);
    transport.shutdown();
    let loaded = State::load(&profile.0).unwrap();
    assert_eq!(loaded.settings.string("themeName"), Some("light"));
    assert!(loaded.iroh_port().is_some());
}

#[test]
fn failed_publish_closes_the_socket_without_installing_a_key_or_port() {
    let profile = Profile::new();
    let mut state = State::load(&profile.0).unwrap();
    let (transport, binding) = profile.bind(&state);
    let port = binding.port;
    let path = profile.0.join("state.json");
    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    binding.publish(&mut state, &profile.0);
    transport.thread.join().unwrap();
    UdpSocket::bind((Ipv4Addr::LOCALHOST, port)).unwrap();
    fs::remove_dir(&path).unwrap();
    state.setting("themeName", "dark").unwrap();
    let snapshot = wire::parse(&fs::read_to_string(path).unwrap()).unwrap();
    assert!(snapshot.get("irohSecretKey").is_none());
    assert!(
        snapshot
            .get("settings")
            .unwrap()
            .get("irohBindPort")
            .is_none()
    );
}

#[test]
fn shutdown_while_waiting_for_publication_releases_the_socket() {
    let profile = Profile::new();
    let state = State::load(&profile.0).unwrap();
    let (transport, binding) = profile.bind(&state);
    transport.shutdown();
    UdpSocket::bind((Ipv4Addr::LOCALHOST, binding.port)).unwrap();
    assert!(binding.activate.is_closed());
}
