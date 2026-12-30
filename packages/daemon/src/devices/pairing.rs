//! V1 pairing decisions. The caller serializes these with local device and
//! workspace changes, and commits the client and the spent ticket together.
use super::{Devices, MAX_SAFE, Pairings};
use crate::{
    proof,
    state::Workspace,
    wire::{Value, object},
};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, fs, io};

const REPAIR_WINDOW: i64 = 30 * 60 * 1000;
const RETENTION: i64 = 30 * 24 * 60 * 60 * 1000;

pub struct Request {
    pub workspace: String,
    pub label: Option<String>,
    pub secret_hash: Option<String>,
    // Set only by the host after waiting for the ticket's optional relay exchange.
    pub direct_only: bool,
    pub capability: Option<&'static str>,
}

pub struct Grant {
    pub consumed: bool,
    pub names: Vec<Value>,
    pub catalog: Vec<Value>,
}

// Keep the actual grant with the relay, not mutable display or last-seen fields.
#[derive(Clone, PartialEq)]
pub struct Authority {
    pub node: String,
    pub paired_at: i64,
    pub workspace: String,
    pub generation: i64,
    pub rpc: Value,
    tools: Option<String>,
}

impl Authority {
    pub fn allowed_tools(&self) -> String {
        self.tools
            .clone()
            .unwrap_or_else(|| super::DEFAULT_TOOLS.join(","))
    }

    pub fn policy(&self, workspace: &Workspace, global: &Value) -> Value {
        let blocked = workspace.tools_blocked
            || !matches!(global.get("toolsBlockedBy"), Some(Value::Array(keys)) if keys.is_empty());
        let Some(Value::Array(denied)) = global.get("denyTools") else {
            unreachable!()
        };
        let tools = self
            .allowed_tools()
            .split(',')
            .filter(|name| !blocked && !name.is_empty())
            .map(Value::from)
            .filter(|name| !denied.contains(name))
            .collect::<Vec<_>>();
        let mut policy =
            object! {"tools":tools,"allowUnlistedExtensionTools":!blocked && self.tools.is_none()};
        if !denied.is_empty() {
            policy.set("denyTools", denied.clone());
        }
        policy
    }
}

pub fn secret_hash(secret: &str) -> String {
    let digest = Sha256::digest(secret.as_bytes());
    format!("sha256:{}", proof::encode(&digest))
}

// Pairing times in V1 are finite JS numbers, including fractional milliseconds.
fn time(record: &Value, key: &str) -> f64 {
    match record.get(key) {
        Some(Value::Number(n)) => *n as f64,
        Some(Value::Decimal(n)) => n.parse().unwrap(),
        _ => unreachable!("validated pairing timestamp"),
    }
}

fn tombstone(ticket: &Value, node: Option<&str>, now: i64) -> Value {
    let mut entry = object! {};
    for field in [
        "secretHash",
        "workspace",
        "createdAt",
        "expiresAt",
        "labelHint",
    ] {
        if let Some(value) = ticket.get(field) {
            entry.set(field, value.clone());
        }
    }
    if let Some(node) = node {
        entry.set("outcome", "pairing_secret_consumed");
        entry.set("consumedAt", now);
        entry.set("clientNodeId", node);
    } else {
        entry.set("outcome", "pairing_secret_expired");
        entry.set("expiredAt", now);
    }
    let retain = now + RETENTION;
    if time(ticket, "expiresAt") > retain as f64 {
        entry.set("retainUntil", ticket.get("expiresAt").unwrap().clone());
    } else {
        entry.set("retainUntil", retain);
    }
    entry
}

impl Pairings {
    pub fn issue(
        &mut self,
        workspaces: &[Workspace],
        request: &Value,
        hash: &str,
        now: i64,
        claim: Option<&Value>,
    ) -> Result<i64, &'static str> {
        let name = request.string("workspaceName").ok_or("invalid_request")?;
        let (tools, caps) = super::access(request).ok_or("invalid_request")?;
        let workspace = workspaces
            .iter()
            .find(|ws| ws.name == name)
            .ok_or("pair_failed")?;
        if workspace.local {
            return Err("workspace_local_only");
        }
        if availability(workspace) != "available" {
            return Err("pair_failed");
        }
        let mut expires = now + 10 * 60 * 1000;
        if let Some(claim) = claim {
            let Some(Value::Number(end)) = claim.get("expiresAt") else {
                return Err("pair_failed");
            };
            expires = expires.min(*end);
            if expires <= now {
                return Err("pair_failed");
            }
        }
        let mut ticket = object! {"secretHash":hash, "workspace":name, "createdAt":now,
        "expiresAt":expires, "rpcGrant":object! {"schemaVersion":1, "revision":1, "capabilities":caps}};
        if let Some(claim) = claim {
            ticket.set(
                "relayCredentialClaimId",
                claim.string("claimId").ok_or("pair_failed")?,
            );
        }
        super::set_tools(&mut ticket, tools.as_deref());
        self.prune(now);
        self.pending.push(ticket);
        Ok(expires)
    }

    pub fn claim(&self, hash: &str) -> Option<&str> {
        self.pending
            .iter()
            .find(|t| proof::matches(hash, t.string("secretHash").unwrap()))?
            .string("relayCredentialClaimId")
    }

    pub fn release_claim(&mut self, claim: &str) {
        for ticket in &mut self.pending {
            if ticket.string("relayCredentialClaimId") == Some(claim)
                && let Value::Object(fields) = ticket
            {
                fields.remove("relayCredentialClaimId");
            }
        }
    }

    pub fn cancel_managed(&mut self) {
        self.pending
            .retain(|t| t.get("relayCredentialClaimId").is_none());
    }

    pub fn cancel(&mut self, hashes: &HashSet<&str>) {
        self.pending
            .retain(|t| !hashes.contains(t.string("secretHash").unwrap()));
    }

    pub fn prune(&mut self, now: i64) -> bool {
        let before = (self.pending.len(), self.tombstones.len());
        self.tombstones
            .retain(|t| time(t, "retainUntil") >= now as f64);
        let mut expired = HashSet::new();
        self.pending.retain(|ticket| {
            if time(ticket, "expiresAt") >= now as f64 {
                return true;
            }
            let hash = ticket.string("secretHash").unwrap();
            if expired.insert(hash.to_owned()) {
                self.tombstones.push(tombstone(ticket, None, now));
            }
            false
        });
        before != (self.pending.len(), self.tombstones.len())
    }
}

fn allowed(client: &Value, workspace: &Workspace) -> bool {
    let Some(Value::Array(names)) = client.get("allowedWorkspaces") else {
        return false;
    };
    if names.is_empty() {
        !workspace.local
    } else {
        names.iter().any(|v| v.text() == Some(&workspace.name))
    }
}

fn availability(workspace: &Workspace) -> &'static str {
    match fs::metadata(&workspace.path) {
        Ok(metadata) if metadata.is_dir() => "available",
        Err(error) if error.kind() == io::ErrorKind::NotFound => "missing",
        _ => "unavailable",
    }
}

impl Devices {
    pub fn authority(&self, node: &str, workspace: &Workspace) -> Option<Authority> {
        let client = self
            .clients
            .iter()
            .find(|c| c.string("nodeId") == Some(node))?;
        if workspace.local || !allowed(client, workspace) {
            return None;
        }
        let Value::Number(paired_at) = *client.get("pairedAt")? else {
            return None;
        };
        Some(Authority {
            node: node.to_owned(),
            paired_at,
            workspace: workspace.name.clone(),
            generation: workspace.generation,
            rpc: client.get("rpcGrant")?.clone(),
            tools: client
                .string("allowedTools")
                .and_then(super::custom_tools)
                .map(|names| names.join(",")),
        })
    }

    pub fn last_session(&self, node: &str, workspace: &str) -> Option<&str> {
        self.clients
            .iter()
            .find(|c| c.string("nodeId") == Some(node))?
            .get("lastSessionIdByWorkspace")?
            .string(workspace)
    }

    pub fn remember(&mut self, node: &str, workspace: &str, session: &str) {
        if let Some(client) = self
            .clients
            .iter_mut()
            .find(|c| c.string("nodeId") == Some(node))
        {
            let mut last = client
                .get("lastSessionIdByWorkspace")
                .cloned()
                .unwrap_or_else(|| object! {});
            last.set(workspace, session);
            client.set("lastSessionIdByWorkspace", last);
        }
    }

    // Never accept a node id from the JSON hello. Only the authenticated
    // transport identity may select a client, revocation or re-pair approval.
    pub fn admit(
        &mut self,
        pairings: &mut Pairings,
        workspaces: &[Workspace],
        node: &str,
        request: &Request,
        now: i64,
        approved_claim: Option<&str>,
    ) -> Result<Grant, &'static str> {
        if !(0..=MAX_SAFE).contains(&now) {
            return Err("client_unknown");
        }
        let matches_node = |client: &Value| client.string("nodeId") == Some(node);
        let existing = self.clients.iter().position(matches_node);
        let revoked = self.revoked.iter().find(|client| matches_node(client));
        let matches_secret = |record: &Value| {
            request
                .secret_hash
                .as_deref()
                .is_some_and(|hash| proof::matches(hash, record.string("secretHash").unwrap()))
        };
        let mut matching = pairings.pending.iter().filter(|t| matches_secret(t));
        let ticket = matching.next();
        let spent = pairings.tombstones.iter().find(|t| matches_secret(t));
        if let Some(previous) = revoked {
            let approved = matches!(previous.get("rePairApprovedAt"), Some(Value::Number(at))
                if (0..=REPAIR_WINDOW).contains(&(now - at)));
            if !approved || ticket.is_none() || spent.is_some() {
                return Err("client_revoked");
            }
        }
        // The host must explicitly resolve this ticket's claim. Never pick
        // between conflicting saved records.
        if matching.next().is_some()
            || ticket.is_some_and(|t| {
                t.string("relayCredentialClaimId")
                    .is_some_and(|id| Some(id) != approved_claim)
                    || spent.is_some()
            })
        {
            return Err("client_unknown");
        }
        let mut client = if let Some(index) = existing {
            // Scanning another ticket never replaces a paired device's grant.
            self.clients[index].clone()
        } else {
            if let Some(entry) = spent {
                return Err(match entry.string("outcome") {
                    Some("pairing_secret_expired") => "pairing_secret_expired",
                    _ => "pairing_secret_consumed",
                });
            }
            let ticket = ticket.ok_or("client_unknown")?;
            if ticket.string("workspace") != Some(&request.workspace) {
                return Err("workspace_authorization_removed");
            }
            let mut grant = ticket.get("rpcGrant").unwrap().clone();
            if let Some(previous) = revoked {
                let Some(&Value::Number(old)) = previous.get("rpcGrant").unwrap().get("revision")
                else {
                    return Err("client_unknown");
                };
                if old == MAX_SAFE {
                    return Err("client_unknown");
                }
                if matches!(grant.get("revision"), Some(Value::Number(n)) if *n <= old) {
                    grant.set("revision", old + 1);
                }
            }
            let label = ticket
                .string("labelHint")
                .unwrap_or_else(|| node.get(..12).unwrap_or(node));
            let mut client = object! {"nodeId":node, "label":label, "pairedAt":now,
            "allowedWorkspaces":vec![], "rpcGrant":grant};
            if let Some(tools) = ticket.string("allowedTools") {
                client.set("allowedTools", tools);
            }
            client
        };
        let workspace = workspaces
            .iter()
            .find(|w| w.name == request.workspace)
            .ok_or("workspace_unregistered")?;
        if !allowed(&client, workspace) {
            return Err(if workspace.local {
                "workspace_unregistered"
            } else {
                "workspace_authorization_removed"
            });
        }
        if let Some(capability) = request.capability
            && !matches!(client.get("rpcGrant").and_then(|g| g.get("capabilities")),
                Some(Value::Array(caps)) if caps.iter().any(|v| v.text() == Some(capability)))
        {
            return Err("rpc_capability_denied");
        }
        let mut names = Vec::new();
        let mut catalog = Vec::new();
        for item in workspaces.iter().filter(|w| allowed(&client, w)) {
            let status = availability(item);
            if status == "available" {
                names.push(Value::from(item.name.as_str()));
            } else if item.name == workspace.name {
                return Err(if status == "missing" {
                    "workspace_missing"
                } else {
                    "workspace_unavailable"
                });
            }
            catalog.push(object! {"name":item.name.as_str(), "status":status});
        }
        // No rejection after mutation: even a denied hello may commit expiry
        // cleanup, but it must never consume a valid ticket or change a grant.
        client.set("lastSeenAt", now);
        if let Some(label) = &request.label {
            client.set("label", label.as_str());
        }
        let consumed = if let Some(ticket) =
            ticket.filter(|t| t.string("workspace") == Some(&workspace.name))
        {
            pairings.tombstones.push(tombstone(ticket, Some(node), now));
            pairings.pending.retain(|t| !matches_secret(t));
            true
        } else {
            false
        };
        match existing {
            Some(index) => self.clients[index] = client,
            None => {
                self.revoked.retain(|c| !matches_node(c));
                self.clients.push(client);
            }
        }
        Ok(Grant {
            consumed,
            names,
            catalog,
        })
    }
}
