//! Protocol 1 host operations. The stream (or active relay) supplies both
//! the workspace and the principal; neither can be selected in an input.
use super::{FRAME_BYTES, Request, Target};
use crate::{
    Host, checkout, journal, settings,
    state::{self, Workspace},
    store,
    wire::{Value, object},
};
use std::path::Path;

fn summary(host: &Host, tree: &Value) -> Value {
    let mut summary = object! {};
    for key in [
        "id",
        "branch",
        "baseRef",
        "createdAt",
        "sessionIds",
        "available",
        "dirty",
        "aheadBehind",
    ] {
        if let Some(value) = tree.get(key) {
            summary.set(key, value.clone());
        }
    }
    if let Some(path) = tree.string("path")
        && let Some(relative) = host
            .state
            .checkout(path)
            .and_then(|t| t.string("sourceRootRelativePath"))
    {
        summary.set("repositoryPath", relative);
    }
    summary
}

fn failure(id: &str, query: bool, code: &str, message: &str, missing: Option<&str>) -> Value {
    let mut reason = object! {"code":code,"message":message};
    if let Some(cap) = missing {
        reason.set("requiredCapability", cap);
    }
    if query {
        object! {"type":"query_error","queryId":id,"reason":reason}
    } else {
        object! {"type":"rejected","intentId":id,"reason":reason}
    }
}

// IrohRemoteWorkingDirectorySchema is platform-independent. The stricter host
// checks (UTF-16 length and Windows drive prefixes in later segments) belong
// to the operation, so a failure there is still audited and replayed.
fn valid_working_directory(path: &str) -> bool {
    path.len() <= 8192
        && path.chars().count() <= 4096
        && !matches!(path.as_bytes(), [letter, b':', ..] if letter.is_ascii_alphabetic())
        && !path.bytes().any(|b| b.is_ascii_control() || b == b'\\')
        && path
            .split('/')
            .all(|part| !matches!(part, "" | "." | "..") && !part.eq_ignore_ascii_case(".git"))
}

impl Request {
    // Audit the admitted stream, even when completing the operation retired it.
    pub(crate) fn audit_management(
        &self,
        host: &Host,
        kind: &'static str,
        mut details: Value,
        failure: Option<&'static str>,
    ) {
        let source = match &self.target {
            Target::Worker { .. } => "remote_rpc",
            Target::Discovery(..) => "remote_workspace_management_stream",
        };
        details.set("source", source);
        details.set("clientNodeId", self.auth.node.as_str());
        journal::activity(
            &host.instance.dir,
            kind,
            Some(&self.auth.workspace),
            Some(details),
            failure,
        );
    }
}

impl Host {
    pub(super) fn manage(&mut self, request: Request, frame: &Value) {
        let Some((ws, _)) = request.current(self) else {
            return request.send(self, None);
        };
        let ws = ws.clone();
        let id = &request.query_id;
        let query = frame.string("type") == Some("query");
        let name = frame
            .string(if query { "query" } else { "type" })
            .unwrap_or_default();
        let capability = match name {
            "worktrees" | "workspace_directories" | "host_status" => {
                Some("conversation.observe.v1")
            }
            "create_worktree" | "remove_worktree" => Some("worktrees.manage.v1"),
            "unregister_workspace" => Some("workspace.manage.v1"),
            "set_keep_awake" => Some("host.manage.v1"),
            "web_search_status" | "set_web_search_key" => Some("integrations.manage.v1"),
            "upload_device_logs" => Some("diagnostics.upload.v1"),
            "register_push_target" | "request_relay_access" => None,
            _ => return request.send(self, None),
        };
        let empty = object! {};
        let input = frame
            .get(if query { "params" } else { "input" })
            .unwrap_or(&empty);
        if name == "request_relay_access" && input.only(&[]) {
            return self.enroll(request);
        }
        let result = if let Some(cap) = capability
            && !matches!(request.auth.rpc.get("capabilities"), Some(Value::Array(caps)) if caps.iter().any(|c| c.text() == Some(cap)))
        {
            failure(id, query, "not_allowed", "Capability required", Some(cap))
        } else if name == "remove_worktree" {
            if input.only(&["worktreeId", "force"])
                && matches!(input.get("force"), None | Some(Value::Bool(_)))
                && let Some(tree) = input.string("worktreeId").filter(|s| state::valid_id(s))
            {
                return self.remove_tree(
                    crate::removal::Caller::Phone(request),
                    &ws.name,
                    tree,
                    input.get("force") == Some(&Value::Bool(true)),
                );
            }
            failure(id, false, "invalid_input", "invalid_input", None)
        } else if name == "worktrees" && query && input.only(&[]) {
            return self.queue_remote(request, ws, input.clone(), true);
        } else if name == "create_worktree"
            && !query
            && input.only(&["worktreeName", "branch", "baseRef", "workingDirectory"])
            && input
                .fields()
                .is_some_and(|fields| fields.values().all(|v| v.text().is_some()))
            && input.string("worktreeName").is_none_or(state::valid_id)
            && input
                .string("workingDirectory")
                .is_none_or(valid_working_directory)
        {
            return self.queue_remote(request, ws, input.clone(), false);
        } else {
            match self.workspace_operation(&request, &ws, name, input) {
                Err(code) if matches!(code.as_str(), "invalid_input" | "session_mismatch") => {
                    failure(id, query, "invalid_input", &code, None)
                }
                Err(message) => failure(id, query, "failed", &message, None),
                Ok(data) if query => object! {"type":"result","queryId":id.as_str(),"data":data},
                Ok(data) => {
                    object! {"type":"accepted","intentId":id.as_str(),"ordinals":vec![],"result":data}
                }
            }
        };
        self.management_reply(request, query, result);
    }
    pub(crate) fn remote_checkout_reply(
        &self,
        request: Request,
        query: bool,
        result: Result<Value, &'static str>,
    ) {
        if request.current(self).is_none() {
            return request.send(self, None);
        }
        let id = request.query_id.as_str();
        if !query {
            let details = match &result {
                Ok(tree) => {
                    object! {"worktreeId":tree.string("id").unwrap(),"branch":tree.string("branch").unwrap()}
                }
                Err(_) => object! {},
            };
            request.audit_management(
                self,
                "worktree_created",
                details,
                result.as_ref().err().copied(),
            );
        }
        let response = match result {
            Err(code) => failure(id, query, "failed", code, None),
            Ok(Value::Array(trees)) if query => {
                object! {"type":"result","queryId":id,"data":object!{"worktrees":trees.iter().map(|t|summary(self,t)).collect::<Vec<_>>() }}
            }
            Ok(tree) => {
                object! {"type":"accepted","intentId":id,"ordinals":vec![],"result":object!{"worktree":summary(self,&tree)}}
            }
        };
        self.management_reply(request, query, response);
    }
    fn management_reply(&self, request: Request, query: bool, result: Value) {
        let id = &request.query_id;
        let result = if result.to_string().len() > FRAME_BYTES {
            failure(
                id,
                query,
                "failed",
                "The result is larger than a frame",
                None,
            )
        } else {
            result
        };
        request.send(self, Some(result));
    }

    fn remote_awake(&self) -> Value {
        let mut status = self.awake.status();
        if let Value::Object(fields) = &mut status {
            fields.remove("method");
        }
        status
    }

    fn workspace_operation(
        &mut self,
        request: &Request,
        ws: &Workspace,
        name: &str,
        input: &Value,
    ) -> Result<Value, String> {
        let agent = self.instance.dir.parent().unwrap();
        let workspace = ws.name.as_str();
        match name {
            "host_status" if input.only(&[]) => {
                let mut status = object! {"keepAwake":self.remote_awake()};
                if let Some(delivery) = self.visible_push_delivery() {
                    status.set("pushDelivery", delivery);
                }
                if self.shares_theme() {
                    let theme = self.state.settings.string("themeName").unwrap_or("dark");
                    if let Some(tokens) = settings::theme(agent, theme) {
                        status.set("theme", object! {"themeName":theme,"tokens":tokens});
                    }
                }
                Ok(status)
            }
            "set_keep_awake" if input.only(&["enabled"]) => {
                let Some(Value::Bool(enabled)) = input.get("enabled") else {
                    return Err("invalid_input".into());
                };
                self.state.setting("keepAwakeEnabled", *enabled)?;
                if self.awake.set(*enabled) {
                    self.broadcast(
                        object! {"type":"keep_awake_changed","keepAwake":self.awake.status()},
                    );
                }
                Ok(self.remote_awake())
            }
            "unregister_workspace" if input.only(&["workspaceName"]) => {
                let name = input
                    .string("workspaceName")
                    .filter(|s| state::valid_name(s))
                    .ok_or("invalid_input")?;
                if name != workspace {
                    return Err("session_mismatch".into());
                }
                if self.workers.checkouts.busy() {
                    return Err("worktree_busy".into());
                }
                let mut details = object! {};
                let result = self.state.remove_with_details(workspace, &mut details);
                if let Ok(removed) = &result {
                    let (stream, relay) = match &request.target {
                        Target::Worker { worker, relay, .. } => {
                            (None, Some((*worker, relay.clone())))
                        }
                        Target::Discovery(id, _) => (Some(id.as_str()), None),
                    };
                    let closed = self.phones.retire_workspace(removed.generation, stream);
                    self.phones.tickets.unregister(&self.peers, workspace);
                    let stopped = self.workers.retire(&self.peers, removed, None, relay);
                    details.set("closedStreamCount", closed);
                    details.set("stoppedRuntimeCount", stopped);
                }
                request.audit_management(
                    self,
                    "workspace_unregistered",
                    details,
                    result.as_ref().err().copied(),
                );
                result?;
                Ok(object! {"workspaceName":workspace,"unregistered":true})
            }
            "register_push_target" => {
                let node = request.auth.node.as_str();
                let result = self.state.register_push_target(node, input);
                let mut details = object! {"clientNodeId":node};
                // Project the committed registration, never its authorization token.
                if result.is_ok()
                    && let Some(target) = self.state.devices.targets(node).last()
                {
                    details.set("pushTargetId", target.string("id").unwrap());
                    for key in [
                        "provider",
                        "platform",
                        "relayUrl",
                        "tokenHash",
                        "enabled",
                        "createdAt",
                        "updatedAt",
                    ] {
                        if let Some(value) = target.get(key) {
                            details.set(key, value.clone());
                        }
                    }
                }
                journal::activity(
                    &self.instance.dir,
                    "push_target_registered",
                    Some(workspace),
                    Some(details),
                    result.as_ref().err().copied(),
                );
                result.map_err(str::to_owned)
            }
            "workspace_directories"
            | "web_search_status"
            | "set_web_search_key"
            | "upload_device_logs" => {
                let valid = match name {
                    "workspace_directories" => {
                        input.only(&["path"])
                            && input.get("path").is_none_or(|p| p.text().is_some())
                    }
                    "web_search_status" => input.only(&[]),
                    "set_web_search_key" => {
                        input.only(&["apiKey"])
                            && input
                                .get("apiKey")
                                .is_none_or(|v| v == &Value::Null || v.text().is_some())
                    }
                    _ => {
                        input.only(&["content", "fileName"])
                            && input.string("content").is_some()
                            && input.get("fileName").is_none_or(|v| v.text().is_some())
                    }
                };
                if !valid {
                    return Err("invalid_input".into());
                }
                let result = store::host_service(
                    &self.workers.command,
                    agent,
                    object! {"operation":name,"workspacePath":ws.path.as_str(),"input":input.clone()},
                );
                if name == "upload_device_logs" {
                    let uploaded = result.as_ref().ok_or("request_failed").and_then(|value| {
                        // host-service returns only public validation messages or a stable write error.
                        if let Some(message) = value.string("error") {
                            return Err(message);
                        }
                        let (Some(path), Some(Value::Number(bytes))) =
                            (value.string("path"), value.get("byteCount"))
                        else {
                            return Err("device_log_write_failed");
                        };
                        Ok(object! {"path":path,"byteCount":*bytes})
                    });
                    let mut details = uploaded.clone().unwrap_or_else(|_| object! {});
                    details.set("clientNodeId", request.auth.node.as_str());
                    journal::activity(
                        &self.instance.dir,
                        "device_log_uploaded",
                        Some(workspace),
                        Some(details),
                        uploaded.as_ref().err().copied(),
                    );
                    return uploaded.map_err(str::to_owned);
                }
                let result = result.ok_or("request_failed")?;
                match result.string("error") {
                    Some(
                        code @ ("invalid_working_directory"
                        | "workspace_directory_not_found"
                        | "workspace_directory_not_directory"
                        | "workspace_directory_escape"
                        | "workspace_directory_unavailable"),
                    ) => Err(code.to_owned()),
                    Some(_) => Err("device_log_write_failed".into()),
                    None => Ok(result),
                }
            }
            _ => Err("invalid_input".into()),
        }
    }

    pub(crate) fn create_remote_tree(
        state: &mut state::State,
        workers: &crate::workers::Registry,
        ws: &Workspace,
        input: &Value,
    ) -> Result<Value, &'static str> {
        let mut command = object! {"type":"worktree_create","workspaceName":ws.name.as_str()};
        for key in ["worktreeName", "branch", "baseRef"] {
            if let Some(value) = input.string(key) {
                command.set(key, value);
            }
        }
        let mut path = Path::new(&ws.path).to_path_buf();
        if let Some(relative) = input.string("workingDirectory") {
            if !state::valid_source_root(relative) {
                return Err("invalid_working_directory");
            }
            path.extend(relative.split('/'));
        }
        let cwd = path.to_str().ok_or("invalid_working_directory")?;
        if state::directory(cwd).as_deref() != Some(cwd) || state.checkout(cwd).is_some() {
            return Err("invalid_working_directory");
        }
        let source = state.repository(ws, cwd)?;
        state.provision_for(
            &command,
            Some(checkout::WorkerOrigin {
                source: &source,
                reuse_branch: false,
                creator: None,
            }),
            workers,
        )
    }
}
