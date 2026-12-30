//! Completion pushes can outlive their stream, but not the hosted session,
//! workspace registration or grant. A sibling log in the worker is not enough.
use crate::{
    Host,
    control::{Id, error},
    devices::pairing::Authority,
    journal, store,
    wire::{Value, object},
    workers,
};
use std::{
    collections::{HashMap, VecDeque},
    ffi::OsString,
    path::Path,
    thread,
};

const LIMIT: usize = 8;
const MANAGED_RELAY: &str = "https://us-central1-volt-3fae7.cloudfunctions.net/pushRelay/";

#[derive(Default)]
pub struct Push {
    managed: bool,
    worker_workspaces: HashMap<Id, String>,
    served: HashMap<(Id, String, String), Authority>,
    delivered: HashMap<String, VecDeque<String>>,
    pending: Vec<Pending>,
}

pub(crate) enum Purpose {
    Deliver(Authority, String, Vec<Value>),
    Revoke(Vec<Value>),
}

struct Pending {
    from: Id,
    id: String,
    node: String,
    purpose: Purpose,
    task: thread::JoinHandle<Option<Value>>,
}

fn notification_metadata(note: &Value) -> Option<(&str, &str)> {
    let event = note.string("eventId").filter(|s| {
        !s.is_empty()
            && s.len() <= 512
            && !s.contains(['/', '\\'])
            && !s.chars().any(|c| c.is_control() || c.is_whitespace())
    })?;
    let kind = note.string("kind").filter(|kind| {
        matches!(
            *kind,
            "conversation_completed" | "plan_ready" | "work_finished" | "host_notice"
        )
    })?;
    Some((event, kind))
}

impl Push {
    pub fn configure(&mut self, url: Option<OsString>) {
        // Match usesManagedPushRelay: append the slash before parsing and compare
        // the entire normalized URL, including the function path, not the origin.
        self.managed = url.is_none_or(|value| {
            let Ok(mut base) = value.into_string() else {
                return false;
            };
            if !base.ends_with('/') {
                base.push('/');
            }
            base.parse::<iroh::RelayUrl>()
                .is_ok_and(|url| url.as_str() == MANAGED_RELAY)
        });
    }

    // Even a worker that has never served a phone has an assigned workspace.
    pub fn worker_opened(&mut self, worker: Id, open: &Value) {
        if let Some(workspace) = open
            .get("spec")
            .and_then(|spec| spec.get("workspace"))
            .and_then(|ws| ws.string("name"))
        {
            self.worker_workspaces.insert(worker, workspace.to_owned());
        }
    }

    pub fn worker_closed(&mut self, worker: Id) {
        self.worker_workspaces.remove(&worker);
    }

    fn refusal(
        &self,
        dir: &Path,
        from: Id,
        request: &Value,
        code: &'static str,
        message: &'static str,
    ) -> Value {
        // Refusals precede the adapter's control schema check. Never copy the
        // notification, its claimed workspace or unvalidated identifiers.
        let mut details = object! {"code":code};
        if let Some(node) = request.string("clientNodeId").filter(|s| {
            s.len() == 64
                && s.bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        }) {
            details.set("clientNodeId", node);
        }
        if let Some(sid) = request
            .string("sessionId")
            .filter(|s| workers::valid_session(s))
        {
            details.set("sessionId", sid);
        }
        if let Some((event, kind)) = request.get("notification").and_then(notification_metadata) {
            details.set("eventId", event);
            details.set("kind", kind);
        }
        journal::activity(
            dir,
            "push_notification_refused",
            self.worker_workspaces.get(&from).map(String::as_str),
            Some(details),
            Some(message),
        );
        error(request.string("id").unwrap(), code, message)
    }

    pub fn served(&mut self, worker: Id, sid: &str, auth: &Authority) {
        self.served
            .insert((worker, sid.to_owned(), auth.node.clone()), auth.clone());
    }

    // Forget this pairing at commit, not when its delayed cleanup runs. The
    // same node may have paired again while a writer was releasing its log.
    pub fn revoke(&mut self, node: &str) {
        self.served.retain(|(_, _, client), _| client != node);
        self.delivered.remove(node);
    }

    pub fn busy(&self) -> bool {
        !self.pending.is_empty()
    }
}

impl Host {
    pub fn visible_push_delivery(&self) -> Option<&'static str> {
        self.phones.push.managed.then(|| self.push_delivery())
    }

    pub fn notify(&mut self, from: Id, request: Value) {
        let id = request.string("id").unwrap();
        let peer = &self.peers[&from];
        let push = &self.phones.push;
        let refuse = |code, message| {
            peer.send(push.refusal(&self.instance.dir, from, &request, code, message));
        };
        let (Some(node), Some(sid), Some(note)) = (
            request.string("clientNodeId"),
            request.string("sessionId"),
            request.get("notification"),
        ) else {
            return refuse("invalid_request", "Invalid notification");
        };
        let Some((event, kind)) = notification_metadata(note) else {
            return refuse("invalid_request", "Invalid notification");
        };
        if !self.workers.hosts(from, sid) {
            return refuse("not_hosted", "the worker does not host that conversation");
        }
        let Some(auth) = push.served.get(&(from, sid.into(), node.into())) else {
            return refuse("not_served", "the conversation served no such phone");
        };
        if self.state.phone_workspace(auth).is_none() {
            return refuse("not_current", "the worker no longer serves its workspace");
        }
        if note.string("sessionId").is_some_and(|s| s != sid) {
            return refuse(
                "session_mismatch",
                "notification session does not match relay session",
            );
        }
        if note
            .string("workspaceName")
            .is_some_and(|w| w != auth.workspace)
        {
            return refuse(
                "workspace_mismatch",
                "notification workspace does not match relay workspace",
            );
        }
        if self
            .phones
            .tickets
            .address
            .as_ref()
            .is_none_or(|a| note.string("hostNodeId") != Some(&a.id.to_string()))
        {
            return refuse("invalid_request", "Invalid notification");
        }
        let respond = |status| {
            peer.send(object! {"type":"relay_push_delivery_result","id":id,"status":status})
        };
        if push
            .delivered
            .get(node)
            .is_some_and(|ids| ids.iter().any(|e| e == event))
            || push.pending.iter().any(|p| {
                p.node == node && matches!(&p.purpose, Purpose::Deliver(_, e, _) if e == event)
            })
        {
            journal::activity(
                &self.instance.dir,
                "push_notification_deduplicated",
                Some(&auth.workspace),
                Some(object! {"clientNodeId":node,"eventId":event,"kind":kind}),
                None,
            );
            return respond("duplicate");
        }
        let targets = self.state.devices.targets(node);
        if !targets
            .iter()
            .any(|t| t.get("enabled") == Some(&Value::Bool(true)))
        {
            journal::activity(
                &self.instance.dir,
                "push_notification_skipped",
                Some(&auth.workspace),
                Some(
                    object! {"clientNodeId":node,"eventId":event,"kind":kind,"reason":"no_push_target"},
                ),
                None,
            );
            return respond("no_push_target");
        }
        if push.pending.len() >= LIMIT {
            return respond("failed");
        }
        let delivery = Purpose::Deliver(auth.clone(), event.to_owned(), targets.to_vec());
        self.dispatch_push(from, request, targets.to_vec(), delivery);
    }

    pub fn dispatch_push(
        &mut self,
        from: Id,
        request: Value,
        targets: Vec<Value>,
        purpose: Purpose,
    ) {
        let id = request.string("id").unwrap().to_owned();
        if targets.is_empty()
            && let Purpose::Revoke(endpoints) = purpose
        {
            return self.finish_revocation(from, id, endpoints);
        }
        let command = self.workers.command.clone();
        let agent = self.instance.dir.parent().unwrap().to_owned();
        let node = request.string("clientNodeId").unwrap().to_owned();
        let mut input = object! {"request":request,"targets":targets};
        if let Purpose::Deliver(auth, _, _) = &purpose {
            input.set("workspace", auth.workspace.as_str());
        }
        if self.phones.push.managed
            && self.phones.tickets.managed()
            && let Some(credential) = self.state.settings.get("relayCredential")
        {
            input.set("access",object!{"accessToken":credential.string("accessToken").unwrap(),"accessTokenExpiresAt":credential.get("accessTokenExpiresAt").unwrap().clone()});
        }
        let task = thread::spawn(move || store::push(&command, &agent, input));
        self.phones.push.pending.push(Pending {
            from,
            id,
            node,
            purpose,
            task,
        });
    }

    pub fn finish_pushes(&mut self) {
        let push = &mut self.phones.push;
        push.served.retain(|(worker, sid, _), auth| {
            self.workers.hosts(*worker, sid) && self.state.phone_workspace(auth).is_some()
        });
        while let Some(i) = self
            .phones
            .push
            .pending
            .iter()
            .position(|p| p.task.is_finished())
        {
            let Pending {
                from,
                id,
                node,
                purpose,
                task,
            } = self.phones.push.pending.swap_remove(i);
            let output = task.join().ok().flatten().unwrap_or(Value::Null);
            let (auth, event, targets) = match purpose {
                Purpose::Deliver(auth, event, targets) => (auth, event, targets),
                Purpose::Revoke(endpoints) => {
                    let mut details =
                        object! {"clientNodeId":node,"remainingLifetimeBound":"relay_target_ttl"};
                    for key in ["attempted", "revoked", "alreadyAbsent", "failed", "skipped"] {
                        if let Some(Value::Number(count)) = output.get(key) {
                            details.set(key, *count);
                        }
                    }
                    let failure = match (details.get("failed"), details.get("skipped")) {
                        (Some(Value::Number(0)), Some(Value::Number(0))) => None,
                        (Some(_), Some(_)) => Some(
                            "remote push-target cleanup incomplete; relay TTL remains the lifetime bound",
                        ),
                        _ => Some(
                            "remote push-target cleanup failed; relay TTL remains the lifetime bound",
                        ),
                    };
                    journal::activity(
                        &self.instance.dir,
                        "push_targets_revoked",
                        None,
                        Some(details),
                        failure,
                    );
                    self.finish_revocation(from, id, endpoints);
                    continue;
                }
            };
            let mut status = output.string("status").unwrap_or("failed");
            if self.state.phone_workspace(&auth).is_some() {
                match status {
                    "sent" => {
                        let ids = self.phones.push.delivered.entry(node).or_default();
                        ids.push_back(event);
                        if ids.len() > 1000 {
                            ids.pop_front();
                        }
                    }
                    "invalid_target" => {
                        if output.string("invalidTarget").is_none_or(|target| {
                            self.state
                                .invalidate_target(&node, &targets, target)
                                .is_err()
                        }) {
                            status = "failed";
                        }
                    }
                    _ => status = "failed",
                }
            }
            let mut details = output.get("details").cloned().unwrap_or_else(|| object! {});
            details.set("clientNodeId", auth.node);
            journal::activity(
                &self.instance.dir,
                "push_notification_delivered",
                Some(&auth.workspace),
                Some(details),
                match status {
                    "sent" => None,
                    "invalid_target" => Some("push target is invalid or unregistered"),
                    _ => Some("failed"),
                },
            );
            if let Some(peer) = self.peers.get(&from) {
                peer.send(object! {"type":"relay_push_delivery_result","id":id,"status":status});
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{proof, wire};
    use std::{env, fs};

    #[test]
    fn managed_push_requires_the_normalized_function_url() {
        let mut push = Push::default();
        push.configure(None);
        assert!(push.managed);
        for url in [
            MANAGED_RELAY,
            MANAGED_RELAY.trim_end_matches('/'),
            "https://US-CENTRAL1-VOLT-3FAE7.CLOUDFUNCTIONS.NET:443/pushRelay/",
        ] {
            push.configure(Some(url.into()));
            assert!(push.managed, "{url}");
        }
        for url in [
            "",
            "not a url",
            "https://us-central1-volt-3fae7.cloudfunctions.net/pushRelay/child",
            "https://us-central1-volt-3fae7.cloudfunctions.net/pushRelay?custom=1",
            "https://us-central1-volt-3fae7.cloudfunctions.net/pushRelay#custom",
            "https://user@us-central1-volt-3fae7.cloudfunctions.net/pushRelay",
            "http://127.0.0.1:8080/",
        ] {
            push.configure(Some(url.into()));
            assert!(!push.managed, "{url}");
        }
    }

    #[test]
    fn refusal_audits_worker_workspace_and_only_safe_notification_metadata() {
        let dir = env::temp_dir().join(proof::uuid().unwrap());
        fs::create_dir(&dir).unwrap();
        let mut push = Push::default();
        let workspace = object! {"name":"assigned","path":"/private/path"};
        push.worker_opened(1, &object! {"spec":object! {"workspace":workspace}});
        let node = "b".repeat(64);
        let note = object! {
            "eventId":"e-1","kind":"conversation_completed","workspaceName":"private-claim",
            "sessionId":"private-claim","title":"private-title","body":"private-body"
        };
        let mut request = object! {"id":"private-id","sessionId":"s-1","clientNodeId":node.as_str(),"notification":note};
        let message = "the worker does not host that conversation";
        let reply = push.refusal(&dir, 1, &request, "not_hosted", message);
        push.worker_closed(1);
        request.set("clientNodeId", "private-client");
        request.set("sessionId", "/private/session");
        request.set(
            "notification",
            object! {"eventId":"/private/event","kind":"conversation_completed"},
        );
        push.refusal(&dir, 1, &request, "invalid_request", "Invalid notification");
        let audit = fs::read_to_string(dir.join("audit.jsonl")).unwrap();
        let log = fs::read_to_string(dir.join("voltd.log")).unwrap();
        fs::remove_dir_all(dir).unwrap();
        assert_eq!(reply.string("code"), Some("not_hosted"));
        assert_eq!(reply.string("message"), Some(message));
        assert!(!audit.contains("private") && !log.contains("private"));
        let mut records = audit.lines().map(|line| wire::parse(line).unwrap());
        let event = records.next().unwrap();
        assert_eq!(event.string("type"), Some("push_notification_refused"));
        assert_eq!(event.string("clientNodeId"), Some(node.as_str()));
        assert_eq!(event.string("workspace"), Some("assigned"));
        assert!(event.get("success") == Some(&Value::Bool(false)));
        assert_eq!(event.string("error"), Some(message));
        let expected = object! {"code":"not_hosted","sessionId":"s-1","eventId":"e-1","kind":"conversation_completed"};
        assert!(event.get("details") == Some(&expected));
        let invalid = records.next().unwrap();
        assert!(invalid.get("workspace").is_none());
        assert!(invalid.get("clientNodeId").is_none());
        assert!(invalid.get("details") == Some(&object! {"code":"invalid_request"}));
    }
}
