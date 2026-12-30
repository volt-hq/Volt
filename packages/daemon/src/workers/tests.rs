//! Ports of worker-registry.test.ts. A process holds the real job/group;
//! drive the registry at its message boundary and advance only its deadlines.
mod checkout;
mod findings;
mod retirement;
use super::*;
use crate::{changes::Service, transport::Listener, wire};
use std::{
    env, fs,
    io::{BufReader, Read},
    sync::mpsc,
};

#[test]
fn idle_fixture() {
    if env::var_os("VOLT_TEST_HOLD_WORKER").is_some() {
        std::thread::park_timeout(Duration::from_secs(60));
    }
}

struct Fixture {
    instance: Instance,
    state: State,
    registry: Registry,
    peers: Peers,
    changes: Service,
    messages: BufReader<Box<dyn Read>>,
    root: PathBuf,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        for worker in &mut self.registry.workers {
            worker.force_stop();
            let _ = worker.process.wait();
        }
        self.peers.clear();
        let _ = fs::remove_dir_all(&self.root);
    }
}

impl Fixture {
    fn new() -> Self {
        let root = env::temp_dir().join(proof::uuid().unwrap());
        fs::create_dir(&root).unwrap();
        fs::create_dir(root.join("workspace")).unwrap();
        let instance = Instance::claim(&root.join("agent")).unwrap().unwrap();
        let state = State::load(&instance.dir).unwrap();
        let changes = Service::load(&instance.dir, &[]).unwrap();
        let registry = Registry {
            command: vec![
                env::current_exe().unwrap().into_os_string(),
                "--exact".into(),
                "workers::tests::idle_fixture".into(),
            ],
            ..Default::default()
        };
        let listener = Listener::bind(&instance.socket).unwrap();
        #[cfg(windows)]
        let client = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&instance.socket)
            .unwrap();
        #[cfg(unix)]
        let client = std::os::unix::net::UnixStream::connect(&instance.socket).unwrap();
        let (tx, _rx) = mpsc::sync_channel(16);
        let peer = Peer::greet(1, listener.accept().unwrap(), tx).unwrap();
        let mut f = Self {
            instance,
            state,
            changes,
            registry,
            peers: HashMap::from([(1, peer)]),
            messages: BufReader::new(Box::new(client)),
            root,
        };
        assert_eq!(f.message().string("type"), Some("hello_challenge"));
        f.open("s1");
        f.registry.workers[0].connection = Some(1);
        f
    }
    fn message(&mut self) -> Value {
        wire::frame(&mut self.messages, wire::MAX_LINE)
            .unwrap()
            .unwrap()
    }
    fn open_request(&self, sid: &str) -> Value {
        let mut env = object! {"VOLT_TEST_HOLD_WORKER":"yes", "WT_SESSION":"opener"};
        if let Ok(root) = env::var("SystemRoot") {
            env.set("SystemRoot", root);
        }
        let spawn = object! {"cwd":self.root.join("workspace").to_str().unwrap(),"env":env,"persist":true,"config":object! {},"session":object! {}};
        object! {"id":sid,"type":"conversation_open","target":object! {"kind":"new","sessionId":sid},"clientKey":"test","spawn":spawn}
    }
    fn open(&mut self, sid: &str) {
        let request = self.open_request(sid);
        if let Err(e) =
            self.registry
                .open(&self.instance, &mut self.state, &self.peers, 1, &request)
        {
            panic!("{e}");
        }
    }
    fn report(&mut self, req: Value) -> Value {
        if req
            .string("type")
            .is_some_and(|kind| kind.starts_with("worker_worktree_"))
        {
            let mut host = self.take_host();
            host.peers.get_mut(&1).unwrap().role = Some("worker".into());
            host.request(1, req);
            let deadline = Instant::now() + Duration::from_secs(30);
            loop {
                host.poll_checkouts();
                if !host.workers.checkouts.busy() {
                    break;
                }
                assert!(Instant::now() < deadline);
                std::thread::sleep(Duration::from_millis(2));
            }
            self.state = host.state;
            self.registry = host.workers;
            self.peers = host.peers;
            return self.message();
        }
        self.registry
            .report(&mut self.state, &mut self.changes, &self.peers, 1, &req)
    }
    fn ready(&mut self, sid: &str) {
        let reference = object! {"sessionDirectory":self.root.to_str().unwrap(), "sessionId":sid,"storeId":"db","sessionGeneration":"gen"};
        let reply = self.report(
            object! {"type":"worker_ready","id":"r","sessionId":sid,"sessionRef":reference},
        );
        assert_eq!(reply.string("type"), Some("ok"));
        assert_eq!(self.message().string("type"), Some("conversation_opened"));
    }
    fn tick(&mut self) {
        self.registry.tick(
            &self.instance,
            &mut self.state,
            &mut self.peers,
            Duration::from_secs(1800),
        );
    }
    fn take_host(&mut self) -> crate::Host {
        let (events, _inbox) = mpsc::sync_channel(16);
        crate::Host {
            instance: Instance::claim(&self.root.join("host")).unwrap().unwrap(),
            state: State::load(&self.instance.dir).unwrap(),
            changes: Service::load(&self.instance.dir, &[]).unwrap(),
            peers: std::mem::take(&mut self.peers),
            phones: Default::default(),
            readings: vec![],
            reviews: vec![],
            inventory: vec![],
            removals: vec![],
            workers: std::mem::take(&mut self.registry),
            events,
            stopping: None,
            awake: Default::default(),
            environment: object! {},
            policy: object! {},
        }
    }
}

#[test]
fn drain_admits_worker_exit_but_no_other_worker_requests() {
    let mut f = Fixture::new();
    f.ready("s1");
    f.peers.get_mut(&1).unwrap().role = Some("worker".into());
    let mut host = f.take_host();
    host.begin_stopping("cli");
    host.request(
        1,
        object! {"id":"a","type":"worker_activity","activeSessionIds":vec![Value::from("s1")]},
    );
    host.request(
        1,
        object! {"id":"b","type":"worker_released","sessionId":"s1"},
    );
    host.request(1, object! {"id":"c","type":"worker_host_request","sessionId":"s1","request":object!{"kind":"input","title":"test"}});
    host.request(
        1,
        object! {"id":"d","type":"worker_exit","reason":"stopped"},
    );
    f.registry = host.workers;
    f.peers = host.peers;
    assert_eq!(f.message().string("type"), Some("worker_stop"));
    for id in ["a", "b", "c"] {
        let reply = f.message();
        assert_eq!(reply.string("id"), Some(id));
        assert_eq!(reply.string("code"), Some("shutting_down"));
    }
    assert_eq!(f.message().string("type"), Some("worker_exit_result"));
    let group = &f.registry.workers[0].sessions[0];
    assert_eq!(group.id, "s1");
    assert!(!group.active);
}

#[test]
fn reports_activity_per_log_but_retains_the_whole_group() {
    let mut f = Fixture::new();
    f.ready("s1");
    let ws = f.registry.workers[0].workspace.clone();
    let group = &mut f.registry.workers[0].sessions[0];
    let parent = group.reference("s1").unwrap().clone();
    let mut child = parent.clone();
    child.set("sessionId", "child");
    group.claims.push(Claim {
        id: "child".into(),
        active: false,
        reference: Some(child.clone()),
    });
    f.report(
        object! {"id":"a","type":"worker_activity","activeSessionIds":vec![Value::from("child")]},
    );
    let state = |log| f.registry.runtime(&ws, log).unwrap().0;
    assert!(state(&parent) == object! {"state":"detached","activity":"idle"});
    assert!(state(&child) == object! {"state":"detached","activity":"running"});
    child.set("sessionGeneration", "other");
    assert!(f.registry.runtime(&ws, &child).is_none());
    f.registry.relays = Relays::default();
    f.registry
        .tick(&f.instance, &mut f.state, &mut f.peers, Duration::ZERO);
    assert!(f.registry.hosts(1, "s1"));
}

#[test]
fn refused_claims_are_audited_once_per_session_per_worker() {
    let mut f = Fixture::new();
    f.ready("s1");
    for sid in ["unknown", "unknown", "missing", "unknown"] {
        let result = f.report(object! {"type":"worker_hosts","id":"m","kind":"child","parentSessionId":"s1","sessionId":sid});
        assert_eq!(result.string("code"), Some("not_found"));
    }
    let audit = fs::read_to_string(f.instance.dir.join("audit.jsonl")).unwrap();
    let claims: Vec<_> = audit
        .lines()
        .filter_map(wire::parse)
        .filter(|e| e.string("type") == Some("worker_hosts"))
        .collect();
    assert_eq!(claims.len(), 2);
    for (event, sid) in claims.iter().zip(["unknown", "missing"]) {
        let details = event.get("details").unwrap();
        assert_eq!(details.string("sessionId"), Some(sid));
        assert_eq!(details.string("parentSessionId"), Some("s1"));
    }
}

#[test]
#[ignore = "needs the source checkout's Volt SessionManager and Node"]
fn exclusive_worker_can_claim_only_its_workspaces_stored_sessions() {
    let mut f = Fixture::new();
    fs::create_dir(f.root.join("elsewhere")).unwrap();
    let agent = f.instance.dir.parent().unwrap();
    let seed = Command::new("node")
        .args([
            "--conditions=volt-source",
            "tests/client.mjs",
            "seed-claims",
        ])
        .arg(agent)
        .env("VOLT_CODING_AGENT_DIR", agent)
        .env("VOLT_SYSTEM_TEMP_DIR", agent.join("tmp"))
        .output()
        .unwrap();
    assert!(
        seed.status.success(),
        "{}",
        String::from_utf8_lossy(&seed.stderr)
    );
    let data = wire::parse(String::from_utf8(seed.stdout).unwrap().trim()).unwrap();
    let reference = data.get("local").unwrap();
    let sid = reference.string("sessionId").unwrap();
    let cwd = f.root.join("workspace");
    let spawn = object! {"cwd":cwd.to_str().unwrap(),"env":object!{"VOLT_TEST_HOLD_WORKER":"yes"},"persist":false,"config":object!{},"session":object!{}};
    let mut request = object! {"id":"open","type":"conversation_open","target":object!{"kind":"new"},"clientKey":"owner","spawn":spawn};
    f.registry
        .open(&f.instance, &mut f.state, &f.peers, 1, &request)
        .unwrap_or_else(|e| panic!("{e}"));
    f.registry.workers[0].connection = None;
    f.registry.workers[1].connection = Some(1);
    let parent = f.registry.workers[1].sessions[0].id.clone();
    let result = f.report(object! {"type":"worker_ready","id":"ready","sessionId":parent.as_str()});
    assert_eq!(result.string("type"), Some("ok"));
    assert_eq!(f.message().string("type"), Some("conversation_opened"));
    f.registry.command = vec![data.string("node").unwrap().into()];
    let claim = |id: &str| object! {"type":"worker_hosts","id":"m","kind":"moved","parentSessionId":parent.as_str(),"sessionId":id};
    let other = data.get("other").unwrap().string("sessionId").unwrap();
    assert_eq!(f.report(claim(other)).string("code"), Some("not_found"));
    assert_eq!(f.report(claim(sid)).string("type"), Some("ok"));
    let group = &f.registry.workers[1].sessions[0];
    assert!(group.reference(&parent).is_none());
    assert!(group.reference(sid) == Some(reference));
    request.set("target", object! {"kind":"session","sessionId":sid});
    request.set("clientKey", "other");
    let denied = f
        .registry
        .open(&f.instance, &mut f.state, &f.peers, 1, &request)
        .unwrap_err();
    assert_eq!(denied.string("code"), Some("conversation_in_use"));
    request.set("clientKey", "owner");
    f.registry
        .open(&f.instance, &mut f.state, &f.peers, 1, &request)
        .unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(
        f.message().string("sessionDir"),
        reference.string("sessionDirectory")
    );
    checkout::repository(&cwd);
    let created = f.report(object! {"type":"worker_worktree_create","id":"c","worktreeName":"claimed","cwd":cwd.to_str().unwrap(),"sessionId":sid});
    let path = created
        .get("worktree")
        .and_then(|v| v.string("path"))
        .unwrap_or_else(|| panic!("{created}"));
    assert!(f.state.checkout(path).unwrap().get("createdBySessionRef") == Some(reference));
    let generation = f.registry.workers[1].workspace.generation;
    f.registry.close_conversation(&f.peers, generation, sid);
    let close = f.message();
    assert_eq!(close.string("sessionId"), Some(parent.as_str()));
    assert_eq!(close.string("reason"), Some("authority"));
}

#[test]
fn releases_different_opens_after_failure_prompt_or_share_timeout() {
    for reason in ["timeout", "prompt", "failure"] {
        let mut f = Fixture::new();
        f.open("s1");
        f.open("s2");
        assert_eq!(f.registry.status().len(), 1);
        match reason {
            "timeout" => f.registry.workers[0].sessions[0].started -= Duration::from_secs(5),
            "prompt" => {
                let question = object! {"type":"worker_host_request","id":"prompt","sessionId":"s1","request":object!{"kind":"input","title":"Name?"}};
                assert!(f.registry.ask(&f.peers, 1, &question).is_none());
            }
            _ => {
                f.report(object! {"type":"worker_open_failed","id":"r","sessionId":"s1","message":"busy"});
            }
        }
        f.tick();
        let workers = f.registry.status();
        let second = workers
            .iter()
            .find(|w| w.get("sessionIds") == Some(&Value::Array(vec!["s2".into()])));
        assert!(
            second.is_some_and(|w| w.string("workerId") != Some(&f.registry.workers[0].id)),
            "{reason}"
        );
        if reason == "failure" {
            for _ in 0..2 {
                assert_eq!(f.message().string("code"), Some("open_failed"));
            }
        }
    }
}

#[test]
fn releasing_the_last_ready_group_never_reassigns_dispatched_opens() {
    for prompt in [false, true] {
        let mut f = Fixture::new();
        f.ready("s1");
        for id in ["s2", "s3"] {
            f.open(id);
            let open = f.message();
            assert_eq!(open.string("type"), Some("worker_open"));
            assert_eq!(
                open.get("spec")
                    .unwrap()
                    .get("session")
                    .unwrap()
                    .string("sessionId"),
                Some(id)
            );
        }
        f.registry.relays = Relays::default();
        let released = f.report(object! {"type":"worker_released","id":"release","sessionId":"s1"});
        assert_eq!(released.string("type"), Some("ok"));
        if prompt {
            let question = object! {"type":"worker_host_request","id":"prompt","sessionId":"s2","request":object!{"kind":"input","title":"Name?"}};
            assert!(f.registry.ask(&f.peers, 1, &question).is_none());
            assert_eq!(
                f.message().string("type"),
                Some("conversation_host_request")
            );
        } else {
            f.registry.workers[0].sessions[0].started -= Duration::from_secs(5);
        }
        f.tick();
        let workers = f.registry.status();
        assert_eq!(
            workers.len(),
            1,
            "a routed open must never be launched a second time"
        );
        assert_eq!(workers[0].string("state"), Some("live"));
        assert_eq!(
            workers[0].get("sessionIds").unwrap().to_string(),
            r#"["s2","s3"]"#
        );
        f.ready("s3");
        f.ready("s2");
    }
}

#[test]
fn replacement_waits_for_the_old_generation_without_blocking_the_reply() {
    for kind in ["conversation_open", "project_trust_preflight"] {
        let mut f = Fixture::new();
        f.ready("s1");
        let next = f.root.join("replacement");
        fs::create_dir(&next).unwrap();
        // Separate the state transition from retirement as workspace_register
        // does; a worker can still hold its old cwd open on Windows.
        let old = f.state.remove("workspace").unwrap();
        let replacement = f
            .state
            .register(&old.name, next.to_str().unwrap(), false)
            .unwrap();
        assert_ne!(replacement.generation, old.generation);
        f.registry.unregister(&f.peers, 1, "replace", &old);
        assert_eq!(f.message().string("reason"), Some("authority"));
        let spawn = object! {"cwd":next.to_str().unwrap(),"env":object!{"VOLT_TEST_HOLD_WORKER":"yes"},"persist":true,"config":object!{},"session":object!{}};
        let mut request = object! {"id":"new","type":kind,"spawn":spawn,"clientKey":"tui"};
        if kind == "conversation_open" {
            request.set("target", object! {"kind":"new"});
        }
        f.registry
            .open(&f.instance, &mut f.state, &f.peers, 1, &request)
            .unwrap_or_else(|e| panic!("{e}"));
        f.tick();
        assert_eq!(f.registry.status().len(), 1, "do not admit while fenced");
        assert_eq!(f.registry.status()[0].string("state"), Some("retiring"));
        let worker = &mut f.registry.workers[0];
        worker.connection = None;
        worker.force_stop();
        worker.process.wait().unwrap();
        f.tick();
        f.peers[&1].send(object! {"type":"barrier"});
        let reply = f.message();
        assert_eq!(reply.string("type"), Some("ok"));
        assert_eq!(reply.string("id"), Some("replace"));
        assert_eq!(f.registry.status().len(), 1);
        assert_eq!(
            f.registry.workers[0].workspace.generation,
            replacement.generation
        );
        assert_eq!(f.registry.status()[0].string("state"), Some("starting"));
    }
}

#[test]
fn compatible_launch_shares_the_first_worker_within_the_budget() {
    let mut f = Fixture::new();
    f.open("s2");
    f.tick();
    assert_eq!(f.registry.status().len(), 1);
    let reference = object! {"sessionDirectory":f.root.to_str().unwrap(), "sessionId":"s1","storeId":"db","sessionGeneration":"gen"};
    let reply =
        f.report(object! {"type":"worker_ready","id":"r","sessionId":"s1","sessionRef":reference});
    assert_eq!(reply.string("type"), Some("ok"));
    let routed = f.message();
    assert_eq!(routed.string("type"), Some("worker_open"));
    assert_eq!(
        routed
            .get("spec")
            .unwrap()
            .get("session")
            .unwrap()
            .string("sessionId"),
        Some("s2")
    );
    assert_eq!(f.message().string("type"), Some("conversation_opened"));
    f.ready("s2");
    assert!(f.registry.hosts(1, "s1") && f.registry.hosts(1, "s2"));
}

#[test]
fn pending_and_claimed_sessions_must_match_the_requested_store() {
    let mut f = Fixture::new();
    let wrong = f.root.join("workspace");
    let mut request = f.open_request("s1");
    request.set(
        "target",
        object! {"kind":"session","sessionId":"s1","sessionDir":wrong.to_str().unwrap()},
    );
    f.registry
        .open(&f.instance, &mut f.state, &f.peers, 1, &request)
        .unwrap_or_else(|e| panic!("{e}"));
    f.ready("s1");
    assert_eq!(f.message().string("code"), Some("conversation_in_use"));
    let session = &mut f.registry.workers[0].sessions[0];
    let mut reference = session.reference("s1").unwrap().clone();
    reference.set("sessionId", "child");
    session.claims.push(Claim {
        id: "child".into(),
        active: false,
        reference: Some(reference),
    });
    request.set(
        "target",
        object! {"kind":"session","sessionId":"child","sessionDir":wrong.to_str().unwrap()},
    );
    for closing in [false, true] {
        if closing {
            f.registry.workers[0].sessions[0].closing =
                Some(("close".into(), Instant::now(), false));
        }
        let denied = f
            .registry
            .open(&f.instance, &mut f.state, &f.peers, 1, &request)
            .unwrap_err();
        assert_eq!(denied.string("code"), Some("conversation_in_use"));
        assert!(f.registry.waiting.is_empty());
    }
}

#[test]
fn routed_timeout_only_closes_that_group() {
    let mut f = Fixture::new();
    f.ready("s1");
    f.open("s2");
    assert_eq!(f.message().string("type"), Some("worker_open"));
    f.registry.workers[0].sessions[1].started -= Duration::from_secs(90);
    f.tick();
    assert!(f.registry.hosts(1, "s1"));
    assert!(!f.registry.hosts(1, "s2"));
    assert_eq!(f.message().string("type"), Some("error"));
    let close = f.message();
    assert_eq!(close.string("type"), Some("worker_close"));
    assert_eq!(close.string("sessionId"), Some("s2"));
    assert!(close.get("force") == Some(&Value::Bool(true)));
    let ack = f.report(object!{"type":"worker_close_result","id":"ack","closeId":close.string("closeId").unwrap(),"outcome":"closed"});
    assert_eq!(ack.string("type"), Some("ok"));
    f.registry.workers[0].sessions[1]
        .closing
        .as_mut()
        .unwrap()
        .1 -= OPEN_TIMEOUT;
    let failed = f.report(object! {"type":"worker_open_failed","id":"failed","sessionId":"s2"});
    assert_eq!(failed.string("type"), Some("ok"));
    f.tick();
    assert!(f.registry.hosts(1, "s1"));
    assert_eq!(f.registry.workers[0].sessions.len(), 1);
}

#[test]
fn move_requires_a_hosted_source_and_a_stored_destination() {
    let mut f = Fixture::new();
    f.ready("s1");
    let missing = object! {"id":"m", "type":"worker_moved", "from":"s1", "to":"unhosted"};
    assert_eq!(f.report(missing).string("code"), Some("invalid_session"));
    let unknown = object! {"id":"m", "type":"worker_moved", "from":"unhosted", "to":"s1"};
    assert_eq!(f.report(unknown).string("code"), Some("not_hosted"));
}

#[test]
fn sibling_only_retires_a_different_idle_group_1844() {
    let mut f = Fixture::new();
    f.ready("s1");
    f.open("s2");
    assert_eq!(f.message().string("type"), Some("worker_open"));
    f.ready("s2");
    let sibling = object! {"id":"c","type":"worker_hosts","kind":"sibling","parentSessionId":"s2","sessionId":"s1"};
    assert_eq!(f.report(sibling.clone()).string("code"), Some("claimed"));
    f.registry.relays = Relays::default();
    f.report(
        object! {"id":"a","type":"worker_activity","activeSessionIds":vec![Value::from("s1")]},
    );
    assert_eq!(f.report(sibling.clone()).string("code"), Some("claimed"));
    f.report(object! {"id":"a","type":"worker_activity","activeSessionIds":vec![]});
    for (key, value) in [
        ("kind", "child"),
        ("kind", "moved"),
        ("parentSessionId", "s1"),
    ] {
        let mut rejected = sibling.clone();
        rejected.set(key, value);
        assert_eq!(f.report(rejected).string("code"), Some("claimed"));
    }
    for _ in 0..2 {
        assert_eq!(f.report(sibling.clone()).string("code"), Some("retiring"));
    }
    let close = f.message();
    assert_eq!(close.string("sessionId"), Some("s1"));
    assert_eq!(close.string("reason"), Some("retention"));
    assert!(close.get("force") == Some(&Value::Bool(false)));
    f.report(object! {"type":"worker_close_result","id":"done","closeId":close.string("closeId").unwrap(),"outcome":"closed"});
    assert_eq!(f.report(sibling.clone()).string("code"), Some("retiring"));
    f.report(object! {"type":"worker_released","id":"released","sessionId":"s1"});
    assert!(!f.registry.hosts(1, "s1"));
    assert!(f.registry.hosts(1, "s2"));
    // A release no longer blocks claiming; an unknown persistent log still cannot be claimed.
    assert_eq!(f.report(sibling).string("code"), Some("not_found"));
}
