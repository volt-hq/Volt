use super::*;

fn closing() -> Fixture {
    let mut f = Fixture::new();
    f.ready("s1");
    f.open("s2");
    assert_eq!(f.message().string("type"), Some("worker_open"));
    let dir = f.instance.dir.parent().unwrap().join("sessions");
    let reference = object! {"sessionDirectory":dir.to_str().unwrap(),"sessionId":"s2","storeId":"db","sessionGeneration":"g"};
    let reply = f.report(
        object! {"type":"worker_ready","id":"ready","sessionId":"s2","sessionRef":reference},
    );
    assert_eq!(reply.string("type"), Some("ok"));
    assert_eq!(f.message().string("type"), Some("conversation_opened"));
    f.registry.relays = Relays::default();
    f.report(
        object! {"type":"worker_activity","id":"a","activeSessionIds":vec![Value::from("s1")]},
    );
    f.registry.workers[0].retain(&f.peers, &f.registry.relays, Duration::ZERO);
    let close = f.message();
    assert_eq!(close.string("sessionId"), Some("s2"));
    assert_eq!(close.get("force").unwrap().to_string(), "false");
    let reply = f.report(object!{"type":"worker_close_result","id":"reply","closeId":close.string("closeId").unwrap(),"outcome":"closed"});
    assert_eq!(reply.string("type"), Some("ok"));
    f
}

#[test]
fn placement_and_close_audit_distinguish_queued_routed_and_refused_opens() {
    let mut f = Fixture::new();
    for i in 2..=7 {
        f.open(&format!("s{i}"));
    }
    assert_eq!(f.registry.status().len(), 2);
    let reference = object! {"sessionDirectory":f.root.to_str().unwrap(),"sessionId":"s1","storeId":"db","sessionGeneration":"gen"};
    f.report(object! {"type":"worker_ready","id":"r","sessionId":"s1","sessionRef":reference});
    for _ in 0..5 {
        assert_eq!(f.message().string("type"), Some("worker_open"));
    }
    assert_eq!(f.message().string("type"), Some("conversation_opened"));
    f.registry.relays = Relays::default();
    f.registry.workers[0].retain(&f.peers, &f.registry.relays, Duration::ZERO);
    let close = f.message();
    f.open("s1");
    f.report(object!{"type":"worker_close_result","id":"r","outcome":"refused_active","closeId":close.string("closeId").unwrap()});
    f.tick();
    assert_eq!(f.message().string("type"), Some("conversation_opened"));
    let audit = fs::read_to_string(f.instance.dir.join("audit.jsonl")).unwrap();
    assert!(!audit.contains("WT_SESSION") && !audit.contains("opener"));
    let events = audit.lines().filter_map(wire::parse).collect::<Vec<_>>();
    let details = |kind: &str| {
        events
            .iter()
            .filter(|v| v.string("type") == Some(kind))
            .map(|v| v.get("details").unwrap())
            .collect::<Vec<_>>()
    };
    let launches = details("worker_spawned");
    assert_eq!(launches[0].string("reason"), Some("first_worker"));
    assert_eq!(launches[1].string("reason"), Some("capacity"));
    let occupancy = launches[1].get("workspaceOccupancy").unwrap();
    assert!(occupancy.get("workers") == Some(&Value::Number(2)));
    let opened = details("worker_open");
    assert_eq!(opened.len(), 5);
    assert!(
        opened
            .iter()
            .all(|v| v.string("reason") == Some("shared_startup"))
    );
    assert_eq!(details("worker_close").len(), 2);
    assert!(
        events
            .iter()
            .any(|v| v.string("error") == Some("refused_active"))
    );
}

#[test]
fn invalid_startup_ready_cannot_dispatch_other_reservations() {
    let mut f = Fixture::new();
    f.open("s2");
    let invalid = f.report(object! {"type":"worker_ready","sessionId":"s1","id":"invalid"});
    assert_eq!(invalid.string("code"), Some("invalid_sessions"));
    f.peers[&1].send(object! {"type":"barrier"});
    assert_eq!(f.message().string("type"), Some("barrier"));
}

#[test]
fn stop_results_are_single_use_and_bound_to_the_current_stop() {
    let mut f = Fixture::new();
    f.ready("s1");
    f.registry.shutdown(&f.peers);
    let stop = f.message();
    let answer = |id: &str| object! {"id":"answer","type":"worker_stop_result","outcome":"stopped","stopId":id};
    assert_eq!(
        f.report(answer("unknown")).string("code"),
        Some("not_found")
    );
    let id = stop.string("stopId").unwrap();
    assert_eq!(f.report(answer(id)).string("type"), Some("ok"));
    assert_eq!(f.report(answer(id)).string("code"), Some("not_found"));
}

#[test]
fn waiting_reopen_does_not_take_the_writer_before_exit_1490() {
    let mut f = closing();
    f.open("s2");
    f.registry.workers[0].sessions[1]
        .closing
        .as_mut()
        .unwrap()
        .1 -= OPEN_TIMEOUT;
    f.tick();
    let stop = f.message();
    assert_eq!(stop.string("reason"), Some("retention"));
    assert_eq!(f.registry.status().len(), 1);
    let old = &mut f.registry.workers[0];
    old.connection = None;
    old.force_stop();
    old.process.wait().unwrap();
    f.tick();
    assert_eq!(f.registry.status().len(), 1);
    let next = &mut f.registry.workers[0];
    assert_ne!(Some(next.id.as_str()), stop.string("stopId"));
    assert_eq!(
        next.sessions[0]
            .spec
            .get("session")
            .unwrap()
            .string("storeId"),
        Some("db")
    );
    next.connection = Some(1);
    f.report(object! {"type":"worker_ready","id":"ready","sessionId":"s2"});
    assert_eq!(f.message().string("type"), Some("conversation_opened"));
}

#[test]
fn retiring_workspace_escalates_once_without_resetting_deadline_1495() {
    let mut f = closing();
    f.registry.workers[0].sessions[1]
        .closing
        .as_mut()
        .unwrap()
        .1 -= OPEN_TIMEOUT;
    f.tick();
    let stop = f.message();
    assert_eq!(stop.string("reason"), Some("retention"));
    let worker = &mut f.registry.workers[0];
    *worker.stopping.as_mut().unwrap() -= Duration::from_secs(30);
    let deadline = worker.stopping;
    let workspace = worker.workspace.clone();
    for _ in 0..2 {
        f.registry.unregister(&f.peers, 1, "u", &workspace);
    }
    f.peers[&1].send(object! {"type":"barrier"});
    let escalated = f.message();
    assert_eq!(escalated.string("reason"), Some("authority"));
    assert_ne!(escalated.string("stopId"), stop.string("stopId"));
    assert_eq!(f.message().string("type"), Some("barrier"));
    assert_eq!(deadline, f.registry.workers[0].stopping);
}

#[test]
fn retiring_for_retention_escalates_only_the_group_losing_authority_1495() {
    let mut f = closing();
    f.registry.workers[0].sessions[1]
        .closing
        .as_mut()
        .unwrap()
        .1 -= OPEN_TIMEOUT;
    f.tick();
    let stop = f.message();
    assert_eq!(stop.string("type"), Some("worker_stop"));
    assert_eq!(stop.string("reason"), Some("retention"));
    let worker = &mut f.registry.workers[0];
    *worker.stopping.as_mut().unwrap() -= Duration::from_secs(30);
    let deadline = worker.stopping;
    let workspace = worker.workspace.clone();
    f.registry
        .close_conversation(&f.peers, workspace.generation + 1, "s2");
    for _ in 0..2 {
        f.registry
            .close_conversation(&f.peers, workspace.generation, "s1");
    }
    f.peers[&1].send(object! {"type":"barrier"});
    let forced = f.message();
    assert_eq!(forced.string("type"), Some("worker_close"));
    assert_eq!(forced.string("sessionId"), Some("s1"));
    assert_eq!(forced.string("reason"), Some("authority"));
    assert!(forced.get("force") == Some(&Value::Bool(true)));
    assert_eq!(f.message().string("type"), Some("barrier"));
    assert_eq!(deadline, f.registry.workers[0].stopping);
    *f.registry.workers[0].stopping.as_mut().unwrap() -= EXIT_TIMEOUT - Duration::from_secs(30);
    f.tick();
    let worker = &mut f.registry.workers[0];
    let start = Instant::now();
    while worker.process.try_wait().unwrap().is_none() {
        assert!(
            start.elapsed() < Duration::from_secs(5),
            "missed original kill deadline"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    f.tick();
    assert!(f.registry.empty());
}

fn paired_host(f: &mut Fixture) -> crate::Host {
    let mut host = f.take_host();
    let grant = object! {"schemaVersion":1,"revision":1,"capabilities":vec![]};
    let client = object! {"nodeId":"phone","label":"test","pairedAt":1,"lastSeenAt":1,"allowedWorkspaces":vec![],"rpcGrant":grant};
    host.state.devices =
        crate::devices::Devices::decode(&object! {"clients":vec![client],"revokedClients":vec![]})
            .unwrap();
    host
}

#[test]
fn access_replies_wait_for_their_own_groups_not_close_acks_or_reopens() {
    let mut f = Fixture::new();
    f.ready("s1");
    for sid in ["s2", "unrelated"] {
        f.open(sid);
        assert_eq!(f.message().string("type"), Some("worker_open"));
        f.ready(sid);
    }
    let mut host = paired_host(&mut f);
    let worker = &mut host.workers.workers[0];
    for group in &mut worker.sessions[..2] {
        group.phone_clients.insert("phone".into());
    }
    worker.sessions[0].claims.push(Claim {
        id: "child".into(),
        active: true,
        reference: None,
    });
    let report = |host: &mut crate::Host, request: Value| {
        let result =
            host.workers
                .report(&mut host.state, &mut host.changes, &host.peers, 1, &request);
        assert_eq!(result.string("type"), Some("ok"), "{result}");
        host.finish_access_changes();
    };
    let release = |sid: &str| object! {"type":"worker_released","id":"released","sessionId":sid};
    host.request(1, object! {"type":"client_access_update","id":"update","clientNodeId":"phone","access":"review","expectedRevision":1});
    host.finish_access_changes();
    for sid in ["s1", "s2"] {
        let close = f.message();
        assert_eq!(close.string("sessionId"), Some(sid));
        assert_eq!(close.string("reason"), Some("authority"));
        report(
            &mut host,
            object! {"type":"worker_close_result","id":"ack","closeId":close.string("closeId").unwrap(),"outcome":"closed"},
        );
    }
    report(&mut host, release("child"));
    report(&mut host, release("s1"));
    // Same control socket, while the writer of s2 still hasn't released.
    host.request(1, object! {"type":"clients_list","id":"list"});
    let status = f.message();
    assert_eq!(status.string("id"), Some("list"));
    let Some(Value::Array(clients)) = status.get("clients") else {
        panic!("missing clients")
    };
    assert!(clients[0].get("rpcGrant").unwrap().get("revision") == Some(&Value::Number(2)));

    // Reuse both the worker and session ID. Only the second request owns this open.
    host.workers
        .open(
            &f.instance,
            &mut host.state,
            &host.peers,
            1,
            &f.open_request("s1"),
        )
        .unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(f.message().string("type"), Some("worker_open"));
    let worker = &mut host.workers.workers[0];
    let group = worker.sessions.last_mut().unwrap();
    assert_eq!(group.id, "s1");
    group.phone_clients.insert("phone".into());
    host.request(
        1,
        object! {"type":"client_revoke","id":"revoke","clientNodeId":"phone"},
    );
    host.finish_access_changes();
    assert_eq!(f.message().string("code"), Some("not_hosted")); // cancelled opening waiter
    assert_eq!(f.message().string("sessionId"), Some("s1"));
    report(&mut host, release("s2"));
    host.request(1, object! {"type":"clients_list","id":"barrier"});
    assert_eq!(f.message().string("type"), Some("client_access_updated"));
    assert_eq!(f.message().string("id"), Some("barrier"));
    report(
        &mut host,
        object! {"type":"worker_open_failed","id":"cancelled","sessionId":"s1","requiresProcess":true},
    );
    host.peers[&1].send(object! {"type":"barrier"});
    assert_eq!(f.message().string("id"), Some("revoke"));
    f.registry = host.workers;
    f.peers = host.peers;
    f.tick();
    assert_eq!(f.registry.status().len(), 1);
    assert!(f.registry.hosts(1, "unrelated"));
    assert!(!f.registry.hosts(1, "s1"));
}

#[test]
fn revoke_waits_for_process_exit_not_its_announcement() {
    let mut f = Fixture::new();
    f.ready("s1");
    f.registry.workers[0].sessions[0]
        .phone_clients
        .insert("phone".into());
    let mut host = paired_host(&mut f);
    host.request(
        1,
        object! {"type":"client_revoke","id":"r","clientNodeId":"phone"},
    );
    assert_eq!(f.message().string("type"), Some("worker_close"));
    let exit = object! {"id":"exit","type":"worker_exit","reason":"stopped"};
    let result = host
        .workers
        .report(&mut host.state, &mut host.changes, &host.peers, 1, &exit);
    assert_eq!(result.string("type"), Some("worker_exit_result"));
    host.finish_access_changes();
    host.peers[&1].send(object! {"type":"barrier"});
    assert_eq!(f.message().string("type"), Some("barrier"));
    let path = host.instance.dir.join("audit.jsonl");
    let audit = || fs::read_to_string(&path).unwrap();
    assert!(!audit().contains("active_connection_revoked"));
    let worker = &mut host.workers.workers[0];
    worker.connection = None; // keep the fixture's control socket
    worker.force_stop();
    worker.process.wait().unwrap();
    host.workers.tick(
        &f.instance,
        &mut host.state,
        &mut host.peers,
        Duration::ZERO,
    );
    host.finish_access_changes();
    host.peers[&1].send(object! {"type":"barrier"});
    assert_eq!(f.message().string("id"), Some("r"));
    let revoked = audit()
        .lines()
        .filter_map(wire::parse)
        .find(|row| row.string("type") == Some("active_connection_revoked"))
        .unwrap();
    assert!(revoked.get("details").unwrap().get("stoppedRuntimeCount") == Some(&Value::Number(1)));
}

#[test]
fn checkout_drain_distinguishes_failed_open_from_unreleased_writer() {
    for (ready, release) in [(false, false), (true, true), (true, false)] {
        let mut f = Fixture::new();
        f.ready("s1");
        f.open("s2");
        assert_eq!(f.message().string("type"), Some("worker_open"));
        f.registry.close_conversation(&f.peers, 1, "s2");
        assert_eq!(f.message().string("code"), Some("not_hosted"));
        let close = f.message();
        let kind = if ready {
            "worker_ready"
        } else {
            "worker_open_failed"
        };
        let reply = f.report(object! {"type":kind,"id":"late","sessionId":"s2"});
        assert_eq!(reply.string("type"), Some("ok"));
        let ack=f.report(object!{"type":"worker_close_result","id":"ack","closeId":close.string("closeId").unwrap(),"outcome":"closed"});
        f.peers[&1].send(object! {"type":"barrier"});
        assert_eq!(f.message().string("type"), Some("barrier"));
        if ready {
            assert_eq!(ack.string("type"), Some("ok"));
            assert_eq!(f.registry.workers[0].sessions.len(), 2);
            let failed =
                f.report(object! {"type":"worker_open_failed","id":"duplicate","sessionId":"s2"});
            assert_eq!(failed.string("type"), Some("error"));
            f.registry.workers[0].sessions[1]
                .closing
                .as_mut()
                .unwrap()
                .1 -= OPEN_TIMEOUT;
            if release {
                let released =
                    f.report(object! {"type":"worker_released","id":"released","sessionId":"s2"});
                assert_eq!(released.string("type"), Some("ok"));
            }
        }
        f.tick();
        if ready && !release {
            assert_eq!(f.message().string("type"), Some("worker_stop"));
        } else {
            assert!(f.registry.hosts(1, "s1"));
            assert_eq!(f.registry.workers[0].sessions.len(), 1);
        }
    }
}

#[test]
fn forced_group_close_replaces_retention_once_1495() {
    let mut f = closing();
    let generation = f.registry.workers[0].workspace.generation;
    f.registry.workers[0].sessions[1]
        .closing
        .as_mut()
        .unwrap()
        .1 -= Duration::from_secs(50);
    for _ in 0..2 {
        f.registry.close_conversation(&f.peers, generation, "s2");
    }
    f.peers[&1].send(object! {"type":"barrier"});
    let forced = f.message();
    assert_eq!(forced.string("reason"), Some("authority"));
    assert_eq!(f.message().string("type"), Some("barrier"));
    let reply = f.report(object!{"type":"worker_close_result","id":"reply","closeId":forced.string("closeId").unwrap(),"outcome":"refused_active"});
    assert_eq!(reply.string("type"), Some("ok"));
    assert!(!f.registry.hosts(1, "s2"));
    f.registry.workers[0].sessions[1]
        .closing
        .as_mut()
        .unwrap()
        .1 -= Duration::from_secs(45);
    f.tick();
    assert_eq!(f.registry.status()[0].string("state"), Some("live"));
}

#[test]
fn isolated_admission_retries_prepared_open_and_followers_once() {
    let mut f = Fixture::new();
    f.open("s1");
    let failure = object! {"type":"worker_open_failed","id":"fail","sessionId":"s1","requiresProcess":true,"message":"needs process"};
    assert_eq!(f.report(failure.clone()).string("type"), Some("ok"));
    f.tick();
    let worker = f
        .registry
        .workers
        .iter()
        .find(|w| w.stopping.is_none())
        .expect("process fallback");
    assert_eq!(
        worker.env.get("WT_SESSION").map(String::as_str),
        Some("opener")
    );
    let session = &worker.sessions[0];
    assert!(session.spec.get("terminalEnv").is_none());
    assert_eq!(session.id, "s1");
    assert_eq!(session.waiters.len(), 1);
    for worker in &mut f.registry.workers {
        worker.connection = worker.stopping.is_none().then_some(1);
    }
    f.report(failure);
    f.tick();
    assert!(!f.registry.workers.iter().any(Worker::live));
    for _ in 0..2 {
        let mut msg = f.message();
        if msg.string("type") == Some("worker_stop") {
            msg = f.message();
        }
        assert_eq!(msg.string("code"), Some("open_failed"));
    }
}

#[test]
fn exclusive_and_trust_preflight_workers_keep_their_own_terminal() {
    let f = Fixture::new();
    let agent = f.instance.dir.parent().unwrap();
    for (kind, persist) in [
        ("conversation_open", false),
        ("project_trust_preflight", true),
    ] {
        let request = object! {"type":kind,"id":"t","clientKey":"a","spawn":object!{"cwd":f.root.to_str().unwrap(),"persist":persist,"config":object!{"noExtensions":true},"session":object!{},"env":object!{"WT_SESSION":"mine"}}};
        let spawn = Spawn::parse(&request, agent).unwrap();
        assert!(spawn.terminal.is_none());
        assert_eq!(
            spawn.env.get("WT_SESSION").map(String::as_str),
            Some("mine")
        );
    }
}

#[test]
fn placement_keeps_process_extensions_out_of_isolated_workers() {
    let mut f = Fixture::new();
    let first = &f.registry.workers[0];
    assert!(!first.env.contains_key("WT_SESSION"));
    assert_eq!(
        first.sessions[0]
            .spec
            .get("terminalEnv")
            .unwrap()
            .string("WT_SESSION"),
        Some("opener")
    );
    let ext = f.instance.dir.parent().unwrap().join("extensions");
    fs::create_dir(&ext).unwrap();
    fs::write(ext.join("legacy.js"), "").unwrap();
    f.open("s2");
    assert_eq!(f.registry.status().len(), 2);
    let second = &f.registry.workers[1];
    assert_eq!(
        second.env.get("WT_SESSION").map(String::as_str),
        Some("opener")
    );
    assert!(second.sessions[0].spec.get("terminalEnv").is_none());
}

#[test]
fn extension_handoff_waits_for_idle_and_release_before_reopening() {
    let mut f = Fixture::new();
    f.ready("s1");
    let report = |active| object! {"type":"worker_activity","id":"a","activeSessionIds":if active {vec![Value::from("s1")]}else{vec![]},"processRequired":vec![Value::from("s1")]};
    f.report(report(true));
    f.tick();
    assert!(f.registry.hosts(1, "s1"));
    f.report(report(false));
    f.tick();
    assert!(!f.registry.hosts(1, "s1"));
    assert_eq!(f.message().string("type"), Some("worker_close"));
    f.open("s1");
    assert_eq!(f.registry.status().len(), 1);
    f.report(object! {"type":"worker_released","id":"r","sessionId":"s1"});
    f.tick();
    let worker = f
        .registry
        .workers
        .iter()
        .find(|w| w.stopping.is_none())
        .unwrap();
    assert_eq!(
        worker.env.get("WT_SESSION").map(String::as_str),
        Some("opener")
    );
    let spec = &worker.sessions[0].spec;
    assert!(spec.get("terminalEnv").is_none());
    assert!(spec.get("sessionStart").is_none());
    assert_eq!(spec.get("session").unwrap().string("storeId"), Some("db"));
    assert_eq!(spec.string("clientKey"), Some("test"));
    for worker in &mut f.registry.workers {
        worker.connection = worker.stopping.is_none().then_some(1);
    }
    f.report(object! {"type":"worker_ready","id":"ready","sessionId":"s1"});
    assert_eq!(f.message().string("type"), Some("worker_stop"));
    assert_eq!(f.message().string("type"), Some("conversation_opened"));
}

#[test]
fn announced_exit_outweighs_status_and_bare_success_is_a_crash() {
    for announce in [false, true] {
        let mut f = Fixture::new();
        f.ready("s1");
        if announce {
            let result = f.report(
                object! {"type":"worker_exit","id":"exit","reason":"failed","error":"boom"},
            );
            assert_eq!(result.string("type"), Some("worker_exit_result"));
        }
        let w = &mut f.registry.workers[0];
        w.force_stop();
        w.process.wait().unwrap();
        // Substitute a real clean exit for this fixture's parked worker.
        w.process = Command::new(env::current_exe().unwrap())
            .args(["--exact", "workers::tests::idle_fixture"])
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        assert!(w.process.wait().unwrap().success());
        f.tick();
        let audit = fs::read_to_string(f.instance.dir.join("audit.jsonl")).unwrap();
        let event = audit
            .lines()
            .filter_map(wire::parse)
            .find(|v| v.string("type") == Some("worker_exited"))
            .unwrap();
        assert!(event.get("success") == Some(&Value::Bool(false)));
        let details = event.get("details").unwrap();
        assert_eq!(
            details.string("reason"),
            Some(if announce { "failed" } else { "crashed" })
        );
        assert_eq!(
            event.string("error"),
            Some(if announce { "boom" } else { "exit code 0" })
        );
        assert_eq!(details.get("sessionIds").unwrap().to_string(), r#"["s1"]"#);
    }
}
