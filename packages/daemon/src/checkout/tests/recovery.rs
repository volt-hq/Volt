//! Non-destructive subset of the #426 and #442 worktree regressions.
use super::*;
use crate::workers::Registry;

impl Fixture {
    // Start as a cold archive: an exact branch and record, no checkout.
    fn cold(&self) -> Value {
        let path = self.checkout("topic");
        let parent = path.parent().unwrap();
        private_dir(parent.parent().unwrap()).unwrap();
        private_dir(parent).unwrap();
        let quarantine = parent.join(format!(".topic.reclaim-{}", proof::uuid().unwrap()));
        git(&self.repo, &["branch", "volt/topic"]);
        let archive = object! {
            "head":git(&self.repo, &["rev-parse", "HEAD"]),
            "commonDirectory":self.repo.join(".git").to_str().unwrap(),
            "archivedAt":123, "quarantinePath":quarantine.to_str().unwrap()
        };
        object! {"workspaceName":"ws", "id":"topic", "branch":"volt/topic",
        "path":path.to_str().unwrap(), "disposable":true, "createdAt":1,
        "sessionIds":vec![Value::from("bound")], "defaultSessionIds":vec![Value::from("bound")],
        "checkoutArchive":archive}
    }
}

#[test]
fn admission_counts_reserved_and_preserved_archives_but_not_cold_ones() {
    let f = Fixture::new();
    let request = object! {"type":"worktree_create", "workspaceName":"ws", "worktreeName":"next"};
    let mut records = vec![f.cold()];
    for n in 0..15 {
        let id = format!("external-{n}");
        let path = f.root.join(&id);
        fs::create_dir(&path).unwrap();
        records.push(object! {"workspaceName":"ws", "id":id, "path":path.to_str().unwrap()});
    }
    let mut archive = records[0].get("checkoutArchive").unwrap().clone();
    archive.set("restoring", true);
    records[0].set("checkoutArchive", archive.clone());
    assert_eq!(
        f.run(&records, &request).err(),
        Some("worktree_limit_reached")
    );
    archive.set("restoring", false);
    records[0].set("checkoutArchive", archive.clone());
    let quarantine = archive.string("quarantinePath").unwrap();
    fs::create_dir(quarantine).unwrap();
    assert_eq!(
        f.run(&records, &request).err(),
        Some("worktree_limit_reached")
    );
    fs::rename(quarantine, f.root.join("preserved")).unwrap();
    let new = f.run(&records, &request).unwrap();
    records.push(new);
    assert_eq!(
        restore(&f.root, f.repo.to_str().unwrap(), &records, 0, |_| panic!(
            "over capacity"
        )),
        Err("worktree_limit_reached")
    );
}

impl Fixture {
    fn recover(&self, record: &Value) -> Result<Vec<Value>, &'static str> {
        let mut saved = vec![];
        restore(
            &self.root,
            self.repo.to_str().unwrap(),
            std::slice::from_ref(record),
            0,
            |next| {
                saved.push(next);
                Ok(())
            },
        )?;
        Ok(saved)
    }

    fn live_tree(&self) -> Value {
        self.run(
            &[],
            &object! {"type":"worktree_create", "workspaceName":"ws", "worktreeName":"topic"},
        )
        .unwrap()
    }

    fn park(
        &self,
        record: &Value,
        workers: &Registry,
        save: impl FnMut(Value) -> Result<(), &'static str>,
    ) -> Result<(), &'static str> {
        archive(
            &self.root,
            self.repo.to_str().unwrap(),
            std::slice::from_ref(record),
            0,
            workers,
            save,
        )
    }
}

#[test]
fn validates_exact_archive_shape_and_sibling_quarantine_name() {
    let f = Fixture::new();
    let record = f.cold();
    assert!(valid_archive(&record));
    for (field, bad) in [
        ("head", Value::from("a".repeat(39))),
        ("head", Value::from("F".repeat(40))),
        ("archivedAt", Value::Number(-1)),
        ("archivedAt", Value::Number(1 << 53)),
        ("quarantinePath", Value::from(f.root.to_str().unwrap())),
        ("commonDirectory", Value::from("../relative")),
        ("unknown", Value::Null),
        ("restoring", Value::Number(1)),
    ] {
        let mut corrupt = record.clone();
        let mut a = record.get("checkoutArchive").unwrap().clone();
        a.set(field, bad);
        corrupt.set("checkoutArchive", a);
        assert!(!valid_archive(&corrupt), "{field}");
    }
}

#[test]
fn restores_only_after_reservation_and_keeps_bindings_on_retry() {
    let f = Fixture::new();
    let record = f.cold();
    let path = f.checkout("topic");
    let source = f.repo.to_str().unwrap();
    let mut reserved = None;
    assert_eq!(
        restore(&f.root, source, std::slice::from_ref(&record), 0, |next| {
            if next.get("checkoutArchive").is_some() {
                assert!(!path.exists());
                assert_eq!(
                    lease(&f.root, path.to_str().unwrap(), true).err(),
                    Some("worktree_busy")
                );
                reserved = Some(next);
                return Ok(());
            }
            assert_eq!(
                fs::read_to_string(path.join("tracked")).unwrap(),
                "original"
            );
            Err("storage_error")
        }),
        Err("storage_error")
    );
    let reserved = reserved.unwrap();
    assert!(reserved.get("checkoutArchive").unwrap().get("restoring") == Some(&Value::Bool(true)));
    let result = f.recover(&reserved).unwrap();
    assert_eq!(result.len(), 1);
    assert!(result[0].get("checkoutArchive").is_none());
    for field in ["sessionIds", "defaultSessionIds", "path", "createdAt"] {
        assert!(result[0].get(field) == record.get(field));
    }
    assert!(git(&path, &["status", "--porcelain"]).is_empty());
}

#[test]
fn a_branch_advance_during_reservation_never_creates_the_wrong_checkout() {
    let f = Fixture::new();
    let record = f.cold();
    fs::write(f.repo.join("tracked"), "advanced").unwrap();
    git(&f.repo, &["commit", "-am", "advance"]);
    let mut saved = vec![];
    let result = restore(
        &f.root,
        f.repo.to_str().unwrap(),
        std::slice::from_ref(&record),
        0,
        |v| {
            if saved.is_empty() {
                git(&f.repo, &["update-ref", "refs/heads/volt/topic", "HEAD"]);
            }
            saved.push(v);
            Ok(())
        },
    );
    assert!(result.is_err());
    assert!(!f.checkout("topic").exists());
    assert_eq!(saved.len(), 2);
    assert!(saved[1] == record);
    assert_eq!(git(&f.repo, &["show", "volt/topic:tracked"]), "advanced");
}

#[test]
fn fills_only_missing_files_after_interrupted_population() {
    let f = Fixture::new();
    fs::write(f.repo.join("other"), "second").unwrap();
    git(&f.repo, &["add", "other"]);
    git(&f.repo, &["commit", "-m", "second"]);
    let mut record = f.cold();
    let mut archive = record.get("checkoutArchive").unwrap().clone();
    archive.set("restoring", true);
    record.set("checkoutArchive", archive);
    let path = f.checkout("topic");
    git(
        &f.repo,
        &[
            "worktree",
            "add",
            "--no-checkout",
            path.to_str().unwrap(),
            "volt/topic",
        ],
    );
    git(&path, &["read-tree", "HEAD"]);
    git(&path, &["checkout-index", "--", "other"]);
    assert!(!path.join("tracked").exists());
    let result = f.recover(&record).unwrap();
    assert!(result[0].get("checkoutArchive").is_none());
    assert_eq!(
        fs::read_to_string(path.join("tracked")).unwrap(),
        "original"
    );
    assert_eq!(fs::read_to_string(path.join("other")).unwrap(), "second");
}

#[test]
fn interrupted_add_never_overwrites_edits_or_staged_work() {
    let f = Fixture::new();
    let mut record = f.cold();
    let mut archive = record.get("checkoutArchive").unwrap().clone();
    archive.set("restoring", true);
    record.set("checkoutArchive", archive);
    let path = f.checkout("topic");
    git(
        &f.repo,
        &[
            "worktree",
            "add",
            "--no-checkout",
            path.to_str().unwrap(),
            "volt/topic",
        ],
    );
    fs::write(path.join("tracked"), "my notes").unwrap();
    assert!(f.recover(&record).is_err());
    git(&path, &["read-tree", "HEAD"]);
    assert!(f.recover(&record).is_err());
    assert_eq!(
        fs::read_to_string(path.join("tracked")).unwrap(),
        "my notes"
    );
    git(&path, &["add", "tracked"]);
    assert!(f.recover(&record).is_err());
    assert_eq!(git(&path, &["show", ":tracked"]), "my notes");
}

#[test]
fn missing_branch_identity_or_occupied_path_blocks_mutation() {
    let f = Fixture::new();
    let record = f.cold();
    let path = f.checkout("topic");
    let rejected = |candidate: &Value| {
        assert!(
            restore(
                &f.root,
                f.repo.to_str().unwrap(),
                std::slice::from_ref(candidate),
                0,
                |_| panic!("preflight should not reserve")
            )
            .is_err()
        );
    };
    for (field, value) in [
        ("commonDirectory", f.root.to_str().unwrap().to_owned()),
        ("head", "0".repeat(40)),
    ] {
        let mut modified = record.clone();
        let mut a = record.get("checkoutArchive").unwrap().clone();
        a.set(field, value);
        modified.set("checkoutArchive", a);
        rejected(&modified);
    }
    let alternate = f.root.join("elsewhere");
    git(
        &f.repo,
        &["worktree", "add", alternate.to_str().unwrap(), "volt/topic"],
    );
    rejected(&record);
    let mut reserved = record.clone();
    let mut archive = record.get("checkoutArchive").unwrap().clone();
    archive.set("restoring", true);
    reserved.set("checkoutArchive", archive);
    let mut released = None;
    assert_eq!(
        restore(
            &f.root,
            f.repo.to_str().unwrap(),
            std::slice::from_ref(&reserved),
            0,
            |v| {
                released = Some(v);
                Ok(())
            }
        ),
        Err("worktree_restore_failed")
    );
    assert!(released.as_ref() == Some(&record));
    assert!(!path.exists());
    fs::create_dir(&path).unwrap();
    fs::write(path.join("mine"), "preserve").unwrap();
    rejected(&record);
    assert_eq!(fs::read_to_string(path.join("mine")).unwrap(), "preserve");
}

// Exercise the same source runtime as a development daemon. No real profile,
// provider, or production database is used, including by the store workers.
pub(super) fn source_runtime(f: &Fixture, cwd: &str) -> (Registry, Value, Value) {
    let node = Command::new("node")
        .args(["-p", "process.execPath"])
        .output()
        .unwrap();
    assert!(node.status.success());
    let mut workers = Registry::default();
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    let node = String::from_utf8(node.stdout).unwrap();
    workers.command = vec![
        node.trim().into(),
        root.join("scripts/run-coding-agent-source.mjs")
            .into_os_string(),
    ];
    let seed = Command::new(&workers.command[0])
        .current_dir(root.join("packages/coding-agent"))
        .env("VOLT_CODING_AGENT_DIR", &f.root)
        .env("VOLT_SYSTEM_TEMP_DIR", f.root.join("tmp"))
        .args(["--conditions=volt-source", "--input-type=module", "--eval", r#"
            import { SessionManager } from './src/core/session-manager.ts';
            import { join } from 'node:path';
            process.execArgv = ['--conditions=volt-source'];
            const refs = [];
            for (const store of ['sessions', 'custom']) {
                const m = await SessionManager.create(process.argv[1], join(process.env.VOLT_CODING_AGENT_DIR, store));
                refs.push(m.getSessionRef());
                await m.closePersistence();
            }
            process.stdout.write(JSON.stringify(refs));
        "#, "--", cwd])
        .output().unwrap();
    assert!(
        seed.status.success(),
        "{}",
        String::from_utf8_lossy(&seed.stderr)
    );
    let Value::Array(refs) =
        crate::wire::parse(std::str::from_utf8(&seed.stdout).unwrap()).unwrap()
    else {
        panic!()
    };
    (workers, refs[0].clone(), refs[1].clone())
}

#[test]
#[ignore = "requires the matching Volt source checkout and Node runtime"]
fn archive_accounts_for_unbound_default_and_exact_custom_sessions_before_moving() {
    let f = Fixture::new();
    let mut record = f.live_tree();
    let path = PathBuf::from(record.string("path").unwrap());
    let (workers, default, custom) = source_runtime(&f, record.string("path").unwrap());
    record.set("sessionIds", vec![Value::from("unknown")]);
    let refuse = |tree: &Value| f.park(tree, &workers, |_| panic!("unknown binding was archived"));
    assert_eq!(refuse(&record), Err("session_directory"));
    record.set("sessionIds", vec![custom.get("sessionId").unwrap().clone()]);
    for key in ["storeId", "sessionGeneration"] {
        let mut wrong = custom.clone();
        wrong.set(key, "other");
        record.set("customSessionRefs", vec![wrong]);
        assert_eq!(refuse(&record), Err("session_directory"));
    }
    record.set("customSessionRefs", vec![custom]);
    assert_eq!(
        f.park(&record, &workers, |_| Err("storage_error")),
        Err("storage_error")
    );
    assert!(path.join("tracked").is_file());
    let mut saved = None;
    f.park(&record, &workers, |archived| {
        assert!(path.is_dir());
        assert!(valid_archive(&archived));
        saved = Some(archived);
        Ok(())
    })
    .unwrap();
    let saved = saved.unwrap();
    assert!(!path.exists());
    assert!(
        saved.get("defaultSessionIds")
            == Some(&Value::Array(vec![
                default.get("sessionId").unwrap().clone()
            ]))
    );
    assert!(matches!(saved.get("sessionIds"),Some(Value::Array(ids)) if ids.len()==2));
    let archive = saved.get("checkoutArchive").unwrap();
    let quarantine = Path::new(archive.string("quarantinePath").unwrap());
    assert_eq!(
        git(quarantine, &["rev-parse", "HEAD"]),
        archive.string("head").unwrap()
    );
    fs::write(quarantine.join("late"), "writer").unwrap();
    fs::create_dir(&path).unwrap();
    assert!(f.recover(&saved).is_err());
    fs::rename(&path, f.root.join("occupied")).unwrap();
    let restored = f.recover(&saved).unwrap();
    assert!(restored[0].get("checkoutArchive").is_none());
    assert_eq!(fs::read_to_string(path.join("late")).unwrap(), "writer");
}

#[test]
#[ignore = "requires the matching Volt source checkout and Node runtime"]
fn creator_restores_and_pins_its_checkout_without_a_cwd_binding() {
    let f = Fixture::new();
    let dir = f.root.join("daemon");
    private_dir(&dir).unwrap();
    let mut state = crate::state::State::load(&dir).unwrap();
    state
        .register("ws", f.repo.to_str().unwrap(), false)
        .unwrap();
    let (workers, creator, other) = source_runtime(&f, f.repo.to_str().unwrap());
    let origin = WorkerOrigin {
        source: f.repo.to_str().unwrap(),
        reuse_branch: false,
        creator: Some((creator.string("sessionId").unwrap(), creator.clone())),
    };
    let tree = state.provision_for(&object! {"type":"worktree_create", "workspaceName":"ws", "id":"r","worktreeName":"topic"},Some(origin), &workers).unwrap();
    let path = tree.string("path").unwrap();
    let record = state.checkout(path).unwrap();
    let mut snapshot =
        crate::wire::parse(&fs::read_to_string(dir.join("state.json")).unwrap()).unwrap();
    f.park(record, &workers, |archived| {
        snapshot.set("worktrees", vec![archived]);
        crate::instance::publish(&dir.join("state.json"), &snapshot).unwrap();
        Ok(())
    })
    .unwrap();
    let mut state = crate::state::State::load(&dir).unwrap();
    let pin = |session: Value| object! {"type":"worktree_restore","path":path,"sessionRef":session};
    assert_eq!(
        state.pin_checkout(&pin(other), &workers).err(),
        Some("worktree_restore_failed")
    );
    assert!(!Path::new(path).exists());
    let (_, lease_guard) = state.pin_checkout(&pin(creator), &workers).unwrap();
    assert!(Path::new(path).join("tracked").exists());
    assert_eq!(lease(&f.root, path, false).err(), Some("worktree_busy"));
    assert!(state.checkout(path).unwrap().get("sessionIds") == Some(&Value::Array(vec![])));
    drop(lease_guard);
    assert!(lease(&f.root, path, false).is_ok());
}

#[test]
#[ignore = "requires the matching Volt source checkout and Node runtime"]
fn capacity_retries_create_and_cold_restore_with_only_expired_unpinned_checkouts() {
    let f = Fixture::new();
    let dir = f.root.join("daemon");
    private_dir(&dir).unwrap();
    let mut state = State::load(&dir).unwrap();
    let source = f.repo.to_str().unwrap();
    state.register("ws", source, false).unwrap();
    let (workers, creator, _) = source_runtime(&f, source);
    let request =
        |id: &str| object! {"type":"worktree_create","workspaceName":"ws","worktreeName":id};
    let mut records = vec![];
    for (id, age) in [("second", 3), ("pinned", 1), ("first", 2)] {
        let origin = WorkerOrigin {
            source,
            reuse_branch: false,
            creator: Some((creator.string("sessionId").unwrap(), creator.clone())),
        };
        state
            .provision_for(&request(id), Some(origin), &workers)
            .unwrap();
        let mut tree = state.tree_record("ws", id).unwrap().clone();
        tree.set("createdAt", age);
        records.push(tree);
    }
    for i in records.len()..WORKSPACE_LIMIT {
        let id = format!("external-{i}");
        let path = f.root.join(&id);
        fs::create_dir(&path).unwrap();
        records.push(object! {"workspaceName":"ws","path":path.to_str().unwrap(),"branch":id.as_str(),"id":id,"createdAt":0,"sessionIds":vec![]});
    }
    let file = dir.join("state.json");
    let mut snapshot = crate::wire::parse(&fs::read_to_string(&file).unwrap()).unwrap();
    snapshot.set("worktrees", records);
    crate::instance::publish(&file, &snapshot).unwrap();
    let mut state = State::load(&dir).unwrap();
    let pinned = PathBuf::from(state.tree_path("ws", "pinned").unwrap());
    let first = PathBuf::from(state.tree_path("ws", "first").unwrap());
    let second = PathBuf::from(state.tree_path("ws", "second").unwrap());
    let _pin = lease(&f.root, pinned.to_str().unwrap(), true).unwrap();
    let next = request("next");
    assert_eq!(
        state.provision_for(&next, None, &workers).err(),
        Some("worktree_limit_reached")
    );
    assert!(first.is_dir());
    state
        .setting(
            "worktreeCleanup",
            object! {"retention":object! {"enabled":true,"ttlMs":3600000}},
        )
        .unwrap();
    let created = state.provision_for(&next, None, &workers).unwrap();
    assert!(!first.exists());
    assert!(second.is_dir());
    let mut state = State::load(&dir).unwrap();
    let restore =
        object! {"type":"worktree_restore","path":first.to_str().unwrap(),"sessionRef":creator};
    let (_, _lease) = state.pin_checkout(&restore, &workers).unwrap();
    assert!(first.join("tracked").is_file());
    assert!(pinned.is_dir());
    assert!(!second.exists());
    assert!(Path::new(created.string("path").unwrap()).is_dir());
    assert_eq!(
        state.provision_for(&request("extra"), None, &workers).err(),
        Some("worktree_limit_reached")
    );
}

#[test]
#[ignore = "requires the matching Volt source checkout and Node runtime"]
fn protects_a_message_free_session_in_an_empty_subdirectory() {
    let f = Fixture::new();
    let record = f.live_tree();
    let cwd = Path::new(record.string("path").unwrap()).join("notes");
    fs::create_dir(&cwd).unwrap();
    let (workers, _, _) = source_runtime(&f, cwd.to_str().unwrap());
    assert_eq!(
        f.park(&record, &workers, |_| panic!(
            "archived a session directory"
        )),
        Err("session_directory")
    );
    assert!(cwd.is_dir());
}

#[test]
fn refuses_pin_ignored_data_hidden_index_changes_and_locked_worktrees() {
    let f = Fixture::new();
    let record = f.live_tree();
    let cwd = record.string("path").unwrap();
    let path = PathBuf::from(cwd);
    let workers = Registry::default();
    let refuse = || {
        f.park(&record, &workers, |_| {
            panic!("protected checkout was archived")
        })
    };
    let pin = lease(&f.root, cwd, true).unwrap();
    assert_eq!(refuse(), Err("worktree_busy"));
    drop(pin);
    git(&f.repo, &["worktree", "lock", cwd]);
    assert_eq!(refuse(), Err("locked"));
    git(&f.repo, &["worktree", "unlock", cwd]);
    assert_eq!(refuse(), Err("session_directory"));
    fs::create_dir_all(f.repo.join(".git/info")).unwrap();
    fs::write(f.repo.join(".git/info/exclude"), "secret\n").unwrap();
    fs::write(path.join("secret"), "retain").unwrap();
    assert_eq!(refuse(), Err("dirty"));
    fs::rename(path.join("secret"), f.root.join("secret")).unwrap();
    git(&path, &["update-index", "--assume-unchanged", "tracked"]);
    fs::write(path.join("tracked"), "retain").unwrap();
    assert_eq!(refuse(), Err("index_flags"));
    assert_eq!(fs::read_to_string(path.join("tracked")).unwrap(), "retain");
}
