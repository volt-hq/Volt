//! Session browsing never opens a conversation. The two readers (a discovery
//! stream and a worker's active phone relay) use one admission and projection.
use crate::{
    Host,
    control::{Id, error},
    devices::pairing::Authority,
    state::{Workspace, directory, review::Operation, valid_reference},
    store,
    wire::{Value, object},
};
use std::{collections::HashSet, path::Path, thread};
use tokio::sync::oneshot;

mod inventory;
mod management;
pub use inventory::Inventory;

pub const FRAME_BYTES: usize = 4 * 1024 * 1024 - 1;
const MAX_READS: usize = 4;

pub struct Request {
    pub auth: Authority,
    pub query_id: String,
    target: Target,
}

enum Target {
    Discovery(String, oneshot::Sender<Value>),
    Worker {
        worker: Id,
        relay: String,
        id: String,
    },
}

pub struct Reading {
    request: Request,
    params: Value,
    scope: Value,
    task: thread::JoinHandle<Option<Value>>,
}

pub fn query_error(id: &str, code: &str, message: &str) -> Value {
    object! {"type":"query_error","queryId":id,"reason":object!{"code":code,"message":message}}
}

pub fn query_id(frame: &Value) -> Option<&str> {
    if frame.string("type") != Some("query")
        || frame.string("query").is_none()
        || !frame.only(&["type", "queryId", "query", "params", "conversation"])
    {
        return None;
    }
    frame
        .string("queryId")
        .filter(|s| !s.is_empty() && s.len() <= 256 && s.trim() == *s)
}

fn validate(query: &str, params: &Value) -> Result<(), &'static str> {
    if query == "session_contexts" {
        let Some(Value::Array(ids)) = params.get("sessionIds") else {
            return Err("invalid_input");
        };
        let mut seen = HashSet::new();
        if params.only(&["sessionIds"])
            && (1..=64).contains(&ids.len())
            && ids.iter().all(|v| {
                v.text().is_some_and(|s| {
                    (1..=128).contains(&s.len())
                        && s.bytes().all(|b| {
                            b.is_ascii_lowercase() || b.is_ascii_digit() || b"_-".contains(&b)
                        })
                        && seen.insert(s)
                })
            })
        {
            return Ok(());
        }
        return Err("invalid_input");
    }
    if query != "sessions" {
        return Err("unavailable");
    }
    if !params.only(&["limit", "cursor", "scope", "search"])
        || !matches!(
            params.get("limit"),
            None | Some(Value::Number(1..=9007199254740991))
        )
        || params.get("cursor").is_some_and(|v| {
            v.text().is_none_or(|s| {
                s.parse::<u64>()
                    .map_or(true, |n| n > 9007199254740991 || n.to_string() != s)
            })
        })
        || params
            .get("scope")
            .is_some_and(|v| !matches!(v.text(), Some("workspace" | "all")))
        || params.get("search").is_some_and(|v| {
            v.text()
                .is_none_or(|s| !(1..=1024).contains(&s.chars().count()))
        })
    {
        return Err("invalid_input");
    }
    if params.get("scope").is_some() || params.get("search").is_some() {
        return Err("not_allowed");
    }
    Ok(())
}

impl Request {
    pub fn discovery(
        auth: Authority,
        query_id: &str,
        stream_id: String,
        reply: oneshot::Sender<Value>,
    ) -> Self {
        Self {
            auth,
            query_id: query_id.to_owned(),
            target: Target::Discovery(stream_id, reply),
        }
    }

    // The relay, never a field on the query, determines the current session.
    pub fn current<'a>(&self, host: &'a Host) -> Option<(&'a Workspace, Option<&'a str>)> {
        let ws = host.state.phone_workspace(&self.auth)?;
        let current = match &self.target {
            Target::Discovery(_, reply) if !reply.is_closed() => None,
            Target::Worker { worker, relay, .. } => {
                let (auth, sid) = host.workers.relays.authority(*worker, relay)?;
                if auth != &self.auth || !host.workers.hosts(*worker, sid) {
                    return None;
                }
                Some(sid)
            }
            _ => return None,
        };
        (host.stopping.is_none()
            && !host.workers.fenced(&ws.name)
            && directory(&ws.path).as_deref() == Some(&ws.path))
        .then_some((ws, current))
    }

    pub fn send(self, host: &Host, frame: Option<Value>) {
        match self.target {
            Target::Discovery(_, reply) => {
                let _ =
                    reply.send(frame.unwrap_or_else(
                        || object! {"type":"fatal","code":"workspace_unregistered"},
                    ));
            }
            Target::Worker { worker, id, .. } => {
                if let Some(peer) = host.peers.get(&worker) {
                    peer.send(match frame {
                        Some(frame) => {
                            object! {"type":"worker_forward_result","id":id,"frame":frame}
                        }
                        None => error(&id, "revoked", "The relay is no longer current"),
                    });
                }
            }
        }
    }
}

impl Host {
    pub fn forward(&mut self, worker: Id, request: &Value) {
        let id = request.string("id").unwrap();
        let relay = request.string("relayId").unwrap_or_default();
        let Some((auth, _)) = self.workers.relays.authority(worker, relay) else {
            return self.peers[&worker].send(error(id, "not_found", "No active phone relay"));
        };
        let frame = request.get("frame").unwrap_or(&Value::Null);
        // Match ControlRelayFrame. Management-only operations never run on a relay.
        let query_id = match frame.string("type") {
            Some("query")
                if matches!(
                    frame.string("query"),
                    Some("sessions" | "worktrees" | "host_status" | "web_search_status")
                ) =>
            {
                query_id(frame)
            }
            Some(
                "unregister_workspace"
                | "create_worktree"
                | "register_push_target"
                | "request_relay_access"
                | "set_keep_awake"
                | "set_web_search_key"
                | "upload_device_logs",
            ) if frame.only(&[
                "type",
                "intentId",
                "input",
                "expectedOrdinal",
                "conversation",
            ]) =>
            {
                frame
                    .string("intentId")
                    .filter(|s| !s.is_empty() && s.len() <= 256)
            }
            _ => None,
        };
        let Some(query_id) = query_id else {
            return self.peers[&worker].send(error(id, "forbidden", "Unsupported relay request"));
        };
        let request = Request {
            auth: auth.clone(),
            query_id: query_id.to_owned(),
            target: Target::Worker {
                worker,
                relay: relay.to_owned(),
                id: id.to_owned(),
            },
        };
        self.browse(request, frame);
    }

    pub fn browse(&mut self, request: Request, frame: &Value) {
        if frame.string("type") == Some("merge_pull_request") {
            return self.begin_review(request, frame, Operation::Merge);
        }
        if frame.string("type") == Some("prepare_pr_review") {
            return self.begin_review(request, frame, Operation::Prepare);
        }
        if let Some(operation) = frame.string("query").and_then(Operation::query) {
            return self.begin_review(request, frame, operation);
        }
        if matches!(
            frame.string("query"),
            Some("agent_options" | "extension_inventory")
        ) {
            return self.begin_inventory(request, frame);
        }
        if !matches!(frame.string("query"), Some("sessions" | "session_contexts")) {
            return self.manage(request, frame);
        }
        let Some((ws, _)) = request.current(self) else {
            return request.send(self, None);
        };
        let empty = object! {};
        let params = frame.get("params").unwrap_or(&empty);
        if let Err(code) = validate(frame.string("query").unwrap_or_default(), params) {
            let failure = query_error(
                &request.query_id,
                code,
                "Invalid or unavailable session parameters",
            );
            return request.send(self, Some(failure));
        }
        if self.readings.len() >= MAX_READS {
            let failure = query_error(
                &request.query_id,
                "unavailable",
                "Too many session reads; retry later",
            );
            return request.send(self, Some(failure));
        }
        let scope = self.state.session_scope(ws);
        let input = object! {"scope":scope.clone(), "params":params.clone(), "history":self.changes.session_changes(ws)};
        let command = self.workers.command.clone();
        let agent = self.instance.dir.parent().unwrap().to_owned();
        let task = thread::spawn(move || store::sessions(&command, &agent, input));
        self.readings.push(Reading {
            request,
            params: params.clone(),
            scope,
            task,
        });
    }

    pub fn finish_reads(&mut self) {
        while let Some(i) = self
            .readings
            .iter()
            .position(|read| read.task.is_finished())
        {
            let Reading {
                request,
                params,
                scope,
                task,
            } = self.readings.swap_remove(i);
            let page = task.join().ok().flatten();
            let Some((ws, current)) = request.current(self) else {
                request.send(self, None);
                continue;
            };
            // A nested workspace may have been registered during the read.
            // Never return its rows or even a cursor based on their presence.
            let frame = page.filter(|_| self.state.session_scope(ws) == scope)
                .and_then(|page| self.project_sessions(ws, current, &params, page))
                .map(|data| object! {"type":"result","queryId":request.query_id.as_str(),"data":data})
                .filter(|frame| frame.to_string().len() <= FRAME_BYTES)
                .unwrap_or_else(|| query_error(&request.query_id,"unavailable","Could not read sessions"));
            request.send(self, Some(frame));
        }
    }

    fn project_sessions(
        &self,
        ws: &Workspace,
        current: Option<&str>,
        params: &Value,
        page: Value,
    ) -> Option<Value> {
        let Value::Array(rows) = page.get("rows")? else {
            return None;
        };
        let default = self.instance.dir.parent()?.join("sessions");
        let mut items = Vec::with_capacity(rows.len());
        let contexts = params.get("sessionIds");
        for row in rows {
            let reference = row.get("reference").filter(|r| valid_reference(r))?;
            let sid = reference.string("sessionId")?;
            let cwd = row.string("cwdKey")?;
            if Path::new(reference.string("sessionDirectory")?) != default {
                return None;
            }
            let Value::Number(created) = row.get("createdAt")? else {
                return None;
            };
            let placement = self.state.stored_phone_placement(
                ws,
                cwd,
                reference,
                Some(*created),
                row.get("member"),
            );
            // A badge does not move the stored cwd or confer checkout authority.
            // Do not report the workspace-relative path as a checkout subfolder.
            let (tree, relative) = match placement {
                Some(home) => (home.tree, home.working_directory(cwd)?),
                None if row.get("member").is_none() && self.state.owns_workspace_log(ws, cwd) => {
                    (Some(self.state.id_only_tree(ws, sid)?), String::new())
                }
                None => return None,
            };
            let mut item = row.get("item").filter(|v| v.fields().is_some())?.clone();
            item.set("sessionId", sid);
            let hosted = self.workers.runtime(ws, reference);
            if contexts.is_some() {
                if let Some((runtime, worker)) = hosted {
                    item.set("runtime", runtime);
                    if let Some(checkout) =
                        worker.and_then(|id| self.changes.session_checkout(id, sid))
                    {
                        item.set("checkoutContext", checkout);
                    }
                }
            } else {
                item.set("current", current == Some(sid));
                if let Some(tree) = tree {
                    item.set("worktreeId", tree.string("id")?);
                }
                if !relative.is_empty() {
                    item.set("workingDirectory", relative);
                }
                if let Some((runtime, _)) = hosted {
                    item.set("runtimeState", runtime.string("state")?);
                    item.set("runtimeActivity", runtime.string("activity")?);
                }
            }
            items.push(item);
        }
        if let Some(Value::Array(ids)) = contexts {
            // Unknown and foreign ids have exactly the same answer, in request order.
            let contexts = ids
                .iter()
                .map(|id| {
                    let mut context = items
                        .iter()
                        .find(|item| item.get("sessionId") == Some(id))
                        .cloned()
                        .unwrap_or_else(|| object! {"sessionId":id.clone()});
                    for key in [
                        "startingGitContext",
                        "changeContext",
                        "checkoutContext",
                        "runtime",
                    ] {
                        if context.get(key).is_none() {
                            context.set(key, Value::Null);
                        }
                    }
                    context
                })
                .collect::<Vec<_>>();
            return Some(object! {"contexts":contexts});
        }
        let Value::Bool(more) = page.get("hasMore")? else {
            return None;
        };
        let cursor = if *more {
            let start = params.string("cursor").unwrap_or("0").parse::<u64>().ok()?;
            Value::from((start + items.len() as u64).to_string())
        } else {
            Value::Null
        };
        Some(object! {"sessions":items,"hasMore":*more,"nextCursor":cursor})
    }
}
