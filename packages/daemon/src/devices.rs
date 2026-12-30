//! Device grants and pairing. Keep the validated state records
//! separate from the much narrower control-socket projections. Push target
//! secrets are passed only to the host's delivery and revocation adapter.
use crate::{
    journal,
    wire::{Value, object},
};
use std::{collections::HashSet, path::Path};

pub mod pairing;

const MAX_SAFE: i64 = (1 << 53) - 1;
// packages/protocol/src/remote-access.ts and coding-agent's iroh/{access-grant,protocol}.ts.
const CAPABILITIES: &[&str] = &[
    "conversation.observe.v1",
    "conversation.control.v1",
    "model.select.v1",
    "integrations.manage.v1",
    "worktrees.manage.v1",
    "host.manage.v1",
    "workspace.manage.v1",
    "diagnostics.upload.v1",
    "code_host.write.v1",
];
const STANDARD: &[&str] = &[
    "conversation.observe.v1",
    "conversation.control.v1",
    "model.select.v1",
    "host.manage.v1",
];
const DEFAULT_TOOLS: &[&str] = &[
    "read",
    "bash",
    "edit",
    "write",
    "image_gen",
    "display_image",
    "present",
    "video_read",
    "web_search",
    "web_fetch",
    "grep",
    "find",
    "ls",
    "inspect",
    "lsp",
    "subagent",
    "subagent_registry",
    "mcp",
    "jobs",
    "run_code",
    "worktree",
];

fn strings(names: &[&str]) -> Vec<Value> {
    names.iter().copied().map(Value::from).collect()
}

// None tracks the current default set. An empty list explicitly denies all.
fn custom_tools(csv: &str) -> Option<Vec<&str>> {
    let mut seen = HashSet::new();
    let mut names = Vec::new();
    for name in csv.split(',') {
        // Match JS String.trim: include BOM but not NEXT LINE.
        let name =
            name.trim_matches(|c: char| c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace()));
        if !name.is_empty() && seen.insert(name) {
            names.push(name);
        }
    }
    if seen.len() == DEFAULT_TOOLS.len() && DEFAULT_TOOLS.iter().all(|name| seen.contains(name)) {
        None
    } else {
        Some(names)
    }
}

// Only the current default set may be omitted. A saved former default stays pinned.
fn set_tools(record: &mut Value, csv: Option<&str>) {
    if let Some(names) = csv.and_then(custom_tools) {
        record.set("allowedTools", names.join(","));
    } else if let Value::Object(fields) = record {
        fields.remove("allowedTools");
    }
}

fn normalized_record(record: &Value) -> Value {
    let mut stored = record.clone();
    set_tools(&mut stored, record.string("allowedTools"));
    stored
}

fn capabilities(value: &Value) -> Option<&[Value]> {
    let Value::Array(values) = value else {
        return None;
    };
    let mut seen = HashSet::new();
    for value in values {
        let name = value.text()?;
        if !CAPABILITIES.contains(&name) || !seen.insert(name) {
            return None;
        }
    }
    Some(values)
}

fn nonempty(value: &Value) -> bool {
    value.text().is_some_and(|s| !s.is_empty())
}

fn timestamp(value: &Value) -> bool {
    matches!(value, Value::Number(0..=MAX_SAFE))
}

// Pairing and push times accept any finite number. The JSON parser rejects non-finite decimals.
fn finite_time(value: &Value) -> bool {
    matches!(value, Value::Number(_) | Value::Decimal(_))
}

fn valid_grant(grant: &Value) -> bool {
    grant.only(&["schemaVersion", "revision", "capabilities"])
        && grant.get("schemaVersion") == Some(&Value::Number(1))
        && matches!(grant.get("revision"), Some(Value::Number(1..=MAX_SAFE)))
        && grant.get("capabilities").and_then(capabilities).is_some()
}

// These private records never appear in control responses.
#[derive(Default, Clone)]
pub struct Pairings {
    pending: Vec<Value>,
    tombstones: Vec<Value>,
}

impl Pairings {
    pub fn decode(state: &Value) -> Option<Self> {
        let Value::Array(pending) = state.get("pendingPairingTickets")? else {
            return None;
        };
        let Value::Array(tombstones) = state.get("pairingSecretTombstones")? else {
            return None;
        };
        for item in pending.iter().chain(tombstones) {
            if !nonempty(item.get("secretHash")?)
                || !nonempty(item.get("workspace")?)
                || !item.get("labelHint").is_none_or(nonempty)
                || !item.get("createdAt").is_none_or(finite_time)
                || !item.get("expiresAt").is_none_or(finite_time)
            {
                return None;
            }
        }
        for ticket in pending {
            if !ticket.only(&[
                "secretHash",
                "workspace",
                "allowedTools",
                "rpcGrant",
                "createdAt",
                "expiresAt",
                "labelHint",
                "relayCredentialClaimId",
            ]) || !valid_grant(ticket.get("rpcGrant")?)
                || ticket
                    .get("allowedTools")
                    .is_some_and(|v| v.text().is_none())
                || ticket.get("createdAt").is_none()
                || ticket.get("expiresAt").is_none()
            {
                return None;
            }
            if let Some(value) = ticket.get("relayCredentialClaimId") {
                let claim = value.text()?;
                if claim.len() != 24
                    || !claim
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
                {
                    return None;
                }
            }
        }
        for entry in tombstones {
            let consumed = match entry.string("outcome")? {
                "pairing_secret_consumed"
                    if finite_time(entry.get("consumedAt")?)
                        && nonempty(entry.get("clientNodeId")?) =>
                {
                    true
                }
                "pairing_secret_expired" if finite_time(entry.get("expiredAt")?) => false,
                _ => return None,
            };
            if !finite_time(entry.get("retainUntil")?)
                || !entry.fields()?.keys().all(|k| match k.as_str() {
                    "secretHash" | "workspace" | "outcome" | "retainUntil" | "createdAt"
                    | "expiresAt" | "labelHint" => true,
                    "consumedAt" | "clientNodeId" => consumed,
                    "expiredAt" => !consumed,
                    _ => false,
                })
            {
                return None;
            }
        }
        Some(Self {
            pending: pending.iter().map(normalized_record).collect(),
            tombstones: tombstones.clone(),
        })
    }

    pub fn unregister(&mut self, workspace: &str) {
        self.pending
            .retain(|ticket| ticket.string("workspace") != Some(workspace));
    }

    pub fn encode(&self, state: &mut Value) {
        state.set("pendingPairingTickets", self.pending.clone());
        state.set("pairingSecretTombstones", self.tombstones.clone());
    }
}

fn valid_chat(chat: &Value) -> bool {
    chat.only(&[
        "workspace",
        "workspaceGeneration",
        "runId",
        "sourceSessionId",
        "sourceSessionGeneration",
        "sessionId",
        "sessionGeneration",
        "createdAt",
    ]) && [
        "workspace",
        "runId",
        "sourceSessionId",
        "sourceSessionGeneration",
        "sessionId",
    ]
    .iter()
    .all(|name| chat.get(name).is_some_and(nonempty))
        && chat.get("sessionGeneration").is_none_or(nonempty)
        && matches!(
            chat.get("workspaceGeneration"),
            Some(Value::Number(1..=MAX_SAFE))
        )
        && chat.get("createdAt").is_some_and(timestamp)
}

fn valid_push_target(target: &Value) -> bool {
    target.only(&[
        "id",
        "provider",
        "platform",
        "pushTargetAuthToken",
        "relayUrl",
        "tokenHash",
        "enabled",
        "createdAt",
        "updatedAt",
    ]) && target.string("provider") == Some("fcm")
        && target.string("platform") == Some("ios")
        && target.get("id").is_some_and(nonempty)
        && target.get("pushTargetAuthToken").is_some_and(nonempty)
        && target.get("relayUrl").is_none_or(nonempty)
        && target.get("tokenHash").is_none_or(nonempty)
        && matches!(target.get("enabled"), Some(Value::Bool(_)))
        && target.get("createdAt").is_some_and(finite_time)
        && target.get("updatedAt").is_some_and(finite_time)
}

fn validate(client: &Value, revoked: bool) -> Option<&str> {
    let node = client.string("nodeId")?;
    let grant = client.get("rpcGrant")?;
    let Value::Array(workspaces) = client.get("allowedWorkspaces")? else {
        return None;
    };
    if !client.fields()?.keys().all(|key| match key.as_str() {
        "nodeId"
        | "label"
        | "allowedWorkspaces"
        | "allowedTools"
        | "rpcGrant"
        | "pairedAt"
        | "lastSeenAt"
        | "lastSessionIdByWorkspace" => true,
        "revokedAt" | "rePairApprovedAt" => revoked,
        "pushTargets" | "reviewFindingsChats" => !revoked,
        _ => false,
    }) || node.is_empty()
        || !nonempty(client.get("label")?)
        || !workspaces.iter().all(nonempty)
        || client
            .get("allowedTools")
            .is_some_and(|v| v.text().is_none())
        || !timestamp(client.get("pairedAt")?)
        || !timestamp(client.get("lastSeenAt")?)
        || (revoked && !timestamp(client.get("revokedAt")?))
        || !client.get("rePairApprovedAt").is_none_or(timestamp)
        || !valid_grant(grant)
    {
        return None;
    }
    if let Some(sessions) = client.get("lastSessionIdByWorkspace")
        && !sessions
            .fields()?
            .iter()
            .all(|(name, id)| !name.is_empty() && nonempty(id))
    {
        return None;
    }
    if let Some(targets) = client.get("pushTargets")
        && !matches!(targets, Value::Array(list) if list.iter().all(valid_push_target))
    {
        return None;
    }
    if let Some(chats) = client.get("reviewFindingsChats")
        && !matches!(chats, Value::Array(list) if list.iter().all(valid_chat))
    {
        return None;
    }
    Some(node)
}

fn status(client: &Value) -> Value {
    let mut out = object! {
        "clientNodeId":client.string("nodeId").unwrap(), "label":client.string("label").unwrap(),
        "pairedAtMs":client.get("pairedAt").unwrap().clone(), "lastSeenAtMs":client.get("lastSeenAt").unwrap().clone(),
        "rpcGrant":client.get("rpcGrant").unwrap().clone()
    };
    if let Some(revoked) = client.get("revokedAt") {
        out.set("revokedAtMs", revoked.clone());
        if let Some(approved) = client.get("rePairApprovedAt") {
            out.set("rePairApprovedAtMs", approved.clone());
        }
    } else {
        let tools = client.string("allowedTools").and_then(custom_tools);
        out.set("usesDefaultTools", tools.is_none());
        out.set(
            "allowedTools",
            strings(tools.as_deref().unwrap_or(DEFAULT_TOOLS)),
        );
    }
    out
}

fn access(request: &Value) -> Option<(Option<String>, Vec<Value>)> {
    let pairing = request.string("type") == Some("pair_request");
    if !request.fields()?.keys().all(|key| match key.as_str() {
        "type" | "id" | "access" | "allowedTools" | "rpcCapabilities" => true,
        "workspaceName" => pairing,
        "clientNodeId" | "expectedRevision" => !pairing,
        _ => false,
    }) {
        return None;
    }
    if request.get("allowedTools").is_none() && request.get("rpcCapabilities").is_none() {
        let preset = match request.get("access") {
            None if pairing => "coding",
            value => value?.text()?,
        };
        return match preset {
            "coding" => {
                let mut caps = strings(STANDARD);
                caps.extend(strings(&["worktrees.manage.v1", "code_host.write.v1"]));
                Some((None, caps))
            }
            "full" => Some((None, strings(CAPABILITIES))),
            "review" => Some((Some("read,grep,find,ls".into()), strings(STANDARD))),
            "chat" => Some((Some(String::new()), strings(STANDARD))),
            _ => None,
        };
    }
    if request.get("access").is_some() {
        return None;
    }
    let caps = capabilities(request.get("rpcCapabilities")?)?;
    let Value::Array(tools) = request.get("allowedTools")? else {
        return None;
    };
    let csv = tools
        .iter()
        .map(Value::text)
        .collect::<Option<Vec<_>>>()?
        .join(",");
    Some((Some(csv), caps.to_vec()))
}

#[derive(Default, Clone)]
pub struct Devices {
    clients: Vec<Value>,
    revoked: Vec<Value>,
}

impl Devices {
    pub fn decode(state: &Value) -> Option<Self> {
        let Value::Array(clients) = state.get("clients")? else {
            return None;
        };
        let Value::Array(revoked) = state.get("revokedClients")? else {
            return None;
        };
        let mut seen = HashSet::new();
        for (records, is_revoked) in [(clients, false), (revoked, true)] {
            for client in records {
                if !seen.insert(validate(client, is_revoked)?) {
                    return None;
                }
            }
        }
        Some(Self {
            clients: clients.iter().map(normalized_record).collect(),
            revoked: revoked.iter().map(normalized_record).collect(),
        })
    }

    pub fn encode(&self, state: &mut Value) {
        state.set("clients", self.clients.clone());
        state.set("revokedClients", self.revoked.clone());
    }

    pub fn chats(&self, node: &str) -> &[Value] {
        match self
            .clients
            .iter()
            .find(|c| c.string("nodeId") == Some(node))
            .and_then(|client| client.get("reviewFindingsChats"))
        {
            Some(Value::Array(chats)) => chats,
            _ => &[],
        }
    }

    pub fn set_chats(&mut self, node: &str, chats: Vec<Value>) -> Result<(), &'static str> {
        let client = self
            .clients
            .iter_mut()
            .find(|c| c.string("nodeId") == Some(node))
            .ok_or("revoked")?;
        client.set("reviewFindingsChats", chats);
        Ok(())
    }

    pub fn targets(&self, node: &str) -> &[Value] {
        match self
            .clients
            .iter()
            .find(|c| c.string("nodeId") == Some(node))
            .and_then(|c| c.get("pushTargets"))
        {
            Some(Value::Array(targets)) => targets,
            _ => &[],
        }
    }

    pub fn replace_targets(&mut self, node: &str, targets: Vec<Value>) {
        if let Some(client) = self
            .clients
            .iter_mut()
            .find(|c| c.string("nodeId") == Some(node))
        {
            client.set("pushTargets", targets);
        }
    }

    pub fn register_target(
        &mut self,
        node: &str,
        input: &Value,
        now: i64,
    ) -> Result<Value, &'static str> {
        let client = self
            .clients
            .iter_mut()
            .find(|c| c.string("nodeId") == Some(node))
            .ok_or("not_found")?;
        let id = input.string("pushTargetId").ok_or("invalid_input")?;
        let Value::Object(mut fields) = input.clone() else {
            return Err("invalid_input");
        };
        if !input.only(&[
            "pushTargetId",
            "provider",
            "platform",
            "pushTargetAuthToken",
            "relayUrl",
            "tokenHash",
            "enabled",
        ]) {
            return Err("invalid_input");
        }
        fields.remove("pushTargetId");
        let mut target = Value::Object(fields);
        target.set("id", id);
        target.set("createdAt", now);
        target.set("updatedAt", now);
        if !valid_push_target(&target) {
            return Err("invalid_input");
        }
        // V1 has a single provider/platform slot (fcm/ios). Rotation keeps its age.
        if let Some(Value::Array(previous)) = client.get("pushTargets")
            && let Some(created) = previous.last().and_then(|p| p.get("createdAt"))
        {
            target.set("createdAt", created.clone());
        }
        client.set("pushTargets", vec![target]);
        Ok(object! {"status":"registered","pushTargetId":id})
    }

    pub fn is_paired(&self, node: &str) -> bool {
        self.clients
            .iter()
            .any(|c| c.string("nodeId") == Some(node))
    }

    pub fn has_clients(&self) -> bool {
        !self.clients.is_empty()
    }

    pub fn clients(&self) -> Vec<Value> {
        self.clients.iter().map(status).collect()
    }

    pub fn revoked(&self) -> Vec<Value> {
        self.revoked.iter().map(status).collect()
    }

    // Read the committed grant, never the requested tool list or private client fields.
    pub fn audit_update(&self, dir: &Path, request: &Value, failure: Option<&str>) {
        let event = match request.string("type") {
            Some("client_revoke") => "client_revoked",
            Some("client_approve_repair") => "client_repair_approved",
            Some("client_access_update") => "client_access_updated",
            _ => unreachable!(),
        };
        if failure == Some("invalid_request") {
            return journal::activity(dir, event, None, None, failure);
        }
        let node = request.string("clientNodeId").unwrap();
        let mut details = object! {"clientNodeId":node};
        if event == "client_access_updated" {
            details.set(
                "expectedRevision",
                request.get("expectedRevision").unwrap().clone(),
            );
            if let Some(client) = self
                .clients
                .iter()
                .find(|c| c.string("nodeId") == Some(node))
            {
                let grant = client.get("rpcGrant").unwrap();
                let revision = grant.get("revision").unwrap().clone();
                if failure.is_none() {
                    let tools = client.string("allowedTools");
                    details.set("revision", revision);
                    details.set(
                        "allowedTools",
                        tools
                            .map(str::to_owned)
                            .unwrap_or_else(|| DEFAULT_TOOLS.join(",")),
                    );
                    details.set("usesDefaultTools", tools.is_none());
                    details.set(
                        "rpcCapabilities",
                        grant.get("capabilities").unwrap().clone(),
                    );
                } else if matches!(failure, Some("revision_conflict" | "revision_exhausted")) {
                    details.set("currentRevision", revision);
                }
            }
        }
        let error = match (event, failure) {
            ("client_revoked", Some("not_found")) => Some("client not found"),
            ("client_repair_approved", Some("not_found")) => Some("revoked client not found"),
            _ => failure,
        };
        journal::activity(dir, event, None, Some(details), error);
    }

    pub fn apply(&mut self, request: &Value, now: i64) -> Result<(), &'static str> {
        let node = request.string("clientNodeId").ok_or("invalid_request")?;
        if request.string("id").is_none() || !(0..=MAX_SAFE).contains(&now) {
            return Err("invalid_request");
        }
        let matches = |client: &Value| client.string("nodeId") == Some(node);
        let simple = request.only(&["type", "id", "clientNodeId"]);
        match request.string("type") {
            Some("client_revoke") if simple => {
                let index = self.clients.iter().position(matches).ok_or("not_found")?;
                // State-only edits cannot discard relay-side authority, even for
                // disabled targets. The host snapshots them before State::revoke.
                if matches!(self.clients[index].get("pushTargets"), Some(Value::Array(targets)) if !targets.is_empty())
                {
                    return Err("iroh_unavailable");
                }
                let mut client = self.clients.remove(index);
                // Findings chats are scoped to this pairing, not the device identity.
                if let Value::Object(fields) = &mut client {
                    fields.remove("reviewFindingsChats");
                    fields.remove("pushTargets");
                }
                client.set("revokedAt", now);
                self.revoked.push(client);
            }
            Some("client_approve_repair") if simple => {
                let client = self
                    .revoked
                    .iter_mut()
                    .find(|c| matches(c))
                    .ok_or("not_found")?;
                client.set("rePairApprovedAt", now);
            }
            Some("client_access_update") => {
                let Some(&Value::Number(expected @ 1..=MAX_SAFE)) = request.get("expectedRevision")
                else {
                    return Err("invalid_request");
                };
                let (tools, caps) = access(request).ok_or("invalid_request")?;
                let client = self
                    .clients
                    .iter_mut()
                    .find(|c| matches(c))
                    .ok_or("not_found")?;
                if client.get("rpcGrant").unwrap().get("revision") != Some(&Value::Number(expected))
                {
                    return Err("revision_conflict");
                }
                if expected == MAX_SAFE {
                    return Err("revision_exhausted");
                }
                set_tools(client, tools.as_deref());
                client.set(
                    "rpcGrant",
                    object! {"schemaVersion":1, "revision":expected + 1, "capabilities":caps},
                );
            }
            _ => return Err("invalid_request"),
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire::parse;

    const FORMER_DEFAULTS: &str = "read,bash,edit,write,image_gen,display_image,web_search,web_fetch,grep,find,ls,inspect,lsp,subagent,subagent_registry,mcp,jobs,run_code,worktree";
    const CURRENT_DEFAULTS: &str = "read,bash,edit,write,image_gen,display_image,present,video_read,web_search,web_fetch,grep,find,ls,inspect,lsp,subagent,subagent_registry,mcp,jobs,run_code,worktree";

    fn grant(revision: i64) -> Value {
        object! {"schemaVersion":1, "revision":revision, "capabilities":vec![]}
    }

    fn phone() -> Value {
        object! {
            "nodeId":"phone", "label":"Test", "pairedAt":0, "lastSeenAt":10,
            "allowedWorkspaces":vec![Value::from("private")], "allowedTools":"read,deploy",
            "lastSessionIdByWorkspace":object!{"private":"selection"}, "rpcGrant":grant(1)
        }
    }

    fn state(client: Value) -> Value {
        object! {"clients":vec![client], "revokedClients":vec![]}
    }

    fn snapshot(devices: &Devices) -> Value {
        let mut out = object! {};
        devices.encode(&mut out);
        out
    }

    fn preset(name: &str, revision: i64) -> Value {
        object! {"type":"client_access_update", "id":"u", "clientNodeId":"phone", "expectedRevision":revision, "access":name}
    }

    #[test]
    fn status_redacts_private_fields_without_overwriting_state() {
        let mut active = phone();
        active.set("allowedTools", " read,deploy,read ");
        let mut old = phone();
        old.set("nodeId", "old");
        old.set("revokedAt", 11);
        old.set("rePairApprovedAt", 12);
        let data =
            object! {"clients":vec![active], "revokedClients":vec![old.clone()], "version":1};
        let devices = Devices::decode(&data).unwrap();
        assert!(
            devices.clients()
                == vec![object! {
                    "clientNodeId":"phone", "label":"Test", "pairedAtMs":0, "lastSeenAtMs":10,
                    "allowedTools":vec![Value::from("read"),Value::from("deploy")], "usesDefaultTools":false, "rpcGrant":grant(1)
                }]
        );
        assert!(
            devices.revoked()
                == vec![object! {
                    "clientNodeId":"old", "label":"Test", "pairedAtMs":0, "lastSeenAtMs":10,
                    "revokedAtMs":11, "rePairApprovedAtMs":12, "rpcGrant":grant(1)
                }]
        );
        let mut out = object! {"version":1};
        devices.encode(&mut out);
        // Only the duplicate and whitespace in the active grant are normalized.
        assert!(out == object! {"clients":vec![phone()], "revokedClients":vec![old], "version":1});
    }

    #[test]
    fn persisted_grants_keep_the_same_intent_across_all_record_types() {
        let reordered = format!(" worktree, {CURRENT_DEFAULTS},read ");
        for (input, expected) in [
            (None, None),
            (Some(reordered.as_str()), None),
            (Some(""), Some("")),
            (Some(FORMER_DEFAULTS), Some(FORMER_DEFAULTS)),
            (Some(" deploy, read,deploy, "), Some("deploy,read")),
        ] {
            let mut active = object! {"nodeId":"phone", "label":"Test", "pairedAt":0, "lastSeenAt":1,
            "allowedWorkspaces":vec![], "rpcGrant":grant(1)};
            let mut ticket = object! {"secretHash":"pending", "workspace":"ws", "createdAt":1,
            "expiresAt":2, "rpcGrant":grant(1)};
            if let Some(csv) = input {
                active.set("allowedTools", csv);
                ticket.set("allowedTools", csv);
            }
            let mut old = active.clone();
            old.set("nodeId", "old");
            old.set("revokedAt", 2);
            let data = object! {"clients":vec![active], "revokedClients":vec![old],
            "pendingPairingTickets":vec![ticket], "pairingSecretTombstones":vec![]};
            let mut saved = snapshot(&Devices::decode(&data).unwrap());
            Pairings::decode(&data).unwrap().encode(&mut saved);
            for key in ["clients", "revokedClients", "pendingPairingTickets"] {
                let Some(Value::Array(records)) = saved.get(key) else {
                    panic!("missing {key}")
                };
                assert!(
                    records[0].get("allowedTools") == expected.map(Value::from).as_ref(),
                    "{key}: {input:?}"
                );
            }
            let client = Devices::decode(&saved).unwrap().clients().remove(0);
            assert!(client.get("usesDefaultTools") == Some(&Value::Bool(expected.is_none())));
            let names = expected
                .unwrap_or(CURRENT_DEFAULTS)
                .split(',')
                .filter(|s| !s.is_empty())
                .map(Value::from)
                .collect();
            assert!(client.get("allowedTools") == Some(&Value::Array(names)));
        }
    }

    #[test]
    fn rejects_ambiguous_or_unsupported_records() {
        let mut duplicate = phone();
        duplicate.set("revokedAt", 15);
        assert!(
            Devices::decode(&object! {"clients":vec![phone()], "revokedClients":vec![duplicate]})
                .is_none()
        );
        for (key, value) in [
            ("nodeId", r#""""#),
            ("allowedTools", "null"),
            ("allowedWorkspaces", r#"[""]"#),
            ("lastSessionIdByWorkspace", r#"{"ws":false}"#),
            ("pushTargets", r#"[{"id":"target"}]"#),
            ("reviewFindingsChats", "[{}]"),
            ("pairedAt", "-1"),
            ("lastSeenAt", "9007199254740992"),
            ("rePairApprovedAt", "12"),
            ("unknown", "true"),
            (
                "rpcGrant",
                r#"{"schemaVersion":1,"revision":0,"capabilities":[]}"#,
            ),
            (
                "rpcGrant",
                r#"{"schemaVersion":2,"revision":1,"capabilities":[]}"#,
            ),
            (
                "rpcGrant",
                r#"{"schemaVersion":1,"revision":1,"capabilities":["unknown"]}"#,
            ),
            (
                "rpcGrant",
                r#"{"schemaVersion":1,"revision":1,"capabilities":[],"extra":1}"#,
            ),
        ] {
            let mut invalid = phone();
            invalid.set(key, parse(value).unwrap());
            assert!(Devices::decode(&state(invalid)).is_none(), "{key}: {value}");
        }
        let mut old = phone();
        old.set("revokedAt", 15);
        old.set("rePairApprovedAt", -1);
        assert!(Devices::decode(&object! {"clients":vec![], "revokedClients":vec![old]}).is_none());
    }

    #[test]
    fn validates_each_push_record_and_refuses_revoke_before_mutation() {
        let target = object! {"id":"pt-1", "provider":"fcm", "platform":"ios", "enabled":true,
        "pushTargetAuthToken":"test", "createdAt":1, "updatedAt":2};
        let mut active = phone();
        active.set("pushTargets", vec![target.clone()]);
        let data = state(active.clone());
        let mut devices = Devices::decode(&data).unwrap();
        let revoke = object! {"type":"client_revoke", "id":"r", "clientNodeId":"phone"};
        assert_eq!(devices.apply(&revoke, 3), Err("iroh_unavailable"));
        assert!(snapshot(&devices) == data);
        for (key, value) in [
            ("provider", "unknown"),
            ("platform", "other"),
            ("enabled", "false"),
            ("id", ""),
            ("createdAt", "1"),
            ("updatedAt", "2"),
            ("pushTargetAuthToken", ""),
            ("relayUrl", ""),
            ("tokenHash", ""),
            ("extra", "unknown"),
        ] {
            let mut invalid = target.clone();
            invalid.set(key, value);
            active.set("pushTargets", vec![target.clone(), invalid]);
            assert!(Devices::decode(&state(active.clone())).is_none(), "{key}");
        }
    }

    #[test]
    fn presets_increment_revision_and_distinguish_tracking_from_deny_all() {
        let mut devices = Devices::decode(&state(phone())).unwrap();
        let standard =
            "conversation.observe.v1,conversation.control.v1,model.select.v1,host.manage.v1";
        let coding = format!("{standard},worktrees.manage.v1,code_host.write.v1");
        let full = "conversation.observe.v1,conversation.control.v1,model.select.v1,integrations.manage.v1,worktrees.manage.v1,host.manage.v1,workspace.manage.v1,diagnostics.upload.v1,code_host.write.v1";
        for (revision, name, tools, capabilities) in [
            (1, "chat", Some(""), standard),
            (2, "coding", None, coding.as_str()),
            (3, "review", Some("read,grep,find,ls"), standard),
            (4, "full", None, full),
        ] {
            devices.apply(&preset(name, revision), 20).unwrap();
            let mut expected = phone();
            let Value::Object(ref mut fields) = expected else {
                unreachable!()
            };
            fields.remove("allowedTools");
            if let Some(csv) = tools {
                expected.set("allowedTools", csv);
            }
            let mut rpc = grant(revision + 1);
            rpc.set(
                "capabilities",
                capabilities.split(',').map(Value::from).collect::<Vec<_>>(),
            );
            expected.set("rpcGrant", rpc);
            assert!(snapshot(&devices) == state(expected), "{name}");
            assert!(
                devices.clients()[0].get("usesDefaultTools") == Some(&Value::Bool(tools.is_none()))
            );
        }
    }

    #[test]
    fn explicit_access_preserves_empty_and_custom_grants_and_tracks_only_the_default_set() {
        let mut devices = Devices::decode(&state(phone())).unwrap();
        let mut reversed = CURRENT_DEFAULTS
            .split(',')
            .rev()
            .map(Value::from)
            .collect::<Vec<_>>();
        reversed.push(Value::from("read"));
        for (revision, input, output) in [
            (1, vec![], ""),
            (
                2,
                vec![Value::from(" \u{feff}read,deploy "), Value::from("read")],
                "read,deploy",
            ),
            (3, reversed, CURRENT_DEFAULTS),
            (
                4,
                FORMER_DEFAULTS.split(',').map(Value::from).collect(),
                FORMER_DEFAULTS,
            ),
        ] {
            let request = object! {"type":"client_access_update", "id":"u", "clientNodeId":"phone",
            "expectedRevision":revision, "allowedTools":input, "rpcCapabilities":vec![Value::from("model.select.v1")]};
            devices.apply(&request, 20).unwrap();
            let saved = snapshot(&devices);
            let Some(Value::Array(clients)) = saved.get("clients") else {
                panic!("missing clients")
            };
            let pinned = (output != CURRENT_DEFAULTS).then_some(Value::from(output));
            assert!(clients[0].get("allowedTools") == pinned.as_ref());
            let status = Devices::decode(&saved).unwrap().clients().remove(0);
            let tools = output
                .split(',')
                .filter(|s| !s.is_empty())
                .map(Value::from)
                .collect::<Vec<_>>();
            assert!(status.get("allowedTools") == Some(&Value::Array(tools)));
            assert!(status.get("usesDefaultTools") == Some(&Value::Bool(pinned.is_none())));
            assert!(
                status.get("rpcGrant").unwrap().get("capabilities")
                    == request.get("rpcCapabilities")
            );
        }
    }

    #[test]
    fn malformed_or_stale_changes_are_atomic() {
        let data = state(phone());
        let mut devices = Devices::decode(&data).unwrap();
        let mut mixed = preset("full", 1);
        mixed.set("allowedTools", vec![]);
        let mut explicit = object! {"id":"u", "type":"client_access_update", "clientNodeId":"phone", "expectedRevision":1, "allowedTools":vec![]};
        let mut duplicate = explicit.clone();
        duplicate.set("rpcCapabilities", vec![Value::from("model.select.v1"); 2]);
        explicit.set("rpcCapabilities", vec![Value::from("unsupported")]);
        for request in [
            mixed,
            duplicate,
            explicit,
            preset("other", 1),
            preset("full", 0),
            object! {"id":"r", "type":"client_revoke", "clientNodeId":"phone", "access":"full"},
        ] {
            assert_eq!(devices.apply(&request, 15), Err("invalid_request"));
        }
        assert_eq!(
            devices.apply(&preset("full", 2), 15),
            Err("revision_conflict")
        );
        assert!(snapshot(&devices) == data);
        let mut client = phone();
        client.set("rpcGrant", grant(9_007_199_254_740_991));
        let mut exhausted = Devices::decode(&state(client)).unwrap();
        assert_eq!(
            exhausted.apply(&preset("full", 9_007_199_254_740_991), 15),
            Err("revision_exhausted")
        );
    }

    #[test]
    fn approval_does_not_restore_a_revoked_pairing() {
        let mut client = phone();
        client.set("pushTargets", vec![]);
        client.set("reviewFindingsChats", vec![object! {
            "workspace":"private", "workspaceGeneration":1, "runId":"review", "sourceSessionId":"source",
            "sourceSessionGeneration":"s1", "sessionId":"chat", "createdAt":9
        }]);
        let original = Devices::decode(&state(client)).unwrap();
        let mut devices = original.clone();
        let revoke = object! {"type":"client_revoke", "id":"r", "clientNodeId":"phone"};
        let approve = object! {"type":"client_approve_repair", "id":"a", "clientNodeId":"phone"};
        assert_eq!(devices.apply(&approve, 20), Err("not_found"));
        devices.apply(&revoke, 21).unwrap();
        assert_eq!(original.clients().len(), 1);
        let mut devices = Devices::decode(&snapshot(&devices)).unwrap();
        assert_eq!(devices.apply(&revoke, 22), Err("not_found"));
        devices.apply(&approve, 23).unwrap();
        assert_eq!(devices.apply(&preset("full", 1), 24), Err("not_found"));
        let mut expected = phone();
        expected.set("revokedAt", 21);
        expected.set("rePairApprovedAt", 23);
        assert!(snapshot(&devices) == object! {"clients":vec![], "revokedClients":vec![expected]});
    }
}
