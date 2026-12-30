use super::*;
use crate::proof;
use std::{
    env,
    time::{Duration, SystemTime},
};

struct Fixture {
    root: PathBuf,
    recovery: PathBuf,
    state: State,
}

impl Fixture {
    fn new() -> Self {
        let scratch = env::var_os("VOLT_SCRATCH_DIR").map_or_else(env::temp_dir, PathBuf::from);
        let scratch = directory(scratch.to_str().unwrap()).unwrap();
        let root = Path::new(&scratch).join(format!("prune-{}", &proof::uuid().unwrap()[..12]));
        fs::create_dir(&root).unwrap();
        let recovery = root.join("worktrees").join("recovery");
        fs::create_dir_all(&recovery).unwrap();
        let daemon = root.join("daemon");
        instance::private_dir(&daemon).unwrap();
        let mut state = State::load(&daemon).unwrap();
        for workspace in ["ws", "other"] {
            let repo = root.join(workspace);
            fs::create_dir(&repo).unwrap();
            state
                .register(workspace, repo.to_str().unwrap(), false)
                .unwrap();
        }
        Self {
            root,
            recovery,
            state,
        }
    }

    fn marked(&self, name: &str, workspace: &str) -> PathBuf {
        let path = self.recovery.join(name);
        fs::create_dir(&path).unwrap();
        let marker = object! {"workspaceName":workspace};
        fs::write(path.join(".volt-safe-to-purge.json"), format!("{marker}\n")).unwrap();
        path
    }

    fn purge(&mut self) -> Value {
        self.state.prune(&object! {"type":"worktree_prune", "id":"p", "workspaceName":"ws", "purgeRecovery":true}).unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.root).unwrap();
    }
}

#[test]
fn purge_is_explicit_workspace_scoped_and_oldest_first() {
    let mut f = Fixture::new();
    let newer = f.marked("a-newer", "ws");
    fs::write(newer.join("tracked"), "clean").unwrap();
    fs::write(
        newer.join(".volt-safe-to-purge.json"),
        r#"{"workspaceName":"ws"}"#,
    )
    .unwrap();
    let older = f.marked("z-older", "ws");
    fs::File::options()
        .write(true)
        .open(older.join(".volt-safe-to-purge.json"))
        .unwrap()
        .set_modified(SystemTime::now() - Duration::from_secs(60))
        .unwrap();
    let other = f.marked("another", "other");
    let unknown = f.marked("unknown", "unregistered");
    let orphan = checkout_dir(&f.root, &f.state.workspaces[0]).join("stray");
    fs::create_dir_all(&orphan).unwrap();
    f.state.prune_on_start(&f.root);
    assert!(!orphan.exists() && newer.is_dir() && older.is_dir());
    for request in [
        object! {"type":"worktree_prune", "id":"p"},
        object! {"type":"worktree_prune", "id":"p", "purgeRecovery":false},
    ] {
        let result = f.state.prune(&request).unwrap();
        assert!(
            matches!(result.get("results"), Some(Value::Array(rows)) if rows.iter().all(|r| r.get("purgedRecoveryCheckouts").is_none()))
        );
        assert!(older.is_dir() && newer.is_dir() && other.is_dir());
    }
    assert!(
        f.purge()
            == object! {"type":"worktree_prune_result", "id":"p", "results":vec![object! {
            "workspaceName":"ws", "removedRecords":vec![], "orphanCheckouts":vec![],
            "purgedRecoveryCheckouts":vec![Value::from("z-older"),Value::from("a-newer")] }]}
    );
    assert!(!newer.exists() && !older.exists() && other.is_dir());
    let result = f
        .state
        .prune(&object! {"type":"worktree_prune", "id":"all", "purgeRecovery":true})
        .unwrap();
    assert!(
        result
            == object! {"type":"worktree_prune_result", "id":"all", "results":vec![
                object! {"workspaceName":"ws", "removedRecords":vec![], "orphanCheckouts":vec![], "purgedRecoveryCheckouts":vec![]},
                object! {"workspaceName":"other", "removedRecords":vec![], "orphanCheckouts":vec![], "purgedRecoveryCheckouts":vec![Value::from("another")]}
            ]}
    );
    assert!(!other.exists() && unknown.is_dir());
}

#[test]
fn purge_preserves_registered_owned_archived_and_busy_copies() {
    let mut f = Fixture::new();
    let registered = f.marked("registered", "ws");
    f.state
        .register("nested", registered.to_str().unwrap(), false)
        .unwrap();
    let owned = f.marked("owned", "ws");
    let nested = f.marked("parent", "ws");
    let child = nested.join("adopted");
    fs::create_dir(&child).unwrap();
    for path in [&owned, &child] {
        f.state.worktrees.push(object! {"workspaceName":"other", "id":path.file_name().unwrap().to_str().unwrap(), "path":path.to_str().unwrap(), "branch":"main", "sessionIds":vec![], "createdAt":1});
    }
    let parked = f.marked(".topic.reclaim-12345678-1234-1234-1234-123456789abc", "ws");
    f.state.worktrees.push(object! {"workspaceName":"other", "id":"topic", "path":f.recovery.join("topic").to_str().unwrap(),
        "branch":"topic", "createdAt":1, "disposable":true, "sessionIds":vec![],
        "checkoutArchive":object! {"quarantinePath":parked.to_str().unwrap(), "archivedAt":2, "head":"a".repeat(40), "commonDirectory":f.root.to_str().unwrap()}});
    let busy = f.marked("busy", "ws");
    let _lease = checkout::lease(&f.root, busy.to_str().unwrap(), true).unwrap();
    let result = f.purge();
    assert!(
        result
            == object! {"type":"worktree_prune_result", "id":"p", "results":vec![object! {
            "workspaceName":"ws", "removedRecords":vec![], "orphanCheckouts":vec![], "purgedRecoveryCheckouts":vec![] }]}
    );
    for path in [registered, owned, child, parked, busy] {
        assert!(path.is_dir());
    }
}

#[test]
fn purge_requires_an_intact_marker_and_preserves_unexpected_data() {
    let mut f = Fixture::new();
    let missing = f.recovery.join("missing");
    fs::create_dir(&missing).unwrap();
    for (name, marker) in [
        ("damaged", "{"),
        ("wrong", r#"{"workspaceName":12}"#),
        (
            "ambiguous",
            r#"{"workspaceName":"other","workspaceName":"ws"}"#,
        ),
        ("unexpected", r#"{"workspaceName":"ws","extra":true}"#),
    ] {
        fs::write(
            f.marked(name, "ws").join(".volt-safe-to-purge.json"),
            marker,
        )
        .unwrap();
    }
    let fresh = f.marked("late-writer", "ws");
    fs::File::options()
        .write(true)
        .open(fresh.join(".volt-safe-to-purge.json"))
        .unwrap()
        .set_modified(SystemTime::now() - Duration::from_secs(60))
        .unwrap();
    fs::write(fresh.join("notes"), "keep").unwrap();
    for (name, file) in [("repo", ".git"), ("log", "sessions.sqlite")] {
        let nested = f.marked(name, "ws").join("nested");
        fs::create_dir(&nested).unwrap();
        fs::write(nested.join(file), "keep").unwrap();
        fs::File::options()
            .write(true)
            .open(nested.parent().unwrap().join(".volt-safe-to-purge.json"))
            .unwrap()
            .set_modified(SystemTime::now() + Duration::from_secs(60))
            .unwrap();
    }
    f.purge();
    assert_eq!(fs::read_dir(&f.recovery).unwrap().count(), 8);
    assert_eq!(fs::read_to_string(fresh.join("notes")).unwrap(), "keep");
}

#[test]
fn purge_waits_for_durable_record_retirement() {
    let mut f = Fixture::new();
    let clean = f.marked("clean", "ws");
    f.state.worktrees.push(object! {"workspaceName":"ws", "id":"missing", "path":f.root.join("missing").to_str().unwrap(), "branch":"topic", "sessionIds":vec![], "createdAt":1});
    let path = &f.state.path;
    fs::rename(path, path.with_extension("saved")).unwrap();
    fs::create_dir(path).unwrap();
    let request = object! {"type":"worktree_prune", "id":"p", "purgeRecovery":true};
    assert_eq!(f.state.prune(&request).err(), Some("storage_error"));
    assert!(clean.is_dir());
    assert!(f.state.tree_path("ws", "missing").is_some());
}

#[cfg(unix)]
#[test]
fn purge_never_follows_recovery_directory_checkout_or_marker_links() {
    use std::os::unix::fs::symlink;
    let mut f = Fixture::new();
    let target = f.root.join("elsewhere");
    fs::create_dir(&target).unwrap();
    let marker = ".volt-safe-to-purge.json";
    fs::write(target.join(marker), r#"{"workspaceName":"ws"}"#).unwrap();
    let linked = f.recovery.join("linked");
    symlink(&target, &linked).unwrap();
    let copy = f.recovery.join("copy");
    fs::create_dir(&copy).unwrap();
    symlink(target.join(marker), copy.join(marker)).unwrap();
    f.purge();
    assert!(linked.is_symlink() && copy.is_dir() && target.is_dir());
    let clean = f.marked("marked", "ws");
    let replacement = f.root.join("redirected");
    fs::rename(&f.recovery, &replacement).unwrap();
    symlink(replacement, &f.recovery).unwrap();
    f.purge();
    assert!(clean.is_dir());
}
