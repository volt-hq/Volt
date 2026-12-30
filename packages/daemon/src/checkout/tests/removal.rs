//! Local worktree_remove: each test owns its entire profile and repository.
use super::*;
use crate::{instance, wire, workers::Registry};

impl Fixture {
    fn registered(&self) -> State {
        let dir = self.root.join("daemon");
        private_dir(&dir).unwrap();
        let mut state = State::load(&dir).unwrap();
        state
            .register("ws", self.repo.to_str().unwrap(), false)
            .unwrap();
        state
    }

    pub(super) fn reload_with(&self, record: Value) -> State {
        let dir = self.root.join("daemon");
        let path = dir.join("state.json");
        let mut data = wire::parse(&fs::read_to_string(&path).unwrap()).unwrap();
        data.set("worktrees", vec![record]);
        instance::publish(&path, &data).unwrap();
        State::load(&dir).unwrap()
    }

    pub(super) fn live(&self) -> (State, PathBuf) {
        let mut state = self.registered();
        let tree = state
            .provision(
                &object! {"type":"worktree_create", "workspaceName":"ws", "worktreeName":"topic"},
            )
            .unwrap();
        (state, PathBuf::from(tree.string("path").unwrap()))
    }

    pub(super) fn review_receipt(&self, path: &Path) -> Value {
        let pr = object! {"provider":"github", "url":"https://github.com/org/repo/pull/1", "number":1, "title":"test", "repository":"org/repo", "headRefName":"topic", "headRefOid":"a".repeat(40)};
        let place = object! {"workspaceName":"ws", "workspaceGeneration":1, "worktreeId":"topic", "cwd":path.to_str().unwrap(), "sourceCwd":self.repo.to_str().unwrap(), "commonDirectory":self.repo.join(".git").to_str().unwrap(), "pullRequest":pr, "repositoryId":"repository", "headRepositoryId":"head", "remote":"origin"};
        object! {"sessionId":"review", "requestFingerprint":"b".repeat(64), "placement":place, "disposition":"created"}
    }

    fn recoveries(&self) -> Vec<PathBuf> {
        fs::read_dir(self.root.join("worktrees/recovery"))
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect()
    }

    fn ignore(&self, patterns: &str) {
        fs::create_dir_all(self.repo.join(".git/info")).unwrap();
        fs::write(self.repo.join(".git/info/exclude"), patterns).unwrap();
    }
}

fn request(force: bool) -> Value {
    object! {"type":"worktree_remove", "id":"r", "workspaceName":"ws", "worktreeId":"topic", "force":force}
}

fn remove(state: &mut State, force: bool) -> Result<(), &'static str> {
    state.remove_checkout(&request(force), &Registry::default())
}

#[test]
fn force_is_explicit_local_and_keeps_the_branch() {
    let f = Fixture::new();
    let (mut state, path) = f.live();
    let head = git(&path, &["rev-parse", "HEAD"]);
    fs::write(path.join("tracked"), "edit").unwrap();
    fs::write(path.join("untracked"), "new").unwrap();
    f.ignore("private\n");
    fs::write(path.join("private"), "ignored").unwrap();
    let mut bad = request(true);
    bad.set("force", "true");
    assert_eq!(
        state.remove_checkout(&bad, &Registry::default()),
        Err("invalid_request")
    );
    let internal = object! {"workspaceName":"ws", "worktreeId":"topic", "force":true};
    assert_eq!(
        state.remove_checkout(&internal, &Registry::default()),
        Err("worktree_dirty")
    );
    assert_eq!(remove(&mut state, false), Err("worktree_dirty"));
    let pin = lease(&f.root, path.to_str().unwrap(), true).unwrap();
    assert_eq!(remove(&mut state, true), Err("worktree_busy"));
    drop(pin);
    git(&f.repo, &["worktree", "lock", path.to_str().unwrap()]);
    assert_eq!(remove(&mut state, true), Err("git_failed"));
    assert_eq!(fs::read_to_string(path.join("tracked")).unwrap(), "edit");
    git(&f.repo, &["worktree", "unlock", path.to_str().unwrap()]);
    remove(&mut state, true).unwrap();
    assert!(!path.exists());
    assert!(!f.root.join("worktrees/recovery").exists());
    assert_eq!(git(&f.repo, &["rev-parse", "refs/heads/volt/topic"]), head);
    assert!(
        State::load(&f.root.join("daemon"))
            .unwrap()
            .tree_path("ws", "topic")
            .is_none()
    );
    assert_eq!(remove(&mut state, true), Err("worktree_not_found"));
}

#[cfg(any(windows, target_os = "linux"))]
#[test]
fn ordinary_removal_strips_only_regenerable_output_then_marks_the_copy() {
    let f = Fixture::new();
    let (mut state, path) = f.live();
    f.ignore("dist/\n*.tsbuildinfo\nprivate\n");
    fs::create_dir_all(path.join("pkg/dist")).unwrap();
    fs::write(path.join("pkg/dist/file"), "output").unwrap();
    fs::write(path.join("app.tsbuildinfo"), "output").unwrap();
    fs::write(path.join("private"), "retain").unwrap();
    assert_eq!(remove(&mut state, false), Err("worktree_dirty"));
    assert!(path.join("pkg/dist/file").is_file());
    fs::rename(path.join("private"), f.root.join("private")).unwrap();
    remove(&mut state, false).unwrap();
    assert!(!path.exists());
    let copies = f.recoveries();
    assert_eq!(copies.len(), 1);
    let q = &copies[0];
    assert_eq!(fs::read_to_string(q.join("tracked")).unwrap(), "original");
    assert!(q.join("pkg").is_dir());
    assert!(!q.join("pkg/dist").exists());
    assert!(!q.join("app.tsbuildinfo").exists());
    let marker = fs::read_to_string(q.join(".volt-safe-to-purge.json")).unwrap();
    assert_eq!(
        wire::parse(&marker).unwrap().string("workspaceName"),
        Some("ws")
    );
    assert_eq!(
        git(&f.repo, &["worktree", "list", "--porcelain"])
            .matches("worktree ")
            .count(),
        1
    );
}

#[test]
fn live_settings_replace_defaults_and_do_not_cover_nested_history_or_stores() {
    let f = Fixture::new();
    let (mut state, path) = f.live();
    f.ignore("dist/\ncache/\n");
    fs::create_dir(path.join("dist")).unwrap();
    fs::write(path.join("dist/result"), "output").unwrap();
    state
        .setting(
            "worktreeCleanup",
            object! {"regenerableIgnored":vec![Value::from("/cache/")]},
        )
        .unwrap();
    assert_eq!(remove(&mut state, false), Err("worktree_dirty"));
    fs::rename(path.join("dist"), path.join("cache")).unwrap();
    for name in [".git", "sessions.sqlite"] {
        let protected = path.join("cache").join(name);
        fs::write(&protected, "keep").unwrap();
        assert_eq!(remove(&mut state, false), Err("worktree_dirty"));
        assert!(remove(&mut state, true).is_err());
        assert_eq!(fs::read_to_string(&protected).unwrap(), "keep");
        fs::rename(protected, f.root.join(name)).unwrap();
    }
    #[cfg(any(windows, target_os = "linux"))]
    {
        remove(&mut state, false).unwrap();
        assert!(!f.recoveries()[0].join("cache").exists());
    }
}

#[test]
#[ignore = "requires the matching Volt source checkout and Node runtime"]
fn source_cleanup_uses_the_shared_matcher_and_removes_only_covered_output() {
    let f = Fixture::new();
    let (mut state, path) = f.live();
    let mut workers = Registry::default();
    let node = Command::new("node")
        .args(["-p", "process.execPath"])
        .output()
        .unwrap();
    assert!(node.status.success());
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    workers.command = vec![
        String::from_utf8(node.stdout).unwrap().trim().into(),
        root.join("scripts/run-coding-agent-source.mjs")
            .into_os_string(),
    ];
    f.ignore("cache-*/\n");
    fs::create_dir_all(path.join("pkg/cache-1")).unwrap();
    fs::write(path.join("pkg/cache-1/result"), "output").unwrap();
    for pattern in ["**/cache-??/", "!cache-1/"] {
        state
            .setting(
                "worktreeCleanup",
                object! {"regenerableIgnored":vec![Value::from(pattern)]},
            )
            .unwrap();
        assert_eq!(
            state.remove_checkout(&request(false), &workers),
            Err("worktree_dirty")
        );
        assert!(path.join("pkg/cache-1/result").is_file());
    }
    state
        .setting(
            "worktreeCleanup",
            object! {"regenerableIgnored":vec![Value::from("**/cache-?/")]},
        )
        .unwrap();
    state.remove_checkout(&request(false), &workers).unwrap();
    let copy = &f.recoveries()[0];
    assert!(!copy.join("pkg/cache-1").exists());
    assert!(copy.join("tracked").is_file());
}

#[test]
fn only_empty_uninitialized_submodules_allow_clean_management_removal() {
    let f = Fixture::new();
    let (mut state, path) = f.live();
    let head = git(&path, &["rev-parse", "HEAD"]);
    fs::write(
        path.join(".gitmodules"),
        "[submodule \"lib\"]\npath = lib\nurl = ../lib\n",
    )
    .unwrap();
    git(&path, &["add", ".gitmodules"]);
    git(
        &path,
        &[
            "update-index",
            "--add",
            "--cacheinfo",
            &format!("160000,{head},lib"),
        ],
    );
    git(&path, &["commit", "-m", "uninitialized module"]);
    fs::create_dir(path.join("lib")).unwrap();
    fs::write(path.join("lib/file"), "retain").unwrap();
    assert_eq!(remove(&mut state, false), Err("worktree_dirty"));
    fs::rename(path.join("lib/file"), f.root.join("saved")).unwrap();
    remove(&mut state, false).unwrap();
    assert!(f.recoveries()[0].join(".gitmodules").is_file());
}

#[test]
fn known_adoptions_use_git_or_quarantine_but_never_delete_replacements() {
    for (force, stale) in [(false, false), (true, false), (true, true)] {
        let f = Fixture::new();
        let mut state = f.registered();
        let external = f.root.join("manual checkout");
        let path = external.to_str().unwrap();
        git(&f.repo, &["worktree", "add", "--detach", path, "HEAD"]);
        state.provision(&object! {"type":"worktree_adopt", "workspaceName":"ws", "worktreeName":"topic", "path":path}).unwrap();
        if stale {
            git(&f.repo, &["worktree", "remove", "--", path]);
            fs::create_dir(&external).unwrap();
        }
        if force {
            fs::write(external.join("notes"), "mine").unwrap();
        }
        remove(&mut state, force).unwrap();
        assert!(state.tree_path("ws", "topic").is_none());
        if stale {
            assert_eq!(fs::read_to_string(external.join("notes")).unwrap(), "mine");
        } else {
            assert!(!external.exists());
            if !force {
                assert!(f.recoveries()[0].join("tracked").is_file());
            }
        }
    }
}

#[test]
fn pending_reviews_need_force_but_completed_reviews_only_need_to_be_idle() {
    for completed in [false, true] {
        let f = Fixture::new();
        let (state, path) = f.live();
        let mut tree = state.checkout(path.to_str().unwrap()).unwrap().clone();
        let mut receipt = f.review_receipt(&path);
        if completed {
            receipt.set("sessionGeneration", "generation");
            receipt.set("storeId", "default");
            tree.set("sessionIds", vec![Value::from("review")]);
        }
        tree.set("prReviewLaunches", vec![receipt]);
        let mut state = f.reload_with(tree);
        let pin = lease(&f.root, path.to_str().unwrap(), true).unwrap();
        assert_eq!(remove(&mut state, true), Err("worktree_busy"));
        drop(pin);
        if !completed {
            assert_eq!(remove(&mut state, false), Err("worktree_busy"));
        }
        remove(&mut state, !completed).unwrap();
        assert!(!state.review_reserved("review"));
        assert!(!path.exists());
    }
}

#[test]
fn missing_records_retire_but_archived_data_blocks_even_force() {
    let f = Fixture::new();
    let (state, path) = f.live();
    let mut record = state.checkout(path.to_str().unwrap()).unwrap().clone();
    let q = path.with_file_name(format!(".topic.reclaim-{}", proof::uuid().unwrap()));
    let archive = object! {"head":git(&path, &["rev-parse", "HEAD"]), "commonDirectory":f.repo.join(".git").to_str().unwrap(), "archivedAt":1, "quarantinePath":q.to_str().unwrap()};
    record.set("checkoutArchive", archive);
    git(
        &f.repo,
        &[
            "worktree",
            "move",
            path.to_str().unwrap(),
            q.to_str().unwrap(),
        ],
    );
    fs::write(q.join("notes"), "late edit").unwrap();
    let mut state = f.reload_with(record);
    for force in [false, true] {
        assert_eq!(remove(&mut state, force), Err("worktree_dirty"));
    }
    assert_eq!(fs::read_to_string(q.join("notes")).unwrap(), "late edit");
    fs::rename(q.join("notes"), f.root.join("notes")).unwrap();
    git(&f.repo, &["worktree", "remove", q.to_str().unwrap()]);
    remove(&mut state, false).unwrap();
    assert!(state.tree_path("ws", "topic").is_none());
    assert!(!path.exists());
    assert!(!q.exists());
}

#[test]
fn historical_layout_and_missing_checkout_are_recognized() {
    let f = Fixture::new();
    let (state, path) = f.live();
    let mut record = state.checkout(path.to_str().unwrap()).unwrap().clone();
    let historical = path.with_file_name("topic");
    git(
        &f.repo,
        &[
            "worktree",
            "move",
            path.to_str().unwrap(),
            historical.to_str().unwrap(),
        ],
    );
    record.set("path", historical.to_str().unwrap());
    let mut state = f.reload_with(record);
    remove(&mut state, false).unwrap();
    assert!(!historical.exists());
    let f = Fixture::new();
    let (mut state, path) = f.live();
    git(&f.repo, &["worktree", "remove", path.to_str().unwrap()]);
    let pin = lease(&f.root, path.to_str().unwrap(), true).unwrap();
    assert_eq!(remove(&mut state, false), Err("worktree_busy"));
    drop(pin);
    remove(&mut state, false).unwrap();
    assert!(state.tree_path("ws", "topic").is_none());
}

#[test]
fn refuses_tracked_output_and_hidden_changes_before_moving() {
    let f = Fixture::new();
    let (mut state, path) = f.live();
    fs::create_dir(path.join("build")).unwrap();
    fs::write(path.join("build/definition"), "source").unwrap();
    git(&path, &["add", "build/definition"]);
    git(&path, &["commit", "-m", "tracked build folder"]);
    f.ignore("build/\n");
    fs::write(path.join("build/private"), "retain").unwrap();
    assert_eq!(remove(&mut state, false), Err("worktree_dirty"));
    assert_eq!(
        fs::read_to_string(path.join("build/private")).unwrap(),
        "retain"
    );
    fs::rename(path.join("build/private"), f.root.join("private")).unwrap();
    git(&path, &["update-index", "--assume-unchanged", "tracked"]);
    fs::write(path.join("tracked"), "hidden edit").unwrap();
    assert_eq!(remove(&mut state, false), Err("worktree_dirty"));
    assert_eq!(
        fs::read_to_string(path.join("tracked")).unwrap(),
        "hidden edit"
    );
    assert!(!f.root.join("worktrees/recovery").exists());
}

#[test]
fn failed_publication_rolls_back_and_never_marks_the_recovery() {
    let f = Fixture::new();
    let (state, path) = f.live();
    let root = path.to_str().unwrap();
    let tree = state.checkout(root).unwrap();
    let result = super::super::remove(
        &f.root,
        &state.workspaces,
        std::slice::from_ref(tree),
        0,
        false,
        Some((&Value::Null, &Registry::default())),
        |preserved| {
            assert!(preserved.is_none());
            assert!(!path.exists());
            assert_eq!(lease(&f.root, root, true).err(), Some("worktree_busy"));
            let recovery = &f.recoveries()[0];
            assert!(!recovery.join(".volt-safe-to-purge.json").exists());
            assert_eq!(
                lease(&f.root, recovery.to_str().unwrap(), true).err(),
                Some("worktree_busy")
            );
            Err("storage_error")
        },
    );
    assert_eq!(result, Err("storage_error"));
    assert_eq!(
        fs::read_to_string(path.join("tracked")).unwrap(),
        "original"
    );
    assert!(f.recoveries().is_empty());
    assert_eq!(git(&path, &["branch", "--show-current"]), "volt/topic");
}

#[test]
fn recovery_quota_evicts_only_enough_clean_copies_or_none() {
    let f = Fixture::new();
    let (mut state, path) = f.live();
    let recovery = f.root.join("worktrees/recovery");
    private_dir(&recovery).unwrap();
    for i in 0..33 {
        fs::create_dir(recovery.join(i.to_string())).unwrap();
    }
    let mark = |id: &str| {
        fs::write(
            recovery.join(id).join(".volt-safe-to-purge.json"),
            r#"{"workspaceName":"other"}"#,
        )
        .unwrap()
    };
    mark("0");
    assert_eq!(remove(&mut state, false), Err("git_failed"));
    assert!(recovery.join("0").exists());
    assert!(path.exists());
    mark("1");
    mark("2");
    remove(&mut state, false).unwrap();
    assert_eq!(f.recoveries().len(), 32);
    assert!(!recovery.join("0").exists());
    assert!(!recovery.join("1").exists());
    assert!(recovery.join("2").exists());
    assert!(recovery.join("3").exists());
}

#[test]
fn protects_registered_roots_and_unrelated_prunable_siblings() {
    let f = Fixture::new();
    let (mut state, path) = f.live();
    state
        .register("nested", path.to_str().unwrap(), true)
        .unwrap();
    assert_eq!(remove(&mut state, true), Err("git_failed"));
    assert!(path.join("tracked").is_file());
    state.remove("nested").unwrap();
    let sibling = f.root.join("sibling");
    git(
        &f.repo,
        &[
            "worktree",
            "add",
            "--detach",
            sibling.to_str().unwrap(),
            "HEAD",
        ],
    );
    fs::rename(&sibling, f.root.join("aside")).unwrap();
    remove(&mut state, false).unwrap();
    assert!(git(&f.repo, &["worktree", "list", "--porcelain", "-z"]).contains("sibling\0"));
}

#[test]
fn forced_leftovers_require_conclusive_release_and_a_managed_path() {
    let f = Fixture::new();
    let (mut state, path) = f.live();
    let pointer = fs::read(path.join(".git")).unwrap();
    git(&f.repo, &["worktree", "lock", path.to_str().unwrap()]);
    fs::rename(path.join(".git"), f.root.join("pointer")).unwrap();
    fs::write(path.join("notes"), "mine").unwrap();
    assert_eq!(remove(&mut state, true), Err("git_failed"));
    assert_eq!(fs::read_to_string(path.join("notes")).unwrap(), "mine");
    fs::rename(f.root.join("pointer"), path.join(".git")).unwrap();
    git(&f.repo, &["worktree", "unlock", path.to_str().unwrap()]);
    git(
        &f.repo,
        &[
            "worktree",
            "remove",
            "--force",
            "--",
            path.to_str().unwrap(),
        ],
    );
    fs::create_dir(&path).unwrap();
    fs::write(path.join("notes"), "output").unwrap();
    fs::write(path.join(".git"), "inconclusive").unwrap();
    assert_eq!(remove(&mut state, true), Err("git_failed"));
    fs::write(path.join(".git"), pointer).unwrap();
    assert_eq!(remove(&mut state, false), Err("worktree_dirty"));
    #[cfg(any(windows, target_os = "linux"))]
    {
        remove(&mut state, true).unwrap();
        assert!(!path.exists());
    }
}
