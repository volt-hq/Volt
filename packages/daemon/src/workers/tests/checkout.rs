//! daemon-worker-worktrees.test.ts: only the serving worker, the repository
//! containing its cwd, and a creator it actually hosts.
use super::*;

pub(super) fn repository(path: &Path) {
    fs::create_dir_all(path).unwrap();
    for args in [
        &["init", "--template=", "--initial-branch=main"][..],
        &["commit", "--allow-empty", "-m", "base"][..],
    ] {
        let result = Command::new("git")
            .current_dir(path)
            .env_clear()
            .envs(env::vars_os().filter(|(k, _)| {
                matches!(
                    k.to_string_lossy().to_ascii_lowercase().as_str(),
                    "path" | "systemroot" | "tmp" | "temp"
                )
            }))
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", path.join("empty"))
            .args([
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
            ])
            .args(args)
            .output()
            .unwrap();
        assert!(result.status.success(), "{result:?}");
    }
}

fn create(cwd: &str, id: &str) -> Value {
    object! {"type":"worker_worktree_create","id":"c","worktreeName":id,"cwd":cwd,"baseRef":"main"}
}

#[test]
fn scopes_worker_checkouts_to_the_served_repository() {
    let mut f = Fixture::new();
    f.ready("s1");
    let ws = f.root.join("workspace");
    let nested = ws.join("vendor/project");
    repository(&ws);
    repository(&nested);
    let outer = ws.to_str().unwrap();
    let inner = nested.to_str().unwrap();
    let list = |cwd: &str| object! {"type":"worker_worktree_list","id":"l","cwd":cwd};
    let remove = |cwd: &str| object! {"type":"worker_worktree_remove","id":"r","cwd":cwd,"worktreeId":"inner"};
    let outside = list(f.root.to_str().unwrap());
    assert_eq!(
        f.report(outside).string("code"),
        Some("invalid_working_directory")
    );
    assert_eq!(
        f.report(create(outer, "outer")).string("type"),
        Some("worktree_result")
    );
    let created = f.report(create(inner, "inner"));
    let tree = created.get("worktree").unwrap();
    let path = tree.string("path").unwrap();
    assert_eq!(
        crate::checkout::common_dir(path),
        crate::checkout::common_dir(inner)
    );
    for cwd in [path, inner] {
        let listed = f.report(list(cwd));
        assert!(
            matches!(listed.get("worktrees"), Some(Value::Array(trees)) if trees.len() == 1 && trees[0].string("id")==Some("inner")),
            "{listed}"
        );
    }
    assert_eq!(
        f.report(remove(outer)).string("code"),
        Some("worktree_not_found")
    );
    let scratch = Path::new(path).join("mine");
    fs::write(&scratch, "pending").unwrap();
    assert_eq!(
        f.report(remove(inner)).string("code"),
        Some("worktree_dirty")
    );
    fs::rename(scratch, f.root.join("mine")).unwrap();
    assert_eq!(f.report(remove(inner)).string("type"), Some("ok"));
    assert_eq!(
        f.report(create(inner, "inner")).string("code"),
        Some("worktree_branch_conflict")
    );
    let mut reuse = create(inner, "inner");
    reuse.set("reuseBranch", true);
    let reused = f.report(reuse);
    assert_eq!(reused.string("type"), Some("worktree_result"));
    let replacement = reused.get("worktree").unwrap().string("path").unwrap();
    assert_ne!(path, replacement);
    let path = replacement;
    let subrepo = Path::new(path).join("nested");
    repository(&subrepo);
    assert_eq!(
        f.report(list(subrepo.to_str().unwrap())).string("code"),
        Some("nested_git_repository_unsupported")
    );
    let loaded = State::load(&f.instance.dir).unwrap();
    assert_eq!(
        loaded
            .checkout(path)
            .unwrap()
            .string("sourceRootRelativePath"),
        Some("vendor/project")
    );
}

// Persisted review checkout receipts must not turn an unreviewed branch
// into the source of trusted project configuration during a local open.
#[test]
fn review_checkout_never_becomes_the_project_for_a_new_worker() {
    let mut f = Fixture::new();
    let repo = f.root.join("workspace");
    let root = f.root.join("review");
    fs::create_dir(&root).unwrap();
    let cwd = directory(root.to_str().unwrap()).unwrap();
    let pr = object! {"provider":"github","url":"https://github.com/org/repo/pull/1","number":1,"title":"Review","repository":"org/repo","headRefName":"topic","headRefOid":"a".repeat(40)};
    let placement = object! {"workspaceName":"workspace","workspaceGeneration":1,"worktreeId":"review","cwd":cwd.as_str(),"sourceCwd":repo.to_str().unwrap(),"commonDirectory":repo.join(".git").to_str().unwrap(),"pullRequest":pr,"repositoryId":"github:org/repo","headRepositoryId":"github:org/repo","remote":"origin"};
    let receipt = object! {"sessionId":"review-1","requestFingerprint":"b".repeat(64),"placement":placement,"disposition":"created"};
    let tree = object! {"id":"review","workspaceName":"workspace","path":cwd.as_str(),"branch":"volt/review","createdAt":1,"sessionIds":vec![],"disposable":true,"prReviewLaunches":vec![receipt]};
    let path = f.instance.dir.join("state.json");
    let mut snapshot = wire::parse(&fs::read_to_string(&path).unwrap()).unwrap();
    snapshot.set("worktrees", vec![tree]);
    instance::publish(&path, &snapshot).unwrap();
    f.state = State::load(&f.instance.dir).unwrap();
    for kind in ["conversation_open", "project_trust_preflight"] {
        let spawn = object! {"cwd":cwd.as_str(),"env":object!{},"persist":true,"config":object!{"trust":true},"session":object!{}};
        let mut request = object! {"id":"review","type":kind,"clientKey":"a","spawn":spawn};
        if kind == "conversation_open" {
            request.set("target", object! {"kind":"new"});
        }
        let result = f
            .registry
            .open(&f.instance, &mut f.state, &f.peers, 1, &request);
        assert_eq!(
            result.err().as_ref().and_then(|v| v.string("code")),
            Some("worktree_unavailable")
        );
        assert_eq!(f.registry.status().len(), 1);
    }
}

#[test]
fn creator_and_pins_are_scoped_to_the_worker() {
    let mut f = Fixture::new();
    f.ready("s1");
    let ws = f.root.join("workspace");
    repository(&ws);
    let mut request = create(ws.to_str().unwrap(), "mine");
    request.set("sessionId", "other");
    assert_eq!(f.report(request.clone()).string("code"), Some("not_hosted"));
    request.set("sessionId", "s1");
    let result = f.report(request);
    let tree = result.get("worktree").unwrap();
    assert_eq!(tree.string("createdBySessionId"), Some("s1"));
    assert!(tree.get("sessionIds") == Some(&Value::Array(vec![])));
    let path = tree.string("path").unwrap();
    let loaded = State::load(&f.instance.dir).unwrap();
    assert_eq!(
        loaded
            .checkout(path)
            .unwrap()
            .get("createdBySessionRef")
            .unwrap()
            .string("sessionGeneration"),
        Some("gen")
    );
    let mut reference = f.registry.workers[0].sessions[0]
        .spec
        .get("session")
        .unwrap()
        .clone();
    reference.set("sessionId", "other");
    let pin =
        object! {"type":"worker_worktree_restore","id":"p","path":path,"sessionRef":reference};
    assert_eq!(f.report(pin).string("code"), Some("not_hosted"));
    assert_eq!(
        f.report(object! {"type":"worker_worktree_release","id":"r","pinId":"missing"})
            .string("code"),
        Some("not_found")
    );
    assert!(loaded.checkout(path).unwrap().get("inactiveAt").is_none());
    let released = instance::now();
    assert_eq!(
        f.report(object! {"type":"worker_released","id":"closed","sessionId":"s1"})
            .string("type"),
        Some("ok")
    );
    let loaded = State::load(&f.instance.dir).unwrap();
    assert!(
        matches!(loaded.checkout(path).unwrap().get("inactiveAt"), Some(Value::Number(t)) if *t >= released)
    );
}
