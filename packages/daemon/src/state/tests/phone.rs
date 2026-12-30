use super::*;

const NODE: &str = "0123456789abcdef";

fn hello() -> pairing::Request {
    pairing::Request {
        workspace: "ws".into(),
        label: None,
        secret_hash: Some(pairing::secret_hash("test-ticket")),
        direct_only: false,
        capability: Some("conversation.observe.v1"),
    }
}

fn ticket() -> Value {
    object! {"secretHash":pairing::secret_hash("test-ticket"), "workspace":"ws", "createdAt":1,
    "expiresAt":now()+600_000, "labelHint":"Test device", "allowedTools":"read",
    "rpcGrant":object! {"schemaVersion":1,"revision":1,"capabilities":vec![Value::from("conversation.observe.v1")]}}
}

fn seed(p: &Profile, tickets: Vec<Value>) -> State {
    let mut data = p.snapshot();
    data.set("pendingPairingTickets", tickets);
    p.write(&data);
    p.load()
}

#[test]
fn connection_task_refusal_and_native_timeout_record_only_known_metadata() {
    use crate::iroh_transport::{Admission, Phones};

    let p = Profile::new();
    let mut state = p.load();
    let mut phones = Phones::default();
    phones.handle(
        Admission::ConnectionTaskLimit,
        &mut state,
        &Default::default(),
    );
    let refusal = p.last_audit();
    assert_eq!(
        refusal.string("type"),
        Some("iroh_security_connection_limit")
    );
    assert!(refusal.get("success") == Some(&Value::Bool(false)));
    assert!(refusal.get("clientNodeId").is_none() && refusal.get("workspace").is_none());
    assert_eq!(
        refusal.string("error"),
        Some("incoming connection refused at daemon connection-task limit")
    );
    assert!(refusal.get("details") == Some(&object! {"scope":"global","limit":128,"refused":true}));

    let node = SecretKey::generate().public();
    phones.handle(
        Admission::HandshakeTimeout {
            node,
            connection_id: "lost".into(),
            deadline: None,
        },
        &mut state,
        &Default::default(),
    );
    let timeout = p.last_audit();
    assert_eq!(
        timeout.string("type"),
        Some("iroh_security_handshake_timeout")
    );
    assert_eq!(
        timeout.string("clientNodeId"),
        Some(node.to_string().as_str())
    );
    assert!(timeout.get("success") == Some(&Value::Bool(false)));
    assert_eq!(
        timeout.string("error"),
        Some("connection timed out before opening a handshake stream")
    );
    assert!(timeout.get("details") == Some(&object! {"connectionId":"lost"}));
}

#[test]
fn issuance_rejects_mixed_or_incomplete_grants_and_non_shared_workspaces() {
    let p = Profile::new();
    let mut state = p.load();
    state
        .register("private", p.repo.to_str().unwrap(), true)
        .unwrap();
    let before = p.snapshot();
    let hash = pairing::secret_hash("test-ticket");
    let mut request = object! {"type":"pair_request", "id":"p", "workspaceName":"ws"};
    for (key, value) in [
        ("access", Value::from("unknown")),
        ("access", Value::Null),
        ("allowedTools", Value::Array(vec![])),
        ("rpcCapabilities", Value::Array(vec![])),
        ("expectedRevision", Value::Number(1)),
    ] {
        let mut malformed = request.clone();
        malformed.set(key, value);
        assert_eq!(
            state.issue_pairing(&malformed, &hash),
            Err("invalid_request")
        );
    }
    let mut mixed = request.clone();
    mixed.set("access", "full");
    mixed.set("allowedTools", vec![]);
    mixed.set("rpcCapabilities", vec![]);
    assert_eq!(state.issue_pairing(&mixed, &hash), Err("invalid_request"));
    request.set("workspaceName", "private");
    assert_eq!(
        state.issue_pairing(&request, &hash),
        Err("workspace_local_only")
    );
    request.set("workspaceName", "ws");
    fs::remove_dir(&p.repo).unwrap();
    assert_eq!(state.issue_pairing(&request, &hash), Err("pair_failed"));
    assert!(p.snapshot() == before);
}

#[test]
fn issuance_and_cancellation_fail_closed_on_save_failure() {
    let p = Profile::new();
    let mut state = p.load();
    let request = object! {"type":"pair_request", "id":"p", "workspaceName":"ws"};
    let hash = pairing::secret_hash("test-ticket");
    fs::rename(&state.path, p.daemon.join("original")).unwrap();
    fs::create_dir(&state.path).unwrap();
    assert_eq!(state.issue_pairing(&request, &hash), Err("storage_error"));
    assert_eq!(
        state.admit_phone(NODE, &hello(), || true).err(),
        Some("client_unknown")
    );
    fs::remove_dir(&state.path).unwrap();
    state.issue_pairing(&request, &hash).unwrap();
    fs::rename(&state.path, p.daemon.join("pending")).unwrap();
    fs::create_dir(&state.path).unwrap();
    let hashes = [hash.as_str()].into();
    assert_eq!(state.cancel_pairings(&hashes), Err("storage_error"));
    assert_eq!(
        state.admit_phone(NODE, &hello(), || true).err(),
        Some("client_unknown")
    );
    fs::remove_dir(&state.path).unwrap();
    state.cancel_pairings(&hashes).unwrap();
    assert_eq!(
        p.load().admit_phone(NODE, &hello(), || true).err(),
        Some("client_unknown")
    );
}

#[test]
fn issued_ticket_expires_without_a_phone_connected() {
    let p = Profile::new();
    let mut state = p.load();
    let request = object! {"type":"pair_request", "id":"p", "workspaceName":"ws"};
    let expires = state
        .issue_pairing(&request, &pairing::secret_hash("test-ticket"))
        .unwrap();
    state.expire_pairings(expires).unwrap();
    assert!(
        matches!(p.snapshot().get("pendingPairingTickets"), Some(Value::Array(tickets)) if tickets.len() == 1)
    );
    state.expire_pairings(expires + 1).unwrap();
    assert_eq!(
        p.load().admit_phone(NODE, &hello(), || true).err(),
        Some("pairing_secret_expired")
    );
}

#[test]
fn rejects_wrong_workspace_managed_claim_and_ambiguous_ticket_without_pairing() {
    let p = Profile::new();
    let mut managed = ticket();
    managed.set("relayCredentialClaimId", "abcdefghijklmnopqrstuvwx");
    for pending in [vec![managed], vec![ticket(), ticket()]] {
        let mut state = seed(&p, pending);
        let before = p.snapshot();
        assert_eq!(
            state.admit_phone(NODE, &hello(), || true).err(),
            Some("client_unknown")
        );
        assert!(p.snapshot() == before);
    }
    let mut state = seed(&p, vec![ticket()]);
    let before = p.snapshot();
    let mut wrong = hello();
    wrong.workspace = "other".into();
    assert_eq!(
        state.admit_phone(NODE, &wrong, || true).err(),
        Some("workspace_authorization_removed")
    );
    wrong = hello();
    wrong.capability = Some("workspace.manage.v1");
    assert_eq!(
        state.admit_phone(NODE, &wrong, || true).err(),
        Some("rpc_capability_denied")
    );
    assert!(p.snapshot() == before);
}

#[test]
fn expired_ticket_is_rejected_and_tombstoned_across_restart() {
    let p = Profile::new();
    let mut expired = ticket();
    expired.set("expiresAt", wire::parse("123.5").unwrap());
    let mut state = seed(&p, vec![expired]);
    for _ in 0..2 {
        assert_eq!(
            state.admit_phone(NODE, &hello(), || true).err(),
            Some("pairing_secret_expired")
        );
        state = p.load();
    }
    let saved = p.snapshot();
    assert!(saved.get("pendingPairingTickets") == Some(&Value::Array(vec![])));
    assert!(
        matches!(saved.get("pairingSecretTombstones"), Some(Value::Array(entries)) if entries.len() == 1)
    );
    assert!(!state.devices.has_clients());
}

#[test]
fn reconnect_does_not_require_a_presence_write_but_pairing_does() {
    let p = Profile::new();
    let mut state = seed(&p, vec![ticket()]);
    assert!(state.admit_phone(NODE, &hello(), || true).unwrap().consumed);
    let mut reconnect = hello();
    reconnect.secret_hash = None;
    fs::rename(&state.path, p.daemon.join("original")).unwrap();
    fs::create_dir(&state.path).unwrap();
    assert!(
        !state
            .admit_phone(NODE, &reconnect, || true)
            .unwrap()
            .consumed
    );
    assert_eq!(
        state.admit_phone("another", &reconnect, || true).err(),
        Some("client_unknown")
    );
    assert_eq!(
        state.issue_pairing(
            &object! {"type":"pair_request","id":"id","workspaceName":"ws"},
            "another"
        ),
        Err("storage_error")
    );
}

#[test]
fn pairing_does_not_publish_on_cancellation_or_storage_error() {
    let p = Profile::new();
    let mut state = seed(&p, vec![ticket()]);
    let before = p.snapshot();
    assert_eq!(
        state.admit_phone(NODE, &hello(), || false).err(),
        Some("cancelled")
    );
    assert!(p.snapshot() == before);
    fs::rename(&state.path, p.daemon.join("original")).unwrap();
    fs::create_dir(&state.path).unwrap();
    assert_eq!(
        state.admit_phone(NODE, &hello(), || true).err(),
        Some("storage_error")
    );
    assert!(!state.devices.has_clients());
    fs::remove_dir(&state.path).unwrap();
    assert!(state.admit_phone(NODE, &hello(), || true).unwrap().consumed);
    assert_eq!(
        p.load().admit_phone("another", &hello(), || true).err(),
        Some("pairing_secret_consumed")
    );
}

#[test]
fn catalog_hides_local_workspaces_and_rescanning_never_upgrades_a_grant() {
    let p = Profile::new();
    p.load()
        .register("hidden", p.repo.to_str().unwrap(), true)
        .unwrap();
    let mut state = seed(&p, vec![ticket()]);
    let grant = state.admit_phone(NODE, &hello(), || true).unwrap();
    assert!(grant.names == [Value::from("ws")]);
    assert_eq!(grant.catalog.len(), 1);
    let mut hidden = hello();
    hidden.workspace = "hidden".into();
    hidden.secret_hash = None;
    assert_eq!(
        state.admit_phone(NODE, &hidden, || true).err(),
        Some("workspace_unregistered")
    );
    let mut other = ticket();
    other.set("secretHash", pairing::secret_hash("second"));
    other.set("allowedTools", "bash,write");
    let mut scan = hello();
    scan.secret_hash = Some(pairing::secret_hash("second"));
    assert!(
        seed(&p, vec![other])
            .admit_phone(NODE, &scan, || true)
            .unwrap()
            .consumed
    );
    let client = &p.load().devices.clients()[0];
    assert!(client.get("allowedTools") == Some(&Value::Array(vec!["read".into()])));
    assert_eq!(client.string("label"), Some("Test device"));
}

#[test]
fn relay_grant_survives_session_selection_but_not_access_or_workspace_changes() {
    let p = Profile::new();
    let mut state = seed(&p, vec![ticket()]);
    state.admit_phone(NODE, &hello(), || true).unwrap();
    let ws = state.workspaces.iter().find(|w| w.name == "ws").unwrap();
    let grant = state.devices.authority(NODE, ws).unwrap();
    let mut policy = object! {"denyTools":vec![], "toolsBlockedBy":vec![]};
    assert!(
        grant.policy(ws, &policy)
            == object! {"tools":vec![Value::from("read")], "allowUnlistedExtensionTools":false}
    );
    policy.set("denyTools", vec![Value::from("read")]);
    assert!(grant.policy(ws, &policy).get("tools") == Some(&Value::Array(vec![])));
    state.remember_phone_session(&grant, "phone-log");
    let mut state = p.load();
    assert_eq!(state.devices.last_session(NODE, "ws"), Some("phone-log"));
    assert!(state.phone_workspace(&grant).is_some());
    state.administer(&object! {"id":"u","type":"client_access_update","clientNodeId":NODE,"expectedRevision":1,"access":"full"}).unwrap();
    assert!(state.phone_workspace(&grant).is_none());
    let ws = state.workspaces.iter().find(|w| w.name == "ws").unwrap();
    let current = state.devices.authority(NODE, ws).unwrap();
    assert!(
        current
            .policy(ws, &policy)
            .get("allowUnlistedExtensionTools")
            == Some(&Value::Bool(true))
    );
    let mut blocked = ws.clone();
    blocked.tools_blocked = true;
    assert!(
        current.policy(&blocked, &policy)
            == object! {"tools":vec![],"allowUnlistedExtensionTools":false,"denyTools":vec![Value::from("read")]}
    );
    state.remove("ws").unwrap();
    state
        .register("ws", p.repo.to_str().unwrap(), false)
        .unwrap();
    assert!(state.phone_workspace(&current).is_none());
}

#[test]
fn failed_phone_move_audits_the_destination_without_advancing_the_cursor() {
    let p = Profile::new();
    let mut state = seed(&p, vec![ticket()]);
    state.admit_phone(NODE, &hello(), || true).unwrap();
    let grant = state.devices.authority(NODE, &state.workspaces[0]).unwrap();
    assert!(state.remember_phone_session(&grant, "current"));
    fs::rename(&state.path, p.daemon.join("original")).unwrap();
    fs::create_dir(&state.path).unwrap();
    assert!(!state.remember_phone_move(&grant, "current", "destination"));
    assert_eq!(state.devices.last_session(NODE, "ws"), Some("current"));
    let event = p.last_audit();
    assert_eq!(event.string("type"), Some("session_changed"));
    assert_eq!(event.string("workspace"), Some("ws"));
    assert_eq!(event.string("clientNodeId"), Some(NODE));
    assert!(event.get("success") == Some(&Value::Bool(false)));
    assert!(event.string("error").is_some());
    let details = object! {"reason":"conversation_moved", "sessionId":"destination", "lastSessionUpdated":false};
    assert!(event.get("details") == Some(&details));
}

#[test]
fn repair_requires_a_current_approval_and_a_fresh_ticket_and_advances_the_revision() {
    let p = Profile::new();
    let mut previous = client();
    previous.set("nodeId", NODE);
    previous.set("revokedAt", 2);
    let mut data = p.snapshot();
    data.set("pendingPairingTickets", vec![ticket()]);
    for approved in [1, now() + 600_000] {
        previous.set("rePairApprovedAt", approved);
        data.set("revokedClients", vec![previous.clone()]);
        p.write(&data);
        assert_eq!(
            p.load().admit_phone(NODE, &hello(), || true).err(),
            Some("client_revoked")
        );
        assert!(p.snapshot() == data);
    }
    let mut state = p.load();
    state
        .administer(&object! {"type":"client_approve_repair", "clientNodeId":NODE, "id":"approve"})
        .unwrap();
    let mut no_ticket = hello();
    no_ticket.secret_hash = None;
    assert_eq!(
        state.admit_phone(NODE, &no_ticket, || true).err(),
        Some("client_revoked")
    );
    state.admit_phone(NODE, &hello(), || true).unwrap();
    let restored = p.load();
    assert!(restored.devices.revoked().is_empty());
    assert!(
        restored.devices.clients()[0]
            .get("rpcGrant")
            .unwrap()
            .get("revision")
            == Some(&Value::Number(2))
    );
}

#[test]
fn phone_checkout_uses_its_source_repository_and_never_an_id_only_binding() {
    let p = Profile::new();
    let mut state = p.load();
    let ws = state.workspaces[0].clone();
    let source = p.repo.join("apps").join("client");
    let tree = p.checkouts().join("topic");
    let cwd = tree.join("src");
    let cwd = cwd.to_str().unwrap();
    fs::create_dir_all(&source).unwrap();
    fs::create_dir_all(cwd).unwrap();
    let mut record = p.tree("topic");
    record.set("sourceRootRelativePath", "apps/client");
    record.set("sessionIds", vec![Value::from("topic-log")]);
    state.worktrees.push(record);
    let placement = state.phone_placement(&ws, cwd, "unbound", Some(2)).unwrap();
    assert_eq!(placement.root, tree.to_str().unwrap());
    assert_eq!(
        placement.working_directory(cwd).as_deref(),
        Some("apps/client/src")
    );
    assert!(
        state
            .phone_placement(&ws, &ws.path, "topic-log", Some(2))
            .is_none()
    );
    assert!(
        state
            .phone_placement(&ws, cwd, "topic-log", Some(0))
            .is_none()
    );
    state.worktrees[0].set("disposable", false);
    assert!(
        state
            .phone_placement(&ws, cwd, "topic-log", Some(0))
            .is_some()
    );
    state
        .register("nested", source.to_str().unwrap(), true)
        .unwrap();
    assert!(
        state
            .phone_placement(&ws, cwd, "topic-log", Some(2))
            .is_none()
    );
}

#[test]
fn a_missing_last_log_requires_one_live_ordinary_checkout_for_replacement() {
    let p = Profile::new();
    let mut state = p.load();
    let ws = &state.workspaces[0];
    let mut tree = p.tree("topic");
    tree.set("sessionIds", vec![Value::from("deleted")]);
    state.worktrees.push(tree.clone());
    assert!(state.replacement_tree(ws, "deleted").is_none());
    fs::create_dir_all(tree.string("path").unwrap()).unwrap();
    assert!(state.replacement_tree(ws, "deleted") == Some(&tree));
    assert!(state.id_only_tree(ws, "deleted") == Some(&tree));
    state.worktrees[0].set("defaultSessionIds", vec![Value::from("deleted")]);
    assert!(state.replacement_tree(ws, "deleted").is_some());
    assert!(state.id_only_tree(ws, "deleted").is_none());
    state.worktrees[0] = tree.clone();

    let mut conflict = p.tree("other");
    conflict.set("sessionIds", vec![Value::from("deleted")]);
    state.worktrees.push(conflict);
    assert!(state.replacement_tree(ws, "deleted").is_none());
    state.worktrees.pop();
    let custom = object! {"sessionId":"deleted", "sessionDirectory":p.root.join("custom").to_str().unwrap(),
    "storeId":"store", "sessionGeneration":"gen"};
    for (key, value) in [
        ("workspaceName", Value::from("other")),
        ("customSessionRefs", Value::Array(vec![custom])),
        ("checkoutArchive", object! {}),
        ("prReviewLaunches", Value::Array(vec![launch(&p)])),
    ] {
        state.worktrees[0] = tree.clone();
        state.worktrees[0].set(key, value);
        assert!(state.replacement_tree(ws, "deleted").is_none(), "{key}");
    }
}

#[test]
fn a_review_checkout_is_neither_a_phone_destination_nor_a_discovery_root() {
    let p = Profile::new();
    let mut state = p.load();
    let ws = &state.workspaces[0];
    let mut tree = p.tree("review");
    let path = p.checkouts().join("review");
    fs::create_dir_all(&path).unwrap();
    tree.set("prReviewLaunches", vec![launch(&p)]);
    state.worktrees.push(tree);
    assert!(
        state
            .phone_placement(ws, path.to_str().unwrap(), "review", None)
            .is_none()
    );
    let scope = state.session_scope(ws);
    assert!(
        matches!(scope.get("trees"), Some(Value::Array(entries)) if entries.len() == 1 && entries[0].get("id").is_none())
    );
}

#[test]
fn replacing_a_missing_registration_cancels_its_ticket() {
    let p = Profile::new();
    let mut state = seed(&p, vec![ticket()]);
    let moved = p.root.join("replacement");
    fs::rename(&p.repo, &moved).unwrap();
    assert_eq!(
        state.admit_phone(NODE, &hello(), || true).err(),
        Some("workspace_missing")
    );
    state
        .register("ws", moved.to_str().unwrap(), false)
        .unwrap();
    assert_eq!(
        p.load().admit_phone(NODE, &hello(), || true).err(),
        Some("client_unknown")
    );
}
