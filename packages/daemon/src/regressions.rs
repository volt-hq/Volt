use super::{
    instance, proof,
    state::State,
    wire::{self, MAX_LINE, object},
};
use std::{env, fs};

struct Temp(std::path::PathBuf);
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn service_ignores_idle_but_an_additional_signal_always_forces_exit() {
    use super::{Shutdown::*, shutdown_action as action};
    assert_eq!(action(false, false, true, 0), Drain("idle"));
    assert_eq!(action(false, true, true, 0), Run);
    assert_eq!(action(false, true, false, 1), Drain("signal"));
    assert_eq!(action(false, false, true, 1), Drain("signal"));
    assert_eq!(action(false, true, false, 2), Force);
    assert_eq!(action(true, false, false, 1), Force);
    assert_eq!(action(true, false, false, 0), Run);
}

// #1616: a failed kill cannot keep the control loop alive indefinitely.
#[test]
fn shutdown_has_a_final_bound_even_if_a_worker_never_exits() {
    use std::time::Duration;
    assert!(super::serving(None, false));
    assert!(!super::serving(Some(Duration::ZERO), false));
    assert!(super::serving(Some(Duration::from_secs(75)), true));
    assert!(!super::serving(Some(Duration::from_secs(86)), true));
}

#[test]
fn a_paired_device_prevents_idle_exit_until_revoked() {
    let temp = Temp(env::temp_dir().join(proof::uuid().unwrap()));
    let root = temp.0.as_path();
    instance::private_dir(root).unwrap();
    let mut state = State::load(root).unwrap();
    assert!(!super::needed_now(&state, false));
    let grant = object! {"schemaVersion":1,"revision":1,"capabilities":vec![]};
    let client = object! {"nodeId":"phone","label":"test","pairedAt":1,"lastSeenAt":1,"allowedWorkspaces":vec![],"rpcGrant":grant};
    state.devices =
        super::devices::Devices::decode(&object! {"clients":vec![client],"revokedClients":vec![]})
            .unwrap();
    assert!(super::needed_now(&state, false));
    state
        .administer(&object! {"type":"client_revoke","id":"r","clientNodeId":"phone"})
        .unwrap();
    assert!(!super::needed_now(&state, false));
}

// remote-iroh-core.test.ts: unregister matches the exact workspace name.
// Removing a workspace must not remove its consumed or expired proofs.
#[test]
fn cancels_only_the_unregistered_workspaces_pending_tickets() {
    let temp = Temp(env::temp_dir().join(proof::uuid().unwrap()));
    let root = temp.0.as_path();
    instance::private_dir(root).unwrap();
    let mut state = State::load(root).unwrap();
    for name in ["alpha", "alphabet"] {
        state.register(name, root.to_str().unwrap(), false).unwrap();
    }
    let path = root.join("state.json");
    let mut snapshot = wire::parse(&fs::read_to_string(&path).unwrap()).unwrap();
    let grant = object! {"schemaVersion":1,"revision":1,"capabilities":vec![]};
    let first = object! {"secretHash":"sha256:pending", "workspace":"alpha", "allowedTools":"read", "rpcGrant":grant.clone(), "createdAt":1,"expiresAt":2};
    let kept = object! {"secretHash":"sha256:retained", "workspace":"alphabet", "allowedTools":"", "rpcGrant":grant,"createdAt":3,"expiresAt":4};
    let expired = object! {"secretHash":"sha256:expired","workspace":"alpha","outcome":"pairing_secret_expired","expiredAt":1,"retainUntil":7};
    let consumed = object! {"secretHash":"sha256:consumed","workspace":"alpha","outcome":"pairing_secret_consumed","clientNodeId":"phone","consumedAt":2,"retainUntil":8};
    snapshot.set("pendingPairingTickets", vec![first.clone(), kept.clone()]);
    snapshot.set("pairingSecretTombstones", vec![expired, consumed]);
    instance::publish(&path, &snapshot).unwrap();
    let mut loaded = State::load(root).unwrap();
    assert_eq!(loaded.remove("alp").err(), Some("not_found"));
    loaded.remove("alpha").unwrap();
    let saved = wire::parse(&fs::read_to_string(&path).unwrap()).unwrap();
    assert!(saved.get("pendingPairingTickets") == Some(&wire::Value::Array(vec![kept])));
    assert!(saved.get("pairingSecretTombstones") == snapshot.get("pairingSecretTombstones"));
    assert_eq!(State::load(root).unwrap().workspaces[0].name, "alphabet");
    for (key, value) in [
        ("relayCredentialClaimId", "invalid"),
        ("rpcGrant", "bad"),
        ("unknown", "extra"),
    ] {
        let mut bad = first.clone();
        bad.set(key, value);
        snapshot.set("pendingPairingTickets", vec![bad]);
        instance::publish(&path, &snapshot).unwrap();
        assert!(State::load(root).is_err());
    }
}

// daemon-worktree-state.test.ts: a workspace which still has a child
// checkout cannot be dropped. Persisting an unrelated workspace must not
// drop the checkout's host-only records, either.
#[test]
fn protects_a_workspace_with_an_existing_managed_checkout() {
    let temp = Temp(env::temp_dir().join(proof::uuid().unwrap()));
    let root = temp.0.as_path();
    instance::private_dir(root).unwrap();
    let path = root.join("state.json");
    let parent = root.join("parent");
    let checkout = root.join("checkout");
    fs::create_dir_all(&parent).unwrap();
    fs::create_dir_all(&checkout).unwrap();
    let mut state = State::load(root).unwrap();
    state
        .register("parent", parent.to_str().unwrap(), false)
        .unwrap();
    let tree = object! {"id":"fix-login","workspaceName":"parent","branch":"volt/fix-login","path":checkout.to_str().unwrap(),"createdAt":1,"disposable":true,"sessionIds":vec![]};
    let mut snapshot = wire::parse(&fs::read_to_string(&path).unwrap()).unwrap();
    snapshot.set("worktrees", vec![tree.clone()]);
    instance::publish(&path, &snapshot).unwrap();
    let mut loaded = State::load(root).unwrap();
    assert_eq!(
        loaded.remove("parent").err(),
        Some("workspace_has_worktrees")
    );
    loaded
        .register("nested", checkout.to_str().unwrap(), true)
        .unwrap();
    assert_eq!(
        loaded.placement(checkout.to_str().unwrap()).unwrap().name,
        "parent"
    );
    // #1639: preserve records and fence the old authority only once its
    // original directory is genuinely missing.
    let moved = root.join("moved");
    let old = loaded
        .placement(parent.to_str().unwrap())
        .unwrap()
        .generation;
    fs::rename(&parent, &moved).unwrap();
    let current = loaded
        .register("parent", moved.to_str().unwrap(), false)
        .unwrap();
    assert_ne!(current.generation, old);
    assert_eq!(
        State::load(root)
            .unwrap()
            .placement(moved.to_str().unwrap())
            .unwrap()
            .generation,
        current.generation
    );
    let saved = wire::parse(&fs::read_to_string(path).unwrap()).unwrap();
    assert!(saved.get("worktrees") == Some(&wire::Value::Array(vec![tree])));
}

// daemon-control-line-limit.test.ts: never send an unreadable control response.
#[test]
fn oversized_response_preserves_the_connection() {
    let mut stream = Vec::new();
    let huge = object! {"type":"ok", "id":"first", "padding":"x".repeat(MAX_LINE)};
    wire::send(&mut stream, &huge).unwrap();
    wire::send(&mut stream, &object! {"type":"ok", "id":"second"}).unwrap();
    let mut bytes = &stream[..];
    let refusal = wire::frame(&mut bytes, MAX_LINE).unwrap().unwrap();
    assert_eq!(refusal.string("id"), Some("first"));
    assert_eq!(refusal.string("code"), Some("too_large"));
    assert_eq!(
        wire::frame(&mut bytes, MAX_LINE)
            .unwrap()
            .unwrap()
            .string("id"),
        Some("second")
    );
    assert!(bytes.is_empty());
}
