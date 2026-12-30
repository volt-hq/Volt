use super::*;
use crate::{changes, devices::pairing, instance::Instance, iroh_transport::Network, state::State};
use iroh::EndpointAddr;
use std::{env, fs, path::PathBuf, sync::mpsc};

struct Temp(PathBuf);
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

// Exercise the same state transitions as the adapter, never open a network socket.
fn fixture() -> (Temp, Host) {
    let root = Temp(env::temp_dir().join(proof::uuid().unwrap()));
    fs::create_dir(&root.0).unwrap();
    let instance = Instance::claim(&root.0.join("profile")).unwrap().unwrap();
    let mut state = State::load(&instance.dir).unwrap();
    let key = state.iroh_key().unwrap();
    state.persist_iroh(key.clone(), 3456).unwrap();
    let ws = root.0.join("ws");
    fs::create_dir(&ws).unwrap();
    state.register("ws", ws.to_str().unwrap(), false).unwrap();
    let mut host = Host {
        changes: changes::Service::load(&instance.dir, &[]).unwrap(),
        instance,
        state,
        workers: Default::default(),
        peers: Default::default(),
        phones: Default::default(),
        readings: vec![],
        inventory: vec![],
        removals: vec![],
        reviews: vec![],
        events: mpsc::sync_channel(1).0,
        stopping: None,
        awake: Default::default(),
        environment: object! {},
        policy: object! {},
    };
    host.workers.command.push("not-a-launcher".into());
    host.phones.tickets.address = Some(EndpointAddr::new(key.public()));
    host.phones.tickets.network = Network {
        mode: "production",
        in_use: "local development".into(),
        service: Some("http://127.0.0.1:8085".into()),
        urls: vec!["http://127.0.0.1:3340".into()],
        ..Default::default()
    };
    (root, host)
}

fn approval(host: &mut Host, client: &str) -> (Value, Value) {
    host.create_claim(None).unwrap();
    let mut claim = host.state.settings.get(CLAIM).unwrap().clone();
    claim.set("claimId", "c".repeat(24));
    claim.set("expiresAt", now() + 300_000);
    host.state.setting(CLAIM, claim.clone()).unwrap();
    let credential = object! {"schemaVersion":2,"serviceUrl":claim.string("serviceUrl").unwrap(),"relayUrls":claim.get("relayUrls").unwrap().clone(),
    "endpointNodeId":claim.string("hostNodeId").unwrap(),"endpointId":"h".repeat(24),"grantId":"g".repeat(24),"refreshToken":claim.string("bootstrapRefreshToken").unwrap(),
    "accessToken":"aaaaaa.bbbbbb.cccccc","accessTokenExpiresAt":now()+300_000};
    let endpoint = object! {"schemaVersion":1,"nodeId":client,"endpointId":"e".repeat(24),"claimId":"c".repeat(24),"revocationPending":false};
    (
        claim,
        object! {"credential":credential,"endpoint":endpoint,"refreshAt":now()+200_000},
    )
}

#[test]
fn managed_claim_only_pairs_approved_device_and_persists_revocation_before_cleanup() {
    let (_root, mut host) = fixture();
    let node = "b".repeat(64);
    let (claim, reply) = approval(&mut host, &node);
    let request = object! {"id":"pair","type":"pair_request","workspaceName":"ws"};
    let end = host
        .state
        .issue_ticket(&request, "hash", Some(&claim))
        .unwrap();
    assert_eq!(Some(end), number(&claim, "expiresAt"));
    let hello = pairing::Request {
        workspace: "ws".into(),
        label: None,
        secret_hash: Some("hash".into()),
        direct_only: false,
        capability: None,
    };
    assert!(host.state.admit_phone(&node, &hello, || true).is_err());
    assert!(host.settle_broker(Action::Exchange(Instant::now()), &reply));
    host.state = State::load(&host.instance.dir).unwrap();
    // A late approval overrides even a timed-out exchange for another phone.
    let hello = pairing::Request {
        direct_only: true,
        ..hello
    };
    assert!(
        host.state
            .admit_phone(&"d".repeat(64), &hello, || true)
            .is_err()
    );
    assert!(
        host.state
            .admit_phone(&node, &hello, || true)
            .unwrap()
            .consumed
    );
    host.phones.tickets.address = None;
    host.state
        .revoke(&object! {"type":"client_revoke","id":"r","clientNodeId":node.as_str()})
        .unwrap();
    let reload = State::load(&host.instance.dir).unwrap();
    assert!(!reload.devices.has_clients());
    let endpoint = endpoints(&reload.settings)[0].clone();
    assert!(endpoint.get("revocationPending") == Some(&Value::Bool(true)));
    // The managed broker is configured even though the Iroh endpoint is down.
    // The fixture's missing launcher fails the call without opening a socket.
    host.tick_broker();
    let job = host.phones.broker.job.take().unwrap();
    assert!(matches!(&job.action, Action::Remove(record) if *record == endpoint));
    assert!(job.task.join().unwrap().is_none());
    assert!(!host.settle_broker(job.action, &Value::Null));
    host.state = State::load(&host.instance.dir).unwrap();
    assert!(endpoints(&host.state.settings) == std::slice::from_ref(&endpoint));
    assert!(host.settle_broker(Action::Remove(endpoint), &object! {"status":"removed"}));
    let stored = State::load(&host.instance.dir).unwrap();
    assert!(endpoints(&stored.settings).is_empty());
    assert!(stored.settings.get(CLAIM).is_none());
    host.tick_broker();
    assert!(host.phones.broker.job.is_none());
}

#[test]
fn exchanged_claim_survives_restart_until_registration_without_repeating_exchange() {
    let (_root, mut host) = fixture();
    let (claim, reply) = approval(&mut host, &"b".repeat(64));
    host.phones.tickets.connected = true; // previous relay registration
    assert!(host.settle_broker(Action::Exchange(Instant::now()), &reply));
    assert!(!host.phones.tickets.connected);
    host.state = State::load(&host.instance.dir).unwrap();
    assert!(host.state.settings.get(CLAIM) == Some(&claim));
    host.phones.broker = Broker {
        refresh_at: now() + 200_000,
        ..Default::default()
    };
    host.tick_broker();
    assert!(host.phones.broker.job.is_none());
    assert!(host.state.settings.get(CLAIM) == Some(&claim));
    host.phones.tickets.connected = true;
    host.tick_broker();
    let stored = State::load(&host.instance.dir).unwrap();
    assert!(stored.settings.get(CLAIM).is_none());
    assert!(stored.settings.get(CREDENTIAL) == reply.get("credential"));
    assert_eq!(endpoints(&stored.settings).len(), 1);
}

#[tokio::test(flavor = "current_thread")]
async fn stopped_transport_cannot_confirm_an_exchanged_claim() {
    let (_root, mut host) = fixture();
    let (claim, reply) = approval(&mut host, &"b".repeat(64));
    assert!(host.settle_broker(Action::Exchange(Instant::now()), &reply));
    // A dropped control inbox stops the loopback endpoint before publication.
    let mut transport = super::super::Transport::spawn(
        &host.state,
        &host.instance.dir,
        host.events.clone(),
        Network::direct(true),
    )
    .unwrap();
    tokio::time::timeout(Duration::from_secs(5), transport.stop.closed())
        .await
        .unwrap();
    host.phones.tickets.connected = true;
    transport.update(&mut host);
    host.tick_broker();
    assert!(host.phones.tickets.failed);
    assert!(!host.phones.tickets.connected);
    assert!(host.state.settings.get(CLAIM) == Some(&claim));
    transport.shutdown();
}

#[test]
fn unavailable_exchange_allows_only_direct_pairing_and_keeps_the_claim() {
    for status in ["failed", "rate_limited"] {
        let (_root, mut host) = fixture();
        let node = "b".repeat(64);
        let (claim, _) = approval(&mut host, &node);
        let request = object! {"id":"pair","type":"pair_request","workspaceName":"ws"};
        host.state
            .issue_ticket(&request, "hash", Some(&claim))
            .unwrap();
        let start = Instant::now();
        let retry = now() + 15_000;
        host.settle_broker(
            Action::Exchange(start),
            &object! {"status":status,"retry":15000},
        );
        assert!(host.phones.broker.retry_after >= retry);
        assert_eq!(host.phones.broker.direct_through, Some(start));
        let hello = pairing::Request {
            workspace: "ws".into(),
            label: None,
            secret_hash: Some("hash".into()),
            capability: None,
            direct_only: true,
        };
        assert!(host.state.admit_phone(&node, &hello, || false).is_err());
        assert!(
            host.state
                .admit_phone(&node, &hello, || true)
                .unwrap()
                .consumed
        );
        let reload = State::load(&host.instance.dir).unwrap();
        assert!(reload.devices.has_clients());
        assert!(reload.settings.get(CLAIM) == Some(&claim));
        assert!(reload.settings.get(CREDENTIAL).is_none());
        assert_eq!(host.push_delivery(), "unavailable");
    }
}

#[test]
fn expired_or_mismatched_exchange_never_installs_and_denied_creation_stops_refresh() {
    let (_root, mut host) = fixture();
    let (_, reply) = approval(&mut host, &"b".repeat(64));
    for (key, field, bad) in [
        ("credential", "accessTokenExpiresAt", Value::Number(1)),
        ("endpoint", "claimId", Value::from("d".repeat(24))),
    ] {
        let mut invalid = reply.clone();
        let mut value = invalid.get(key).unwrap().clone();
        value.set(field, bad);
        invalid.set(key, value);
        assert!(!host.settle_broker(Action::Exchange(Instant::now()), &invalid));
        assert!(host.state.settings.get(CREDENTIAL).is_none());
        assert!(host.state.settings.get(CLAIM).is_some());
    }
    assert!(host.settle_broker(Action::Exchange(Instant::now()), &reply));
    host.phones.tickets.connected = true;
    host.tick_broker();
    host.create_claim(None).unwrap();
    assert!(!host.settle_broker(Action::Pair(1, object! {}, 1), &object! {"status":"denied"}));
    let mut status = object! {};
    host.transport_status(&mut status);
    let credential = status.get("relayCredential").unwrap();
    assert_eq!(credential.string("state"), Some("revoked"));
    assert!(credential.get("nextRefreshAt").is_none());
    assert!(host.create_claim(None).is_err());
}

fn control(host: &mut Host) -> impl FnMut() -> Value + use<> {
    let listener = crate::transport::Listener::bind(&host.instance.socket).unwrap();
    #[cfg(windows)]
    let client = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&host.instance.socket)
        .unwrap();
    #[cfg(unix)]
    let client = std::os::unix::net::UnixStream::connect(&host.instance.socket).unwrap();
    let peer =
        crate::control::Peer::greet(1, listener.accept().unwrap(), host.events.clone()).unwrap();
    host.peers.insert(1, peer);
    let mut reader = std::io::BufReader::new(client);
    let mut next = move || crate::wire::frame(&mut reader, 16384).unwrap().unwrap();
    assert_eq!(next().string("type"), Some("hello_challenge"));
    next
}

fn paired(host: &mut Host) -> Value {
    let node = "b".repeat(64);
    let (_, reply) = approval(host, &node);
    assert!(host.settle_broker(Action::Exchange(Instant::now()), &reply));
    host.phones.tickets.connected = true;
    host.tick_broker();
    host.state
        .issue_pairing(
            &object! {"type":"pair_request","id":"pair","workspaceName":"ws"},
            "hash",
        )
        .unwrap();
    host.state
        .admit_phone(
            &node,
            &pairing::Request {
                workspace: "ws".into(),
                label: None,
                secret_hash: Some("hash".into()),
                direct_only: false,
                capability: None,
            },
            || true,
        )
        .unwrap();
    object! {"type":"client_revoke","id":"revoke","clientNodeId":node}
}

// The fixture uses a nonexistent launcher. Gate the scheduled job's reply so
// control requests and state changes can race real broker ticks deterministically.
fn hold_removal(host: &mut Host, expected: &Value) -> impl FnOnce(&mut Host, Value) + use<> {
    let job = host.phones.broker.job.as_mut().expect("scheduled removal");
    assert!(matches!(&job.action, Action::Remove(endpoint) if endpoint == expected));
    let (release, wait) = mpsc::channel();
    let task = thread::spawn(move || wait.recv_timeout(Duration::from_secs(5)).ok());
    assert!(
        std::mem::replace(&mut job.task, task)
            .join()
            .unwrap()
            .is_none()
    );
    move |host, output| {
        assert!(release.send(output).is_ok());
        let start = Instant::now();
        while !host.phones.broker.job.as_ref().unwrap().task.is_finished() {
            assert!(start.elapsed() < Duration::from_secs(5));
            thread::yield_now();
        }
        host.tick_broker();
    }
}

#[test]
fn device_enrollment_keeps_only_the_approved_active_endpoint() {
    for (paired_now, matches) in [(true, true), (true, false), (false, true)] {
        let (_root, mut host) = fixture();
        let revoke = paired(&mut host);
        let node = revoke.string("clientNodeId").unwrap();
        let old = endpoints(&host.state.settings)[0].clone();
        host.create_claim(Some(node)).unwrap();
        let mut claim = host.state.settings.get(CLAIM).unwrap().clone();
        claim.set("claimId", "n".repeat(24));
        claim.set("expiresAt", now() + 300_000);
        host.state.setting(CLAIM, claim).unwrap();
        if !paired_now {
            host.state.devices.apply(&revoke, now()).unwrap();
        }
        let mut new = old.clone();
        new.set("claimId", "n".repeat(24));
        new.set("endpointId", "f".repeat(24));
        if !matches {
            new.set("nodeId", "d".repeat(64));
        }
        let reply = object! {"credential":host.state.settings.get(CREDENTIAL).unwrap().clone(),
        "endpoint":new.clone(), "refreshAt":now()+200_000};
        assert!(host.settle_broker(Action::Exchange(Instant::now()), &reply));
        host.state = State::load(&host.instance.dir).unwrap();
        host.phones.tickets.connected = true;
        host.tick_broker();
        assert!(host.state.settings.get(CLAIM).is_none());
        let (keep, mut remove) = if paired_now && matches {
            (new, old)
        } else {
            (old, new)
        };
        remove.set("revocationPending", true);
        host.tick_broker();
        hold_removal(&mut host, &remove)(&mut host, object! {"status":"removed"});
        host.tick_broker();
        assert!(host.phones.broker.job.is_none());
        assert!(endpoints(&State::load(&host.instance.dir).unwrap().settings) == [keep]);
    }
}

#[test]
fn revoke_waits_for_each_attempt_but_not_retry_backoff() {
    let (_root, mut host) = fixture();
    let mut next = control(&mut host);
    let request = paired(&mut host);
    let first = endpoints(&host.state.settings)[0].clone();
    let mut pending = first.clone();
    pending.set("endpointId", "f".repeat(24));
    pending.set("claimId", "d".repeat(24));
    pending.set("revocationPending", true);
    host.state
        .setting(ENDPOINTS, Value::Array(vec![first, pending.clone()]))
        .unwrap();
    host.phones.tickets.address = None;
    host.request(1, request);
    let saved = State::load(&host.instance.dir).unwrap();
    assert!(!saved.devices.has_clients());
    let staged = endpoints(&saved.settings);
    assert!(
        staged
            .iter()
            .all(|e| e.get("revocationPending") == Some(&Value::Bool(true)))
    );
    host.tick_broker();
    assert!(host.phones.broker.job.is_none()); // drain still outstanding
    host.finish_access_changes();
    host.tick_broker();
    for (record, result) in [
        (staged[0].clone(), Value::Null),
        (pending, object! {"status":"removed"}),
    ] {
        let settle = hold_removal(&mut host, &record);
        host.tick_broker();
        host.request(1, object! {"type":"clients_list","id":"barrier"});
        assert_eq!(next().string("id"), Some("barrier"));
        settle(&mut host, result);
    }
    host.request(1, object! {"type":"clients_list","id":"done"});
    assert!(next() == object! {"type":"ok","id":"revoke"});
    assert_eq!(next().string("id"), Some("done"));
    assert!(host.phones.broker.job.is_none());
    host.state = State::load(&host.instance.dir).unwrap();
    assert!(endpoints(&host.state.settings) == &staged[..1]);
    host.phones.broker = Broker::default();
    host.tick_broker();
    hold_removal(&mut host, &staged[0])(&mut host, object! {"status":"removed"});
    assert!(endpoints(&host.state.settings).is_empty());
}

#[test]
fn revoke_joins_an_inflight_sweep_even_if_it_finishes_during_drain() {
    let (_root, mut host) = fixture();
    let mut next = control(&mut host);
    let request = paired(&mut host);
    let mut record = endpoints(&host.state.settings)[0].clone();
    record.set("revocationPending", true);
    host.state
        .setting(ENDPOINTS, Value::Array(vec![record.clone()]))
        .unwrap();
    host.tick_broker();
    let settle = hold_removal(&mut host, &record);
    host.request(1, request);
    settle(&mut host, Value::Null);
    host.finish_access_changes();
    host.tick_broker();
    host.request(1, object! {"type":"clients_list","id":"done"});
    assert!(next() == object! {"type":"ok","id":"revoke"});
    assert_eq!(next().string("id"), Some("done"));
    assert!(host.phones.broker.job.is_none());
    assert!(endpoints(&host.state.settings) == [record]);
}

#[test]
fn dormant_removal_survives_caller_disconnect_but_cannot_erase_a_replacement() {
    let (_root, mut host) = fixture();
    let _next = control(&mut host);
    let request = paired(&mut host);
    host.phones.tickets.network = Network::direct(false);
    host.request(1, request);
    host.peers.remove(&1);
    host.finish_access_changes();
    host.tick_broker();
    let mut replacement = endpoints(&host.state.settings)[0].clone();
    let settle = hold_removal(&mut host, &replacement);
    replacement.set("claimId", "n".repeat(24));
    replacement.set("revocationPending", false);
    host.state
        .setting(ENDPOINTS, Value::Array(vec![replacement.clone()]))
        .unwrap();
    settle(&mut host, object! {"status":"removed"});
    assert!(host.phones.broker.job.is_none());
    assert!(endpoints(&State::load(&host.instance.dir).unwrap().settings) == [replacement]);
}

#[test]
fn revoke_does_not_dispatch_a_superseded_record() {
    let (_root, mut host) = fixture();
    let mut next = control(&mut host);
    let request = paired(&mut host);
    host.request(1, request);
    let mut replacement = endpoints(&host.state.settings)[0].clone();
    replacement.set("claimId", "n".repeat(24));
    replacement.set("revocationPending", false);
    host.state
        .setting(ENDPOINTS, Value::Array(vec![replacement]))
        .unwrap();
    host.finish_access_changes();
    host.tick_broker();
    host.request(1, object! {"type":"clients_list","id":"done"});
    assert!(next() == object! {"type":"ok","id":"revoke"});
    assert!(host.phones.broker.job.is_none());
}

#[test]
fn offline_revoke_defers_even_with_a_stored_credential() {
    for network in [Network::default(), Network::direct(true)] {
        let (_root, mut host) = fixture();
        let mut next = control(&mut host);
        let request = paired(&mut host);
        host.phones.tickets.network = network;
        host.request(1, request);
        host.finish_access_changes();
        host.tick_broker();
        host.request(1, object! {"type":"clients_list","id":"done"});
        assert!(next() == object! {"type":"ok","id":"revoke"});
        assert!(host.phones.broker.job.is_none());
        assert!(
            endpoints(&host.state.settings)[0].get("revocationPending") == Some(&Value::Bool(true))
        );
    }
}

#[test]
fn reset_requires_authority_and_preserves_endpoints_until_confirmed() {
    let (_root, mut host) = fixture();
    let mut next = control(&mut host);
    let reset = object! {"id":"r","type":"relay_credential_revoke"};
    let check = object! {"id":"c","type":"relay_credential_check"};
    host.relay_control(1, &reset);
    assert_eq!(
        next().string("code"),
        Some("relay_credential_revoke_failed")
    );
    assert!(host.phones.broker.job.is_none());

    let (_, reply) = approval(&mut host, &"b".repeat(64));
    assert!(host.settle_broker(Action::Exchange(Instant::now()), &reply));
    host.phones.tickets.connected = true;
    host.tick_broker();
    host.relay_control(1, &check);
    assert_eq!(
        next().string("message"),
        Some("Relay access is active; there is nothing to check.")
    );
    host.relay_control(1, &reset);
    let stored = State::load(&host.instance.dir).unwrap();
    assert!(stored.settings.get(CREDENTIAL).is_none());
    assert!(stored.settings.get(REVOKE) == reply.get("credential"));
    assert_eq!(endpoints(&stored.settings).len(), 1);
    assert_eq!(host.push_delivery(), "unavailable");
    host.relay_control(1, &check);
    assert_eq!(
        next().string("message"),
        Some("A relay credential reset is pending. Retry the reset instead.")
    );
    // This fixture has no source launcher. Let the failed call settle, then
    // supply the acknowledgement of a successful retry without a live broker.
    let job = host.phones.broker.job.take().unwrap();
    assert!(job.task.join().unwrap().is_none());
    assert!(!host.settle_broker(job.action, &Value::Null));
    assert_eq!(
        endpoints(&State::load(&host.instance.dir).unwrap().settings).len(),
        1
    );
    assert!(host.settle_broker(Action::Reset, &object! {"status":"revoked"}));
    let stored = State::load(&host.instance.dir).unwrap();
    assert!(stored.settings.get(REVOKE).is_none());
    assert!(stored.settings.get(ENDPOINTS).is_none());
}

#[test]
fn inactive_expired_and_reset_credentials_never_leak_in_status() {
    let (_root, mut host) = fixture();
    let (_, reply) = approval(&mut host, &"b".repeat(64));
    assert!(host.settle_broker(Action::Exchange(Instant::now()), &reply));
    let network = &host.phones.tickets.network;
    assert!(network.relays(None).relay_map().is_empty());
    assert_eq!(
        network
            .relays(network.access(&host.state).as_deref())
            .relay_map()
            .len(),
        1
    );
    assert_eq!(host.push_delivery(), "active");
    assert!(host.settle_broker(
        Action::Refresh,
        &object! {"status":"subscription_inactive","retry":10000}
    ));
    assert_eq!(host.push_delivery(), "subscription_inactive");
    let mut credential = reply.get("credential").unwrap().clone();
    credential.set("accessTokenExpiresAt", 1);
    host.state.setting(CREDENTIAL, credential.clone()).unwrap();
    assert!(host.phones.tickets.network.access(&host.state).is_none());
    host.state
        .update_relay(|s, _| {
            s.remove(CREDENTIAL);
            s.insert(REVOKE.into(), credential);
        })
        .unwrap();
    assert!(!host.settle_broker(Action::Reset, &Value::Null));
    let mut status = object! {};
    host.transport_status(&mut status);
    assert_eq!(
        status.get("relayCredential").unwrap().string("state"),
        Some("revocation_pending")
    );
    assert!(!status.to_string().contains("vrr_"));
    assert!(!status.to_string().contains("aaaaaa"));
    assert!(host.settle_broker(Action::Reset, &object! {"status":"revoked"}));
    assert!(
        State::load(&host.instance.dir)
            .unwrap()
            .settings
            .get(REVOKE)
            .is_none()
    );
}
