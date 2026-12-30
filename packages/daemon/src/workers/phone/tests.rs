use super::*;
use crate::{devices::pairing, relay::Bridge};
use std::sync::mpsc;
use tokio::sync::oneshot;

struct Queue {
    instance: Instance,
    state: State,
    registry: Registry,
    root: PathBuf,
}

impl Drop for Queue {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

impl Queue {
    fn new() -> Self {
        let root = std::env::temp_dir().join(proof::uuid().unwrap());
        std::fs::create_dir(&root).unwrap();
        let instance = Instance::claim(&root.join("agent")).unwrap().unwrap();
        let mut state = State::load(&instance.dir).unwrap();
        state.register("ws", root.to_str().unwrap(), false).unwrap();
        for node in ["a".repeat(64), "b".repeat(64)] {
            let hash = pairing::secret_hash(&node);
            state
                .issue_pairing(
                    &object! {"type":"pair_request","id":"pair","workspaceName":"ws"},
                    &hash,
                )
                .unwrap();
            state
                .admit_phone(
                    &node,
                    &pairing::Request {
                        workspace: "ws".into(),
                        label: None,
                        secret_hash: Some(hash),
                        direct_only: false,
                        capability: None,
                    },
                    || true,
                )
                .unwrap();
        }
        Self {
            instance,
            state,
            registry: Registry::default(),
            root,
        }
    }

    fn open(&mut self, node: &str, id: &str) -> oneshot::Receiver<Result<Bridge, Value>> {
        let auth = self
            .state
            .devices
            .authority(node, &self.state.workspaces[0])
            .unwrap();
        let target = if id == "last" {
            object! {"target":"last"}
        } else {
            object! {"target":"new","sessionId":id}
        };
        let (reply, result) = oneshot::channel();
        let open = Conversation::for_queue_test(&self.state, auth, target, reply);
        self.registry.open_phone(
            &self.instance,
            &self.state,
            &object! {"toolsBlockedBy":vec![],"denyTools":vec![]},
            open,
        );
        result
    }

    // No Node launcher is configured: replace the failed lookups with gates
    // before ticking, then settle exactly one worker slot at a time.
    fn hold(&mut self, id: &str) -> mpsc::Sender<()> {
        let prep = self
            .registry
            .preparing
            .iter_mut()
            .find(|p| p.requested.as_deref() == Some(id))
            .unwrap();
        let (release, wait) = mpsc::channel();
        let task = thread::spawn(move || {
            let _ = wait.recv_timeout(Duration::from_secs(10));
            None
        });
        assert!(
            std::mem::replace(&mut prep.task, task)
                .join()
                .unwrap()
                .is_none()
        );
        release
    }

    fn tick(&mut self) {
        self.registry
            .prepared_phones(&self.instance, &mut self.state, &Peers::default());
    }

    fn release(&mut self, gate: mpsc::Sender<()>) {
        gate.send(()).unwrap();
        let start = Instant::now();
        while !self.registry.preparing.iter().any(|p| p.task.is_finished()) {
            assert!(start.elapsed() < Duration::from_secs(5));
            thread::yield_now();
        }
        self.tick();
    }
}

#[test]
fn oldest_eligible_open_skips_a_busy_id_without_reselecting_last() {
    let mut q = Queue::new();
    let node = "a".repeat(64);
    let auth = q
        .state
        .devices
        .authority(&node, &q.state.workspaces[0])
        .unwrap();
    assert!(q.state.remember_phone_session(&auth, "busy"));
    let _opens: Vec<_> = ["busy", "two", "three", "four", "last", "next", "later"]
        .iter()
        .map(|id| q.open(&node, id))
        .collect();
    assert_eq!(q.registry.preparing.len(), 4);
    assert_eq!(q.registry.deferred_phones.len(), 3);
    let busy = q.hold("busy");
    let two = q.hold("two");
    let _three = q.hold("three");
    let _four = q.hold("four");
    assert!(q.state.remember_phone_session(&auth, "changed"));
    q.release(two);
    let _next = q.hold("next");
    assert_eq!(q.registry.preparing.len(), 4);
    assert_eq!(q.registry.deferred_phones.len(), 2);
    q.release(busy);
    let last = q.registry.preparing.last().unwrap();
    assert_eq!(last.requested.as_deref(), Some("busy"));
    assert_eq!(
        last.open.as_ref().unwrap().target.string("target"),
        Some("last")
    );
    assert_eq!(q.registry.deferred_phones.len(), 1);
    assert_eq!(
        q.registry.deferred_phones[0].requested.as_deref(),
        Some("later")
    );
}

#[test]
fn cancellation_and_revocation_discard_waiters_even_before_a_slot_opens() {
    let mut q = Queue::new();
    let node = "a".repeat(64);
    let revoked = "b".repeat(64);
    let mut held = Vec::new();
    for id in ["one", "two", "three", "four"] {
        held.push((q.open(&node, id), q.hold(id)));
    }
    let cancelled = q.open(&node, "cancelled");
    let mut stale = q.open(&revoked, "stale");
    let _next = q.open(&node, "next");
    assert!(q.registry.reserved("cancelled") && q.registry.reserved("stale"));
    drop(cancelled);
    q.state
        .revoke(&object! {"type":"client_revoke","id":"revoke","clientNodeId":revoked})
        .unwrap();
    q.tick();
    assert!(!q.registry.reserved("cancelled") && !q.registry.reserved("stale"));
    assert!(
        matches!(stale.try_recv(), Ok(Err(reply)) if reply.string("outcome") == Some("workspace_unregistered"))
    );
    assert_eq!(q.registry.deferred_phones.len(), 1);
    q.release(held.pop().unwrap().1);
    assert!(q.registry.deferred_phones.is_empty());
    assert_eq!(
        q.registry.preparing.last().unwrap().requested.as_deref(),
        Some("next")
    );
    assert!(q.registry.workers.is_empty());
}
