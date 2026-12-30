//! Process-level ports of the TypeScript daemon regressions. Drive the public
//! socket with the real Volt client, not a copy of its handshake in Rust.
use iroh::{Endpoint, EndpointAddr, endpoint::presets};
use iroh_tickets::endpoint::EndpointTicket;
use std::{
    env, fs,
    io::{BufRead, BufReader, Write},
    net::Ipv4Addr,
    path::PathBuf,
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

struct Fixture {
    root: PathBuf,
    daemon: Option<Child>,
}
impl Fixture {
    fn new(case: &str) -> Self {
        let root = env::temp_dir().join(format!("voltd-{}-{case}", std::process::id()));
        fs::create_dir(&root).unwrap();
        Self { root, daemon: None }
    }
    fn command(&self) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_voltd"));
        command
            .arg("--agent-dir")
            .arg(self.root.join("agent"))
            .env("VOLT_DAEMON_INHERIT_ENV", "1")
            .env("VOLT_OFFLINE", "1")
            .env_remove("VOLT_IROH_RELAY_MODE")
            .env("VOLT_SYSTEM_TEMP_DIR", self.root.join("unrelated-temp"))
            .stdin(Stdio::null());
        command
    }
    fn start(&mut self) {
        let mut command = self.command();
        if self.root.join("workspace").exists() {
            let node = Command::new("node")
                .args(["-p", "process.execPath"])
                .output()
                .unwrap();
            assert!(node.status.success());
            command
                .arg("--")
                .arg(String::from_utf8(node.stdout).unwrap().trim())
                .arg(
                    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                        .join("../../scripts/run-coding-agent-source.mjs"),
                );
        }
        self.daemon = Some(command.spawn().unwrap());
        self.wait_for(|f| {
            assert!(
                f.daemon.as_mut().unwrap().try_wait().unwrap().is_none(),
                "exited before publishing control endpoint"
            );
            f.root.join("agent/daemon/voltd.pid").exists()
        });
    }
    fn wait_for(&mut self, mut ready: impl FnMut(&mut Self) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !ready(self) {
            assert!(
                Instant::now() < deadline,
                "daemon lifecycle exceeded deadline"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    fn client_seed_checkout(&self) {
        let seed = Command::new("node")
            .args([
                "--conditions=volt-source",
                "tests/client.mjs",
                "seed-checkout",
            ])
            .arg(self.root.join("agent"))
            .status()
            .unwrap();
        assert!(seed.success());
    }
    fn client_command(&self, scenario: &str) -> Command {
        let mut command = Command::new("node");
        command
            .args(["--conditions=volt-source", "tests/client.mjs", scenario])
            .arg(self.root.join("agent"))
            .env("VOLT_CODING_AGENT_DIR", self.root.join("agent"))
            .env("VOLT_SYSTEM_TEMP_DIR", self.root.join("agent/tmp"))
            .arg(self.daemon.as_ref().unwrap().id().to_string());
        command
    }
    fn client(&self, scenario: &str) {
        let result = self.client_command(scenario).status().unwrap();
        assert!(result.success(), "{scenario} client failed");
    }
    fn stopped(&mut self) {
        self.wait_for(|f| f.daemon.as_mut().unwrap().try_wait().unwrap().is_some());
        assert!(self.daemon.take().unwrap().wait().unwrap().success());
        assert!(!self.root.join("agent/daemon/voltd.pid").exists());
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        if let Some(mut daemon) = self.daemon.take() {
            let _ = daemon.kill();
            let _ = daemon.wait();
        }
        // After an assertion failure an orphan can still be releasing its
        // locks. Never panic a second time during unwind on Windows.
        let deadline = Instant::now() + Duration::from_secs(5);
        while let Err(e) = fs::remove_dir_all(&self.root) {
            if Instant::now() >= deadline {
                eprintln!("fixture cleanup failed: {}: {e}", self.root.display());
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

// daemon-lifecycle.test.ts: singleton, status, shutdown broadcast and audit.
#[test]
fn serves_status_rejects_a_second_instance_and_shuts_down() {
    let mut f = Fixture::new("lifecycle");
    f.start();
    assert_eq!(f.command().status().unwrap().code(), Some(3));
    f.client("lifecycle");
    f.stopped();
    let audit = fs::read_to_string(f.root.join("agent/daemon/audit.jsonl")).unwrap();
    assert_eq!(audit.lines().count(), 2);
    let start = audit.lines().next().unwrap();
    assert!(start.contains("daemon_started"));
    assert!(start.contains(&format!(r#""version":"{}""#, env!("CARGO_PKG_VERSION"))));
    let stop = audit.lines().last().unwrap();
    assert!(stop.contains("daemon_shutdown"));
    assert!(stop.contains(r#""reason":"cli""#));
    assert!(stop.contains(r#""extensionDisposalTimedOut":false"#));
}

// Service launches use the same foreground control protocol but never idle out.
#[test]
fn service_start_serves_the_existing_foreground_client() {
    let mut f = Fixture::new("service");
    f.daemon = Some(f.command().arg("--service").spawn().unwrap());
    f.wait_for(|f| {
        assert!(f.daemon.as_mut().unwrap().try_wait().unwrap().is_none());
        f.root.join("agent/daemon/voltd.pid").is_file()
    });
    f.client("lifecycle");
    f.stopped();
}

// daemon-tui-workers.test.ts: role and absolute-path admission precede spawn.
#[test]
fn only_tuis_open_and_only_with_absolute_paths() {
    let mut f = Fixture::new("admission");
    fs::create_dir(f.root.join("workspace")).unwrap();
    f.start();
    f.client("admission");
    f.stopped();
}

fn lock_name(key: impl AsRef<[u8]>) -> String {
    use sha2::{Digest, Sha256};
    use std::fmt::Write;
    let mut name = String::with_capacity(69);
    for byte in Sha256::digest(key) {
        write!(name, "{byte:02x}").unwrap();
    }
    name.push_str(".lock");
    name
}

// daemon-worker-process.test.ts: the new daemon must not serve while
// workers of a previous generation still own the shared gate.
#[test]
fn waits_for_previous_workers_before_serving() {
    let mut f = Fixture::new("gate");
    f.start();
    f.client("lifecycle");
    f.stopped();
    let dir = f.root.join("agent/daemon/locks");
    #[cfg(unix)]
    if !dir.exists() {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    }
    #[cfg(windows)]
    fs::create_dir_all(&dir).unwrap();
    let gate = dir.join(lock_name("conversation-workers"));
    let orphan = fs::OpenOptions::new()
        .create(true)
        .read(true)
        .append(true)
        .open(gate)
        .unwrap();
    orphan.try_lock_shared().unwrap();
    f.daemon = Some(f.command().spawn().unwrap());
    std::thread::sleep(Duration::from_millis(500));
    assert!(!f.root.join("agent/daemon/voltd.pid").exists());
    assert!(f.daemon.as_mut().unwrap().try_wait().unwrap().is_none());
    // #395: the first starter owns the lock but cannot accept clients yet.
    assert_eq!(f.command().status().unwrap().code(), Some(6));
    drop(orphan);
    f.wait_for(|f| f.root.join("agent/daemon/voltd.pid").exists());
    f.client("lifecycle");
    f.stopped();
}

// D15: a move of a --no-session conversation stays in the same worker
// and cannot be reached by a different client key, even with its id.
#[test]
fn in_memory_moves_keep_exclusive_group_ownership() {
    let mut f = Fixture::new("move");
    fs::create_dir(f.root.join("workspace")).unwrap();
    f.start();
    f.client("move");
    f.stopped();
    assert_eq!(
        fs::read_dir(f.root.join("agent/daemon/workers"))
            .unwrap()
            .count(),
        1
    );
}

// daemon-worker-trust.test.ts and #1127: only the opening terminal
// answers the worker, and no log is created during trust preflight.
#[test]
fn trust_preflight_and_questions_belong_to_the_opener() {
    let mut f = Fixture::new("trust");
    let project = f.root.join("workspace/.volt");
    fs::create_dir_all(&project).unwrap();
    fs::write(
        project.join("settings.json"),
        r#"{"sessionDir":".volt/project-sessions"}"#,
    )
    .unwrap();
    f.start();
    f.client("trust");
    f.stopped();
}

// daemon-tui-workers.test.ts D11, worker-spawn-options.test.ts.
#[test]
fn scopes_terminal_ids_and_normalizes_only_default_options() {
    let mut f = Fixture::new("options");
    fs::create_dir(f.root.join("workspace")).unwrap();
    f.start();
    f.client("options");
    f.stopped();
    assert_eq!(
        fs::read_dir(f.root.join("agent/daemon/workers"))
            .unwrap()
            .count(),
        2
    );
}

#[test]
fn prunes_only_excess_dead_worker_logs_before_spawn() {
    let mut f = Fixture::new("prune");
    fs::create_dir(f.root.join("workspace")).unwrap();
    f.start();
    let logs = f.root.join("agent/daemon/workers");
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(&logs).unwrap();
    }
    #[cfg(windows)]
    fs::create_dir(&logs).unwrap();
    for i in 0..52 {
        let file = fs::File::create(logs.join(format!("old-{i}.log"))).unwrap();
        file.set_modified(std::time::SystemTime::UNIX_EPOCH + Duration::from_secs(10000 + i))
            .unwrap();
    }
    fs::create_dir(logs.join("directory.log")).unwrap();
    fs::write(logs.join("note"), "keep").unwrap();
    f.client("move");
    f.stopped();
    assert!(!logs.join("old-2.log").exists());
    assert!(logs.join("old-3.log").exists());
    assert_eq!(fs::read_dir(logs).unwrap().count(), 52);
}

// daemon-worker-process.test.ts: the new owner opens the same durable
// conversation after the previous worker disappears, never a fresh log.
#[test]
fn recovers_the_same_log_after_worker_exit() {
    let mut f = Fixture::new("recover");
    fs::create_dir(f.root.join("workspace")).unwrap();
    f.start();
    f.client("recover");
    f.stopped();
    let logs = fs::read_dir(f.root.join("agent/daemon/workers")).unwrap();
    assert_eq!(logs.count(), 2);
}

// daemon-without-iroh.test.ts: do not report success until the worker
// has gone and no ticket can be redeemed under the old registration.
#[test]
fn unregister_retires_the_live_workspace() {
    let mut f = Fixture::new("unregister");
    fs::create_dir(f.root.join("workspace")).unwrap();
    f.start();
    f.client("unregister");
    f.stopped();
    let audit = fs::read_to_string(f.root.join("agent/daemon/audit.jsonl")).unwrap();
    for key in ["workerId", "sessionId", "relayId"] {
        assert!(
            audit
                .lines()
                .any(|line| line.contains(r#""type":"relay_opened""#)
                    && line.contains(&format!(r#""{key}":""#))),
            "missing {key}: {audit}"
        );
    }
    for kind in [
        "workspace_registered",
        "worker_spawned",
        "worker_ready",
        "relay_opened",
        "relay_closed",
        "worker_stop",
        "worker_exited",
        "workspace_unregistered",
    ] {
        assert!(
            audit.contains(&format!(r#""type":"{kind}""#)),
            "missing {kind}: {audit}"
        );
    }
    assert!(!audit.contains("fixture-value-not-for-logs"));
}

#[test]
fn revokes_an_offline_grant_and_persists_repair_approval() {
    let mut f = Fixture::new("grants");
    f.start();
    f.client("lifecycle");
    f.stopped();
    let path = f.root.join("agent/daemon/state.json");
    let data = fs::read_to_string(&path).unwrap();
    let identity = vec!["17"; 32].join(",");
    let client = r#"{"nodeId":"phone","label":"Device","pairedAt":1,"lastSeenAt":1,"allowedWorkspaces":[],"lastSessionIdByWorkspace":{},"rpcGrant":{"schemaVersion":1,"revision":1,"capabilities":[]}}"#;
    let data = data.replace(
        r#""clients":[]"#,
        &format!(r#""irohSecretKey":[{identity}],"clients":[{client}]"#),
    );
    fs::write(&path, data).unwrap();
    f.start();
    f.client("grants");
    f.stopped();
    f.start();
    f.client("revoked");
    f.stopped();
    assert!(
        fs::read_to_string(path)
            .unwrap()
            .contains(&format!(r#""irohSecretKey":[{identity}]"#))
    );
}

#[test]
fn unavailable_transport_refuses_pairing_with_status_guidance() {
    let mut f = Fixture::new("no-transport");
    f.start();
    f.client("no-transport");
    f.stopped();
}

#[test]
fn loopback_iroh_publishes_v1_state_and_cancels_owned_tickets() {
    let mut f = Fixture::new("loopback");
    fs::create_dir(f.root.join("workspace")).unwrap();
    f.daemon = Some(
        f.command()
            .env("VOLT_IROH_RELAY_MODE", "disabled")
            .spawn()
            .unwrap(),
    );
    f.wait_for(|f| f.root.join("agent/daemon/voltd.pid").is_file());
    f.client("loopback");
    f.stopped();
}

#[tokio::test(flavor = "current_thread")]
async fn pairs_a_phone_rechecks_each_stream_and_disconnects_on_revoke() {
    let mut f = gated_checkout("phone");
    f.daemon = Some(
        f.command()
            .env("VOLT_IROH_RELAY_MODE", "disabled")
            .spawn()
            .unwrap(),
    );
    let dir = f.root.join("agent/daemon");
    f.wait_for(|_| dir.join("voltd.pid").is_file());
    // Keep the authenticated control socket open while the Rust peer redeems
    // the ticket. Exchange the synthetic secret over pipes, never the profile.
    let mut client = f
        .client_command("paired-phone")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(client.stdout.take().unwrap()).lines();
    let addr: EndpointAddr = lines
        .next()
        .unwrap()
        .unwrap()
        .parse::<EndpointTicket>()
        .unwrap()
        .into();
    let secret = lines.next().unwrap().unwrap();
    let cancelled = lines.next().unwrap().unwrap();
    assert_eq!(addr.addrs.len(), 1);
    assert_eq!(addr.ip_addrs().next().unwrap().ip(), Ipv4Addr::LOCALHOST);
    let peer = || {
        Endpoint::builder(presets::Minimal)
            .clear_ip_transports()
            .bind_addr((Ipv4Addr::LOCALHOST, 0))
            .unwrap()
            .bind()
    };
    let phone = peer().await.unwrap();
    let other = peer().await.unwrap();
    let connection = tokio::time::timeout(Duration::from_secs(10), async {
        let connection = phone.connect(addr.clone(), b"volt/1").await.unwrap();
        let second = other.connect(addr.clone(), b"volt/1").await.unwrap();
        // The JSON label and advisory id cannot select another device's authority.
        let hello = r#"{"type":"volt_iroh_hello","protocol":"volt/1","workspace":"ws","workspaceDiscovery":{"purpose":"list_sessions"},"clientNodeId":"advisory"}"#;
        let ticket = hello.replace("\"advisory\"", &format!(r#""advisory","secret":"{secret}""#));
        let mut frames = format!("{}\n{}\n", addr.id, phone.id());
        for (conn, line) in [
            (&connection, ticket.replace(&secret, &cancelled)),
            (&connection, ticket.replace("list_sessions", "agent_options")),
            (&connection, ticket.clone()),
            (&connection, hello.to_owned()),
            (&second, ticket.replace("advisory", &phone.id().to_string())),
        ] {
            let (mut send, mut recv) = conn.open_bi().await.unwrap();
            send.write_all(line.as_bytes()).await.unwrap();
            send.write_all(b"\n").await.unwrap();
            send.finish().unwrap();
            let bytes = recv.read_to_end(16384).await.unwrap();
            frames.push_str(std::str::from_utf8(&bytes).unwrap());
        }
        client.stdin.take().unwrap().write_all(frames.as_bytes()).unwrap();
        connection
    }).await.unwrap();
    let closed = tokio::time::timeout(Duration::from_secs(10), connection.closed()).await;
    assert!(client.wait().unwrap().success());
    f.stopped();
    let Ok(iroh::endpoint::ConnectionError::ApplicationClosed(reason)) = closed else {
        panic!("expected the daemon to disconnect the revoked client");
    };
    assert_eq!(&reason.reason[..], b"device_access_changed");
    for file in ["state.json", "audit.jsonl", "voltd.log"] {
        let contents = fs::read_to_string(dir.join(file)).unwrap();
        assert!(!contents.contains(&secret) && !contents.contains(&cancelled));
        assert!(!contents.contains("volt+iroh://"));
    }
    phone.close().await;
    other.close().await;
}

// daemon-tui-workers.test.ts D11: a detached group expires independently.
#[test]
fn expires_only_the_idle_group_then_retires_the_empty_worker() {
    let mut f = Fixture::new("retention");
    f.start();
    f.client("lifecycle");
    f.stopped();
    let path = f.root.join("agent/daemon/state.json");
    let state = fs::read_to_string(&path).unwrap();
    fs::write(path, state.replace("1800000", "300")).unwrap();
    fs::create_dir(f.root.join("workspace")).unwrap();
    f.start();
    f.client("retention");
    f.stopped();
}

// Regression #1814: shutdown must resolve an in-flight open without
// waiting for the worker's readiness deadline.
#[test]
fn shutdown_ends_pending_open_1814() {
    let mut f = Fixture::new("stop-opening");
    fs::create_dir(f.root.join("workspace")).unwrap();
    f.start();
    f.client("stop-opening");
    f.stopped();
}

// daemon-worker-process.test.ts and daemon-tui-workers.test.ts D11/D15.
#[test]
fn real_worker_relays_conversations_shares_only_compatible_opens_and_exits() {
    let mut f = Fixture::new("workers");
    fs::create_dir(f.root.join("workspace")).unwrap();
    f.start();
    f.client("workers");
    f.stopped();
    // The primary open is worker_spawned. Only the additional conversation
    // routed to that live worker generates worker_open, never an attachment.
    let audit = fs::read_to_string(f.root.join("agent/daemon/audit.jsonl")).unwrap();
    assert_eq!(
        audit
            .lines()
            .filter(|l| l.contains(r#""type":"worker_open""#) && l.contains(r#""reason":"live""#))
            .count(),
        1
    );
    let logs = fs::read_dir(f.root.join("agent/daemon/workers"))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(logs.len(), 2);
    for entry in logs {
        let output = fs::read_to_string(entry.path()).unwrap();
        assert!(!output.contains("OSC7577_TOKEN"));
        assert!(!output.contains("VOLT_PUSH_RELAY_AUTH_TOKEN"));
        assert!(!output.contains("fixture-value-not-for-logs"));
        assert!(output.contains("exited: stopped"));
    }
}

// daemon-state.test.ts: startup must not overwrite malformed state.
#[test]
fn rejects_invalid_state_without_modifying_it() {
    let mut f = Fixture::new("state");
    f.start();
    f.client("lifecycle");
    f.stopped();
    let state = f.root.join("agent/daemon/state.json");
    fs::write(&state, "{invalid").unwrap();
    f.daemon = Some(f.command().spawn().unwrap());
    f.wait_for(|f| {
        f.daemon.as_mut().unwrap().try_wait().unwrap().is_some()
            || f.root.join("agent/daemon/voltd.pid").exists()
    });
    assert!(
        !f.root.join("agent/daemon/voltd.pid").exists(),
        "served with malformed state"
    );
    assert!(!f.daemon.take().unwrap().wait().unwrap().success());
    assert_eq!(fs::read_to_string(state).unwrap(), "{invalid");
}

// Regression #83: creation below a managed checkout binds the returned
// store reference, and a later daemon resolves the same checkout.
#[test]
fn checkout_placement_and_session_binding_survive_restart_83() {
    let mut f = Fixture::new("checkout");
    fs::create_dir(f.root.join("workspace")).unwrap();
    fs::create_dir_all(f.root.join("checkout/nested")).unwrap();
    f.start();
    f.client("register");
    f.stopped();
    f.client_seed_checkout();
    f.start();
    f.client("checkout");
    f.stopped();
    f.start();
    f.client("repair");
    f.stopped();
    f.start();
    f.client("binding");
    f.stopped();
}

#[test]
fn startup_reconciles_missing_checkout_records_unless_disabled() {
    let mut f = Fixture::new("startup-prune");
    fs::create_dir(f.root.join("workspace")).unwrap();
    fs::create_dir(f.root.join("checkout")).unwrap();
    f.start();
    f.client("register");
    f.stopped();
    f.client_seed_checkout();
    fs::rename(f.root.join("checkout"), f.root.join("moved")).unwrap();
    let path = f.root.join("agent/daemon/state.json");
    let state = fs::read_to_string(&path).unwrap();
    let disabled = state.replace(
        r#""settings":{"#,
        r#""settings":{"worktreeCleanup":{"pruneOnStart":false},"#,
    );
    assert_ne!(state, disabled);
    fs::write(&path, disabled).unwrap();
    f.start();
    f.client("lifecycle");
    f.stopped();
    assert!(fs::read_to_string(&path).unwrap().contains("fix-login"));
    fs::write(&path, state).unwrap();
    f.start();
    f.client("lifecycle");
    f.stopped();
    assert!(
        fs::read_to_string(&path)
            .unwrap()
            .contains(r#""worktrees":[]"#)
    );
    assert!(f.root.join("moved").is_dir());
}

// #585: fork the active path into another store, retain its exact lineage
// and reject a second fork with the same requested ID after restart.
#[test]
fn forks_the_stored_active_branch_and_binds_the_checkout_585() {
    let mut f = Fixture::new("fork");
    fs::create_dir(f.root.join("workspace")).unwrap();
    fs::create_dir(f.root.join("checkout")).unwrap();
    f.start();
    f.client("register");
    f.stopped();
    f.client_seed_checkout();
    f.start();
    f.client("fork");
    f.stopped();
    assert!(f.root.join("agent/forks/sessions.sqlite").is_file());
    f.start();
    f.client("fork-reopen");
    f.stopped();
}

#[test]
fn hosted_session_does_not_shadow_another_store() {
    let mut f = Fixture::new("stores");
    fs::create_dir(f.root.join("workspace")).unwrap();
    for scenario in ["stores", "stores-reopen"] {
        f.start();
        f.client(scenario);
        f.stopped();
    }
}

#[test]
fn cold_resume_registers_the_stored_directory() {
    let mut f = Fixture::new("unregistered");
    fs::create_dir(f.root.join("workspace")).unwrap();
    f.start();
    f.client("unregistered");
    f.stopped();
}

#[test]
fn resumes_in_override_without_rewriting_indexed_directory() {
    let mut f = Fixture::new("override");
    fs::create_dir(f.root.join("workspace")).unwrap();
    fs::create_dir(f.root.join("elsewhere")).unwrap();
    f.start();
    f.client("override");
    f.stopped();
}

// daemon-workers.test.ts: the first open reserves the conversation;
// another terminal joining before worker_ready waits for the same host.
#[test]
fn simultaneous_opens_share_one_pending_assignment() {
    let mut f = Fixture::new("concurrent");
    fs::create_dir(f.root.join("workspace")).unwrap();
    f.start();
    f.client("concurrent");
    f.stopped();
    assert_eq!(
        fs::read_dir(f.root.join("agent/daemon/workers"))
            .unwrap()
            .count(),
        1
    );
}

// daemon-worktree-state.test.ts: the registry survives restarts and a name
// that is unregistered and then reused gets a fresh authority generation.
#[test]
fn workspace_generation_survives_restart_and_is_never_reused() {
    let mut f = Fixture::new("workspace");
    fs::create_dir(f.root.join("workspace")).unwrap();
    f.start();
    f.client("register");
    f.stopped();
    f.start();
    f.client("reregister");
    f.stopped();
}

#[cfg(unix)]
#[test]
fn long_agent_path_and_sigterm_remove_the_endpoint_and_lock() {
    let mut f = Fixture::new(&"long".repeat(30));
    f.start();
    let pid = fs::read_to_string(f.root.join("agent/daemon/voltd.pid")).unwrap();
    let socket = pid
        .split("\"socketPath\":\"")
        .nth(1)
        .unwrap()
        .split('"')
        .next()
        .unwrap();
    assert!(socket.len() <= 100);
    assert!(std::path::Path::new(socket).exists());
    assert_eq!(f.command().status().unwrap().code(), Some(3));
    let status = Command::new("kill")
        .arg("-TERM")
        .arg(f.daemon.as_ref().unwrap().id().to_string())
        .status()
        .unwrap();
    assert!(status.success());
    f.stopped();
    let audit = fs::read_to_string(f.root.join("agent/daemon/audit.jsonl")).unwrap();
    assert!(
        audit
            .lines()
            .last()
            .unwrap()
            .contains(r#""reason":"signal""#)
    );
    assert!(!std::path::Path::new(socket).exists());
    assert!(!f.root.join("agent/daemon/voltd.lock").exists());
}

// daemon-remote-policy.test.ts: only global policy applies; an invalid
// ceiling must prevent publication even when Iroh is unavailable.
#[test]
fn reads_global_policy_and_refuses_invalid_settings_before_serving() {
    let mut f = Fixture::new("policy");
    f.start();
    f.client("lifecycle");
    f.stopped();
    let dir = f.root.join("agent");
    let path = dir.join("settings.json");
    fs::create_dir(dir.join("settings.json.lock")).unwrap();
    fs::write(&path, r#"{"remote":{"denyTools":[" bash ","","bash","deploy"],"allowTools":null},"profiles":{"away":{"remote":{"allowTools":[],"denyTools":[]}}}}"#).unwrap();
    f.start();
    f.client("policy");
    f.stopped();
    for (data, reason) in [
        ("[]", "failed to load global settings"),
        (
            r#"{"remote":{"denyTools":["read",2]}}"#,
            "invalid remote.denyTools",
        ),
        (
            r#"{"remote":{"denyTools":null}}"#,
            "invalid remote.denyTools",
        ),
        (r#"{"remote":{"relay":"canary"}}"#, "invalid remote.relay"),
        (
            r#"{"remote":{"lanDiscovery":"false"}}"#,
            "invalid remote.lanDiscovery",
        ),
        (
            r#"{"remote":{"pullRequestDiscovery":1}}"#,
            "invalid remote.pullRequestDiscovery",
        ),
        (
            r#"{"defaultProfile":"away","profiles":{"away":{"remote":{"lanDiscovery":0}}}}"#,
            "invalid remote.lanDiscovery",
        ),
    ] {
        fs::write(&path, data).unwrap();
        f.daemon = Some(f.command().spawn().unwrap());
        f.wait_for(|f| f.daemon.as_mut().unwrap().try_wait().unwrap().is_some());
        assert_eq!(f.daemon.take().unwrap().wait().unwrap().code(), Some(1));
        assert!(!dir.join("daemon/voltd.pid").exists());
        assert!(
            fs::read_to_string(dir.join("daemon/voltd.log"))
                .unwrap()
                .contains(reason)
        );
    }
}

// daemon-lifecycle.test.ts: the same owner directory fences both implementations.
#[test]
fn shares_the_volt_lock_and_rotates_one_log() {
    let mut f = Fixture::new("lock");
    f.start();
    let dir = f.root.join("agent/daemon");
    let owner = dir.join("voltd.lock/owner.json");
    assert!(owner.is_file());
    f.client("lifecycle");
    f.stopped();
    assert!(!owner.exists());
    fs::create_dir(dir.join("voltd.lock")).unwrap();
    fs::write(
        &owner,
        format!(
            r#"{{"pid":{},"startedAtMs":{}.5,"token":"other"}}"#,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis()
        ),
    )
    .unwrap();
    assert_eq!(f.command().status().unwrap().code(), Some(6));
    fs::rename(dir.join("voltd.lock"), dir.join("held")).unwrap();
    fs::File::create(dir.join("voltd.log"))
        .unwrap()
        .set_len(10 * 1024 * 1024)
        .unwrap();
    fs::File::create(dir.join("audit.jsonl"))
        .unwrap()
        .set_len(8 * 1024 * 1024 - 1)
        .unwrap();
    fs::write(dir.join("audit.jsonl.1"), "first").unwrap();
    fs::write(dir.join("audit.jsonl.2"), "second").unwrap();
    f.start();
    f.client("lifecycle");
    f.stopped();
    assert_eq!(
        fs::read_to_string(dir.join("audit.jsonl.2")).unwrap(),
        "first"
    );
    assert_eq!(
        dir.join("audit.jsonl.1").metadata().unwrap().len(),
        8 * 1024 * 1024 - 1
    );
    assert_eq!(
        fs::read_to_string(dir.join("audit.jsonl"))
            .unwrap()
            .lines()
            .count(),
        2
    );
    assert_eq!(
        dir.join("voltd.log.1").metadata().unwrap().len(),
        10 * 1024 * 1024
    );
    let log = fs::read_to_string(dir.join("voltd.log")).unwrap();
    assert!(log.contains("Z info daemon daemon_started"));
    assert!(log.contains("daemon_shutdown"));
}

// #395: an incompatible daemon must prove it owns the published endpoint.
#[test]
fn startup_contention_requires_a_proven_daemon_395() {
    let mut f = Fixture::new("contended");
    f.start();
    f.client("lifecycle");
    f.stopped();
    let result = Command::new("node")
        .args(["--conditions=volt-source", "tests/probe.mjs"])
        .arg(f.root.join("agent"))
        .arg(env!("CARGO_BIN_EXE_voltd"))
        .status()
        .unwrap();
    assert!(result.success());
}

#[test]
fn theme_and_keep_awake_broadcast_and_persist() {
    let mut f = Fixture::new("preferences");
    f.start();
    let themes = f.root.join("agent/themes");
    fs::create_dir_all(&themes).unwrap();
    fs::write(
        themes.join("incomplete.json"),
        r#"{"colors":{"text":1,"selectedBg":2}}"#,
    )
    .unwrap();
    f.client("preferences");
    f.stopped();
    f.start();
    f.client("restored");
    f.stopped();
}

#[test]
fn sweep_only_expired_unleased_session_scratch() {
    let mut f = Fixture::new("scratch");
    f.start();
    f.client("lifecycle");
    f.stopped();
    let agent = f.root.join("agent");
    #[cfg(unix)]
    let root = {
        unsafe extern "C" {
            fn getuid() -> u32;
        }
        agent.join(format!("tmp/volt-{}", unsafe { getuid() }))
    };
    #[cfg(windows)]
    let root = agent.join("tmp/volt");
    let locks = root.join(".locks");
    fs::create_dir_all(&locks).unwrap();
    let old = "1234567890abcdef";
    let held = "1111111111111111";
    let recent = "2222222222222222";
    for entry in [old, held, recent, "not-a-session"] {
        let dir = root.join(entry);
        fs::create_dir(&dir).unwrap();
        if entry != recent {
            let mut options = fs::OpenOptions::new();
            options.read(true);
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                // FILE_WRITE_ATTRIBUTES and FILE_FLAG_BACKUP_SEMANTICS for a directory.
                options.access_mode(0x100).custom_flags(0x02000000);
            }
            options
                .open(dir)
                .unwrap()
                .set_modified(std::time::SystemTime::now() - Duration::from_secs(64800))
                .unwrap();
        }
    }
    let lease = fs::File::create(locks.join(lock_name(held))).unwrap();
    lease.try_lock_shared().unwrap();
    fs::write(
        agent.join("settings.json"),
        r#"{"scratch":{"root":"relative","retentionDays":0.5},"temperature":0.25}"#,
    )
    .unwrap();
    f.start();
    f.client("lifecycle");
    f.stopped();
    assert!(!root.join(old).exists());
    for name in [recent, held, "not-a-session"] {
        assert!(root.join(name).is_dir());
    }
    drop(lease);
    let external = f.root.join("dedicated-scratch");
    fs::rename(agent.join("tmp"), &external).unwrap();
    let moved = external.join(root.file_name().unwrap()).join(held);
    let json_path = external.to_str().unwrap().replace('\\', "\\\\");
    fs::write(
        agent.join("settings.json"),
        format!(r#"{{"scratch":{{"root":"{json_path}","retentionDays":0.5}}}}"#),
    )
    .unwrap();
    f.start();
    f.client("lifecycle");
    f.stopped();
    assert!(moved.exists(), "external roots require explicit ownership");
    fs::write(
        external.join(".rust-voltd-scratch"),
        agent.to_str().unwrap(),
    )
    .unwrap();
    f.start();
    f.client("lifecycle");
    f.stopped();
    assert!(
        !moved.exists(),
        "dedicated externally rooted scratch was skipped"
    );
}

fn git_fixture(case: &str) -> Fixture {
    let f = Fixture::new(case);
    let workspace = f.root.join("workspace");
    fs::create_dir(&workspace).unwrap();
    for args in [
        vec!["init", "--template=", "--initial-branch=topic"],
        vec!["commit", "--allow-empty", "-m", "fixture"],
    ] {
        let result = Command::new("git")
            .current_dir(&workspace)
            .env_clear()
            .envs(env::vars_os().filter(|(k, _)| {
                matches!(
                    k.to_string_lossy().to_ascii_lowercase().as_str(),
                    "path" | "systemroot" | "tmp" | "temp" | "home"
                )
            }))
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", f.root.join("empty"))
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
    f
}

fn gated_checkout(case: &str) -> Fixture {
    let f = git_fixture(case);
    let hooks = f.root.join("workspace/.git/hooks");
    fs::create_dir_all(&hooks).unwrap();
    let hook = hooks.join("post-checkout");
    fs::write(
        &hook,
        r#"#!/bin/sh
set -e
gate=$(git rev-parse --git-common-dir)
touch "$gate/started"
while test ! -f "$gate/released"; do sleep 0.05; done
"#,
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    }
    f
}

#[test]
fn shutdown_drains_authorized_checkout_and_cancels_waiters() {
    let mut f = gated_checkout("checkout-stop");
    f.start();
    f.client("checkout-stop");
    f.stopped();
    let data = fs::read_to_string(f.root.join("agent/daemon/state.json")).unwrap();
    assert!(data.contains(r#""id":"gated""#));
    assert!(!data.contains("cancelled"));
}

// daemon-worktree-manager.test.ts: removal and pinning share one OS lock;
// an ordinary clean removal keeps the branch and a recovery checkout.
#[test]
fn pins_exact_session_until_disconnect_and_preserves_clean_removal() {
    let mut f = git_fixture("pin");
    f.start();
    f.client("pin");
    f.stopped();
    let preserved = fs::read_dir(f.root.join("agent/worktrees/recovery"))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(preserved.len(), 1);
    assert!(preserved[0].path().join(".git").is_file());
    let branch = Command::new("git")
        .current_dir(f.root.join("workspace"))
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_COMMON_DIR")
        .args(["show-ref", "--verify", "refs/heads/volt/clean-recovery"])
        .output()
        .unwrap();
    assert!(branch.status.success());
}

// worktree-manager.test.ts: discover unbound default-store sessions, park an
// expired disposable checkout, then restore only for its exact session.
#[test]
fn restores_an_archived_checkout_after_a_cold_restart() {
    let mut f = git_fixture("archive");
    f.start();
    f.client("seed-archive");
    f.stopped();
    f.start();
    // The first control probe after pidfile publication must not time out
    // behind synchronous Git and session-index work during startup.
    assert_eq!(f.command().status().unwrap().code(), Some(3));
    f.client("archived");
    f.stopped();
    f.start();
    f.client("restore");
    f.stopped();
}

#[test]
fn resuming_a_stored_conversation_restores_its_checkout() {
    let mut f = git_fixture("cold-tree");
    f.start();
    f.client("seed-archive");
    f.stopped();
    f.start();
    f.client("resume-tree");
    f.stopped();
}

// daemon-tui-workers.test.ts #1844: another group in the same worker
// renames a detached idle conversation without waiting for its TTL.
#[test]
fn sibling_renames_the_released_conversation_1844() {
    let mut f = Fixture::new("sibling");
    fs::create_dir(f.root.join("workspace")).unwrap();
    f.start();
    f.client("sibling");
    f.stopped();
}

// change-association.test.ts: the host resolves a worker's actual checkout.
#[test]
fn records_the_hosted_branch_in_the_shared_change_store() {
    let mut f = git_fixture("observed");
    f.start();
    f.client("observed");
    f.stopped();
}

// #1814: keep one terminal alive across both daemon processes.
#[test]
fn reconnects_to_source_after_stop_during_move_1814() {
    let mut f = Fixture::new("interrupted");
    fs::create_dir(f.root.join("workspace")).unwrap();
    f.start();
    let mut terminal = Command::new("node")
        .args(["--conditions=volt-source", "tests/interrupted.mjs"])
        .env("VOLT_CODING_AGENT_DIR", f.root.join("agent"))
        .env("VOLT_SYSTEM_TEMP_DIR", f.root.join("agent/tmp"))
        .spawn()
        .unwrap();
    let start = Instant::now();
    while f.daemon.as_mut().unwrap().try_wait().unwrap().is_none() {
        assert!(
            terminal.try_wait().unwrap().is_none(),
            "terminal stopped during move"
        );
        assert!(start.elapsed() < Duration::from_secs(65));
        std::thread::sleep(Duration::from_millis(50));
    }
    f.stopped();
    fs::remove_file(f.root.join("agent/hold")).unwrap();
    f.start();
    assert!(terminal.wait().unwrap().success());
    f.stopped();
}

// daemon-endpoint-proof.test.ts and daemon-workers.test.ts: refused hellos
// consume no further input, even when another frame is already buffered.
#[test]
fn refuses_wrong_proofs_and_closes_unfinished_handshakes_at_shutdown() {
    let mut f = Fixture::new("proof");
    f.start();
    f.client("proof");
    f.stopped();
}
