//! Disposable fixtures for the opt-in path. No production profile, provider,
//! or worker is started, including by the source-only session-index test.
use super::*;
use std::env;

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let scratch = env::var_os("VOLT_SCRATCH_DIR").map_or_else(env::temp_dir, PathBuf::from);
        let scratch = directory(scratch.to_str().unwrap()).unwrap();
        let root = Path::new(&scratch).join(format!("retain-{}", &proof::uuid().unwrap()[..12]));
        fs::create_dir(&root).unwrap();
        Self(root)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[test]
fn retention_requires_an_explicit_enabled_policy_and_expired_inactivity() {
    let f = Fixture::new();
    let workers = Registry::default();
    let record = object! {"createdAt":0, "inactiveAt":instance::now()};
    let try_reclaim = |settings: &Value| {
        reclaim(
            &f.0,
            f.0.to_str().unwrap(),
            std::slice::from_ref(&record),
            0,
            &workers,
            settings,
            |_| panic!("unexpected persistence"),
        )
    };
    for settings in [
        object! {},
        object! {"retention":object! {"enabled":false, "ttlMs":1}},
        object! {"retention":object! {"enabled":true, "ttlMs":0}},
        object! {"retention":object! {"enabled":true}},
    ] {
        assert_eq!(try_reclaim(&settings), Err("retention_disabled"));
    }
    assert_eq!(
        try_reclaim(&object! {"retention":object! {"enabled":true, "ttlMs":3600000}}),
        Err("not_expired")
    );
    assert!(fs::read_dir(&f.0).unwrap().next().is_none());
}

#[test]
fn generated_checkout_names_require_the_exact_record_id_and_nonce() {
    let f = Fixture::new();
    let parent = f.0.to_str().unwrap();
    let q =
        f.0.join(format!(".topic.reclaim-{}", proof::uuid().unwrap()));
    let mut record = object! {"id":"topic", "branch":"volt/topic", "disposable":true,
    "checkoutArchive":object! {"head":"b".repeat(40), "commonDirectory":parent,
        "archivedAt":1, "quarantinePath":q.to_str().unwrap()}};
    for (name, valid) in [
        ("topic", true),
        ("topic@1234567890abcdef", true),
        ("topic@1234567890ABCDEF", false),
        ("topic@1234567890abcdef0", false),
        ("topic@1234567890abcde", false),
        ("topic-extra@1234567890abcdef", false),
    ] {
        record.set("path", f.0.join(name).to_str().unwrap());
        assert_eq!(valid_archive(&record), valid, "{name}");
    }
}

#[test]
fn ignored_output_never_covers_tracked_folders_or_unexpected_status() {
    let f = Fixture::new();
    let settings = object! {};
    let policy = Output::from_settings(&settings);
    let dirs = HashSet::from([f.0.clone(), f.0.join("Dist")]);
    let check = |output: &Output<'_>, status: &str| {
        output.check(&f.0, status, &dirs, Instant::now() + Duration::from_secs(5))
    };
    fs::create_dir_all(f.0.join("dist/node_modules")).unwrap();
    fs::write(f.0.join("dist/private"), "keep").unwrap();
    fs::write(f.0.join("dist/app.tsbuildinfo"), "output").unwrap();
    fs::create_dir_all(f.0.join("pkg/.husky/_")).unwrap();
    fs::create_dir_all(f.0.join(".volt/npm")).unwrap();
    fs::create_dir_all(f.0.join("pkg/.volt/npm")).unwrap();
    assert_eq!(
        check(
            &policy,
            "!! dist/node_modules/\0!! dist/app.tsbuildinfo\0!! pkg/.husky/_/\0!! .volt/npm/\0"
        ),
        Ok(())
    );
    for path in [
        "!! dist/",
        "!! dist/private",
        "!! pkg/.volt/npm/",
        "?? dist/node_modules/",
        " M file",
        "!! ../dist/",
        "!! missing/dist/",
        "!! dist/node_modules",
    ] {
        assert_eq!(check(&policy, &format!("{path}\0")), Err("dirty"), "{path}");
    }
    let custom = object! {"regenerableIgnored":vec![Value::from("dist/private")]};
    let custom = Output::from_settings(&custom);
    assert_eq!(check(&custom, "!! dist/private\0"), Ok(()));
    assert_eq!(check(&custom, "!! dist/node_modules/\0"), Err("dirty"));
    for list in [
        vec![],
        vec![Value::from("node_modules/"), Value::from("!secret")],
        vec![Value::from("node_modules/"), Value::from("cache-[!x]/")],
    ] {
        let settings = object! {"regenerableIgnored":list};
        assert_eq!(
            check(&Output::from_settings(&settings), "!! dist/node_modules/\0"),
            Err("dirty")
        );
    }
}

#[test]
fn collapsed_ignored_output_cannot_hide_history_or_session_stores() {
    for protected in [".git", "sessions.sqlite"] {
        let f = Fixture::new();
        let dir = f.0.join("node_modules/pkg");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join(protected), "keep").unwrap();
        assert_eq!(
            Output::from_settings(&object! {}).check(
                &f.0,
                "!! node_modules/\0",
                &HashSet::new(),
                Instant::now() + Duration::from_secs(5)
            ),
            Err("dirty")
        );
        assert_eq!(fs::read_to_string(dir.join(protected)).unwrap(), "keep");
    }
}

#[test]
#[ignore = "requires the matching Volt source checkout and Node runtime"]
fn reclaims_only_after_persistence_and_restores_the_exact_commit() {
    let f = Fixture::new();
    let repo = f.0.join("source");
    fs::create_dir(&repo).unwrap();
    let source = repo.to_str().unwrap();
    let path = checkout_path(&f.0, source, "topic").unwrap();
    prepare_destination(Path::new(&path)).unwrap();
    let mut record = object! {"id":"topic", "path":path.as_str(), "branch":"volt/topic", "disposable":true,
    "workspaceName":"ws", "sessionIds":vec![], "createdAt":1, "createdBySessionId":"owner", "createdBySessionRef":Value::Null};
    // Use the same bounded, isolated Git environment for fixture setup.
    let head = {
        let records = std::slice::from_ref(&record);
        let q = Path::new(&path).with_file_name("setup");
        let checkout = Checkout::acquire(&f.0, source, records, 0, q.to_str().unwrap()).unwrap();
        checkout
            .git(source, &["init", "--template=", "--initial-branch=main"])
            .unwrap();
        fs::write(repo.join("tracked"), "original").unwrap();
        fs::write(repo.join(".gitignore"), "dist/\n").unwrap();
        checkout
            .git(source, &["add", "--", "tracked", ".gitignore"])
            .unwrap();
        checkout
            .git(
                source,
                &[
                    "-c",
                    "user.name=Tester",
                    "-c",
                    "user.email=test@example.com",
                    "commit",
                    "-m",
                    "initial",
                ],
            )
            .unwrap();
        checkout
            .git(
                source,
                &["worktree", "add", "-b", "volt/topic", "--", &path, "HEAD"],
            )
            .unwrap();
        checkout.head().unwrap()
    };
    let mut workers = Registry::default();
    let node = Command::new("node")
        .args(["-p", "process.execPath"])
        .output()
        .unwrap();
    assert!(node.status.success());
    let runtime = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    workers.command = vec![
        String::from_utf8(node.stdout).unwrap().trim().into(),
        runtime
            .join("scripts/run-coding-agent-source.mjs")
            .into_os_string(),
    ];
    let cleanup = object! {"retention":object! {"enabled":true, "ttlMs":1}};
    let tree = Path::new(&path);
    fs::create_dir(tree.join("dist")).unwrap();
    fs::write(tree.join("dist/build"), "output").unwrap();
    let attempt = |record: &Value, persist: &mut dyn FnMut(Value) -> Result<()>| {
        reclaim(
            &f.0,
            source,
            std::slice::from_ref(record),
            0,
            &workers,
            &cleanup,
            persist,
        )
    };
    assert_eq!(
        attempt(&record, &mut |_| Err("storage_error")),
        Err("storage_error")
    );
    assert!(tree.join("dist/build").is_file());
    let mut interrupted = None;
    assert_eq!(
        attempt(&record, &mut |archive| {
            interrupted = Some(archive);
            fs::write(tree.join("notes"), "late edit").unwrap();
            Ok(())
        }),
        Err("dirty")
    );
    let interrupted = interrupted.unwrap();
    assert!(retained(&interrupted));
    assert_eq!(
        attempt(&interrupted, &mut |_| panic!("retried a parked copy")),
        Err("recovery_required")
    );
    restore(&f.0, source, &[interrupted], 0, |restored| {
        record = restored;
        Ok(())
    })
    .unwrap();
    assert_eq!(fs::read_to_string(tree.join("notes")).unwrap(), "late edit");
    fs::rename(tree.join("notes"), f.0.join("preserved")).unwrap();
    let mut saved = None;
    attempt(&record, &mut |archive| {
        assert!(tree.join("tracked").is_file());
        assert_eq!(lease(&f.0, &path, true).err(), Some("worktree_busy"));
        saved = Some(archive);
        Ok(())
    })
    .unwrap();
    record = saved.unwrap();
    assert!(!retained(&record));
    assert_eq!(
        record.get("checkoutArchive").unwrap().string("head"),
        Some(head.as_str())
    );
    restore(&f.0, source, std::slice::from_ref(&record), 0, |_| Ok(())).unwrap();
    assert_eq!(
        fs::read_to_string(tree.join("tracked")).unwrap(),
        "original"
    );
    assert!(!tree.join("dist").exists());
}
