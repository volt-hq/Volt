use super::*;
use crate::{devices::pairing, state::findings::Run};

fn pair(f: &mut Fixture) -> Run {
    let ws = f.state.workspaces[0].clone();
    let hash = pairing::secret_hash(&proof::uuid().unwrap());
    f.state
        .issue_pairing(
            &object! {"id":"p", "type":"pair_request", "workspaceName":ws.name.as_str()},
            &hash,
        )
        .unwrap();
    f.state
        .admit_phone(
            "phone",
            &pairing::Request {
                workspace: ws.name.clone(),
                label: None,
                secret_hash: Some(hash),
                direct_only: false,
                capability: Some("conversation.control.v1"),
            },
            || true,
        )
        .unwrap();
    Run {
        auth: f.state.devices.authority("phone", &ws).unwrap(),
        id: "review-1".into(),
        source: object! {"sessionId":"s1", "sessionGeneration":"source-gen"},
        cwd: ws.path,
        store_id: "store".into(),
    }
}

fn reserve(f: &mut Fixture, run: &Run) -> Value {
    f.registry
        .reserve_findings(&mut f.state, 1, run.clone(), None)
        .unwrap()
}

fn commit(slot: &Value) -> Value {
    object! {"type":"worker_findings_chat_commit", "id":"commit", "leaseId":slot.string("leaseId").unwrap(), "sessionGeneration":"generation"}
}

#[test]
fn leases_are_exclusive_until_worker_release_disconnect_or_failed_commit() {
    let mut f = Fixture::new();
    let run = pair(&mut f);
    let slot = reserve(&mut f, &run);
    let sid = slot.string("sessionId").unwrap();
    let disk = State::load(&f.instance.dir).unwrap();
    assert_eq!(
        disk.devices.chats("phone")[0].string("sessionId"),
        Some(sid)
    );
    assert!(
        disk.devices.chats("phone")[0]
            .get("sessionGeneration")
            .is_none()
    );
    let release = object! {"type":"worker_findings_chat_release", "id":"r", "leaseId":slot.string("leaseId").unwrap()};
    for request in [commit(&slot), release.clone()] {
        assert_eq!(
            f.registry.findings_chat(&mut f.state, 2, &request).err(),
            Some("not_found")
        );
    }
    f.registry.relays = Relays::default();
    f.tick();
    assert_eq!(
        f.registry
            .reserve_findings(&mut f.state, 2, run.clone(), None)
            .err(),
        Some("busy")
    );
    assert_eq!(f.report(release.clone()).string("type"), Some("ok"));
    assert_eq!(f.report(release).string("code"), Some("not_found"));
    let retry = reserve(&mut f, &run);
    assert_eq!(retry.string("sessionId"), Some(sid));
    assert_ne!(retry.string("leaseId"), slot.string("leaseId"));
    assert_eq!(f.report(commit(&slot)).string("code"), Some("not_found"));
    // No log was written. A claimed generation cannot link it.
    assert_eq!(f.report(commit(&retry)).string("code"), Some("conflict"));
    let pending = reserve(&mut f, &run);
    f.peers.clear();
    f.tick();
    let next = f
        .registry
        .reserve_findings(&mut f.state, 2, run, None)
        .unwrap();
    assert_eq!(next.string("sessionId"), Some(sid));
    assert_ne!(next.string("leaseId"), pending.string("leaseId"));
    assert_eq!(f.report(commit(&pending)).string("code"), Some("not_found"));
}

#[test]
fn grant_changes_revocation_and_repair_fence_old_leases() {
    let mut f = Fixture::new();
    let run = pair(&mut f);
    let slot = reserve(&mut f, &run);
    f.state.administer(&object! {"id":"a", "type":"client_access_update", "clientNodeId":"phone", "expectedRevision":1,
        "allowedTools":vec![], "rpcCapabilities":vec![Value::from("conversation.observe.v1")]}).unwrap();
    assert_eq!(f.report(commit(&slot)).string("code"), Some("revoked"));
    let mut changed = run.clone();
    changed.auth = f
        .state
        .devices
        .authority("phone", &f.state.workspaces[0])
        .unwrap();
    assert_eq!(f.state.reserve_chat(&changed, None).err(), Some("revoked"));
    f.state.administer(&object! {"id":"a", "type":"client_access_update", "clientNodeId":"phone", "expectedRevision":2, "access":"full"}).unwrap();
    changed.auth = f
        .state
        .devices
        .authority("phone", &f.state.workspaces[0])
        .unwrap();
    let pending = reserve(&mut f, &changed);
    assert_eq!(pending.string("sessionId"), slot.string("sessionId"));
    f.state
        .administer(&object! {"type":"client_revoke", "id":"r", "clientNodeId":"phone"})
        .unwrap();
    assert!(f.state.devices.chats("phone").is_empty());
    assert_eq!(f.state.reserve_chat(&changed, None).err(), Some("revoked"));
    f.state
        .administer(&object! {"type":"client_approve_repair", "id":"r", "clientNodeId":"phone"})
        .unwrap();
    let repaired = pair(&mut f);
    assert_eq!(f.report(commit(&pending)).string("code"), Some("revoked"));
    let mut wrong_pairing = repaired.clone();
    wrong_pairing.auth.paired_at -= 1;
    assert_eq!(
        f.state.reserve_chat(&wrong_pairing, None).err(),
        Some("revoked")
    );
    assert_ne!(
        reserve(&mut f, &repaired).string("sessionId"),
        slot.string("sessionId")
    );
}

#[test]
fn persistence_failure_never_publishes_a_new_reservation_or_link() {
    let mut f = Fixture::new();
    let run = pair(&mut f);
    let path = f.instance.dir.join("state.json");
    let block = || {
        fs::rename(&path, path.with_file_name(proof::uuid().unwrap())).unwrap();
        fs::create_dir(&path).unwrap();
    };
    block();
    assert_eq!(
        f.registry
            .reserve_findings(&mut f.state, 1, run.clone(), None)
            .err(),
        Some("failed")
    );
    assert!(f.state.devices.chats("phone").is_empty());
    fs::remove_dir(&path).unwrap();
    let slot = reserve(&mut f, &run);
    let sid = slot.string("sessionId").unwrap();
    block();
    assert_eq!(f.state.link_chat(&run, sid, "gen"), Err("failed"));
    assert!(
        f.state.devices.chats("phone")[0]
            .get("sessionGeneration")
            .is_none()
    );
    fs::remove_dir(&path).unwrap();
    f.state.link_chat(&run, sid, "gen").unwrap();
    assert_eq!(
        f.state
            .reserve_chat(&run, Some("stale"))
            .unwrap()
            .string("sessionId"),
        Some(sid)
    );
    let next = f.state.reserve_chat(&run, Some(sid)).unwrap();
    assert_ne!(next.string("sessionId"), Some(sid));
    assert_eq!(f.state.link_chat(&run, sid, "old"), Err("conflict"));
    assert!(f.state.reserve_chat(&run, Some(sid)).unwrap() == next);
}

#[test]
fn new_reservations_prune_stale_registrations_and_keep_the_newest_256() {
    let mut f = Fixture::new();
    let run = pair(&mut f);
    let template = f.state.reserve_chat(&run, None).unwrap();
    let mut records: Vec<_> = (0..256)
        .map(|n| {
            let mut record = template.clone();
            record.set("runId", format!("run-{n}"));
            record.set("sessionId", format!("chat-{n}"));
            record
        })
        .collect();
    let mut stale = template;
    stale.set("workspaceGeneration", run.auth.generation + 1);
    records.push(stale);
    f.state.devices.set_chats("phone", records).unwrap();
    let newest = f.state.reserve_chat(&run, None).unwrap();
    let disk = State::load(&f.instance.dir).unwrap();
    let chats = disk.devices.chats("phone");
    assert_eq!(chats.len(), 256);
    assert_eq!(chats[0].string("runId"), Some("run-1"));
    assert_eq!(chats[254].string("runId"), Some("run-255"));
    assert!(chats[255] == newest);
}
