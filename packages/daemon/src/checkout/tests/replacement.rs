//! #2036: the id names the worktree, not a reusable checkout directory.
use super::*;
use crate::workers::Registry;

#[test]
#[ignore = "requires the matching Volt source checkout and Node runtime"]
fn listing_subtracts_only_proven_stale_ids_without_editing_the_record() {
    let f = Fixture::new();
    let (state, path) = f.live();
    let cwd = path.join("src");
    fs::create_dir(&cwd).unwrap();
    let (workers, default, custom) = super::recovery::source_runtime(&f, cwd.to_str().unwrap());
    let mut tree = state.tree_record("ws", "topic").unwrap().clone();
    let ids = vec![
        default.get("sessionId").unwrap().clone(),
        custom.get("sessionId").unwrap().clone(),
        Value::from("unknown"),
    ];
    tree.set("sessionIds", ids.clone());
    tree.set("defaultSessionIds", vec![ids[0].clone()]);
    tree.set("customSessionRefs", vec![custom]);
    let listed = |state: &State, expected: &[Value]| {
        let statuses = state.trees(None, &workers.command).unwrap();
        let status = &statuses[0];
        assert!(
            status.get("sessionIds") == Some(&Value::Array(expected.to_vec())),
            "{status}"
        );
        assert!(status.get("customSessionRefs").is_none());
        assert!(status.get("defaultSessionIds").is_none());
    };
    listed(&f.reload_with(tree.clone()), &ids);
    tree.set("createdAt", crate::instance::now() + 60_000);
    let state = f.reload_with(tree.clone());
    listed(&state, &ids[2..]);
    assert!(state.tree_record("ws", "topic") == Some(&tree));
    let reloaded = State::load(&f.root.join("daemon")).unwrap();
    assert!(reloaded.tree_record("ws", "topic") == Some(&tree));
    // Historical created reviews have a receipt but no disposable flag. A
    // reused adoption may have had a history before the daemon recorded it.
    let Value::Object(fields) = &mut tree else {
        unreachable!()
    };
    fields.remove("disposable");
    let mut launch = f.review_receipt(&path);
    tree.set("prReviewLaunches", vec![launch.clone()]);
    listed(&f.reload_with(tree.clone()), &ids[2..]);
    launch.set("disposition", "reused");
    tree.set("prReviewLaunches", vec![launch]);
    listed(&f.reload_with(tree), &ids);
}

#[test]
fn review_status_reports_clean_and_dirty_without_running_configured_filters() {
    let f = Fixture::new();
    let (state, path) = f.live();
    let mut tree = state.tree_record("ws", "topic").unwrap().clone();
    tree.set("prReviewLaunches", vec![f.review_receipt(&path)]);
    let state = f.reload_with(tree);
    let status = || state.trees(Some("ws"), &[]).unwrap().remove(0);
    assert!(status().get("dirty") == Some(&Value::Bool(false)));
    git(&f.repo, &["config", "filter.fixture.clean", "false"]);
    git(&f.repo, &["config", "filter.fixture.required", "true"]);
    fs::write(path.join(".gitattributes"), "tracked filter=fixture\n").unwrap();
    fs::write(path.join("tracked"), "untrusted change").unwrap();
    assert!(status().get("dirty") == Some(&Value::Bool(true)));
    assert_eq!(
        fs::read_to_string(path.join("tracked")).unwrap(),
        "untrusted change"
    );
}

#[test]
fn removal_restart_and_alias_reuse_never_rebind_the_old_checkout() {
    for force in [false, true] {
        let f = Fixture::new();
        let dir = f.root.join("daemon");
        private_dir(&dir).unwrap();
        let mut state = State::load(&dir).unwrap();
        let source = f.repo.to_str().unwrap();
        for name in ["ws", "alias"] {
            state.register(name, source, false).unwrap();
        }
        let workers = Registry::default();
        let mut request =
            object! {"type":"worktree_create","workspaceName":"ws","worktreeName":"release"};
        let original = state.provision(&request).unwrap();
        let old = original.string("path").unwrap();
        let cwd = Path::new(old).join("src");
        state
            .bind_id(&object! {"workspaceName":"ws","worktreeId":"release","sessionId":"old"})
            .unwrap();
        state.remove_checkout(&object! {"type":"worktree_remove","workspaceName":"ws","worktreeId":"release","force":force}, &workers).unwrap();
        assert!(!Path::new(old).exists());

        let mut state = State::load(&dir).unwrap();
        request.set("branch", "v2");
        let replacement = state.provision(&request).unwrap();
        let path = replacement.string("path").unwrap();
        assert_ne!(old, path);
        assert_eq!(state.provision(&request).err(), Some("worktree_exists"));
        request.set("workspaceName", "alias");
        request.set("branch", "volt/release");
        let origin = WorkerOrigin {
            source,
            reuse_branch: true,
            creator: None,
        };
        let alias = state
            .provision_for(&request, Some(origin), &workers)
            .unwrap();
        let reused = alias.string("path").unwrap();
        assert_ne!(old, reused);
        assert_ne!(path, reused);
        assert!(state.checkout(cwd.to_str().unwrap()).is_none());
        for (tree, branch) in [(&replacement, "v2"), (&alias, "volt/release")] {
            let name = tree.string("workspaceName").unwrap();
            let root = Path::new(tree.string("path").unwrap());
            assert_eq!(tree.string("id"), Some("release"));
            assert!(tree.get("sessionIds") == Some(&Value::Array(vec![])));
            assert_eq!(git(root, &["branch", "--show-current"]), branch);
            assert_eq!(
                git(root, &["rev-parse", "HEAD"]),
                git(&f.repo, &["rev-parse", "HEAD"])
            );
            let result = state
                .prune(&object! {"type":"worktree_prune","id":"p","workspaceName":name})
                .unwrap();
            assert!(
                matches!(result.get("results"), Some(Value::Array(results)) if results[0].get("orphanCheckouts") == Some(&Value::Array(vec![])))
            );
        }
        assert!(Path::new(path).is_dir() && Path::new(reused).is_dir());
    }
}
