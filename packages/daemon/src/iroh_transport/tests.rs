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
        let transport = Transport::spawn(state, &self.0, events, Network::direct(true)).unwrap();
        let Event::IrohBound(binding) = inbox.recv_timeout(TIMEOUT).unwrap() else {
            panic!("expected endpoint bind");
        };
        (transport, binding, inbox)
    }

    fn publish(&self, binding: Binding, state: &mut State) -> Option<EndpointAddr> {
        let mut tickets = tickets::Tickets::default();
        tickets.network = Network::direct(true);
        tickets.publish(binding, state, &self.0);
        tickets.address
    }

    fn start(&self) -> (Transport, EndpointAddr) {
        let mut state = State::load(&self.0).unwrap();
        let (transport, binding, _) = self.bind(&state);
        let addr = self.publish(binding, &mut state).unwrap();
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
    let addr = profile.publish(binding, &mut state).unwrap();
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
    let peer = bind(SecretKey::generate(), None, true, RelayMode::Disabled)
        .await
        .unwrap();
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
    let audit = fs::read_to_string(profile.0.join("audit.jsonl")).unwrap();
    let mut rejected = audit
        .lines()
        .filter_map(wire::parse)
        .filter(|e| e.string("type") == Some("iroh_security_transport_rejected"));
    let event = rejected.next().unwrap();
    assert!(event.get("clientNodeId").is_none());
    assert!(event.get("success") == Some(&wire::Value::Bool(false)));
    assert!(
        event.get("details")
            == Some(&wire::object! {"phase":"transport_connect","errorClass":"alpn"})
    );
    assert!(rejected.next().is_none());
    assert!(!audit.lines().filter_map(wire::parse).any(|event| matches!(
        event.string("type"),
        Some("client_connected" | "runtime_failure" | "iroh_security_handshake_timeout")
    )));
    for text in [
        audit,
        fs::read_to_string(profile.0.join("voltd.log")).unwrap(),
    ] {
        assert!(!text.contains("127.0.0.1") && !text.contains("other/1"));
    }
}

#[test]
fn transport_classes_and_unverified_relay_identity_never_use_peer_text() {
    use crate::wire::object;
    use iroh::endpoint::TransportError;
    let profile = Profile::new();
    let mut state = State::load(&profile.0).unwrap();
    let mut phones = Phones::default();
    let node = SecretKey::generate().public();
    let error = |code| {
        ConnectionError::TransportError(TransportError::new(
            code,
            "timed out: secret peer reason 127.0.0.1".into(),
        ))
    };
    assert_eq!(error_class(&ConnectionError::Reset), "closed");
    assert_eq!(error_class(&ConnectionError::TimedOut), "timeout");
    assert_eq!(error_class(&error(TransportErrorCode::crypto(120))), "alpn");
    phones.handle(
        Admission::TransportRejected {
            relay_endpoint: Some(node),
            class: error_class(&error(TransportErrorCode::crypto(42))),
        },
        &mut state,
        &Default::default(),
    );
    phones.handle(
        Admission::StreamRejected {
            node,
            connection_id: "known".into(),
            first: true,
            class: error_class(&error(TransportErrorCode::INTERNAL_ERROR)),
        },
        &mut state,
        &Default::default(),
    );
    let audit = fs::read_to_string(profile.0.join("audit.jsonl")).unwrap();
    let mut entries = audit.lines().filter_map(wire::parse);
    let connect = entries.next().unwrap();
    assert!(connect.get("clientNodeId").is_none());
    assert!(
        connect.get("details")
            == Some(
                &object! {"phase":"transport_connect","relayEndpointId":node.to_string(),"errorClass":"tls"}
            )
    );
    let first = entries.next().unwrap();
    assert_eq!(
        first.string("clientNodeId"),
        Some(node.to_string().as_str())
    );
    assert!(
        first.get("details")
            == Some(&object! {"phase":"first_stream","connectionId":"known","errorClass":"other"})
    );
    for text in [
        audit,
        fs::read_to_string(profile.0.join("voltd.log")).unwrap(),
    ] {
        assert!(!text.contains("127.0.0.1") && !text.contains("secret peer reason"));
    }
}

async fn loopback() -> Endpoint {
    let endpoint = bind(SecretKey::generate(), None, true, RelayMode::Disabled)
        .await
        .unwrap();
    endpoint.set_alpns(vec![ALPN.to_vec()]);
    endpoint
}

async fn connect(
    host: &Endpoint,
    peer: &Endpoint,
) -> (iroh::endpoint::Connection, iroh::endpoint::Connection) {
    let addr = EndpointAddr::new(host.id()).with_ip_addr(host.bound_sockets()[0]);
    let (dial, accepted) = tokio::join!(peer.connect(addr, ALPN), async {
        host.accept().await.unwrap().await.unwrap()
    });
    (dial.unwrap(), accepted)
}

#[tokio::test(flavor = "current_thread")]
async fn unauthenticated_connections_report_both_budgets_and_release_on_close() {
    use crate::wire::object;
    let profile = Profile::new();
    let mut state = State::load(&profile.0).unwrap();
    let mut phones = Phones::default();
    let host = loopback().await;
    let mut peers = Vec::new();
    let mut held = Vec::new();
    let mut refused = Vec::new();
    time::timeout(HANDSHAKE_TIMEOUT, async {
        for i in 0..8 {
            let peer = loopback().await;
            for index in 0..if i == 0 || i == 7 { 5 } else { 4 } {
                let (dial, conn) = connect(&host, &peer).await;
                let (reply, allowed) = oneshot::channel();
                let (authenticated, confirmed) = oneshot::channel();
                phones.handle(
                    Admission::Open {
                        handle: conn.weak_handle(),
                        reply,
                        authenticated,
                    },
                    &mut state,
                    &Default::default(),
                );
                assert_eq!(allowed.await.unwrap().is_some(), index < 4);
                if index < 4 {
                    held.push((dial, conn, confirmed));
                } else {
                    refused.push(peer.id().to_string());
                }
            }
            peers.push(peer);
        }
        let (_, closed, _) = held.pop().unwrap();
        closed.close(0u8.into(), b"done");
        let (_dial, replacement) = connect(&host, peers.last().unwrap()).await;
        let (reply, allowed) = oneshot::channel();
        let (authenticated, _confirmed) = oneshot::channel();
        phones.handle(
            Admission::Open {
                handle: replacement.weak_handle(),
                reply,
                authenticated,
            },
            &mut state,
            &Default::default(),
        );
        assert!(allowed.await.unwrap().is_some());
    })
    .await
    .unwrap();
    let audit = fs::read_to_string(profile.0.join("audit.jsonl")).unwrap();
    assert_eq!(audit.lines().count(), 2);
    for ((line, node), (scope, limit)) in audit
        .lines()
        .zip(refused)
        .zip([("node", 4), ("global", 32)])
    {
        let event = wire::parse(line).unwrap();
        assert_eq!(
            event.string("type"),
            Some("iroh_security_unauthenticated_connection_limit")
        );
        assert_eq!(event.string("clientNodeId"), Some(node.as_str()));
        let details = event.get("details").unwrap();
        let id = details.string("connectionId").unwrap();
        assert!(!id.is_empty());
        assert!(*details == object! {"connectionId":id,"scope":scope,"limit":limit});
    }
    drop(held);
    for peer in peers {
        peer.close().await;
    }
    host.close().await;
}

#[tokio::test(flavor = "current_thread")]
async fn handshake_refusal_and_stream_reset_record_only_the_original_connection() {
    use crate::wire::object;
    let profile = Profile::new();
    let mut state = State::load(&profile.0).unwrap();
    let (events, inbox) = mpsc::sync_channel(8);
    let control = thread::spawn(move || {
        let mut phones = Phones::default();
        while let Ok(Event::Phone(event)) = inbox.recv() {
            phones.handle(event, &mut state, &Default::default());
        }
    });
    let host = loopback().await;
    let peer = loopback().await;
    let limits = Arc::new(StreamLimits::new());
    time::timeout(TIMEOUT, async {
        let (conn, accepted) = connect(&host, &peer).await;
        let full = limits
            .handshakes
            .clone()
            .try_acquire_many_owned(64)
            .unwrap();
        let task = tokio::spawn(handshake::serve(
            accepted,
            host.id(),
            events,
            limits.clone(),
            HANDSHAKE_TIMEOUT,
        ));
        let (mut send, mut recv) = conn.open_bi().await.unwrap();
        send.write_all(b"private hello").await.unwrap();
        assert!(recv.read_chunk(1).await.is_err());
        drop(full);
        let (mut send, mut recv) = conn.open_bi().await.unwrap();
        send.write_all(b"private hello").await.unwrap();
        send.reset(42u8.into()).unwrap();
        let reply = recv.read_to_end(16384).await.unwrap();
        assert!(
            std::str::from_utf8(&reply)
                .unwrap()
                .contains("invalid_conversation_target")
        );
        // With both budgets exhausted the active-stream guard wins.
        let _held: Vec<_> = (0..16)
            .map(|_| limits.try_acquire(peer.id()).unwrap())
            .collect();
        let _full = limits
            .handshakes
            .clone()
            .try_acquire_many_owned(64)
            .unwrap();
        let (mut send, mut recv) = conn.open_bi().await.unwrap();
        send.write_all(b"{").await.unwrap();
        assert!(recv.read_chunk(1).await.is_err());
        task.await.unwrap();
    })
    .await
    .unwrap();
    control.join().unwrap();
    assert_eq!(limits.active.available_permits(), 128);
    assert_eq!(limits.handshakes.available_permits(), 64);
    let audit = fs::read_to_string(profile.0.join("audit.jsonl")).unwrap();
    let entries: Vec<_> = audit.lines().filter_map(wire::parse).collect();
    assert_eq!(entries.len(), 3, "{audit}");
    let id = entries[0]
        .get("details")
        .unwrap()
        .string("connectionId")
        .unwrap();
    for event in &entries {
        assert_eq!(
            event.string("clientNodeId"),
            Some(peer.id().to_string().as_str())
        );
        assert_eq!(
            event.get("details").unwrap().string("connectionId"),
            Some(id)
        );
    }
    assert_eq!(
        entries[0].string("type"),
        Some("iroh_security_handshake_limit")
    );
    assert!(
        entries[0].get("details") == Some(&object! {"connectionId":id,"limit":64,"scope":"global"})
    );
    assert_eq!(
        entries[1].string("type"),
        Some("iroh_security_transport_rejected")
    );
    assert!(
        entries[1].get("details")
            == Some(&object! {"connectionId":id,"phase":"stream_handshake","errorClass":"closed"})
    );
    assert_eq!(
        entries[2].string("type"),
        Some("iroh_security_stream_limit")
    );
    assert!(!audit.contains("private hello"));
    peer.close().await;
    host.close().await;
}

#[tokio::test(flavor = "current_thread")]
async fn only_a_live_unauthenticated_connection_reports_the_volt_deadline() {
    use crate::wire::{Value, object};

    let profile = Profile::new();
    let mut state = State::load(&profile.0).unwrap();
    let (events, inbox) = mpsc::sync_channel(8);
    let control = thread::spawn(move || {
        let mut phones = Phones::default();
        while let Ok(Event::Phone(event)) = inbox.recv() {
            phones.handle(event, &mut state, &Default::default());
        }
    });
    let host = loopback().await;
    let peer = loopback().await;
    time::timeout(TIMEOUT, async {
        for close in [true, false] {
            let (conn, accepted) = connect(&host, &peer).await;
            if close {
                conn.close(0u8.into(), b"timed out: private text");
            }
            let start = time::Instant::now();
            let timeout = Duration::from_millis(250);
            handshake::serve(
                accepted,
                host.id(),
                events.clone(),
                Arc::new(StreamLimits::new()),
                timeout,
            )
            .await;
            if !close {
                assert!(start.elapsed() >= timeout);
                let iroh::endpoint::ConnectionError::ApplicationClosed(reason) =
                    conn.closed().await
                else {
                    panic!("expected daemon handshake deadline");
                };
                assert_eq!(&reason.reason[..], b"handshake_timeout");
            }
        }
    })
    .await
    .unwrap();
    drop(events);
    control.join().unwrap();
    let audit = fs::read_to_string(profile.0.join("audit.jsonl")).unwrap();
    let mut entries = audit.lines().filter_map(wire::parse);
    let early = entries.next().unwrap();
    assert_eq!(
        early.string("type"),
        Some("iroh_security_closed_before_stream")
    );
    assert_eq!(
        early.string("clientNodeId"),
        Some(peer.id().to_string().as_str())
    );
    assert!(early.get("success") == Some(&Value::Bool(false)));
    let details = early.get("details").unwrap();
    let closed_id = details.string("connectionId").unwrap();
    assert!(*details == object! {"connectionId":closed_id});
    let event = entries.next().unwrap();
    assert!(entries.next().is_none());
    assert_eq!(
        event.string("type"),
        Some("iroh_security_handshake_timeout")
    );
    assert_eq!(
        event.string("clientNodeId"),
        Some(peer.id().to_string().as_str())
    );
    assert!(event.get("success") == Some(&Value::Bool(false)));
    assert_eq!(
        event.string("error"),
        Some("connection did not authenticate before the handshake deadline")
    );
    let details = event.get("details").unwrap();
    let id = details.string("connectionId").unwrap();
    assert!(!id.is_empty());
    assert_ne!(closed_id, id);
    assert!(*details == object! {"connectionId":id,"timeoutMs":250});
    assert!(!audit.contains("private text"));
    peer.close().await;
    host.close().await;
}

#[tokio::test(flavor = "current_thread")]
async fn peer_close_already_visible_at_deadline_wins_without_a_second_event() {
    let host = loopback().await;
    let peer = loopback().await;
    let (events, inbox) = mpsc::sync_channel(8);
    let (dial, accepted) = connect(&host, &peer).await;
    let duration = Duration::from_millis(40);
    let serving = handshake::serve(
        accepted.clone(),
        host.id(),
        events,
        Arc::new(StreamLimits::new()),
        duration,
    );
    tokio::pin!(serving);
    // Poll once to request admission and once to arm the deadline. Then keep
    // this future parked until both the native close and timer are ready.
    tokio::select! { biased; _ = &mut serving => panic!(), _ = std::future::ready(()) => () }
    let Event::Phone(Admission::Open {
        reply,
        authenticated: _pending,
        ..
    }) = inbox.try_recv().unwrap()
    else {
        panic!()
    };
    reply.send(Some("original".into())).unwrap();
    tokio::select! { biased; _ = &mut serving => panic!(), _ = std::future::ready(()) => () }
    dial.close(0u8.into(), b"timeout secret");
    time::timeout(TIMEOUT, accepted.closed()).await.unwrap();
    time::sleep(duration).await;
    serving.await;
    assert!(
        matches!(inbox.try_recv(), Ok(Event::Phone(Admission::ClosedBeforeStream {connection_id,..})) if connection_id == "original")
    );
    assert!(inbox.try_recv().is_err());
    peer.close().await;
    host.close().await;
}

#[tokio::test(flavor = "current_thread")]
async fn each_authenticated_connection_disconnects_once_across_sibling_streams() {
    use crate::{
        devices::pairing,
        wire::{Value, object},
    };
    use std::collections::HashSet;
    let profile = Profile::new();
    let mut state = State::load(&profile.0).unwrap();
    let ws = profile.0.join("ws");
    fs::create_dir(&ws).unwrap();
    state.register("ws", ws.to_str().unwrap(), false).unwrap();
    state
        .issue_pairing(
            &object! {"type":"pair_request","id":"pair","workspaceName":"ws"},
            &pairing::secret_hash("private-ticket"),
        )
        .unwrap();
    let (events, inbox) = mpsc::sync_channel(16);
    let control = thread::spawn(move || {
        let mut phones = Phones::default();
        while let Ok(Event::Phone(event)) = inbox.recv() {
            phones.handle(event, &mut state, &Default::default());
        }
        assert_eq!(phones.count(), 0);
    });
    let host = loopback().await;
    let peer = loopback().await;
    let limits = Arc::new(StreamLimits::new());
    time::timeout(TIMEOUT, async {
        let mut connections = Vec::new();
        let mut held = Vec::new();
        for i in 0..2 {
            let (conn, accepted) = connect(&host, &peer).await;
            let task = tokio::spawn(handshake::serve(accepted, host.id(), events.clone(), limits.clone(), TIMEOUT));
            for j in 0..2 {
                let mut hello = object! {"type":"volt_iroh_hello","protocol":"volt/1","workspace":"ws",
                    "workspaceDiscovery":object!{"purpose":"list_sessions"}};
                if i == 0 && j == 0 { hello.set("secret", "private-ticket"); }
                let (mut send, mut recv) = conn.open_bi().await.unwrap();
                send.write_all(format!("{hello}\n").as_bytes()).await.unwrap();
                let mut line = Vec::new();
                while !line.ends_with(b"\n") {
                    line.extend_from_slice(&recv.read_chunk(16384).await.unwrap().unwrap());
                }
                let response = wire::parse(std::str::from_utf8(&line).unwrap()).unwrap();
                assert!(response.get("success") == Some(&Value::Bool(true)));
                held.push((send, recv));
            }
            connections.push((conn, task));
        }
        assert_eq!(limits.active.available_permits(), 124);
        while let Some((conn, task)) = connections.pop() {
            conn.close(1u8.into(), b"timed out: private reason 127.0.0.1");
            task.await.unwrap();
            assert_eq!(limits.active.available_permits(), 128 - 2 * connections.len());
        }
    }).await.unwrap();
    drop(events);
    control.join().unwrap();
    let audit = fs::read_to_string(profile.0.join("audit.jsonl")).unwrap();
    let mut opened = HashSet::new();
    let mut closed = HashSet::new();
    for event in audit.lines().filter_map(wire::parse) {
        let ids = match event.string("type") {
            Some("client_connected") => &mut opened,
            Some("client_disconnected") => &mut closed,
            Some(kind) if kind.starts_with("iroh_security_") => panic!("{event}"),
            _ => continue,
        };
        assert_eq!(
            event.string("clientNodeId"),
            Some(peer.id().to_string().as_str())
        );
        assert!(event.get("success") == Some(&Value::Bool(true)) && event.get("error").is_none());
        let details = event.get("details").unwrap();
        let id = details.string("connectionId").unwrap();
        assert!(*details == object! {"connectionId":id});
        assert!(ids.insert(id.to_owned()));
    }
    assert_eq!(opened.len(), 2);
    assert_eq!(opened, closed);
    for text in [
        audit,
        fs::read_to_string(profile.0.join("voltd.log")).unwrap(),
    ] {
        assert!(!text.contains("private") && !text.contains("127.0.0.1"));
    }
    peer.close().await;
    host.close().await;
}

#[tokio::test(flavor = "current_thread")]
async fn connection_limit_counts_connections_not_authenticated_nodes_or_streams() {
    use crate::{
        devices::pairing,
        wire::{Value, object},
    };

    let profile = Profile::new();
    let mut state = State::load(&profile.0).unwrap();
    let ws = profile.0.join("ws");
    fs::create_dir(&ws).unwrap();
    state.register("ws", ws.to_str().unwrap(), false).unwrap();
    state
        .issue_pairing(
            &object! {"type":"pair_request","id":"pair","workspaceName":"ws"},
            &pairing::secret_hash("ticket"),
        )
        .unwrap();
    let (transport, binding, inbox) = profile.bind(&state);
    let addr = profile.publish(binding, &mut state).unwrap();
    let peer = bind(SecretKey::generate(), None, true, RelayMode::Disabled)
        .await
        .unwrap();
    let node = peer.id().to_string();
    let control = thread::spawn(move || {
        let mut phones = Phones::default();
        let mut connections = 0;
        while let Ok(Event::Phone(event)) = inbox.recv() {
            if matches!(event, Admission::Open { .. }) {
                connections += 1;
            }
            phones.handle(event, &mut state, &Default::default());
            if connections == 17 {
                assert_eq!(phones.count(), 1);
                assert_eq!(phones.disconnect("other"), 0);
                assert_eq!(phones.disconnect(&node), 16);
                assert_eq!(phones.disconnect(&node), 0);
                return;
            }
        }
        panic!("expected one connection refusal");
    });
    time::timeout(HANDSHAKE_TIMEOUT, async {
        let mut held = Vec::new();
        for index in 0..16 {
            let conn = peer.connect(addr.clone(), ALPN).await.unwrap();
            let mut hello = object! {"type":"volt_iroh_hello","protocol":"volt/1","workspace":"ws",
            "workspaceDiscovery":object!{"purpose":"list_sessions"}};
            if index == 0 {
                hello.set("secret", "ticket");
            }
            let (mut send, mut recv) = conn.open_bi().await.unwrap();
            send.write_all(format!("{hello}\n").as_bytes())
                .await
                .unwrap();
            send.finish().unwrap();
            let bytes = recv.read_to_end(16384).await.unwrap();
            let line = wire::parse(std::str::from_utf8(&bytes).unwrap()).unwrap();
            assert!(line.get("success") == Some(&Value::Bool(true)));
            held.push(conn);
        }
        if let Ok(conn) = peer.connect(addr, ALPN).await {
            conn.closed().await;
        }
        held[0].closed().await;
    })
    .await
    .unwrap();
    peer.close().await;
    transport.shutdown();
    control.join().unwrap();
    let audit = fs::read_to_string(profile.0.join("audit.jsonl")).unwrap();
    let connected = audit
        .lines()
        .filter_map(wire::parse)
        .filter(|e| e.string("type") == Some("client_connected"));
    assert_eq!(connected.count(), 16);
    let event = wire::parse(audit.lines().last().unwrap()).unwrap();
    assert_eq!(event.string("type"), Some("iroh_security_connection_limit"));
    assert_eq!(
        event.string("clientNodeId"),
        Some(peer.id().to_string().as_str())
    );
    assert!(event.get("success") == Some(&Value::Bool(false)));
    assert_eq!(
        event.string("error"),
        Some("connection refused at per-node connection limit")
    );
    assert!(event.get("details") == Some(&object! {"scope":"node","limit":16}));
}

#[test]
fn active_stream_limits_share_all_128_slots_and_release_both_permits() {
    let limits = StreamLimits::new();
    let mut held = Vec::new();
    for i in 0..8 {
        let node = SecretKey::generate().public();
        for _ in 0..16 {
            held.push(limits.try_acquire(node).unwrap());
        }
        let expected = if i == 7 {
            ("global", 128)
        } else {
            ("node", 16)
        };
        assert_eq!(limits.try_acquire(node).unwrap_err(), expected);
        drop(held.pop());
        held.push(limits.try_acquire(node).unwrap());
    }
    let other = SecretKey::generate().public();
    assert_eq!(limits.try_acquire(other).unwrap_err(), ("global", 128));
    drop(held.pop());
    held.push(limits.try_acquire(other).unwrap());
    assert_eq!(limits.try_acquire(other).unwrap_err(), ("global", 128));
}

#[tokio::test(flavor = "current_thread")]
async fn node_stream_limit_spans_connections_hellos_discovery_and_pending_conversations() {
    use crate::{devices::pairing, wire::object};

    let profile = Profile::new();
    let mut state = State::load(&profile.0).unwrap();
    let ws = profile.0.join("ws");
    fs::create_dir(&ws).unwrap();
    state.register("ws", ws.to_str().unwrap(), false).unwrap();
    let request = object! {"type":"pair_request","id":"pair","workspaceName":"ws"};
    state
        .issue_pairing(&request, &pairing::secret_hash("ticket"))
        .unwrap();
    let (transport, binding, inbox) = profile.bind(&state);
    let addr = profile.publish(binding, &mut state).unwrap();
    let (queued, mut opens) = tokio::sync::mpsc::unbounded_channel();
    let control = thread::spawn(move || {
        let mut phones = Phones::default();
        while let Ok(Event::Phone(event)) = inbox.recv() {
            if let Some(open) = phones.handle(event, &mut state, &Default::default()) {
                assert!(queued.send(open).is_ok());
            }
        }
    });
    let peer = bind(SecretKey::generate(), None, true, RelayMode::Disabled)
        .await
        .unwrap();
    time::timeout(TIMEOUT, async {
        let conn = peer.connect(addr.clone(), ALPN).await.unwrap();
        let discovery = async |pair: bool| {
            let mut hello = object! {"type":"volt_iroh_hello","protocol":"volt/1","workspace":"ws",
            "workspaceDiscovery":object!{"purpose":"list_sessions"}};
            if pair {
                hello.set("secret", "ticket");
            }
            let (mut send, mut recv) = conn.open_bi().await.unwrap();
            send.write_all(format!("{hello}\n").as_bytes())
                .await
                .unwrap();
            let mut line = Vec::new();
            while !line.ends_with(b"\n") {
                line.extend_from_slice(&recv.read_chunk(16384).await.unwrap().unwrap());
            }
            let reply = wire::parse(std::str::from_utf8(&line).unwrap()).unwrap();
            assert!(reply.get("success") == Some(&wire::Value::Bool(true)));
            (send, recv)
        };
        let mut conversation = async |connection: &iroh::endpoint::Connection| {
            let hello = object! {"type":"volt_iroh_hello","protocol":"volt/1","workspace":"ws",
            "conversation":object!{"target":"last"}};
            let (mut send, recv) = connection.open_bi().await.unwrap();
            send.write_all(format!("{hello}\n").as_bytes())
                .await
                .unwrap();
            (send, recv, opens.recv().await.unwrap())
        };
        let mut active = vec![discovery(true).await];
        for _ in 1..14 {
            active.push(discovery(false).await);
        }
        let sibling = peer.connect(addr, ALPN).await.unwrap();
        let (_waiting, _response, mut pending) = conversation(&sibling).await;
        let (mut partial, mut invalid) = conn.open_bi().await.unwrap();
        partial.write_all(b"{").await.unwrap();
        // The seventeenth stream is reset before its hello completes, not queued
        // behind the sixteenth. The existing streams stay usable.
        let (mut excess, mut reset) = conn.open_bi().await.unwrap();
        excess.write_all(b"{").await.unwrap();
        assert!(reset.read_chunk(1).await.is_err());
        assert!(conn.close_reason().is_none());
        partial.write_all(b"}\n").await.unwrap();
        assert!(!invalid.read_to_end(16384).await.unwrap().is_empty());
        active.push(discovery(false).await);
        sibling.close(0u8.into(), b"done");
        pending.reply.closed().await;
        let (_request, mut response, rejected) = conversation(&conn).await;
        let audit = fs::read_to_string(profile.0.join("audit.jsonl")).unwrap();
        let refusal = audit.lines().filter_map(wire::parse)
            .find(|event| event.string("type") == Some("iroh_security_stream_limit")).unwrap();
        assert_eq!(refusal.string("clientNodeId"), Some(peer.id().to_string().as_str()));
        assert_eq!(refusal.string("error"), Some("stream refused at daemon active-stream limit"));
        assert!(refusal.get("success") == Some(&wire::Value::Bool(false)));
        let expected = object! {"connectionId":rejected.preamble.string("connectionId").unwrap(),"scope":"node","limit":16};
        assert!(refusal.get("details") == Some(&expected));
        rejected.reject("session_unavailable");
        assert!(!response.read_to_end(16384).await.unwrap().is_empty());
        active.push(discovery(false).await);
        let (mut send, mut recv) = active.pop().unwrap();
        send.finish().unwrap();
        assert!(recv.read_to_end(16384).await.unwrap().is_empty());
        active.push(discovery(false).await);
        drop(active);
        conn.closed().await;
    })
    .await
    .unwrap();
    peer.close().await;
    transport.shutdown();
    control.join().unwrap();
}

#[test]
fn invalid_relay_mode_warns_and_defaults_to_production_without_bypassing_isolation() {
    let profile = Profile::new();
    let log = profile.0.join("voltd.log");
    let select = |mode, isolated| network::relay_mode(&profile.0, mode, isolated);
    assert_eq!(select(" ", false), Some("production"));
    assert_eq!(select(" development ", false), Some("development"));
    assert_eq!(select("disabled", true), Some("disabled"));
    assert_eq!(select("\u{feff}disabled ", false), Some("disabled"));
    for mode in ["", "production", "development"] {
        assert_eq!(select(mode, true), None);
    }
    assert!(!log.exists());
    assert_eq!(select("not-a-mode", false), Some("production"));
    let warning = fs::read_to_string(log).unwrap();
    assert!(warning.contains("warn ignoring invalid VOLT_IROH_RELAY_MODE"));
    assert!(!warning.contains("not-a-mode"));
    assert_eq!(select("not-a-mode", true), None);
}

#[test]
fn host_display_name_prefers_the_computer_name_and_strips_only_an_mdns_suffix() {
    use network::display_name;
    assert_eq!(
        display_name(Some(" Work Mac.local\n"), Some("other.local")).as_deref(),
        Some("Work Mac.local")
    );
    assert_eq!(
        display_name(Some(" \n"), Some(" dev.box.LoCaL ")).as_deref(),
        Some("dev.box")
    );
    assert_eq!(
        display_name(None, Some("box.local.net")).as_deref(),
        Some("box.local.net")
    );
    for host in [Some(".local"), Some("  "), None] {
        assert_eq!(display_name(None, host), None);
    }
}

#[tokio::test(flavor = "current_thread")]
async fn phone_preamble_carries_the_current_fleet_and_only_marks_fresh_pairings() {
    use crate::{
        devices::pairing,
        wire::{Value, object},
    };
    const CASES: [(&str, Option<&str>, bool); 4] = [
        ("production", Some("first-ticket"), true),
        ("development", Some("rescan-ticket"), false),
        ("disabled", None, false),
        ("production", Some("repair-ticket"), true),
    ];
    const URL: &str = "https://relay.example.invalid";
    let profile = Profile::new();
    let mut state = State::load(&profile.0).unwrap();
    let ws = profile.0.join("ws");
    fs::create_dir(&ws).unwrap();
    state.register("ws", ws.to_str().unwrap(), false).unwrap();
    let request = object! {"type":"pair_request","id":"pair","workspaceName":"ws"};
    for (_, secret, _) in CASES {
        if let Some(secret) = secret {
            state
                .issue_pairing(&request, &pairing::secret_hash(secret))
                .unwrap();
        }
    }
    // Both endpoints are loopback-only. Vary the advertised metadata, not the transport.
    let (transport, binding, inbox) = profile.bind(&state);
    let addr = profile.publish(binding, &mut state).unwrap();
    let control = thread::spawn(move || {
        let mut phones = Phones::default();
        let mut preambles = Vec::new();
        while let Ok(Event::Phone(event)) = inbox.recv() {
            if !matches!(event, Admission::Stream { .. }) {
                phones.handle(event, &mut state, &Default::default());
                continue;
            }
            let (mode, secret, _) = CASES[preambles.len()];
            phones.host_name = (mode != "disabled").then(|| "Work Mac".into());
            phones.tickets.network = Network {
                mode,
                urls: vec![URL.into()],
                token: Some("private-token".into()),
                ..Default::default()
            };
            if let Some(open) = phones.handle(event, &mut state, &Default::default()) {
                // After the plain reconnect, allow the same device to pair anew.
                if secret.is_none() {
                    for kind in ["client_revoke", "client_approve_repair"] {
                        state.administer(&object! {"type":kind,"id":"access","clientNodeId":open.auth.node.as_str()}).unwrap();
                    }
                }
                assert_eq!(open.fresh_pairing, CASES[preambles.len()].2);
                preambles.push(open.preamble.clone());
                if secret.is_none() {
                    open.send_rejection("duplicate_conversation_connection");
                } else {
                    open.reject("session_unavailable");
                }
            }
        }
        preambles
    });
    let peer = bind(SecretKey::generate(), None, true, RelayMode::Disabled)
        .await
        .unwrap();
    time::timeout(TIMEOUT, async {
        let conn = peer.connect(addr, ALPN).await.unwrap();
        for (_, secret, _) in CASES {
            let mut hello = object! {"type":"volt_iroh_hello", "protocol":"volt/1", "workspace":"ws",
                "conversation":object!{"target":"last"}, "freshPairing":true, "hostName":"untrusted",
                "clientNodeId":"private-node","clientLabel":"private-label"};
            if secret == Some("rescan-ticket") {
                hello.set("conversation", object! {"target":"new","sessionId":"private-log","workingDirectory":"private/path"});
            }
            if let Some(secret) = secret {
                hello.set("secret", secret);
            }
            let (mut send, mut recv) = conn.open_bi().await.unwrap();
            send.write_all(format!("{hello}\n").as_bytes()).await.unwrap();
            send.finish().unwrap();
            recv.read_to_end(16384).await.unwrap();
        }
    }).await.unwrap();
    peer.close().await;
    transport.shutdown();
    let preambles = control.join().unwrap();
    assert_eq!(preambles.len(), CASES.len());
    let audit = fs::read_to_string(profile.0.join("audit.jsonl")).unwrap();
    let log = fs::read_to_string(profile.0.join("voltd.log")).unwrap();
    for text in [
        "private-",
        "private/path",
        "first-ticket",
        "rescan-ticket",
        "repair-ticket",
    ] {
        assert!(!audit.contains(text) && !log.contains(text));
    }
    let mut events = audit.lines().filter_map(wire::parse).filter(|e| {
        matches!(
            e.string("type"),
            Some("client_connected" | "runtime_failure")
        )
    });
    let connected = events.next().unwrap();
    let node = peer.id().to_string();
    assert_eq!(connected.string("type"), Some("client_connected"));
    assert_eq!(connected.string("clientNodeId"), Some(node.as_str()));
    assert!(connected.get("success") == Some(&Value::Bool(true)));
    assert!(connected.get("workspace").is_none() && connected.get("error").is_none());
    let id = preambles[0].string("connectionId").unwrap();
    assert!(connected.get("details") == Some(&object! {"connectionId":id}));
    // An already-active relay replies without reporting a worker failure.
    for target in ["last", "new", "last"] {
        let failure = events.next().unwrap();
        assert_eq!(failure.string("type"), Some("runtime_failure"));
        assert_eq!(failure.string("clientNodeId"), Some(node.as_str()));
        assert_eq!(failure.string("workspace"), Some("ws"));
        assert!(failure.get("success") == Some(&Value::Bool(false)));
        assert_eq!(failure.string("error"), Some("session_unavailable"));
        assert!(failure.get("details") == Some(&object! {"runtime":"worker","target":target}));
    }
    assert!(events.next().is_none());
    for (preamble, (mode, _, _)) in preambles.iter().zip(CASES) {
        let handshake = preamble.get("handshake").unwrap();
        let remote = handshake
            .get("response")
            .unwrap()
            .get("remoteHost")
            .unwrap();
        let urls = (mode == "production").then(|| Value::Array(vec![URL.into()]));
        for metadata in [preamble, remote] {
            assert_eq!(metadata.string("relayMode"), Some(mode));
            assert!(metadata.get("relayUrls") == urls.as_ref());
        }
        assert_eq!(
            remote.string("hostName"),
            (mode != "disabled").then_some("Work Mac")
        );
        assert!(preamble.get("hostName").is_none());
        assert!(!preamble.to_string().contains("freshPairing"));
        assert!(!preamble.to_string().contains("private-token"));
        assert!(handshake.get("hello").unwrap().get("secret").is_none());
    }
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
    profile.publish(binding, &mut state).unwrap();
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
    assert!(profile.publish(binding, &mut state).is_none());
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
fn recovery_requires_a_lost_registration_and_stops_when_access_expires() {
    let profile = Profile::new();
    let mut monitor = recovery::Monitor::default();
    let start = std::time::Instant::now();
    let mut observe = |secs, active, connected| {
        monitor.observe(
            active,
            connected,
            start + Duration::from_secs(secs),
            &profile.0,
        )
    };
    assert!(!observe(0, true, false));
    assert!(!observe(60, true, false));
    assert!(!observe(61, true, true));
    assert!(!observe(62, true, false));
    assert!(!observe(76, true, false));
    assert!(observe(77, true, false));
    assert!(!observe(92, true, false));
    assert!(!observe(121, true, false));
    assert!(observe(122, true, false));
    assert!(!observe(123, true, true));
    assert!(!observe(124, true, false));
    assert!(!observe(139, false, false));
    assert!(!observe(200, true, false));
}

#[test]
fn unmanaged_relay_waits_for_registration_without_delaying_identity_or_shutdown() {
    for (mode, managed, ready) in [
        ("development", false, false),
        ("production", false, false),
        ("production", true, true),
        ("disabled", false, true),
    ] {
        let profile = Profile::new();
        let mut state = State::load(&profile.0).unwrap();
        // The real loopback endpoint has no relay, so it can never register.
        let (transport, binding, _) = profile.bind(&state);
        let port = binding.port;
        let mut tickets = tickets::Tickets::default();
        tickets.network = Network {
            mode,
            service: managed.then(|| "http://127.0.0.1:8085".to_owned()),
            ..Default::default()
        };
        tickets.publish(binding, &mut state, &profile.0);
        assert_eq!(State::load(&profile.0).unwrap().iroh_port(), Some(port));
        assert_eq!(tickets.address.is_some(), ready);
        transport.shutdown();
        UdpSocket::bind((Ipv4Addr::LOCALHOST, port)).unwrap();
    }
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
