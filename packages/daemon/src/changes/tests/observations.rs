use super::*;
use crate::store::Location;

// change-association.test.ts: a status change invalidates the cached match.
// A new observation after the poll deadline must be able to rediscover the PR.
#[test]
fn fresh_observation_rediscovers_a_polled_merge_without_restarting_status_polls() {
    let f = Fixture::new();
    let mut service = Service::load(&f.0, &[]).unwrap();
    let key = (1, "one".to_owned());
    service
        .observe(1, observation("one", "topic"), Value::Null)
        .unwrap();
    let active = service.active.get_mut(&key).unwrap();
    service.store.complete(active, &resolved(42, "open"), 1_000);
    let batch = service.store.watch().pop().unwrap();
    assert!(service.store.apply_statuses(
        &batch,
        &Value::Array(vec![
            object! {"state":"resolved","status":"merged","title":"Merged"}
        ]),
        1_001,
        ACTIVE_INTERVAL,
    ));
    assert!(service.store.watch().is_empty());
    assert!(!service.store.discovery_due(active, 121_000));

    service
        .observe(1, observation("one", "topic"), Value::Null)
        .unwrap();
    let active = service.active.get_mut(&key).unwrap();
    assert!(service.store.discovery_due(active, 121_000));
    service
        .store
        .complete(active, &resolved(42, "merged"), 121_000);
    let change = service.store.current(&active.fence).unwrap();
    assert_eq!(number(change, "checkedAt"), Some(121_000));
    assert_eq!(
        change.get("pullRequest").unwrap().string("status"),
        Some("merged")
    );
    assert!(service.store.watch().is_empty());
    service
        .observe(1, observation("one", "topic"), Value::Null)
        .unwrap();
    assert!(!service.store.discovery_due(&service.active[&key], 121_001));
}

#[test]
fn repeated_checkout_uses_the_earlier_deadline_after_a_status_or_title_change() {
    for (before, after, title) in [
        ("open", "draft", "Review"),
        ("draft", "open", "Review"),
        ("open", "open", "Renamed"),
    ] {
        let f = Fixture::new();
        let mut service = Service::load(&f.0, &[]).unwrap();
        let key = (1, "one".to_owned());
        service
            .observe(1, observation("one", "topic"), Value::Null)
            .unwrap();
        let active = service.active.get_mut(&key).unwrap();
        service.store.complete(active, &resolved(42, before), 1_000);
        let batch = service.store.watch().pop().unwrap();
        assert!(service.store.apply_statuses(
            &batch,
            &Value::Array(vec![
                object! {"state":"resolved","status":after,"title":title}
            ]),
            1_001,
            ACTIVE_INTERVAL,
        ));
        // The poll itself doesn't reschedule checkout discovery. A repeat does.
        assert!(!service.store.discovery_due(active, 121_000));
        service
            .observe(1, observation("one", "topic"), Value::Null)
            .unwrap();
        let repeated = &service.active[&key];
        assert!(!service.store.discovery_due(repeated, 91_000));
        assert!(
            service.store.discovery_due(repeated, 91_001),
            "{before} -> {after}: {title}"
        );
        assert!(service.store.discovery_due(repeated, 121_000));
        assert_eq!(
            service
                .store
                .linked("ws", 3, "one")
                .unwrap()
                .string("title"),
            Some(title)
        );
    }
}

#[test]
fn disabled_discovery_retries_a_stale_link_without_polling_or_replacing_it() {
    let f = Fixture::new();
    let mut service = Service::load(&f.0, &[]).unwrap();
    let key = (1, "one".to_owned());
    service
        .observe(1, observation("one", "topic"), Value::Null)
        .unwrap();
    let active = service.active.get_mut(&key).unwrap();
    service.store.complete(active, &resolved(42, "open"), 1_000);
    service
        .store
        .complete(active, &object! {"state":"unavailable"}, 301_000);
    service.tick(|_, _| true);
    let saved = Store::load(&f.0).unwrap();
    let link = &saved.changes[0];
    assert_eq!(number(link, "failureCount"), Some(2));
    let checked = number(link, "checkedAt").unwrap();
    assert_eq!(number(link, "nextRefreshAt"), Some(checked + 60_000));
    assert_eq!(
        number(&saved.linked("ws", 3, "one").unwrap(), "number"),
        Some(42)
    );
    assert_eq!(service.poll.started, 0);

    // Away from the historical branch, only the checkout backs off.
    service
        .observe(1, observation("one", "elsewhere"), Value::Null)
        .unwrap();
    service.tick(|_, _| true);
    assert!(!service.store.discovery_due(&service.active[&key], now()));
    assert_eq!(
        number(&service.store.changes[0], "checkedAt"),
        Some(checked)
    );
}

fn git(cwd: &Path, args: &[&str]) {
    let output = std::process::Command::new("git")
        .current_dir(cwd)
        .env_clear()
        .envs(env::vars_os().filter(|(key, _)| {
            matches!(
                key.to_string_lossy().to_ascii_lowercase().as_str(),
                "path" | "systemroot" | "tmp" | "temp"
            )
        }))
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", cwd.join("empty"))
        .env("GIT_ALLOW_PROTOCOL", "")
        .args([
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(output.status.success(), "{args:?}: {output:?}");
}

fn repository(f: &Fixture) -> (State, Location, Service) {
    let repo = f.0.join("project");
    fs::create_dir(&repo).unwrap();
    git(&repo, &["init", "--template=", "--initial-branch=main"]);
    git(&repo, &["commit", "--allow-empty", "-m", "base"]);
    let mut state = State::load(&f.0).unwrap();
    let ws = state.register("ws", repo.to_str().unwrap(), false).unwrap();
    let location = Location {
        cwd: ws.path,
        reference: object! {"sessionId":"one","storeId":"store","sessionGeneration":"gen","sessionDirectory":f.0.to_str().unwrap()},
    };
    (state, location, Service::load(&f.0, &[]).unwrap())
}

fn report(
    service: &mut Service,
    state: &State,
    location: &Location,
    branch: &str,
    worktree: Option<Value>,
) {
    let mut ctx = object! {"repository":"project","branch":branch,"headOid":OID};
    if let Some(tree) = worktree {
        ctx.set("worktree", tree);
    }
    let request = object! {"id":"o","type":"change_observe","workspaceName":"ws","sessionId":"one","gitContext":ctx};
    let result = service.handle(state, 1, &state.workspaces[0], Some(location), &request);
    assert_eq!(result.string("type"), Some("ok"), "{result}");
}

// Use a local child for the job lifetime and release its synthetic result
// explicitly. No provider process runs, even if the job is lost and retried.
fn pending(service: &mut Service, f: &Fixture) -> std::sync::mpsc::Sender<Option<Value>> {
    service.poll.due = i64::MAX;
    service.provider = Some(Provider {
        node: f.0.join("no-provider"),
        source: f.0.clone(),
        agent: f.0.clone(),
    });
    let key = (1, "one".to_owned());
    let fence = service.active[&key].fence.clone();
    let (send, result) = std::sync::mpsc::channel();
    let child = std::process::Command::new("git")
        .arg("--version")
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let job = Job {
        child,
        result,
        started: Instant::now(),
    };
    service.jobs.insert(key, (fence, job));
    send
}

#[test]
fn identical_worker_observation_shares_the_pending_discovery_and_accepts_its_result() {
    let f = Fixture::new();
    let (state, location, mut service) = repository(&f);
    report(&mut service, &state, &location, "topic", None);
    // Ensure the next binding write changes recency even on a coarse clock.
    service.store.bindings[0].set("updatedAt", 1);
    service
        .active
        .values_mut()
        .next()
        .unwrap()
        .fence
        .set("updatedAt", 1);
    let complete = pending(&mut service, &f);
    report(&mut service, &state, &location, "topic", None);
    assert!(
        complete.send(Some(resolved(42, "open"))).is_ok(),
        "repeat cancelled discovery"
    );
    service.tick(|_, _| true);
    let linked = service
        .store
        .linked("ws", 1, "one")
        .expect("pending result should still apply");
    assert_eq!(number(&linked, "number"), Some(42));
}

#[test]
fn session_context_keeps_a_historical_link_separate_from_the_current_checkout() {
    let f = Fixture::new();
    let (state, location, mut service) = repository(&f);
    let ws = &state.workspaces[0];
    report(&mut service, &state, &location, "topic", None);
    let active = service.active.get_mut(&(1, "one".to_owned())).unwrap();
    service.store.complete(active, &resolved(42, "open"), now());
    let current = service.session_checkout(1, "one").unwrap();
    assert!(current.get("pullRequest") == Some(&object! {"number":42,"status":"open"}));
    assert!(service.session_checkout(2, "one").is_none());
    report(&mut service, &state, &location, "other", None);
    let moved = service.session_checkout(1, "one").unwrap();
    assert_eq!(moved.string("branch"), Some("other"));
    assert!(moved.get("pullRequest") == Some(&Value::Null));
    service.tick(|_, _| false);
    assert!(service.session_checkout(1, "one").is_none());
    let history = service.session_changes(ws);
    let id = history.get("bindings").unwrap().string("one").unwrap();
    let change = history.get("changes").unwrap().get(id).unwrap();
    assert_eq!(change.string("branch"), Some("topic"));
    assert!(
        change.get("pullRequest")
            == Some(
                &object! {"provider":"github","number":42,"title":"Review","status":"open","stale":false}
            )
    );
    let mut replacement = ws.clone();
    replacement.generation += 1;
    assert!(
        service.session_changes(&replacement) == object! {"bindings":object!{},"changes":object!{}}
    );
}

#[test]
fn changing_only_the_unmanaged_worktree_retires_the_pending_discovery() {
    let f = Fixture::new();
    let (state, location, mut service) = repository(&f);
    report(&mut service, &state, &location, "topic", None);
    let complete = pending(&mut service, &f);
    report(
        &mut service,
        &state,
        &location,
        "topic",
        Some(object! {"name":"elsewhere"}),
    );
    assert!(complete.send(Some(resolved(42, "open"))).is_err());
}

#[test]
fn repository_display_uses_the_separate_common_git_directory_without_its_suffix() {
    let f = Fixture::new();
    let (state, location, mut service) = repository(&f);
    let common = f.0.join("shared.git");
    git(
        Path::new(&location.cwd),
        &[
            "init",
            "--template=",
            "--separate-git-dir",
            common.to_str().unwrap(),
        ],
    );
    report(&mut service, &state, &location, "topic", None);
    let saved = Store::load(&f.0).unwrap();
    assert_eq!(saved.repos[0].string("displayName"), Some("shared"));
}

#[test]
fn managed_move_uses_the_destination_for_git_but_the_stored_home_for_trust() {
    let f = Fixture::new();
    let (mut state, mut location, mut service) = repository(&f);
    for id in ["home", "destination"] {
        let path = f.0.join(id);
        git(
            Path::new(&location.cwd),
            &["worktree", "add", "-b", id, path.to_str().unwrap()],
        );
        state.provision(&object! {"type":"worktree_adopt","id":"a","workspaceName":"ws","worktreeName":id,"path":path.to_str().unwrap()}).unwrap();
    }
    report(&mut service, &state, &location, "main", None);
    service.inherit("ws", 1, "one", "peer");
    let destination = state.tree_path("ws", "destination").unwrap();
    let mut moved = |state: &State, location: &Location, root: &str| {
        report(
            &mut service,
            state,
            location,
            "destination",
            Some(object! {"name":"destination","id":"destination"}),
        );
        let input = &service.active[&(1, "one".to_owned())].input;
        assert_eq!(input.string("cwd"), Some(destination));
        assert_eq!(input.string("root"), Some(root));
        let saved = Store::load(&f.0).unwrap();
        assert_eq!(saved.repos.len(), 1);
        assert_eq!(saved.repos[0].string("displayName"), Some("project"));
    };
    let source = state.workspaces[0].path.as_str();
    moved(&state, &location, source);
    let home = state.tree_path("ws", "home").unwrap();
    location.cwd = home.to_owned();
    moved(&state, &location, home);

    // A stored home that has held a review loads its resources from the
    // source repository, never from potentially author-controlled content.
    let pr = object! {"provider":"github","url":"https://github.com/org/repo/pull/1","number":1,
    "title":"Review","repository":"org/repo","headRefName":"home","headRefOid":OID};
    let placement = object! {"workspaceName":"ws","workspaceGeneration":1,"worktreeId":"home",
    "cwd":home,"sourceCwd":source,"commonDirectory":checkout::common_dir(source).unwrap(),
    "pullRequest":pr,"repositoryId":"github:org/repo","headRepositoryId":"github:org/repo","remote":"origin"};
    let launch = object! {"sessionId":"review-1","requestFingerprint":"b".repeat(64),"placement":placement,"disposition":"reused"};
    let mut reviewed = state.checkout(home).unwrap().clone();
    reviewed.set("prReviewLaunches", vec![launch]);
    let path = f.0.join("state.json");
    let mut snapshot = wire::parse(&fs::read_to_string(&path).unwrap()).unwrap();
    snapshot.set(
        "worktrees",
        vec![reviewed, state.checkout(destination).unwrap().clone()],
    );
    publish(&path, &snapshot).unwrap();
    let saved = State::load(&f.0).unwrap();
    moved(&saved, &location, source);
}

#[test]
fn generated_review_branch_discovers_only_the_exact_completed_launch() {
    let f = Fixture::new();
    let (mut state, mut location, mut service) = repository(&f);
    let source = Path::new(&location.cwd);
    let branch = "volt/review-0123456789abcdef01234567";
    let path = f.0.join("review");
    git(
        source,
        &["worktree", "add", "-b", branch, path.to_str().unwrap()],
    );
    git(
        source,
        &[
            "update-ref",
            "refs/volt/reviews/review-0123456789abcdef01234567/head",
            "HEAD",
        ],
    );
    state.provision(&object! {"type":"worktree_adopt","id":"a","workspaceName":"ws","worktreeName":"review","path":path.to_str().unwrap()}).unwrap();
    let cwd = state.tree_path("ws", "review").unwrap();
    let pr = object! {"provider":"github","url":"https://github.com/org/repo/pull/42","number":42,
    "title":"Review","repository":"org/repo","headRefName":"topic","headRefOid":OID};
    let place = object! {"workspaceName":"ws","workspaceGeneration":1,"worktreeId":"review",
    "cwd":cwd,"sourceCwd":location.cwd.as_str(),"commonDirectory":checkout::common_dir(cwd).unwrap(),
    "pullRequest":pr,"repositoryId":"github:org/repo","headRepositoryId":"github:fork/repo","remote":"origin"};
    let launch = object! {"sessionId":"one","sessionGeneration":"gen","storeId":"store",
    "requestFingerprint":"b".repeat(64),"placement":place,"disposition":"reused"};
    let mut reviewed = state.checkout(cwd).unwrap().clone();
    reviewed.set("prReviewLaunches", vec![launch]);
    let path = f.0.join("state.json");
    let mut snapshot = wire::parse(&fs::read_to_string(&path).unwrap()).unwrap();
    snapshot.set("worktrees", vec![reviewed]);
    publish(&path, &snapshot).unwrap();
    let saved = State::load(&f.0).unwrap();
    location.cwd = cwd.to_owned();
    location.reference.set(
        "sessionDirectory",
        f.0.parent().unwrap().join("sessions").to_str().unwrap(),
    );
    let tree = object! {"name":"review","id":"review"};
    report(&mut service, &saved, &location, branch, Some(tree.clone()));
    let key = (1, "one".to_owned());
    let input = &service.active[&key].input;
    assert_eq!(input.string("branch"), Some("topic"));
    assert_eq!(
        input.string("root"),
        Some(state.workspaces[0].path.as_str())
    );
    assert!(
        input.get("review")
            == Some(
                &object! {"remote":"origin","repositoryId":"github:org/repo",
                "headRepositoryId":"github:fork/repo","number":42}
            )
    );
    assert_eq!(
        service.store.bindings[0].string("observedBranch"),
        Some(branch)
    );
    let complete = pending(&mut service, &f);
    location.reference.set("sessionGeneration", "replacement");
    report(&mut service, &saved, &location, branch, Some(tree));
    assert!(complete.send(Some(resolved(42, "open"))).is_err());
    assert!(!service.active.contains_key(&key));
}

#[test]
fn generated_review_ref_blocks_name_based_discovery_even_without_a_checkout_record() {
    let f = Fixture::new();
    let (state, location, mut service) = repository(&f);
    let branch = "volt/review-0123456789abcdef01234567";
    let key = (1, "one".to_owned());
    // Neither the prefix nor the generated shape alone proves Volt created it.
    for name in ["volt/review-auth", branch] {
        report(&mut service, &state, &location, name, None);
        assert!(service.store.discovery_due(&service.active[&key], now()));
    }
    let complete = pending(&mut service, &f);
    let repo = Path::new(&location.cwd);
    git(
        repo,
        &[
            "update-ref",
            "refs/volt/reviews/review-0123456789abcdef01234567/head",
            "HEAD",
        ],
    );
    git(repo, &["pack-refs", "--all"]);
    report(&mut service, &state, &location, branch, None);
    assert!(complete.send(Some(resolved(42, "open"))).is_err());
    assert_eq!(
        service.store.bindings[0].string("observedBranch"),
        Some(branch)
    );
    assert!(
        !service
            .active
            .get(&key)
            .is_some_and(|a| service.store.discovery_due(a, i64::MAX)),
        "generated branch must not reach discovery"
    );
}
