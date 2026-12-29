use super::*;
use crate::{instance, proof, wire};
use iroh::EndpointAddr;
use std::{env, fs, net::UdpSocket, path::PathBuf, sync::mpsc};

const TIMEOUT: Duration = Duration::from_secs(5);

struct Profile(PathBuf);

impl Profile {
    fn new() -> Self {
        let path = env::temp_dir().join(proof::uuid().unwrap());
        instance::private_dir(&path).unwrap();
        Self(path)
    }

    fn bind(&self, state: &State) -> (Transport, Binding, mpsc::Receiver<Event>) {
        let (events, inbox) = mpsc::sync_channel(1);
        let transport = Transport::spawn(state, &self.0, events).unwrap();
        let Event::IrohBound(binding) = inbox.recv_timeout(TIMEOUT).unwrap() else {
            panic!("expected endpoint bind");
        };
        (transport, binding, inbox)
    }

    fn start(&self) -> (Transport, EndpointAddr) {
        let mut state = State::load(&self.0).unwrap();
        let (transport, binding, _) = self.bind(&state);
        let addr = binding.publish(&mut state, &self.0).unwrap();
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
    let mut state = State::load(&profile.0).unwrap();
    let (transport, binding, inbox) = profile.bind(&state);
    let addr = binding.publish(&mut state, &profile.0).unwrap();
    let control = thread::spawn(move || {
        let mut phones = Phones::default();
        while let Ok(Event::Phone(event)) = inbox.recv() {
            assert!(
                phones
                    .handle(event, &mut state, &Default::default())
                    .is_none()
            );
            assert_eq!(phones.count(), 0);
        }
    });
    let peer = bind(SecretKey::generate(), None).await.unwrap();
    time::timeout(TIMEOUT, async {
        assert!(peer.connect(addr.clone(), b"other/1").await.is_err());
        let conn = peer.connect(addr.clone(), b"volt/1").await.unwrap();
        assert_eq!(conn.alpn(), b"volt/1");
        assert_eq!(conn.remote_id(), addr.id);
        let hello = r#"{"type":"volt_iroh_hello","protocol":"volt/1","workspace":"ws","workspaceDiscovery":{"purpose":"list_sessions"}}"#;
        for (line, outcome) in [
            (hello.replace("volt/1", "volt/2"), "protocol_mismatch"),
            (hello.replace("list_sessions", "unknown"), "invalid_conversation_target"),
            (hello.replace("workspaceDiscovery", r#"conversation":{"target":"last"},"workspaceDiscovery"#), "invalid_conversation_target"),
            (hello.replace(r#""workspaceDiscovery":{"purpose":"list_sessions"}"#, r#""conversation":{"target":"last"}"#), "client_unknown"),
            (format!("{hello}{}", " ".repeat(16384)), "invalid_conversation_target"),
            (hello.to_owned(), "client_unknown"),
        ] {
            let (mut send, mut recv) = conn.open_bi().await.unwrap();
            send.write_all(format!("{line}\r\n").as_bytes()).await.unwrap();
            send.finish().unwrap();
            let bytes = recv.read_to_end(16384).await.unwrap();
            let reply = wire::parse(std::str::from_utf8(&bytes).unwrap()).unwrap();
            assert!(reply.get("success") == Some(&wire::Value::Bool(false)));
            assert_eq!(reply.string("outcome"), Some(outcome));
            if outcome == "protocol_mismatch" {
                assert!(reply.get("supportedProtocols") == Some(&wire::Value::Array(vec!["volt/1".into()])));
            }
        }
    })
    .await
    .unwrap();
    peer.close().await;
    transport.shutdown();
    control.join().unwrap();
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
    let (transport, binding, _) = profile.bind(&state);
    state.setting("themeName", "light").unwrap();
    binding.publish(&mut state, &profile.0).unwrap();
    transport.shutdown();
    let loaded = State::load(&profile.0).unwrap();
    assert_eq!(loaded.settings.string("themeName"), Some("light"));
    assert!(loaded.iroh_port().is_some());
}

#[test]
fn failed_publish_closes_the_socket_without_installing_a_key_or_port() {
    let profile = Profile::new();
    let mut state = State::load(&profile.0).unwrap();
    let (transport, binding, _) = profile.bind(&state);
    let port = binding.port;
    let path = profile.0.join("state.json");
    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(binding.publish(&mut state, &profile.0).is_none());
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
    let (transport, binding, _) = profile.bind(&state);
    transport.shutdown();
    UdpSocket::bind((Ipv4Addr::LOCALHOST, binding.port)).unwrap();
    assert!(binding.activate.is_closed());
}
