use super::*;

const NEXT_HEAD: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

// change-association.test.ts: an advancing head refreshes immediately, then
// refreshes again at the five-minute deadline without a new observation.
#[test]
fn rediscovery_rearms_on_a_fresh_head_and_on_expiry() {
    for status in ["open", "draft"] {
        let f = Fixture::new();
        let mut service = Service::load(&f.0, &[]).unwrap();
        let first = service.store.observe(observation("one", "topic")).unwrap();
        assert!(service.store.apply(&first, &resolved(42, status)));
        let mut advanced = observation("one", "topic");
        advanced.head = NEXT_HEAD;
        service.observe(1, advanced, Value::Null).unwrap();
        let active = service.active.get_mut(&(1, "one".to_owned())).unwrap();
        let at = now() + 1_000;
        assert!(service.store.discovery_due(active, at));
        let mut pr = resolved(42, status).get("pullRequest").unwrap().clone();
        pr.set("matchedHeadOid", NEXT_HEAD);
        let result = object! {"state":"resolved","pullRequest":pr};
        service.store.complete(active, &result, at);
        let c = service.store.current(&active.fence).unwrap();
        assert_eq!(
            c.get("pullRequest").unwrap().string("matchedHeadOid"),
            Some(NEXT_HEAD)
        );
        assert_eq!(number(c, "checkedAt"), Some(at));
        let expiry = at + 300_000;
        assert_eq!(number(c, "nextRefreshAt"), Some(expiry));
        // Status freshness and checkout discovery have independent lifetimes.
        let batch = service.store.watch().pop().unwrap();
        assert!(service.store.apply_statuses(
            &batch,
            &Value::Array(vec![
                object! {"state":"resolved","title":"Updated","status":status}
            ]),
            at + 240_000,
            IDLE_INTERVAL
        ));
        assert!(!service.store.discovery_due(active, expiry - 1));
        assert!(service.store.discovery_due(active, expiry));
        service.store.complete(active, &result, expiry);
        assert_eq!(
            number(service.store.current(&active.fence).unwrap(), "checkedAt"),
            Some(expiry)
        );
    }
}

#[test]
fn off_branch_checkout_discovers_without_replacing_the_link() {
    let f = Fixture::new();
    let mut service = Service::load(&f.0, &[]).unwrap();
    let first = service.store.observe(observation("one", "topic")).unwrap();
    assert!(service.store.apply(&first, &resolved(42, "open")));
    service
        .observe(1, observation("one", "fix/guard"), Value::Null)
        .unwrap();
    let key = (1, "one".to_owned());
    let original = service.store.changes[0].clone();
    let moved = service.active.get_mut(&key).unwrap();
    assert!(service.store.discovery_due(moved, 1000));
    service
        .store
        .complete(moved, &object! {"state":"none"}, 1000);
    assert!(!service.store.discovery_due(moved, 60_999));
    assert!(service.store.discovery_due(moved, 61_000));
    service
        .store
        .complete(moved, &resolved(1403, "draft"), 61_000);
    service
        .observe(1, observation("one", "fix/guard"), Value::Null)
        .unwrap();
    let repeated = service.active.get_mut(&key).unwrap();
    let pr = repeated
        .discovery
        .as_ref()
        .unwrap()
        .pull_request
        .as_ref()
        .unwrap();
    assert_eq!(number(pr, "number"), Some(1403));
    assert_eq!(pr.string("status"), Some("draft"));
    assert!(service.store.linked("ws", 3, "one").is_none());
    assert!(!service.store.discovery_due(repeated, 360_999));
    assert!(service.store.discovery_due(repeated, 361_000));
    service
        .store
        .complete(repeated, &object! {"state":"ambiguous"}, 361_000);
    assert!(repeated.discovery.as_ref().unwrap().pull_request.is_none());
    let loaded = Store::load(&f.0).unwrap();
    for key in ["pullRequest", "checkedAt", "nextRefreshAt", "failureCount"] {
        assert!(loaded.changes[0].get(key) == original.get(key), "{key}");
    }
    service.tick(|_, _| false);
    assert!(service.active.is_empty());
}

#[test]
fn an_inflight_status_poll_cannot_cancel_discovery_of_an_advanced_head() {
    let f = Fixture::new();
    let mut service = Service::load(&f.0, &[]).unwrap();
    let first = service.store.observe(observation("one", "topic")).unwrap();
    assert!(service.store.apply(&first, &resolved(42, "open")));
    let batch = service.store.watch().pop().unwrap();
    let mut advanced = observation("one", "topic");
    advanced.head = NEXT_HEAD;
    service.observe(1, advanced, Value::Null).unwrap();
    let active = &service.active[&(1, "one".to_owned())];
    let at = now();
    assert!(service.store.discovery_due(active, at));
    assert!(service.store.apply_statuses(
        &batch,
        &Value::Array(vec![
            object! {"state":"resolved","title":"Updated","status":"open"}
        ]),
        at,
        ACTIVE_INTERVAL
    ));
    assert!(service.store.discovery_due(active, at));
}

#[test]
fn off_branch_failures_back_off_across_repeats_and_reset_on_an_answer() {
    let f = Fixture::new();
    let mut service = Service::load(&f.0, &[]).unwrap();
    let first = service.store.observe(observation("one", "topic")).unwrap();
    assert!(service.store.apply(&first, &resolved(42, "open")));
    let mut at = 1_000;
    for (state, delay) in [
        ("unavailable", 30_000),
        ("unavailable", 60_000),
        ("unavailable", 120_000),
        ("none", 60_000),
        ("unavailable", 30_000),
    ] {
        service
            .observe(1, observation("one", "fix/guard"), Value::Null)
            .unwrap();
        let active = service.active.get_mut(&(1, "one".to_owned())).unwrap();
        assert!(service.store.discovery_due(active, at));
        service.store.complete(active, &object! {"state":state}, at);
        at += delay;
        assert!(!service.store.discovery_due(active, at - 1));
        assert!(service.store.discovery_due(active, at));
    }
    assert_eq!(number(&service.store.changes[0], "failureCount"), Some(0));
}

fn source_command(f: &Fixture) -> [OsString; 2] {
    let registry =
        f.0.join("packages/coding-agent/src/core/code-host/registry.ts");
    fs::create_dir_all(registry.parent().unwrap()).unwrap();
    fs::write(registry, "").unwrap();
    [
        f.0.join("node").into_os_string(),
        f.0.join("scripts/run-coding-agent-source.mjs")
            .into_os_string(),
    ]
}

#[test]
fn disabling_discovery_records_unavailability_and_preserves_backoff_on_repeat() {
    let f = Fixture::new();
    let command = source_command(&f);
    let dir = f.0.join("daemon");
    instance::private_dir(&dir).unwrap();
    fs::write(
        f.0.join("settings.json"),
        r#"{"remote":{"pullRequestDiscovery":false}}"#,
    )
    .unwrap();
    let mut service = Service::load(&dir, &command).unwrap();
    assert!(service.provider.is_none());
    service
        .observe(1, observation("one", "topic"), Value::Null)
        .unwrap();
    service.tick(|_, _| true);
    let saved = Store::load(&dir).unwrap();
    let change = &saved.changes[0];
    assert_eq!(change.string("resolutionState"), Some("unavailable"));
    assert_eq!(number(change, "failureCount"), Some(1));
    assert!(change.get("lastRefreshSucceeded") == Some(&Value::Bool(false)));
    let checked = number(change, "checkedAt").unwrap();
    assert!(checked > 0);
    assert_eq!(number(change, "nextRefreshAt"), Some(checked + 30_000));
    service
        .observe(1, observation("one", "topic"), Value::Null)
        .unwrap();
    service.tick(|_, _| true);
    let active = &service.active[&(1, "one".to_owned())];
    assert!(!service.store.discovery_due(active, checked + 29_999));
    assert!(service.store.discovery_due(active, checked + 30_000));
    assert_eq!(number(&service.store.changes[0], "failureCount"), Some(1));
    assert!(service.jobs.is_empty() && service.status_job.is_none());
}

#[test]
fn discovery_uses_the_default_profiles_remote_override() {
    let f = Fixture::new();
    let command = source_command(&f);
    assert!(Provider::configured(&command, &f.0).is_some());
    for (base, overlay, enabled) in [
        (true, object! {"pullRequestDiscovery":false}, false),
        (false, object! {"pullRequestDiscovery":true}, true),
        (false, object! {"lanDiscovery":true}, false),
        (false, object! {"pullRequestDiscovery":Value::Null}, true),
        (true, object! {"pullRequestDiscovery":"yes"}, false),
    ] {
        let settings = object! {"defaultProfile":" away ", "remote":object! {"pullRequestDiscovery":base}, "profiles":object! {"away":object! {"remote":overlay}}};
        fs::write(f.0.join("settings.json"), settings.to_string()).unwrap();
        assert_eq!(
            Provider::configured(&command, &f.0).is_some(),
            enabled,
            "{settings}"
        );
    }
}

#[test]
fn backs_up_malformed_and_oversized_state_before_starting_empty() {
    for bytes in [b"{malformed".to_vec(), vec![b' '; LIMIT + 1], vec![0xff]] {
        let f = Fixture::new();
        fs::write(f.0.join("changes.json"), &bytes).unwrap();
        let recovered = Store::load(&f.0).unwrap();
        assert!(
            recovered.repos.is_empty()
                && recovered.changes.is_empty()
                && recovered.bindings.is_empty()
        );
        let backup = fs::read_dir(&f.0)
            .unwrap()
            .flatten()
            .find(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with("changes.json.corrupt-")
            })
            .unwrap();
        assert_eq!(fs::read(backup.path()).unwrap(), bytes);
        assert_eq!(Store::load(&f.0).unwrap().salt, recovered.salt);
    }
}

#[test]
fn malformed_record_or_dangling_binding_does_not_survive_reload() {
    for (key, value) in [
        ("observedRepositoryId", "unknown"),
        ("observedHeadOid", "not-an-oid"),
    ] {
        let f = Fixture::new();
        let mut store = Store::load(&f.0).unwrap();
        let mut b = store.observe(observation("one", "topic")).unwrap();
        b.set(key, value);
        let mut data = wire::parse(&fs::read_to_string(&store.path).unwrap()).unwrap();
        data.set("bindings", vec![b]);
        publish(&store.path, &data).unwrap();
        assert!(Store::load(&f.0).unwrap().bindings.is_empty(), "{key}");
    }
}

#[test]
fn full_record_tables_keep_the_new_association_even_when_its_clock_is_older() {
    let f = Fixture::new();
    let mut store = Store::load(&f.0).unwrap();
    let mut b = store.observe(observation("one", "topic")).unwrap();
    let mut repo = store.repos[0].clone();
    let mut change = store.changes[0].clone();
    // Use short opaque ids to isolate the count limits from the byte limit.
    // All old entries have newer timestamps.
    for v in [&mut b, &mut repo, &mut change] {
        v.set("updatedAt", now() + 60_000);
    }
    b.set("repositoryId", "r0");
    b.set("observedRepositoryId", "r0");
    b.set("changeId", "c0");
    change.set("repositoryId", "r0");
    for (repos, changes, bindings) in [(512, 2048, 1), (1, 1, 4096), (512, 2048, 4096)] {
        store.repos = (0..repos)
            .map(|i| {
                repo.set("id", format!("r{i}"));
                repo.clone()
            })
            .collect();
        store.changes = (0..changes)
            .map(|i| {
                change.set("id", format!("c{i}"));
                change.clone()
            })
            .collect();
        store.bindings = (0..bindings)
            .map(|i| {
                b.set("sessionId", format!("s{i}"));
                b.clone()
            })
            .collect();
        let mut fresh = observation("fresh", "fresh");
        fresh.common = "/new/.git";
        let binding = store
            .observe(fresh)
            .expect("full tables should evict older records");
        let loaded = Store::load(&f.0).unwrap();
        assert!(loaded.bindings.contains(&binding));
        assert!(loaded.current(&binding).is_some());
        // The combined maximum also exceeds the JSON reader's value budget.
        if bindings == 1 {
            assert_eq!(loaded.repos.len(), 512);
            assert_eq!(loaded.changes.len(), 2048);
        }
        if changes == 1 {
            assert_eq!(loaded.bindings.len(), 4096);
        }
    }
}

#[test]
fn byte_trimming_keeps_the_latest_change_and_both_repositories_through_inheritance() {
    let f = Fixture::new();
    let mut service = Service::load(&f.0, &[]).unwrap();
    let s = &mut service.store;
    let mut binding = s.observe(observation("oldest", "topic")).unwrap();
    let mut change = s.changes[0].clone();
    let mut used = fs::metadata(&s.path).unwrap().len() as usize;
    for i in 1..1000 {
        let branch = format!("{}-{i}", "\u{1}界".repeat(510));
        change.set("branch", branch.as_str());
        change.set("id", format!("c{i}"));
        binding.set("observedBranch", branch);
        binding.set("sessionId", format!("s{i}"));
        binding.set("changeId", format!("c{i}"));
        used += change.to_string().len() + binding.to_string().len() + 2;
        if used > LIMIT {
            break;
        }
        s.changes.push(change.clone());
        s.bindings.push(binding.clone());
    }
    let branch = "\u{1}".repeat(1024);
    let newest = s
        .observe(observation("latest", &branch))
        .expect("evict by escaped JSON bytes");
    assert!(
        s.bindings
            .iter()
            .all(|b| b.string("sessionId") != Some("oldest"))
    );
    assert!(s.apply(&newest, &resolved(42, "open")));
    let mut moved = observation("latest", &branch);
    moved.common = "/elsewhere/.git";
    let cross = s.observe(moved).unwrap();
    assert_ne!(
        cross.string("repositoryId"),
        cross.string("observedRepositoryId")
    );
    service.inherit("ws", 3, "latest", "fork");
    let loaded = Store::load(&f.0).unwrap();
    assert!(fs::metadata(&loaded.path).unwrap().len() <= LIMIT as u64);
    let fork = loaded
        .bindings
        .iter()
        .find(|b| b.string("sessionId") == Some("fork"))
        .unwrap();
    assert_eq!(fork.string("changeId"), newest.string("changeId"));
    assert!(
        loaded
            .changes
            .iter()
            .any(|c| c.string("id") == fork.string("changeId"))
    );
    for key in ["repositoryId", "observedRepositoryId"] {
        assert_eq!(fork.string(key), cross.string(key));
        assert!(
            loaded
                .repos
                .iter()
                .any(|r| r.string("id") == fork.string(key))
        );
    }
}
