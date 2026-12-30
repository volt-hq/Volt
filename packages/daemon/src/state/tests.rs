use super::*;
use crate::{checkout, instance, proof};
use std::env;

mod phone;

struct Profile {
    root: PathBuf,
    daemon: PathBuf,
    repo: PathBuf,
}

impl Drop for Profile {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.root).unwrap();
    }
}

impl Profile {
    fn new() -> Self {
        let scratch = env::var_os("VOLT_SCRATCH_DIR").map_or_else(env::temp_dir, PathBuf::from);
        let root = PathBuf::from(directory(scratch.to_str().unwrap()).unwrap())
            .join(format!("ds-{}", &proof::uuid().unwrap()[..10]));
        let daemon = root.join("daemon");
        let repo = root.join("repo");
        for path in [&root, &daemon, &repo] {
            instance::private_dir(path).unwrap();
        }
        let profile = Self { root, daemon, repo };
        profile
            .load()
            .register("ws", profile.repo.to_str().unwrap(), false)
            .unwrap();
        profile
    }

    fn load(&self) -> State {
        State::load(&self.daemon).unwrap()
    }

    fn snapshot(&self) -> Value {
        wire::parse(&fs::read_to_string(self.daemon.join("state.json")).unwrap()).unwrap()
    }

    fn write(&self, state: &Value) {
        publish(&self.daemon.join("state.json"), state).unwrap();
    }

    fn reject(&self, state: &Value) {
        self.write(state);
        let path = self.daemon.join("state.json");
        let before = fs::read(&path).unwrap();
        assert!(State::load(&self.daemon).is_err());
        assert!(fs::read(path).unwrap() == before);
    }

    fn checkouts(&self) -> PathBuf {
        let hash = instance::digest(self.repo.to_str().unwrap().as_bytes());
        self.root
            .join("worktrees")
            .join(format!("repo-{}", &hash[..8]))
    }

    fn tree(&self, id: &str) -> Value {
        object! {"workspaceName":"ws", "id":id, "path":self.checkouts().join(id).to_str().unwrap(),
        "branch":format!("volt/{id}"), "createdAt":1, "disposable":true, "sessionIds":vec![]}
    }

    fn last_audit(&self) -> Value {
        let log = fs::read_to_string(self.daemon.join("audit.jsonl")).unwrap();
        wire::parse(log.lines().last().unwrap()).unwrap()
    }
}

fn client() -> Value {
    object! {"nodeId":"b".repeat(64), "label":"Phone", "allowedWorkspaces":vec![Value::from("ws")],
    "rpcGrant":object!{"schemaVersion":1,"revision":1,"capabilities":vec![]},"pairedAt":0,"lastSeenAt":1}
}

fn credential() -> Value {
    object! {"schemaVersion":2, "serviceUrl":"http://127.0.0.1:8085",
    "relayUrls":vec![Value::from("https://iroh-relay-us-central-canary.volt-cli.dev")],
    "endpointNodeId":"a".repeat(64), "endpointId":"abcdefghijklmnopqrstuvwx", "grantId":"zyxwvutsrqponmlkjihgfedc",
    "accessToken":"aaaaaa.bbbbbb.cccccc", "accessTokenExpiresAt":900000,"refreshToken":format!("vrr_{}", "d".repeat(43))}
}

fn claim() -> Value {
    object! {"schemaVersion":1, "serviceUrl":"http://[::1]:8085", "relayUrls":vec![Value::from("http://127.0.0.1:3340")],
    "hostNodeId":"a".repeat(64),"claimSecret":format!("vpc_{}", "c".repeat(43)),
    "claimId":"abcdefghijklmnopqrstuvwx", "expiresAt":600000}
}

fn endpoint() -> Value {
    object! {"schemaVersion":1, "claimId":"abcdefghijklmnopqrstuvwx", "nodeId":"b".repeat(64),
    "endpointId":"appendpointabcdefghijklm", "revocationPending":false}
}

#[test]
fn missing_settings_or_ttl_use_the_fresh_profile_default() {
    let p = Profile::new();
    assert_eq!(p.load().ttl, 1_800_000);
    let Value::Object(mut data) = p.snapshot() else {
        unreachable!()
    };
    data.remove("settings");
    let mut snapshot = Value::Object(data);
    for settings in [None, Some(object! {"themeName":"dark"})] {
        if let Some(value) = &settings {
            snapshot.set("settings", value.clone());
        }
        p.write(&snapshot);
        let mut loaded = p.load();
        assert_eq!(loaded.ttl, 1_800_000);
        loaded.setting("themeTokenPush", true).unwrap();
        let mut expected = settings.unwrap_or_else(|| object! {});
        expected.set("detachedRuntimeTtlMs", 1_800_000);
        expected.set("themeTokenPush", true);
        assert!(p.snapshot().get("settings") == Some(&expected));
        assert!(p.load().settings == expected);
    }
    snapshot.set("settings", object! {"detachedRuntimeTtlMs":45000});
    p.write(&snapshot);
    assert_eq!(p.load().ttl, 45_000);
}

#[test]
fn rejects_writes_that_would_exceed_the_snapshot_reader_limit() {
    let p = Profile::new();
    let mut data = p.snapshot();
    data.set(
        "settings",
        object! {"themeName":"dark", "detachedRuntimeTtlMs":45000},
    );
    let mut tree = p.tree("topic");
    let slots = wire::MAX_VALUES - wire::value_count(&data) - wire::value_count(&tree);
    let ids: Vec<_> = (0..slots).map(|i| Value::from(i.to_string())).collect();
    tree.set("sessionIds", ids);
    data.set("worktrees", vec![tree]);
    p.write(&data);

    // Replacing a value at the limit must still allow a restart.
    p.load().setting("themeName", "light").unwrap();
    assert_eq!(p.load().settings.string("themeName"), Some("light"));

    // Same value count, but saving now adds the missing default TTL.
    data.set(
        "settings",
        object! {"themeName":"dark", "themeTokenPush":true},
    );
    p.write(&data);
    let mut state = p.load();
    let before = fs::read(&state.path).unwrap();
    assert_eq!(state.setting("themeName", "light"), Err("storage_error"));
    assert_eq!(state.settings.string("themeName"), Some("dark"));
    assert!(fs::read(&state.path).unwrap() == before);
    assert_eq!(p.load().settings.string("themeName"), Some("dark"));
}

#[test]
fn pairing_times_round_trip_as_finite_numbers_but_device_times_are_integers() {
    let p = Profile::new();
    let mut data = p.snapshot();
    let time = wire::parse("123.25").unwrap();
    let mut ticket = object! {"secretHash":"pending", "workspace":"ws", "createdAt":-1,
    "expiresAt":time.clone(), "rpcGrant":object! {"schemaVersion":1, "revision":1, "capabilities":vec![]}};
    let consumed = object! {"secretHash":"used", "workspace":"ws", "outcome":"pairing_secret_consumed",
    "createdAt":time.clone(), "expiresAt":time.clone(), "consumedAt":time.clone(),
    "clientNodeId":"phone", "retainUntil":wire::parse("1.5e10").unwrap()};
    let mut expired = object! {"secretHash":"old", "workspace":"ws", "outcome":"pairing_secret_expired",
    "expiredAt":time.clone(), "retainUntil":time.clone()};
    data.set("pendingPairingTickets", vec![ticket.clone()]);
    data.set("pairingSecretTombstones", vec![consumed, expired.clone()]);
    p.write(&data);
    p.load().setting("themeName", "dark").unwrap();
    p.load().save().unwrap();
    let saved = p.snapshot();
    for key in ["pendingPairingTickets", "pairingSecretTombstones"] {
        assert!(saved.get(key) == data.get(key));
    }
    let mut phone = client();
    phone.set("pairedAt", time);
    let mut invalid = data.clone();
    invalid.set("clients", vec![phone]);
    p.reject(&invalid);
    expired.set("expiredAt", "123.25");
    invalid = data.clone();
    invalid.set("pairingSecretTombstones", vec![expired]);
    p.reject(&invalid);
    ticket.set("createdAt", Value::Null);
    data.set("pendingPairingTickets", vec![ticket]);
    p.reject(&data);
}

#[test]
fn iroh_identity_must_match_the_saved_credential_and_claim() {
    let p = Profile::new();
    let mut data = p.snapshot();
    data.set("irohSecretKey", vec![Value::Number(17); 32]);
    let id = SecretKey::from_bytes(&[17; 32]).public();
    for (name, field, mut record) in [
        ("relayCredential", "endpointNodeId", credential()),
        ("relayCredentialClaim", "hostNodeId", claim()),
    ] {
        let mut settings = object! {"detachedRuntimeTtlMs":60000};
        settings.set(name, record.clone());
        data.set("settings", settings.clone());
        p.write(&data);
        assert!(p.load().iroh_key().is_err());
        assert!(p.snapshot() == data);

        record.set(field, id.to_string());
        settings.set(name, record);
        data.set("settings", settings);
        p.write(&data);
        assert_eq!(p.load().iroh_key().unwrap().public(), id);
    }
}

#[test]
fn preserves_remote_settings_through_local_writes_and_drops_invalid_bind_ports() {
    let p = Profile::new();
    let mut data = p.snapshot();
    let mut settings = object! {"detachedRuntimeTtlMs":60000, "irohBindPort":47000,"themeTokenPush":true,
    "relayAuthToken":"local-token", "relayCredential":credential(), "relayCredentialClaim":claim(),
    "relayCredentialAppEndpoints":vec![endpoint()]};
    data.set("settings", settings.clone());
    p.write(&data);
    p.load().setting("themeName", "dark").unwrap();
    settings.set("themeName", "dark");
    assert!(p.snapshot().get("settings") == Some(&settings));
    assert!(p.load().settings == settings);
    let mut revoking =
        object! {"detachedRuntimeTtlMs":60000,"relayCredentialRevocation":credential()};
    data.set("settings", revoking.clone());
    p.write(&data);
    p.load()
        .register("second", p.repo.to_str().unwrap(), true)
        .unwrap();
    assert!(p.snapshot().get("settings") == Some(&revoking));
    for invalid in ["0", "70000", "1.5", r#""47000""#] {
        revoking.set("irohBindPort", wire::parse(invalid).unwrap());
        data.set("settings", revoking.clone());
        p.write(&data);
        assert!(p.load().settings.get("irohBindPort").is_none());
    }
}

#[test]
fn rejects_unknown_and_malformed_settings_without_overwriting_state() {
    let p = Profile::new();
    let mut data = p.snapshot();
    for (key, field, value) in [
        (
            "relayCredential",
            "serviceUrl",
            r#""http://attacker.example""#,
        ),
        (
            "relayCredential",
            "serviceUrl",
            r#""https://user@credentials.example""#,
        ),
        (
            "relayCredential",
            "relayUrls",
            r#"["https://example.org:443/","https://example.org"]"#,
        ),
        (
            "relayCredential",
            "relayUrls",
            r#"["http://localhost:3340"]"#,
        ),
        ("relayCredential", "endpointNodeId", r#""abc""#),
        ("relayCredential", "accessToken", r#""not.valid.a.token""#),
        ("relayCredential", "refreshToken", r#""vrr_short""#),
        ("relayCredential", "unknown", "true"),
        ("relayCredentialRevocation", "accessTokenExpiresAt", "0"),
        ("relayCredentialClaim", "claimSecret", r#""vpc_short""#),
        ("relayCredentialClaim", "clientNodeId", r#""abc""#),
        ("relayCredentialAppEndpoints", "revocationPending", "1"),
        ("relayCredentialAppEndpoints", "unknown", "true"),
    ] {
        let mut record = match key {
            "relayCredentialClaim" => claim(),
            "relayCredentialAppEndpoints" => endpoint(),
            _ => credential(),
        };
        record.set(field, wire::parse(value).unwrap());
        let mut settings = object! {"detachedRuntimeTtlMs":60000};
        if key == "relayCredentialAppEndpoints" {
            record = Value::Array(vec![record]);
        }
        settings.set(key, record);
        data.set("settings", settings);
        p.reject(&data);
    }
    let Value::Object(mut pending) = claim() else {
        unreachable!()
    };
    pending.remove("expiresAt");
    for fields in [
        object! {"relayCredentialClaim":Value::Object(pending)},
        object! {"unknown":true},
        object! {"worktreeCleanup":object!{"retention":object!{"enabled":true,"ttlMs":5,"purge":true}}},
        object! {"worktreeCleanup":object!{"unknown":true}},
    ] {
        let mut settings = fields;
        settings.set("detachedRuntimeTtlMs", 60000);
        data.set("settings", settings);
        p.reject(&data);
    }
}

#[test]
fn offline_revocation_cannot_discard_push_or_broker_authority() {
    let p = Profile::new();
    let mut data = p.snapshot();
    let mut phone = client();
    phone.set("reviewFindingsChats", vec![object! {"workspace":"ws", "workspaceGeneration":1,
        "runId":"r","sourceSessionId":"source", "sourceSessionGeneration":"s1", "sessionId":"chat", "sessionGeneration":"s2", "createdAt":1}]);
    let target = object! {"id":"pt-1", "provider":"fcm", "platform":"ios", "enabled":false,
    "pushTargetAuthToken":"private", "tokenHash":"hash", "relayUrl":"https://example.org", "createdAt":1, "updatedAt":wire::parse("2.5").unwrap()};
    phone.set("pushTargets", vec![target]);
    data.set("clients", vec![phone.clone()]);
    let revoke = object! {"type":"client_revoke", "clientNodeId":"b".repeat(64), "id":"r"};
    p.write(&data);
    let mut state = p.load();
    let result = state
        .administer(
            &object! {"type":"client_access_update", "clientNodeId":"b".repeat(64),
            "expectedRevision":1,"access":"review", "id":"grant"},
        )
        .unwrap();
    for key in ["pushTargets", "reviewFindingsChats"] {
        assert!(result.get("client").unwrap().get(key).is_none());
        assert!(state.devices.clients()[0].get(key).is_none());
        let Value::Array(saved) = p.snapshot().get("clients").unwrap().clone() else {
            unreachable!()
        };
        assert!(saved[0].get(key) == phone.get(key));
    }
    let snapshot = p.snapshot();
    assert_eq!(state.administer(&revoke).err(), Some("iroh_unavailable"));
    assert!(p.snapshot() == snapshot);
    assert_eq!(state.devices.clients().len(), 1);
    data.set("clients", vec![client()]);
    let mut linked = claim();
    linked.set("clientNodeId", "b".repeat(64));
    for settings in [
        object! {"detachedRuntimeTtlMs":1,"relayCredentialAppEndpoints":vec![endpoint()]},
        object! {"detachedRuntimeTtlMs":1,"relayCredentialClaim":linked},
    ] {
        data.set("settings", settings);
        p.write(&data);
        assert_eq!(p.load().administer(&revoke).err(), Some("iroh_unavailable"));
        assert!(p.snapshot() == data);
    }
}

#[test]
fn worktree_source_roots_reject_git_segments_controls_and_oversized_paths() {
    let p = Profile::new();
    let mut data = p.snapshot();
    let mut tree = p.tree("topic");
    for path in [
        "repo/.github/mirror.git",
        ".git-tools/src",
        "vendor:lib",
        "packages/vendor:lib",
        #[cfg(unix)]
        "packages/C:lib",
        &"é".repeat(4096),
    ] {
        tree.set("sourceRootRelativePath", path);
        data.set("worktrees", vec![tree.clone()]);
        p.write(&data);
        assert!(p.load().worktrees == [tree.clone()]);
    }
    for path in [
        "",
        "/repo",
        "repo//lib",
        "repo/../lib",
        r"repo\lib",
        "C:repo",
        "d:/repo",
        #[cfg(windows)]
        "packages/C:lib",
        "repo/.git",
        ".GiT/modules",
        "repo/.GIT/nested",
        "repo/line\nbreak",
        "repo/\x7f",
        &"a".repeat(4097),
        &"界".repeat(2731),
    ] {
        tree.set("sourceRootRelativePath", path);
        data.set("worktrees", vec![tree.clone()]);
        p.reject(&data);
    }
}

#[test]
fn worktree_references_require_log_session_ids() {
    let p = Profile::new();
    let mut data = p.snapshot();
    let mut tree = p.tree("topic");
    let mut reference = object! {"sessionDirectory":p.root.join("custom").to_str().unwrap(),
    "storeId":"store/1", "sessionGeneration":"generation/2"};
    for id in ["A", "Case.1_x-Y", &"s".repeat(512)] {
        reference.set("sessionId", id);
        tree.set("customSessionRefs", vec![reference.clone()]);
        data.set("worktrees", vec![tree.clone()]);
        p.write(&data);
        assert!(p.load().worktrees == [tree.clone()]);
    }
    for id in [
        "bad/id",
        ".first",
        "last-",
        "white space",
        "aéb",
        &"s".repeat(513),
    ] {
        reference.set("sessionId", id);
        tree.set("customSessionRefs", vec![reference.clone()]);
        data.set("worktrees", vec![tree.clone()]);
        p.reject(&data);
    }
    let mut creator = p.tree("creator");
    reference.set("sessionId", "bad/id");
    creator.set("createdBySessionId", "bad/id");
    creator.set("createdBySessionRef", reference);
    data.set("worktrees", vec![creator]);
    p.reject(&data);
}

#[test]
fn worktree_references_reject_malformed_directories_and_log_identities() {
    let p = Profile::new();
    let mut data = p.snapshot();
    for (key, value) in [
        ("sessionDirectory", format!("{}\0suffix", p.root.display())),
        ("sessionDirectory", "relative".to_owned()),
        ("storeId", "store\0id".to_owned()),
        ("sessionGeneration", "generation\0id".to_owned()),
        ("storeId", "é".repeat(513)),
        ("sessionGeneration", "\u{10000}".repeat(257)),
    ] {
        let mut reference = object! {"sessionDirectory":p.root.to_str().unwrap(),
        "sessionId":"s", "storeId":"store", "sessionGeneration":"generation"};
        reference.set(key, value);
        let mut custom = p.tree("custom");
        custom.set("customSessionRefs", vec![reference.clone()]);
        let mut creator = p.tree("creator");
        creator.set("createdBySessionId", "s");
        creator.set("createdBySessionRef", reference);
        for tree in [custom, creator] {
            data.set("worktrees", vec![tree]);
            p.reject(&data);
        }
    }
}

#[test]
fn worktree_references_allow_log_identities_up_to_512_utf16_units() {
    let p = Profile::new();
    let mut data = p.snapshot();
    let mut tree = p.tree("topic");
    let reference = object! {"sessionDirectory":p.root.join("custom store").to_str().unwrap(),
    "sessionId":"s", "storeId":"é".repeat(512), "sessionGeneration":"\u{10000}".repeat(256)};
    tree.set("customSessionRefs", vec![reference.clone()]);
    tree.set("createdBySessionId", "s");
    tree.set("createdBySessionRef", reference);
    data.set("worktrees", vec![tree.clone()]);
    p.write(&data);
    assert!(p.load().worktrees == [tree]);
}

#[test]
fn rebinding_a_custom_session_replaces_only_its_own_store_and_session() {
    let p = Profile::new();
    let mut data = p.snapshot();
    let mut tree = p.tree("topic");
    data.set("worktrees", vec![tree.clone()]);
    p.write(&data);
    let mut state = p.load();
    let reference = |dir: &str, store: &str, id: &str, generation: &str| {
        object! {"sessionDirectory":p.root.join(dir).to_str().unwrap(), "storeId":store,
        "sessionId":id, "sessionGeneration":generation}
    };
    let old = reference("custom", "a", "one", "old");
    let other_store = reference("other", "b", "one", "old");
    let other_session = reference("custom", "a", "two", "old");
    let default = reference("sessions", "default", "one", "old");
    let current = reference("custom", "a", "one", "new");
    let moved = reference("relocated", "a", "one", "new");
    for binding in [&old, &other_store, &other_session, &default, &default] {
        state
            .bind("ws", tree.string("path").unwrap(), binding)
            .unwrap();
    }
    tree.set("sessionIds", vec![Value::from("one"), Value::from("two")]);
    tree.set("defaultSessionIds", vec![Value::from("one")]);
    for binding in [current, moved] {
        let root = tree.string("path").unwrap();
        state.bind("ws", root, &binding).unwrap();
        state.bind("ws", root, &other_store).unwrap();
        tree.set(
            "customSessionRefs",
            vec![other_store.clone(), other_session.clone(), binding],
        );
        let saved = p.load();
        assert!(saved.worktrees == [tree.clone()], "{}", saved.worktrees[0]);
    }
}

fn launch(p: &Profile) -> Value {
    let pull_request = object! {"provider":"github", "url":"https://github.com/org/repo/pull/1", "number":1,
    "title":"Review","repository":"org/repo", "headRefName":"topic", "headRefOid":"a".repeat(40)};
    let placement = object! {"workspaceName":"ws", "workspaceGeneration":1, "worktreeId":"review",
    "cwd":p.checkouts().join("review").to_str().unwrap(), "sourceCwd":p.repo.to_str().unwrap(),
    "commonDirectory":p.repo.join(".git").to_str().unwrap(),"pullRequest":pull_request,
    "repositoryId":"github:org/repo", "headRepositoryId":"github:org/repo", "remote":"origin"};
    object! {"sessionId":"review-1", "requestFingerprint":"b".repeat(64), "placement":placement, "disposition":"created"}
}

#[test]
fn review_membership_requires_the_completed_source_and_exact_target() {
    let p = Profile::new();
    let mut state = p.load();
    let mut tree = p.tree("review");
    let cwd = p.checkouts().join("review");
    fs::create_dir_all(&cwd).unwrap();
    let cwd = cwd.to_str().unwrap();
    let mut receipt = launch(&p);
    let reference = object! {"sessionId":"fix", "sessionGeneration":"target-gen", "storeId":"store",
    "sessionDirectory":p.root.join("sessions").to_str().unwrap()};
    let mut member = object! {"kind":"alias", "sessionId":"fix", "sessionGeneration":"target-gen", "storeId":"store",
    "source":object!{"sessionId":"review-1","sessionGeneration":"source-gen"}, "placement":receipt.get("placement").unwrap().clone()};
    let admitted = |state: &State, member: &Value| {
        state
            .member_launch(&state.workspaces[0], cwd, &reference, member)
            .is_some()
    };
    tree.set("prReviewLaunches", vec![receipt.clone()]);
    state.worktrees = vec![tree.clone()];
    assert!(!admitted(&state, &member));
    receipt.set("storeId", "store");
    receipt.set("sessionGeneration", "source-gen");
    tree.set("prReviewLaunches", vec![receipt.clone()]);
    state.worktrees = vec![tree.clone()];
    assert!(admitted(&state, &member));
    member.set("kind", "discussion");
    assert!(admitted(&state, &member));
    for key in [
        "storeId",
        "sessionId",
        "sessionGeneration",
        "placement",
        "kind",
    ] {
        let mut changed = member.clone();
        changed.set(key, "different");
        assert!(!admitted(&state, &changed));
    }
    receipt.set("sessionGeneration", "replacement");
    tree.set("prReviewLaunches", vec![receipt]);
    state.worktrees = vec![tree];
    assert!(!admitted(&state, &member));
}

#[test]
fn review_receipts_and_workspace_denials_survive_unrelated_changes() {
    let p = Profile::new();
    let mut data = p.snapshot();
    let mut tree = p.tree("review");
    let pending = launch(&p);
    let mut linked = pending.clone();
    linked.set("sessionId", "review-2");
    linked.set("sessionGeneration", "generation");
    linked.set("storeId", "store");
    tree.set("prReviewLaunches", vec![pending, linked]);
    data.set("worktrees", vec![tree]);
    let ws = object! {"name":"ws", "path":p.repo.to_str().unwrap(), "toolsBlocked":true};
    data.set("workspaces", vec![ws.clone()]);
    p.write(&data);
    let mut state = p.load();
    assert!(state.list() == vec![ws]);
    assert!(
        state.trees(None, &[]).unwrap()[0]
            .get("prReviewLaunches")
            .is_none()
    );
    assert!(
        state
            .bind_id(&object! {"workspaceName":"ws","worktreeId":"review","sessionId":"other"})
            .is_err()
    );
    state.setting("keepAwakeEnabled", true).unwrap();
    let saved = p.snapshot();
    assert!(saved.get("worktrees") == data.get("worktrees"));
    assert!(saved.get("workspaces") == data.get("workspaces"));
}

#[test]
fn malformed_review_metadata_rejects_the_entire_snapshot() {
    let p = Profile::new();
    let mut data = p.snapshot();
    let mut tree = p.tree("review");
    let receipt = launch(&p);
    let mut partial = receipt.clone();
    partial.set("storeId", "missing-generation");
    let mut unsupported = receipt.clone();
    let mut placement = receipt.get("placement").unwrap().clone();
    let mut pr = placement.get("pullRequest").unwrap().clone();
    pr.set("provider", "unknown");
    placement.set("pullRequest", pr);
    unsupported.set("placement", placement);
    let mut unknown = receipt.clone();
    unknown.set("extra", true);
    for invalid in [
        vec![unsupported],
        vec![partial],
        vec![unknown],
        vec![receipt; 2],
    ] {
        tree.set("prReviewLaunches", invalid);
        data.set("worktrees", vec![tree.clone()]);
        p.reject(&data);
    }
}

#[test]
fn unregister_audits_the_sorted_conflict_without_changing_any_records() {
    let p = Profile::new();
    let mut data = p.snapshot();
    data.set(
        "worktrees",
        vec![p.tree("unmerged"), p.tree("busy"), p.tree("dirty")],
    );
    p.write(&data);
    let mut state = p.load();
    assert_eq!(state.remove("ws").err(), Some("workspace_has_worktrees"));
    assert!(p.snapshot() == data);
    let audit = p.last_audit();
    assert_eq!(audit.string("type"), Some("workspace_unregistered"));
    assert_eq!(audit.string("workspace"), Some("ws"));
    assert!(audit.get("success") == Some(&Value::Bool(false)));
    assert_eq!(audit.string("error"), Some("workspace_has_worktrees"));
    assert!(
        audit.get("details")
            == Some(&object! {"source":"state_only_fallback", "worktreeCount":3,
            "worktreeIds":vec![Value::from("busy"),Value::from("dirty"),Value::from("unmerged")]})
    );
    assert_eq!(state.remove("unknown").err(), Some("not_found"));
    assert_eq!(p.last_audit().string("error"), Some("not_found"));
}

#[test]
fn prune_reconciles_only_the_selected_workspace_and_never_purges() {
    let p = Profile::new();
    p.load()
        .register("alias", p.repo.to_str().unwrap(), true)
        .unwrap();
    let dir = p.checkouts();
    let parked = dir.join(".parked.reclaim-12345678-1234-1234-1234-123456789abc");
    let recovery = p.root.join("worktrees/recovery/clean");
    for path in [
        dir.join("present"),
        dir.join("owned-by-alias"),
        dir.join("stray"),
        dir.join("busy"),
        dir.join("old.orphan-1"),
        parked.clone(),
        recovery.clone(),
    ] {
        fs::create_dir_all(&path).unwrap();
        fs::write(path.join("keep"), "contents").unwrap();
    }
    fs::write(
        recovery.join(".volt-safe-to-purge.json"),
        r#"{"workspaceName":"ws"}"#,
    )
    .unwrap();
    let _lease = checkout::lease(&p.root, dir.join("busy").to_str().unwrap(), true).unwrap();
    let mut archive = p.tree("parked");
    archive.set(
        "checkoutArchive",
        object! {"head":"a".repeat(40),"commonDirectory":p.repo.join(".git").to_str().unwrap(),
        "archivedAt":2,"quarantinePath":parked.to_str().unwrap()},
    );
    let mut other = p.tree("owned-by-alias");
    other.set("workspaceName", "alias");
    let mut missing = p.tree("other-gone");
    missing.set("workspaceName", "alias");
    let mut data = p.snapshot();
    data.set(
        "worktrees",
        vec![
            p.tree("present"),
            p.tree("gone"),
            archive.clone(),
            other,
            missing,
        ],
    );
    p.write(&data);
    let mut state = p.load();
    let request =
        object! {"type":"worktree_prune", "id":"p", "workspaceName":"ws", "purgeRecovery":false};
    let result = state.prune(&request).unwrap();
    assert!(
        result
            == object! {"type":"worktree_prune_result", "id":"p", "results":vec![object!{
            "workspaceName":"ws", "removedRecords":vec![Value::from("gone")], "orphanCheckouts":vec![Value::from("stray")]}]}
    );
    assert!(state.tree_path("ws", "gone").is_none());
    let mut reloaded = p.load();
    assert!(reloaded.tree_path("ws", "gone").is_none());
    assert!(reloaded.tree_path("alias", "other-gone").is_some());
    assert!(reloaded.worktrees.contains(&archive));
    assert!(!dir.join("stray").exists());
    let quarantine: Vec<_> = fs::read_dir(&dir)
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with("stray.orphan-"))
        .collect();
    assert_eq!(quarantine.len(), 1);
    for path in [
        quarantine[0].path(),
        dir.join("busy"),
        dir.join("present"),
        dir.join("owned-by-alias"),
        dir.join("old.orphan-1"),
        parked,
        recovery,
    ] {
        assert_eq!(fs::read_to_string(path.join("keep")).unwrap(), "contents");
    }
    assert_eq!(p.last_audit().string("type"), Some("worktree_pruned"));
    let result = reloaded
        .prune(&object! {"type":"worktree_prune","id":"all"})
        .unwrap();
    assert!(
        result
            == object! {"type":"worktree_prune_result", "id":"all", "results":vec![
            object! {"workspaceName":"ws", "removedRecords":vec![], "orphanCheckouts":vec![]},
            object! {"workspaceName":"alias", "removedRecords":vec![Value::from("other-gone")], "orphanCheckouts":vec![]}]}
    );
}

#[test]
fn prune_never_renames_contents_of_an_adopted_checkout() {
    let p = Profile::new();
    let path = p.checkouts().join("src");
    fs::create_dir_all(&path).unwrap();
    let mut adopted = p.tree("adopted");
    adopted.set("path", p.checkouts().to_str().unwrap());
    adopted.set("disposable", false);
    let mut data = p.snapshot();
    data.set("worktrees", vec![adopted]);
    p.write(&data);
    let result = p
        .load()
        .prune(&object! {"type":"worktree_prune","id":"p"})
        .unwrap();
    assert!(path.is_dir());
    assert!(
        result
            == object! {"type":"worktree_prune_result", "id":"p", "results":vec![
            object! {"workspaceName":"ws", "removedRecords":vec![], "orphanCheckouts":vec![]}]}
    );
}

#[test]
fn failed_prune_persistence_keeps_the_binding_and_orphan_in_place() {
    let p = Profile::new();
    let mut data = p.snapshot();
    data.set("worktrees", vec![p.tree("missing")]);
    p.write(&data);
    let stray = p.checkouts().join("stray");
    fs::create_dir_all(&stray).unwrap();
    let mut state = p.load();
    // A directory in place of the file makes atomic publication fail on all platforms.
    let path = p.daemon.join("state.json");
    fs::rename(&path, p.daemon.join("original.json")).unwrap();
    fs::create_dir(&path).unwrap();
    let request = object! {"type":"worktree_prune", "id":"p"};
    assert_eq!(state.prune(&request).err(), Some("storage_error"));
    assert!(state.tree_path("ws", "missing").is_some());
    assert!(stray.is_dir());
    assert_ne!(p.last_audit().string("type"), Some("worktree_pruned"));
}

#[test]
fn rejects_unknown_workspaces_and_invalid_requests_before_reconciliation() {
    let p = Profile::new();
    let mut state = p.load();
    let path = p.checkouts().join("unowned");
    fs::create_dir_all(&path).unwrap();
    for (key, value, error) in [
        ("workspaceName", Value::from("absent"), "not_found"),
        ("workspaceName", Value::Bool(false), "invalid_request"),
        ("purgeRecovery", Value::from("true"), "invalid_request"),
        ("purgeRecovery", Value::Null, "invalid_request"),
        ("extra", Value::Bool(true), "invalid_request"),
    ] {
        let mut request = object! {"type":"worktree_prune", "id":"p"};
        request.set(key, value);
        assert_eq!(state.prune(&request).err(), Some(error));
        assert!(path.is_dir());
    }
}
