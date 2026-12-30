//! The local subset of VoltdStateFileV1. Unsupported authority or worktree
//! records stop startup; a partial reader must never drop them on write.
use crate::{
    devices::{Devices, Pairings, pairing},
    instance::{now, publish},
    journal,
    wire::{self, Value, object},
    workers::jobs::{self, Step},
};
use iroh::SecretKey;
use std::{
    collections::{BTreeMap, HashSet},
    fs, io,
    path::{Path, PathBuf},
};

mod authority;
pub mod findings;
mod prune;
pub(crate) use prune::make_recovery_room;
pub(crate) mod review;
#[cfg(test)]
mod tests;

const MAX_GENERATION: i64 = (1 << 53) - 1;
const DEFAULT_DETACHED_RUNTIME_TTL_MS: i64 = 1_800_000;

#[derive(Clone)]
pub struct Workspace {
    pub name: String,
    pub path: String,
    pub generation: i64,
    pub local: bool,
    pub tools_blocked: bool,
}
impl Workspace {
    pub fn status(&self) -> Value {
        let mut ws = object! {"name":self.name.as_str(), "path":self.path.as_str()};
        if self.local {
            ws.set("localOnly", true);
        }
        if self.tools_blocked {
            ws.set("toolsBlocked", true);
        }
        ws
    }
}

pub fn directory(input: &str) -> Option<String> {
    let path = Path::new(input);
    if !path.is_absolute() || !path.is_dir() {
        return None;
    }
    let path = path
        .canonicalize()
        .ok()?
        .into_os_string()
        .into_string()
        .ok()?;
    // std returns verbatim paths. Use Node realpath's spelling on the wire.
    #[cfg(windows)]
    let path = match path.strip_prefix(r"\\?\") {
        Some(p) if p.starts_with(r"UNC\") => format!(r"\\{}", &p[4..]),
        Some(p) if Path::new(p).is_absolute() => p.to_owned(),
        Some(_) => return None,
        None => path,
    };
    Some(path)
}

#[derive(Clone)]
pub struct State {
    path: PathBuf,
    pub storage_full: bool,
    counter: i64,
    generations: BTreeMap<String, i64>,
    pub workspaces: Vec<Workspace>,
    worktrees: Vec<Value>,
    // Diagnostics for this run only; do not extend the V1 record.
    cleanup_skipped: BTreeMap<String, (i64, &'static str)>,
    pub settings: Value,
    pub devices: Devices,
    pairings: Pairings,
    identity: Option<SecretKey>,
    pub ttl: i64,
}

/// A saved log's home, not a checkout a running conversation temporarily moved to.
pub struct PhonePlacement<'a> {
    pub root: &'a str,
    pub tree: Option<&'a Value>,
}

impl PhonePlacement<'_> {
    pub fn working_directory(&self, cwd: &str) -> Option<String> {
        let suffix = Path::new(cwd)
            .strip_prefix(self.root)
            .ok()?
            .to_str()?
            .replace(std::path::MAIN_SEPARATOR, "/");
        let source = self.tree.and_then(|t| t.string("sourceRootRelativePath"));
        Some(match source {
            Some(prefix) if suffix.is_empty() => prefix.to_owned(),
            Some(prefix) => format!("{prefix}/{suffix}"),
            None => suffix,
        })
    }
}

// The phone's wire id must also be usable as a stored log id.
pub fn phone_session_id(id: &str) -> bool {
    id.len() <= 128
        && id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id.as_bytes().last().is_some_and(u8::is_ascii_alphanumeric)
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_-".contains(&b))
}

pub fn valid_reference(r: &Value) -> bool {
    r.only(&[
        "sessionId",
        "sessionDirectory",
        "storeId",
        "sessionGeneration",
    ]) && r
        .string("sessionDirectory")
        .is_some_and(|d| !d.contains('\0') && Path::new(d).is_absolute())
        && r.string("sessionId").is_some_and(|id| {
            let bytes = id.as_bytes();
            bytes.len() <= 512
                && bytes.first().is_some_and(u8::is_ascii_alphanumeric)
                && bytes.last().is_some_and(u8::is_ascii_alphanumeric)
                && bytes
                    .iter()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(b))
        })
        && ["storeId", "sessionGeneration"].iter().all(|key| {
            r.string(key).is_some_and(|v| {
                !v.is_empty() && !v.contains('\0') && v.encode_utf16().count() <= 512
            })
        })
}

fn lower_hex(s: &str) -> bool {
    s.bytes()
        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

pub(crate) fn valid_id(id: &str) -> bool {
    id.len() <= 64
        && id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b))
}

pub(crate) fn valid_source_root(path: &str) -> bool {
    let drive_prefix =
        |s: &str| matches!(s.as_bytes(), [letter, b':', ..] if letter.is_ascii_alphabetic());
    path.len() <= 8192
        && path.encode_utf16().count() <= 4096
        && !drive_prefix(path)
        && !path.bytes().any(|b| b.is_ascii_control() || b == b'\\')
        && path.split('/').all(|part| {
            !matches!(part, "" | "." | "..")
                && !part.eq_ignore_ascii_case(".git")
                // State::source pushes each segment; a Windows prefix replaces the base.
                && (!cfg!(windows) || !drive_prefix(part))
        })
}

pub(crate) fn valid_name(s: &str) -> bool {
    !s.is_empty() && s.chars().count() <= 255 && !s.bytes().any(|b| b.is_ascii_control())
}

impl State {
    pub fn load(dir: &Path) -> io::Result<Self> {
        let path = dir.join("state.json");
        if path.try_exists()? {
            let data = fs::read_to_string(&path)?;
            let value = wire::parse(&data).ok_or(io::ErrorKind::InvalidData)?;
            return Self::decode(path, &value)
                .ok_or_else(|| io::Error::other("invalid or unsupported daemon state"));
        }
        let state = Self {
            path,
            storage_full: false,
            counter: 0,
            generations: BTreeMap::new(),
            workspaces: vec![],
            worktrees: vec![],
            cleanup_skipped: BTreeMap::new(),
            settings: object! {"detachedRuntimeTtlMs":DEFAULT_DETACHED_RUNTIME_TTL_MS},
            devices: Devices::default(),
            pairings: Pairings::default(),
            identity: None,
            ttl: DEFAULT_DETACHED_RUNTIME_TTL_MS,
        };
        state.save()?;
        Ok(state)
    }
    fn decode(path: PathBuf, value: &Value) -> Option<Self> {
        if value.get("version")? != &Value::Number(1)
            || !value.only(&[
                "version",
                "irohSecretKey",
                "clients",
                "revokedClients",
                "worktrees",
                "workspaces",
                "workspaceGenerationCounter",
                "workspaceGenerations",
                "pendingPairingTickets",
                "pairingSecretTombstones",
                "settings",
            ])
        {
            return None;
        }
        let devices = Devices::decode(value)?;
        let identity = match value.get("irohSecretKey") {
            None => None,
            Some(Value::Array(bytes)) if bytes.len() == 32 => {
                let mut key = [0; 32];
                for (byte, value) in key.iter_mut().zip(bytes) {
                    let Value::Number(n) = value else { return None };
                    *byte = u8::try_from(*n).ok()?;
                }
                Some(SecretKey::from_bytes(&key))
            }
            _ => return None,
        };
        let pairings = Pairings::decode(value)?;
        let settings = authority::settings(value.get("settings"))?;
        let Value::Number(ttl) = *settings.get("detachedRuntimeTtlMs")? else {
            return None;
        };
        let Value::Number(counter) = *value.get("workspaceGenerationCounter")? else {
            return None;
        };
        if !(0..=MAX_GENERATION).contains(&counter) {
            return None;
        }
        let mut generations = BTreeMap::new();
        let mut seen = HashSet::new();
        let Value::Array(records) = value.get("workspaceGenerations")? else {
            return None;
        };
        for record in records {
            let name = record.string("workspaceName")?;
            let Value::Number(n) = *record.get("generation")? else {
                return None;
            };
            if !record.only(&["workspaceName", "generation"])
                || !valid_name(name)
                || !(1..=counter).contains(&n)
                || !seen.insert(n)
                || generations.insert(name.to_owned(), n).is_some()
            {
                return None;
            }
        }
        let mut names = HashSet::new();
        let mut workspaces = Vec::new();
        let Value::Array(items) = value.get("workspaces")? else {
            return None;
        };
        for ws in items {
            let name = ws.string("name")?;
            let path = ws.string("path")?;
            if !ws.only(&["name", "path", "localOnly", "toolsBlocked"])
                || !matches!(ws.get("toolsBlocked"), None | Some(Value::Bool(_)))
                || !Path::new(path).is_absolute()
                || !names.insert(name.to_lowercase())
            {
                return None;
            }
            let local = match ws.get("localOnly") {
                None => false,
                Some(Value::Bool(v)) => *v,
                _ => return None,
            };
            workspaces.push(Workspace {
                name: name.to_owned(),
                path: path.to_owned(),
                generation: *generations.get(name)?,
                local,
                tools_blocked: ws.get("toolsBlocked") == Some(&Value::Bool(true)),
            });
        }
        let Value::Array(worktrees) = value.get("worktrees")? else {
            return None;
        };
        let mut ids = HashSet::new();
        for tree in worktrees {
            if !crate::checkout::valid_archive(tree)
                || !tree.get("prReviewLaunches").is_none_or(review::launches)
                || !tree.only(&[
                    "id",
                    "workspaceName",
                    "path",
                    "branch",
                    "baseRef",
                    "createdAt",
                    "disposable",
                    "inactiveAt",
                    "sessionIds",
                    "defaultSessionIds",
                    "customSessionRefs",
                    "checkoutArchive",
                    "createdBySessionId",
                    "createdBySessionRef",
                    "sourceRootRelativePath",
                    "prReviewLaunches",
                ])
            {
                return None;
            }
            let name = tree.string("workspaceName")?;
            let id = tree.string("id")?;
            if !tree
                .get("sourceRootRelativePath")
                .is_none_or(|p| p.text().is_some_and(valid_source_root))
                || tree
                    .get("createdBySessionId")
                    .is_some_and(|id| id.text().is_none_or(str::is_empty))
                || tree.get("createdBySessionRef").is_some_and(|r| {
                    tree.string("createdBySessionId").is_none()
                        || (*r != Value::Null
                            && (!valid_reference(r)
                                || r.string("sessionId") != tree.string("createdBySessionId")))
                })
                || !workspaces.iter().any(|ws| ws.name == name)
                || !ids.insert((name, id))
                || !valid_id(id)
                || !Path::new(tree.string("path")?).is_absolute()
                || tree.string("branch")?.is_empty()
                || tree
                    .get("baseRef")
                    .is_some_and(|r| r.text().is_none_or(str::is_empty))
                || tree
                    .get("disposable")
                    .is_some_and(|v| !matches!(v, Value::Bool(_)))
            {
                return None;
            }
            for stamp in [Some(tree.get("createdAt")?), tree.get("inactiveAt")]
                .into_iter()
                .flatten()
            {
                if !matches!(stamp, Value::Number(0..=MAX_GENERATION)) {
                    return None;
                }
            }
            for list in [Some(tree.get("sessionIds")?), tree.get("defaultSessionIds")]
                .into_iter()
                .flatten()
            {
                if !matches!(list,Value::Array(a) if a.iter().all(|id|id.text().is_some_and(|s| !s.is_empty())))
                {
                    return None;
                }
            }
            if let Some(refs) = tree.get("customSessionRefs")
                && !matches!(refs,Value::Array(a) if a.iter().all(valid_reference))
            {
                return None;
            }
        }
        Some(Self {
            path,
            storage_full: false,
            counter,
            generations,
            workspaces,
            worktrees: worktrees.clone(),
            cleanup_skipped: BTreeMap::new(),
            settings,
            devices,
            pairings,
            identity,
            ttl,
        })
    }
    fn save(&self) -> io::Result<()> {
        let generations = self
            .generations
            .iter()
            .map(|(name, n)| object! {"workspaceName": name.as_str(), "generation":*n})
            .collect::<Vec<_>>();
        let mut data = object! {"version":1, "workspaceGenerationCounter":self.counter, "workspaceGenerations":generations,
        "workspaces":self.list(), "settings":self.settings.clone(),
        "worktrees":self.worktrees.clone()};
        self.pairings.encode(&mut data);
        self.devices.encode(&mut data);
        if let Some(identity) = &self.identity {
            let bytes = identity.to_bytes().map(|b| Value::Number(i64::from(b)));
            data.set("irohSecretKey", Vec::from(bytes));
        }
        // Count the final snapshot, including defaults added during load.
        if wire::value_count(&data) > wire::MAX_VALUES {
            return Err(io::ErrorKind::InvalidData.into());
        }
        publish(&self.path, &data)
    }
    fn commit(&mut self, next: Self) -> Result<(), &'static str> {
        if let Err(error) = next.save() {
            if matches!(
                error.kind(),
                io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded
            ) {
                self.storage_full = true;
                return Err("host_storage_full");
            }
            return Err("storage_error");
        }
        *self = next;
        self.storage_full = false;
        Ok(())
    }
    pub fn iroh_key(&self) -> io::Result<SecretKey> {
        let key = self.identity.clone().unwrap_or_else(SecretKey::generate);
        let id = key.public().to_string();
        for (record, field) in [
            ("relayCredential", "endpointNodeId"),
            ("relayCredentialClaim", "hostNodeId"),
        ] {
            if let Some(expected) = self.settings.get(record).and_then(|v| v.string(field))
                && expected != id
            {
                return Err(io::Error::other("Iroh identity does not match relay state"));
            }
        }
        Ok(key)
    }
    pub fn iroh_port(&self) -> Option<u16> {
        match self.settings.get("irohBindPort") {
            Some(Value::Number(port @ 1..=65535)) => Some(*port as u16),
            _ => None,
        }
    }
    // Publish the key and actual port together, against the latest control-loop state.
    pub fn persist_iroh(&mut self, key: SecretKey, port: u16) -> Result<(), &'static str> {
        if let Some(saved) = &self.identity {
            if saved.public() != key.public() {
                return Err("iroh_identity_changed");
            }
            if self.iroh_port() == Some(port) {
                return Ok(());
            }
        }
        let mut next = self.clone();
        next.identity = Some(key);
        next.settings.set("irohBindPort", i64::from(port));
        self.commit(next)
    }
    pub fn setting(&mut self, key: &str, value: impl Into<Value>) -> Result<(), &'static str> {
        let mut next = self.clone();
        next.settings.set(key, value);
        self.commit(next)
    }
    pub fn pairing_claim(&self, hash: &str) -> Option<&str> {
        self.pairings.claim(hash)
    }

    pub fn validate_pairing(&self, request: &Value) -> Result<i64, &'static str> {
        Pairings::default().issue(&self.workspaces, request, "", now(), None)?;
        Ok(self
            .workspaces
            .iter()
            .find(|ws| Some(ws.name.as_str()) == request.string("workspaceName"))
            .unwrap()
            .generation)
    }

    pub fn update_relay(
        &mut self,
        change: impl FnOnce(&mut BTreeMap<String, Value>, &mut Pairings),
    ) -> Result<(), &'static str> {
        let mut next = self.clone();
        let Value::Object(fields) = &mut next.settings else {
            unreachable!()
        };
        change(fields, &mut next.pairings);
        authority::settings(Some(&next.settings)).ok_or("invalid_relay_authority")?;
        next.iroh_key().map_err(|_| "iroh_identity_changed")?;
        self.commit(next)
    }

    #[cfg(test)]
    pub fn issue_pairing(&mut self, request: &Value, hash: &str) -> Result<i64, &'static str> {
        self.issue_ticket(request, hash, None)
    }

    pub fn issue_ticket(
        &mut self,
        request: &Value,
        hash: &str,
        claim: Option<&Value>,
    ) -> Result<i64, &'static str> {
        let mut next = self.clone();
        let expires = next
            .pairings
            .issue(&next.workspaces, request, hash, now(), claim)?;
        self.commit(next)?;
        journal::record(
            self.path.parent().unwrap(),
            "pairing_ticket_created",
            request.string("workspaceName"),
            true,
        );
        Ok(expires)
    }
    pub fn cancel_pairings(&mut self, hashes: &HashSet<&str>) -> Result<(), &'static str> {
        // A disconnected owner cannot retry. Deny redemption in this process
        // even on disk failure; an explicit cancel still needs a durable save
        // before we acknowledge it, including on retry.
        if let Some(claim) = self
            .settings
            .get("relayCredentialClaim")
            .and_then(|c| c.string("claimId"))
            && hashes.iter().any(|h| self.pairings.claim(h) == Some(claim))
            && let Value::Object(fields) = &mut self.settings
        {
            fields.remove("relayCredentialClaim");
        }
        self.pairings.cancel(hashes);
        self.save().map_err(|_| "storage_error")
    }
    pub fn expire_pairings(&mut self, now: i64) -> Result<(), &'static str> {
        let mut next = self.clone();
        if next.pairings.prune(now) {
            self.commit(next)?;
        }
        Ok(())
    }
    pub fn admit_phone(
        &mut self,
        node: &str,
        request: &pairing::Request,
        current: impl Fn() -> bool,
    ) -> Result<pairing::Grant, &'static str> {
        let mut next = self.clone();
        let now = now();
        let pruned = next.pairings.prune(now);
        let approved = request
            .secret_hash
            .as_deref()
            .and_then(|hash| self.pairings.claim(hash))
            .filter(|claim| {
                if self.settings.get("relayCredentialRevocation").is_some() {
                    return false;
                }
                // An approval always wins over an earlier timeout. A direct-only
                // decision is for this hello, not a change to the stored ticket.
                if let Some(Value::Array(endpoints)) =
                    self.settings.get("relayCredentialAppEndpoints")
                    && let Some(endpoint) = endpoints
                        .iter()
                        .find(|e| e.string("claimId") == Some(*claim))
                {
                    return endpoint.string("nodeId") == Some(node)
                        && endpoint.get("revocationPending") == Some(&Value::Bool(false));
                }
                request.direct_only
                    && self.settings.get("relayCredentialClaim").is_some_and(|c| {
                        c.string("claimId") == Some(*claim) && c.get("clientNodeId").is_none()
                    })
            });
        let decision = next.devices.admit(
            &mut next.pairings,
            &next.workspaces,
            node,
            request,
            now,
            approved,
        );
        if !current() {
            return Err("cancelled");
        }
        if !pruned && decision.as_ref().is_ok_and(|grant| !grant.consumed) {
            // A plain reconnect changes only the label and last-seen time.
            // A failed presence write must not strand a paired device.
            self.devices = next.devices;
            if self.save().is_err() {
                journal::log(
                    self.path.parent().unwrap(),
                    "warn",
                    "Could not save phone presence",
                );
            }
        } else if decision.is_ok() || pruned {
            self.commit(next)?;
        }
        if let Ok(grant) = &decision
            && grant.consumed
        {
            journal::record(
                self.path.parent().unwrap(),
                "pairing_ticket_consumed",
                Some(&request.workspace),
                true,
            );
        }
        decision
    }
    pub fn journal_dir(&self) -> &Path {
        self.path.parent().unwrap()
    }
    pub fn record_stream_limit(&self, node: &str, connection: &str, scope: &str, limit: usize) {
        journal::activity(
            self.path.parent().unwrap(),
            "iroh_security_stream_limit",
            None,
            Some(
                object! {"clientNodeId":node,"connectionId":connection,"scope":scope,"limit":limit as i64},
            ),
            Some("stream refused at daemon active-stream limit"),
        );
    }
    pub fn phone_workspace(&self, auth: &pairing::Authority) -> Option<&Workspace> {
        let ws = self
            .workspaces
            .iter()
            .find(|ws| ws.name == auth.workspace && ws.generation == auth.generation)?;
        (self.devices.authority(&auth.node, ws).as_ref() == Some(auth)).then_some(ws)
    }
    pub fn remember_phone_session(&mut self, auth: &pairing::Authority, sid: &str) -> bool {
        if self.devices.last_session(&auth.node, &auth.workspace) == Some(sid) {
            return true;
        }
        let mut next = self.clone();
        next.devices.remember(&auth.node, &auth.workspace, sid);
        if self.commit(next).is_err() {
            journal::log(
                self.path.parent().unwrap(),
                "warn",
                "Could not remember last phone session",
            );
            return false;
        }
        true
    }
    // Only an accepted structural move reports a change. The previous session
    // belongs to this relay, not necessarily the device's most recent open.
    pub fn remember_phone_move(
        &mut self,
        auth: &pairing::Authority,
        previous: &str,
        sid: &str,
    ) -> bool {
        let saved = self.remember_phone_session(auth, sid);
        let mut details = object! {"clientNodeId":auth.node.as_str(),"reason":"conversation_moved","sessionId":sid};
        if saved {
            details.set("previousSessionId", previous);
        } else {
            details.set("lastSessionUpdated", false);
        }
        journal::activity(
            self.path.parent().unwrap(),
            "session_changed",
            Some(&auth.workspace),
            Some(details),
            (!saved).then_some("Could not save the destination"),
        );
        saved
    }
    pub fn register_push_target(
        &mut self,
        node: &str,
        input: &Value,
    ) -> Result<Value, &'static str> {
        let mut next = self.clone();
        let result = next.devices.register_target(node, input, now())?;
        self.commit(next)?;
        Ok(result)
    }
    // A late invalidation must not disable a replacement registration.
    pub fn invalidate_target(
        &mut self,
        node: &str,
        snapshot: &[Value],
        id: &str,
    ) -> Result<(), &'static str> {
        if self.devices.targets(node) != snapshot {
            return Ok(());
        }
        let mut targets = snapshot.to_vec();
        for target in targets.iter_mut().filter(|t| t.string("id") == Some(id)) {
            target.set("enabled", false);
            target.set("updatedAt", now());
        }
        let mut next = self.clone();
        next.devices.replace_targets(node, targets);
        self.commit(next)
    }

    // Local authority disappears durably before the host sends the bounded,
    // best-effort relay cleanup. Without a dispatcher administer fails closed.
    pub fn revoke(&mut self, request: &Value) -> Result<Value, &'static str> {
        let mut next = self.clone();
        let node = request.string("clientNodeId").ok_or("invalid_request")?;
        next.devices.replace_targets(node, vec![]);
        next.devices.apply(request, now())?;
        if authority::requires_broker(&self.settings, node)
            && let Value::Object(fields) = &mut next.settings
        {
            if fields
                .get("relayCredentialClaim")
                .and_then(|claim| claim.string("clientNodeId"))
                == Some(node)
            {
                fields.remove("relayCredentialClaim");
            }
            if let Some(Value::Array(endpoints)) = fields.get_mut("relayCredentialAppEndpoints") {
                for endpoint in endpoints
                    .iter_mut()
                    .filter(|e| e.string("nodeId") == Some(node))
                {
                    endpoint.set("revocationPending", true);
                }
            }
        }
        self.commit(next)?;
        Ok(object! {"type":"ok", "id":request.string("id").unwrap()})
    }

    pub fn administer(&mut self, request: &Value) -> Result<Value, &'static str> {
        let mut next = self.clone();
        next.devices.apply(request, now())?;
        if request.string("type") == Some("client_revoke")
            && request
                .string("clientNodeId")
                .is_some_and(|node| authority::requires_broker(&self.settings, node))
        {
            // Broker revocation must be staged before publishing client removal.
            return Err("iroh_unavailable");
        }
        let id = request.string("id").unwrap();
        let result = if request.string("type") == Some("client_access_update") {
            let client = next
                .devices
                .clients()
                .into_iter()
                .find(|c| c.string("clientNodeId") == request.string("clientNodeId"))
                .ok_or("not_found")?;
            object! {"type":"client_access_updated","id":id,"client":client}
        } else {
            object! {"type":"ok","id":id}
        };
        self.commit(next)?;
        Ok(result)
    }
    #[cfg(test)]
    pub fn provision(&mut self, request: &Value) -> Result<Value, &'static str> {
        self.provision_for(request, None, &Default::default())
    }
    pub fn provision_for(
        &mut self,
        request: &Value,
        origin: Option<crate::checkout::WorkerOrigin<'_>>,
        workers: &crate::workers::Registry,
    ) -> Result<Value, &'static str> {
        let name = request.string("workspaceName").ok_or("invalid_request")?;
        // Jobs ask the host again before mutation and before publication.
        let attempt = |state: &mut Self| {
            let ws = state
                .workspaces
                .iter()
                .find(|w| w.name == name)
                .ok_or("not_found")?;
            crate::checkout::provision(
                state.path.parent().unwrap().parent().unwrap(),
                name,
                &ws.path,
                &state.worktrees,
                request,
                now(),
                origin.clone(),
            )
        };
        let record = if request.string("type") == Some("worktree_create") {
            self.with_capacity(name, workers, attempt)?
        } else {
            attempt(self)?
        };
        let status = Self::tree_status(&record, true);
        self.change_tree(None, Some(record))?;
        Ok(status)
    }
    pub fn source_path(ws: &Workspace, tree: &Value) -> PathBuf {
        let mut root = PathBuf::from(&ws.path);
        if let Some(relative) = tree.string("sourceRootRelativePath") {
            root.extend(relative.split('/'));
        }
        root
    }
    pub fn source(ws: &Workspace, tree: &Value) -> Option<String> {
        let root = Self::source_path(ws, tree);
        let path = root.to_str()?;
        (directory(path).as_deref() == Some(path)
            && crate::checkout::top_level(path).as_deref() == Ok(path))
        .then(|| path.to_owned())
    }
    pub fn repository(&self, ws: &Workspace, cwd: &str) -> Result<String, &'static str> {
        let cwd = directory(cwd).ok_or("invalid_working_directory")?;
        if self
            .placement(&cwd)
            .is_none_or(|owner| owner.generation != ws.generation)
        {
            return Err("invalid_working_directory");
        }
        let root = crate::checkout::top_level(&cwd)?;
        if let Some(tree) = self.checkout(&cwd) {
            if tree.string("path") != Some(&root) {
                return Err("nested_git_repository_unsupported");
            }
            let source = Self::source(ws, tree).ok_or("worktree_source_unregistered")?;
            if crate::checkout::common_dir(&source)? != crate::checkout::common_dir(&root)? {
                return Err("worktree_source_unregistered");
            }
            return Ok(source);
        }
        if !Path::new(&root).starts_with(&ws.path) {
            return Err("invalid_working_directory");
        }
        Ok(root)
    }
    pub(crate) fn allow_add(
        &self,
        ws: &Workspace,
        id: &str,
        path: &str,
    ) -> Result<(), &'static str> {
        if self.tree_record(&ws.name, id).is_some()
            || self.worktrees.iter().any(|tree| {
                tree.string("path") == Some(path)
                    || tree
                        .get("checkoutArchive")
                        .and_then(|a| a.string("quarantinePath"))
                        == Some(path)
            })
        {
            return Err("worktree_exists");
        }
        self.allow_restore(ws, &Value::Null)
    }
    pub(crate) fn allow_restore(&self, ws: &Workspace, record: &Value) -> Result<(), &'static str> {
        if self
            .worktrees
            .iter()
            .filter(|t| {
                t.string("workspaceName") == Some(&ws.name)
                    && *t != record
                    && crate::checkout::retained(t)
            })
            .count()
            >= crate::checkout::WORKSPACE_LIMIT
        {
            return Err("worktree_limit_reached");
        }
        Ok(())
    }
    pub(crate) fn publish_tree(
        &mut self,
        ws: &Workspace,
        before: Option<&Value>,
        after: Option<Value>,
    ) -> Result<(), &'static str> {
        if !self
            .workspaces
            .iter()
            .any(|w| w.generation == ws.generation && w.path == ws.path && w.name == ws.name)
        {
            return Err("workspace_unregistered");
        }
        let index = if let Some(tree) = before {
            if tree.string("workspaceName") != Some(&ws.name) {
                return Err("not_current");
            }
            Some(
                self.worktrees
                    .iter()
                    .position(|t| t == tree)
                    .ok_or("worktree_busy")?,
            )
        } else {
            None
        };
        if let Some(tree) = &after {
            let id = tree.string("id").ok_or("invalid_request")?;
            if tree.string("workspaceName") != Some(&ws.name)
                || before.is_some_and(|old| old.string("id") != Some(id))
            {
                return Err("not_current");
            }
            if index.is_none() {
                self.allow_add(ws, id, tree.string("path").ok_or("invalid_request")?)?;
            } else if before.is_some_and(|old| !crate::checkout::retained(old))
                && crate::checkout::retained(tree)
            {
                self.allow_restore(ws, before.unwrap())?;
            }
        }
        self.change_tree(index, after)
    }
    fn change_tree(
        &mut self,
        index: Option<usize>,
        after: Option<Value>,
    ) -> Result<(), &'static str> {
        let job = jobs::budget().is_some();
        if job {
            jobs::checkpoint(Step::Publish(
                index.map(|i| self.worktrees[i].clone()),
                after.clone(),
            ))?;
        }
        let mut next = self.clone();
        match (index, after) {
            (Some(i), Some(tree)) => next.worktrees[i] = tree,
            (Some(i), None) => {
                next.worktrees.remove(i);
            }
            (None, Some(tree)) => {
                next.cleanup_skipped.remove(tree.string("path").unwrap());
                next.worktrees.push(tree);
            }
            (None, None) => return Err("not_current"),
        }
        if job {
            *self = next;
            Ok(())
        } else {
            self.commit(next)
        }
    }
    pub(crate) fn note_cleanup(&mut self, record: &Value, reason: Option<&'static str>) {
        let path = record.string("path").unwrap();
        if let Some(reason) = reason {
            self.cleanup_skipped.insert(path.into(), (now(), reason));
        } else {
            self.cleanup_skipped.remove(path);
        }
    }
    pub(crate) fn tree_busy(&self, tree: &Value, workers: &crate::workers::Registry) -> bool {
        let Some(Value::Array(ids)) = tree.get("sessionIds") else {
            return true;
        };
        workers.checkout_busy(tree.string("path").unwrap(), ids)
            || ids
                .iter()
                .any(|id| id.text().is_some_and(|sid| workers.reserved(sid)))
            || review::entries(tree).iter().any(|launch| {
                launch
                    .string("sessionId")
                    .is_some_and(|sid| workers.reserved(sid))
            })
    }
    pub fn runtime_disposed(&mut self, ws: &Workspace, sid: &str, root: Option<&str>) {
        if self
            .settings
            .get("worktreeCleanup")
            .and_then(|c| c.get("retention"))
            .and_then(|r| r.get("enabled"))
            == Some(&Value::Bool(false))
            || !self
                .workspaces
                .iter()
                .any(|w| w.generation == ws.generation)
        {
            return;
        }
        let mut next = None;
        let at = now();
        for (index, tree) in self.worktrees.iter().enumerate() {
            if tree.string("workspaceName") == Some(&ws.name)
                && (tree.string("path") == root || tree.string("createdBySessionId") == Some(sid))
            {
                let state = next.get_or_insert_with(|| self.clone());
                state.worktrees[index].set("inactiveAt", at);
            }
        }
        if let Some(next) = next
            && self.commit(next).is_err()
        {
            journal::log(
                self.path.parent().unwrap(),
                "warn",
                "Could not persist checkout inactivity",
            );
        }
    }
    fn with_capacity<T>(
        &mut self,
        workspace: &str,
        workers: &crate::workers::Registry,
        mut attempt: impl FnMut(&mut Self) -> Result<T, &'static str>,
    ) -> Result<T, &'static str> {
        // Only retry after admission has validated the request and reported a
        // full workspace. Each retry must have freed one slot in that workspace.
        for _ in 0..crate::checkout::WORKSPACE_LIMIT {
            match attempt(self) {
                Err("worktree_limit_reached") if self.sweep_expired(workers, Some(workspace)) => (),
                result => return result,
            }
        }
        attempt(self)
    }
    #[cfg(test)]
    pub fn sweep_checkouts(&mut self, workers: &crate::workers::Registry) {
        self.cleanup_skipped.clear();
        self.sweep_expired(workers, None);
    }
    pub(crate) fn begin_sweep(&mut self) -> std::collections::VecDeque<Value> {
        self.cleanup_skipped.clear();
        self.expired(None)
            .into_iter()
            .map(|(_, i)| self.worktrees[i].clone())
            .collect()
    }
    pub(crate) fn sweep_expired(
        &mut self,
        workers: &crate::workers::Registry,
        capacity: Option<&str>,
    ) -> bool {
        for (_, index) in self.expired(capacity) {
            if self.sweep_one(workers, index) && capacity.is_some() {
                return true;
            }
        }
        false
    }
    pub(crate) fn sweep_candidate(&mut self, workers: &crate::workers::Registry, record: &Value) {
        if let Some((_, index)) = self
            .expired(None)
            .into_iter()
            .find(|(_, index)| self.worktrees[*index] == *record)
        {
            self.sweep_one(workers, index);
        }
    }
    fn expired(&self, capacity: Option<&str>) -> Vec<(i64, usize)> {
        let cleanup = self.settings.get("worktreeCleanup").cloned();
        let retention = cleanup.as_ref().and_then(|c| c.get("retention"));
        let ttl = match retention {
            None if capacity.is_none() => 3_600_000,
            Some(policy) if policy.get("enabled") == Some(&Value::Bool(true)) => {
                let Some(Value::Number(ms @ 1..=MAX_GENERATION)) = policy.get("ttlMs") else {
                    return vec![];
                };
                *ms
            }
            _ => return vec![],
        };
        let cutoff = now() - ttl;
        let mut candidates = Vec::new();
        for (index, tree) in self.worktrees.iter().enumerate() {
            if capacity.is_some_and(|name| tree.string("workspaceName") != Some(name))
                || tree.get("checkoutArchive").is_some()
                || review::recorded(tree)
                || tree.get("disposable") != Some(&Value::Bool(true))
            {
                continue;
            }
            if let Some(Value::Number(t)) = tree.get("inactiveAt").or_else(|| tree.get("createdAt"))
                && *t <= cutoff
            {
                candidates.push((*t, index));
            }
        }
        if capacity.is_some() {
            candidates.sort_unstable();
        }
        candidates
    }
    fn sweep_one(&mut self, workers: &crate::workers::Registry, index: usize) -> bool {
        let cleanup = self.settings.get("worktreeCleanup").cloned();
        let retention = cleanup.as_ref().and_then(|c| c.get("retention"));
        let agent = self.path.parent().unwrap().parent().unwrap().to_owned();
        let tree = &self.worktrees[index];
        let name = tree.string("workspaceName").unwrap().to_owned();
        let source = self
            .workspaces
            .iter()
            .find(|w| w.name == name)
            .and_then(|w| Self::source(w, tree));
        let records = self.worktrees.clone();
        // Default retention parks a recoverable copy. Only an explicit
        // retention policy authorizes reclaiming regenerable output.
        let persist = |v| self.change_tree(Some(index), Some(v));
        let result = match (source, cleanup.as_ref().filter(|_| retention.is_some())) {
            (None, _) => Err("source_unavailable"),
            (Some(source), Some(policy)) => {
                crate::checkout::reclaim(&agent, &source, &records, index, workers, policy, persist)
            }
            (Some(source), None) => {
                crate::checkout::archive(&agent, &source, &records, index, workers, persist)
            }
        };
        let record = &records[index];
        let mut details = object! {"worktreeId":record.string("id").unwrap()};
        let failure = result.err().map(|code| {
            if code == "worktree_busy" {
                "busy"
            } else {
                code
            }
        });
        if let Some(reason) = failure {
            details.set("reason", reason);
        }
        if jobs::budget().is_some() {
            let _ = jobs::checkpoint(Step::Cleanup(record.clone(), failure));
        } else {
            self.note_cleanup(record, failure);
        }
        journal::activity(
            self.path.parent().unwrap(),
            if failure.is_some() {
                "worktree_retention_skipped"
            } else {
                "worktree_retention_removed"
            },
            Some(&name),
            Some(details),
            failure,
        );
        failure.is_none()
    }
    // Only a current, independently indexed session may initiate recovery.
    pub fn prepare_checkout(
        &mut self,
        cwd: &str,
        stored: &crate::store::Location,
        workers: &crate::workers::Registry,
    ) -> Result<Option<String>, &'static str> {
        let Some(tree) = self.checkout(cwd) else {
            return Ok(None);
        };
        if review::recorded(tree) {
            return self
                .stored_review_project(&workers.command, stored)
                .filter(|_| stored.cwd == cwd)
                .map(|source| Some(source.to_owned()))
                .ok_or("worktree_restore_failed");
        }
        let root = tree.string("path").unwrap().to_owned();
        let sid = stored.reference.string("sessionId").unwrap();
        let name = tree.string("workspaceName").unwrap();
        let creator = tree.get("createdBySessionRef") == Some(&stored.reference);
        if !creator && (stored.cwd != cwd || self.worktrees.iter().any(|other| {
            other.string("workspaceName") == Some(name) && other.string("id") != tree.string("id")
                && matches!(other.get("sessionIds"), Some(Value::Array(ids)) if ids.iter().any(|v|v.text()==Some(sid)))
        })) { return Err("worktree_restore_failed"); }
        if tree.get("checkoutArchive").is_some() {
            let index = self
                .worktrees
                .iter()
                .position(|t| t.string("path") == Some(&root))
                .unwrap();
            let source = self
                .workspaces
                .iter()
                .find(|w| w.name == name)
                .and_then(|w| Self::source(w, tree))
                .ok_or("worktree_source_unregistered")?;
            let agent = self.path.parent().unwrap().parent().unwrap().to_owned();
            let name = name.to_owned();
            self.with_capacity(&name, workers, |state| {
                let records = state.worktrees.clone();
                crate::checkout::restore(&agent, &source, &records, index, |mut v| {
                    if v.get("checkoutArchive").is_none() {
                        v.set("inactiveAt", now());
                    }
                    state.change_tree(Some(index), Some(v))
                })
            })?;
        }
        if directory(cwd).as_deref() != Some(cwd)
            || directory(&root).as_ref() != Some(&root)
            || self.checkout(cwd).and_then(|t| t.string("path")) != Some(&root)
        {
            return Err("worktree_restore_failed");
        }
        Ok(None)
    }
    pub fn pin_checkout(
        &mut self,
        request: &Value,
        workers: &crate::workers::Registry,
    ) -> Result<(String, fs::File), &'static str> {
        let path = request.string("path").ok_or("invalid_request")?;
        let cwd = directory(path).unwrap_or_else(|| path.to_owned());
        let reference = request
            .get("sessionRef")
            .filter(|r| valid_reference(r))
            .ok_or("invalid_request")?;
        let tree = self.checkout(&cwd).ok_or("not_found")?;
        let root = tree.string("path").unwrap().to_owned();
        let sid = reference.string("sessionId").unwrap();
        let stored = crate::store::for_restore(
            &workers.command,
            Path::new(reference.string("sessionDirectory").unwrap()),
            sid,
        )
        .ok_or("worktree_restore_failed")?;
        if stored.reference != *reference {
            return Err("worktree_restore_failed");
        }
        self.prepare_checkout(&cwd, &stored, workers)?;
        let agent = self.path.parent().unwrap().parent().unwrap();
        let lease = crate::checkout::lease(agent, &root, true)?;
        Ok((root, lease))
    }
    pub fn remove_checkout(
        &mut self,
        request: &Value,
        workers: &crate::workers::Registry,
    ) -> Result<(), &'static str> {
        let name = request.string("workspaceName").ok_or("invalid_request")?;
        let id = request.string("worktreeId").ok_or("invalid_request")?;
        // Only Host::remove_tree constructs a control selection after local
        // authentication or a scoped worktrees.manage grant. Workers cannot force.
        let management = match request.get("type") {
            None => false,
            Some(kind)
                if kind.text() == Some("worktree_remove")
                    && request.only(&["type", "id", "workspaceName", "worktreeId", "force"]) =>
            {
                true
            }
            _ => return Err("invalid_request"),
        };
        let force = match request.get("force") {
            None => false,
            Some(Value::Bool(value)) => management && *value,
            _ => return Err("invalid_request"),
        };
        if !self.workspaces.iter().any(|w| w.name == name) {
            return Err("not_found");
        }
        let index = self
            .worktrees
            .iter()
            .position(|tree| {
                tree.string("workspaceName") == Some(name) && tree.string("id") == Some(id)
            })
            .ok_or("worktree_not_found")?;
        let tree = &self.worktrees[index];
        if !management && review::recorded(tree) {
            return Err("worktree_busy");
        }
        if let Some(archive) = tree.get("checkoutArchive") {
            if !management {
                return Err("recovery_required");
            }
            let quarantine = archive.string("quarantinePath").ok_or("storage_error")?;
            if !fs::symlink_metadata(quarantine).is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
            {
                return Err("worktree_dirty");
            }
        }
        if self.tree_busy(tree, workers)
            || (!force
                && review::entries(tree)
                    .iter()
                    .any(|launch| launch.get("sessionGeneration").is_none()))
        {
            return Err("worktree_busy");
        }
        if !management && tree.get("disposable") != Some(&Value::Bool(true)) {
            return Err("worktree_source_unregistered");
        }
        let agent = self.path.parent().unwrap().parent().unwrap().to_owned();
        let records = self.worktrees.clone();
        let workspaces = self.workspaces.clone();
        let cleanup = management.then(|| {
            self.settings
                .get("worktreeCleanup")
                .cloned()
                .unwrap_or(Value::Null)
        });
        crate::checkout::remove(
            &agent,
            &workspaces,
            &records,
            index,
            force,
            cleanup.as_ref().map(|settings| (settings, workers)),
            |recovery| {
                let replacement = if let Some(path) = recovery {
                    let mut tree = self.worktrees[index].clone();
                    // A late writer left a live copy, not a cold archive.
                    let Value::Object(fields) = &mut tree else {
                        return Err("storage_error");
                    };
                    fields.remove("checkoutArchive");
                    fields.insert("path".into(), path.into());
                    Some(tree)
                } else {
                    None
                };
                self.change_tree(Some(index), replacement)
            },
        )
    }
    pub fn bind_id(&mut self, request: &Value) -> Result<(), &'static str> {
        let name = request.string("workspaceName").ok_or("invalid_request")?;
        let tree = request.string("worktreeId").ok_or("invalid_request")?;
        let sid = request
            .string("sessionId")
            .filter(|s| !s.is_empty())
            .ok_or("invalid_request")?;
        if !self.workspaces.iter().any(|w| w.name == name) {
            return Err("not_found");
        }
        let mut next = self.clone();
        let record = next
            .worktrees
            .iter_mut()
            .find(|v| v.string("workspaceName") == Some(name) && v.string("id") == Some(tree))
            .ok_or("worktree_not_found")?;
        if review::recorded(record) {
            return Err("worktree_busy");
        }
        if record.get("checkoutArchive").is_some() {
            return Err("recovery_required");
        }
        // An ID-only binding has no proof of the store it came from.
        let Some(Value::Array(ids)) = record.get("sessionIds") else {
            return Err("invalid_request");
        };
        if ids.iter().any(|v| v.text() == Some(sid)) {
            return Ok(());
        }
        let mut ids = ids.clone();
        ids.push(sid.into());
        record.set("sessionIds", ids);
        self.commit(next)
    }
    pub fn tree_record(&self, name: &str, id: &str) -> Option<&Value> {
        self.worktrees
            .iter()
            .find(|t| t.string("workspaceName") == Some(name) && t.string("id") == Some(id))
    }
    pub fn tree_path(&self, name: &str, id: &str) -> Option<&str> {
        self.tree_record(name, id)?.string("path")
    }
    // Never lend the parent's grant to a nested repository registered separately.
    // Browsing does not run Git or restore archives. Opening also verifies the
    // linked checkout against the source repository under a shared lease.
    pub fn phone_tree(&self, ws: &Workspace, tree: &Value) -> bool {
        if tree.string("workspaceName") != Some(&ws.name) {
            return false;
        }
        let source = Self::source_path(ws, tree);
        let root = tree.string("path").unwrap();
        self.placement(source.to_str().unwrap())
            .is_some_and(|owner| owner.path == ws.path)
            && (tree.get("checkoutArchive").is_some() || directory(root).as_deref() == Some(root))
    }

    // A bare sessionIds binding can place a fresh log after a store miss,
    // never authorize a resume or restoration.
    pub fn replacement_tree(&self, ws: &Workspace, sid: &str) -> Option<&Value> {
        let mut bindings = self
            .worktrees
            .iter()
            .filter(|t| Self::binds_session(t, sid));
        let tree = bindings.next()?;
        if bindings.next().is_some()
            || review::recorded(tree)
            || tree.get("checkoutArchive").is_some()
            || !self.phone_tree(ws, tree)
            || self.checkout(tree.string("path")?) != Some(tree)
        {
            return None;
        }
        // A known custom-only namesake is not an unqualified binding.
        let custom = matches!(tree.get("customSessionRefs"), Some(Value::Array(refs)) if refs.iter().any(|r| r.string("sessionId") == Some(sid)));
        let default = matches!(tree.get("defaultSessionIds"), Some(Value::Array(ids)) if ids.iter().any(|id| id.text() == Some(sid)));
        (!custom || default).then_some(tree)
    }

    // `last` can replace a deleted default log with a fresh ID. Only an
    // unqualified binding can name a new log or badge a workspace log.
    pub fn id_only_tree(&self, ws: &Workspace, sid: &str) -> Option<&Value> {
        let tree = self.replacement_tree(ws, sid)?;
        (!matches!(tree.get("defaultSessionIds"), Some(Value::Array(ids)) if ids.iter().any(|id| id.text() == Some(sid))))
            .then_some(tree)
    }

    pub fn owns_workspace_log(&self, ws: &Workspace, cwd: &str) -> bool {
        let Some(agent) = self.path.parent().and_then(Path::parent) else {
            return false;
        };
        self.checkout(cwd).is_none()
            && self
                .placement(cwd)
                .is_some_and(|owner| owner.path == ws.path)
            && !Path::new(cwd).starts_with(agent.join("worktrees"))
    }

    pub fn phone_placement<'a>(
        &'a self,
        ws: &'a Workspace,
        cwd: &str,
        sid: &str,
        created: Option<i64>,
    ) -> Option<PhonePlacement<'a>> {
        let tree = self.checkout(cwd);
        let root = if let Some(tree) = tree {
            if review::recorded(tree) {
                let launch = self.review_launch(ws, sid).ok()??;
                launch.get("sessionGeneration")?;
                if launch.get("placement")?.string("cwd") != Some(cwd) {
                    return None;
                }
            }
            // A disposable path can have been re-used. An adopted checkout,
            // in contrast, may have hosted sessions before it was registered.
            if !self.phone_tree(ws, tree)
                || (tree.get("disposable") == Some(&Value::Bool(true))
                    && matches!((created, tree.get("createdAt")), (Some(time), Some(Value::Number(start))) if time < *start))
            {
                return None;
            }
            tree.string("path")?
        } else {
            if !self.owns_workspace_log(ws, cwd) {
                return None;
            }
            &ws.path
        };
        // An id-only binding is not placement evidence. Conflicting bindings
        // cannot redirect an ordinary session or select another checkout.
        if self.bound_elsewhere(sid, tree) {
            return None;
        }
        Some(PhonePlacement { root, tree })
    }

    // A binding with a known store cannot badge a namesake outside the
    // checkout. The reader also requires uniqueness across all registrations.
    fn badge_ids(&self, tree: &Value) -> Vec<Value> {
        let Some(Value::Array(ids)) = tree.get("sessionIds") else {
            return vec![];
        };
        if ids.is_empty()
            || tree.get("checkoutArchive").is_some()
            || self.checkout(tree.string("path").unwrap()) != Some(tree)
        {
            return vec![];
        }
        let mut qualified = HashSet::<&str>::new();
        if let Some(Value::Array(defaults)) = tree.get("defaultSessionIds") {
            qualified.extend(defaults.iter().filter_map(Value::text));
        }
        if let Some(Value::Array(refs)) = tree.get("customSessionRefs") {
            qualified.extend(refs.iter().filter_map(|r| r.string("sessionId")));
        }
        ids.iter()
            .filter(|id| !qualified.contains(id.text().unwrap()))
            .cloned()
            .collect()
    }

    // The store filters before pagination. Keep ineligible roots as exclusions
    // so their logs cannot fall through to a less specific registration.
    pub fn session_scope(&self, ws: &Workspace) -> Value {
        let roots = self
            .workspaces
            .iter()
            .filter(|other| other.path != ws.path && Path::new(&other.path).starts_with(&ws.path))
            .map(|other| Value::from(other.path.as_str()))
            .collect::<Vec<_>>();
        let mut trees = self.worktrees.iter().map(|tree| {
            let mut entry = object! {"path":tree.string("path").unwrap(),"sessionIds":tree.get("sessionIds").unwrap().clone()};
            if self.phone_tree(ws, tree) {
                if review::recorded(tree) {
                    let refs = self.review_refs(ws, tree);
                    if refs.is_empty() { return entry; }
                    entry.set("reviewRefs", refs);
                } else {
                    let badges = self.badge_ids(tree);
                    if !badges.is_empty() { entry.set("badgeIds", badges); }
                }
                entry.set("id", tree.string("id").unwrap());
                if tree.get("disposable") == Some(&Value::Bool(true)) {
                    entry.set("since", tree.get("createdAt").unwrap().clone());
                }
            }
            entry
        }).collect::<Vec<_>>();
        trees.sort_by_key(|t| std::cmp::Reverse(t.string("path").unwrap().len()));
        object! {"root":ws.path.as_str(), "excludeRoots":roots, "trees":trees}
    }
    fn binds_session(tree: &Value, sid: &str) -> bool {
        matches!(tree.get("sessionIds"), Some(Value::Array(ids)) if ids.iter().any(|id| id.text() == Some(sid)))
            || review::entries(tree)
                .iter()
                .any(|entry| entry.string("sessionId") == Some(sid))
    }
    pub fn bound_elsewhere(&self, sid: &str, home: Option<&Value>) -> bool {
        self.worktrees.iter().any(|tree| {
            tree.string("path") != home.and_then(|t| t.string("path"))
                && Self::binds_session(tree, sid)
        })
    }
    pub fn checkout(&self, cwd: &str) -> Option<&Value> {
        self.worktrees
            .iter()
            .rev()
            .filter(|tree| Path::new(cwd).starts_with(tree.string("path").unwrap()))
            .max_by_key(|tree| tree.string("path").unwrap().len())
    }
    pub fn resolve(&self, id: &str, cwd: &str) -> Option<Value> {
        let tree = self.checkout(cwd)?;
        let ws = self.placement(cwd)?;
        Some(
            object! {"type":"worktree_resolve_result","id":id,"workspaceName":ws.name.as_str(),"workspacePath":ws.path.as_str(),"worktreePath":tree.string("path")?,"worktreeId":tree.string("id")?},
        )
    }
    fn tree_status(tree: &Value, available: bool) -> Value {
        let mut status = object! {"available":available};
        for key in [
            "id",
            "workspaceName",
            "path",
            "branch",
            "baseRef",
            "createdAt",
            "createdBySessionId",
            "sessionIds",
        ] {
            if let Some(v) = tree.get(key) {
                status.set(key, v.clone());
            }
        }
        status
    }
    // Adopted checkouts can be older than their records. Older generated PR
    // checkouts have a creation receipt instead of the disposable flag.
    fn daemon_created(tree: &Value) -> bool {
        if let Some(flag) = tree.get("disposable") {
            return flag == &Value::Bool(true);
        }
        let id = tree.string("id");
        tree.string("branch").and_then(|b| b.strip_prefix("volt/")) == id
            && review::entries(tree).iter().any(|launch| {
                launch.string("disposition") == Some("created")
                    && launch.get("placement").and_then(|p| p.string("worktreeId")) == id
            })
    }
    pub fn trees(&self, name: Option<&str>, command: &[std::ffi::OsString]) -> Option<Vec<Value>> {
        if name.is_some_and(|n| !self.workspaces.iter().any(|ws| ws.name == n)) {
            return None;
        }
        let mut checkouts = BTreeMap::new();
        let mut statuses = Vec::new();
        let mut bound = Vec::new();
        for tree in self
            .worktrees
            .iter()
            .filter(|tree| name.is_none() || tree.string("workspaceName") == name)
        {
            let ws = self
                .workspaces
                .iter()
                .find(|w| Some(w.name.as_str()) == tree.string("workspaceName"))?;
            let path = tree.string("path")?;
            let source = Self::source_path(ws, tree);
            let source = source.to_str()?;
            let available = directory(path).as_deref() == Some(path)
                && directory(source).as_deref() == Some(source)
                && checkouts
                    .entry(source.to_owned())
                    .or_insert_with(|| crate::checkout::listed_paths(source))
                    .as_ref()
                    .is_none_or(|paths| paths.contains(path));
            let mut status = Self::tree_status(tree, available);
            if available {
                if let Ok(dirty) = crate::checkout::dirty(path, review::recorded(tree)) {
                    status.set("dirty", dirty);
                }
                if let Some(counts) = crate::checkout::ahead_behind(source, tree) {
                    status.set("aheadBehind", counts);
                }
            }
            if let Some((at, reason)) = self.cleanup_skipped.get(path)
                && matches!(tree.get("createdAt"), Some(Value::Number(t)) if t <= at)
                && crate::checkout::retained(tree)
            {
                status.set("cleanupSkipped", *reason);
            }
            if matches!(tree.get("sessionIds"), Some(Value::Array(ids)) if !ids.is_empty())
                && Self::daemon_created(tree)
            {
                bound.push((statuses.len(), tree));
            }
            statuses.push(status);
        }
        if !bound.is_empty()
            && let Some(agent) = self.path.parent().and_then(Path::parent)
        {
            crate::checkout::filter_bindings(command, agent, &bound, &mut statuses);
        }
        Some(statuses)
    }
    pub fn bind(&mut self, workspace: &str, root: &str, reference: &Value) -> io::Result<()> {
        let Some(index) = self.worktrees.iter().position(|tree| {
            tree.string("workspaceName") == Some(workspace) && tree.string("path") == Some(root)
        }) else {
            return Ok(());
        };
        let home = &self.worktrees[index];
        if review::recorded(home) {
            let bound = self
                .placement(root)
                .and_then(|ws| self.bound_review(ws, home, root, reference));
            return bound
                .map(|_| ())
                .ok_or_else(|| io::Error::other("review checkout unavailable"));
        }
        let mut next = self.clone();
        let tree = &mut next.worktrees[index];
        if tree.get("checkoutArchive").is_some() {
            return Err(io::Error::other("archived checkout"));
        }
        let sid = reference.get("sessionId").unwrap();
        let default = self
            .path
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("sessions");
        let binding = if Path::new(reference.string("sessionDirectory").unwrap()) == default {
            ("defaultSessionIds", sid)
        } else {
            ("customSessionRefs", reference)
        };
        for (field, value) in [("sessionIds", sid), binding] {
            let mut entries = match tree.get(field) {
                Some(Value::Array(entries)) => entries.clone(),
                _ => Vec::new(),
            };
            if !entries.contains(value) {
                if field == "customSessionRefs" {
                    // Retention checks every binding; never keep a superseded log.
                    entries.retain(|r| {
                        r.get("sessionId") != Some(sid)
                            || r.get("storeId") != reference.get("storeId")
                    });
                }
                entries.push(value.clone());
            }
            tree.set(field, entries);
        }
        next.save()?;
        *self = next;
        Ok(())
    }
    // The most specific containing root wins. Registration order breaks
    // ties when the same directory has several workspace names.
    pub fn placement(&self, cwd: &str) -> Option<&Workspace> {
        if let Some(checkout) = self.checkout(cwd) {
            let owner = checkout.string("workspaceName")?;
            return self.workspaces.iter().find(|ws| ws.name == owner);
        }
        self.workspaces
            .iter()
            .rev()
            .filter(|ws| Path::new(cwd).starts_with(&ws.path))
            .max_by_key(|ws| ws.path.len())
    }
    pub fn list(&self) -> Vec<Value> {
        self.workspaces.iter().map(Workspace::status).collect()
    }
    pub fn register(
        &mut self,
        name: &str,
        path: &str,
        local: bool,
    ) -> Result<Workspace, &'static str> {
        if !valid_name(name) {
            return Err("invalid_workspace");
        }
        let path = directory(path).ok_or("invalid_workspace")?;
        if let Some(ws) = self
            .workspaces
            .iter()
            .find(|ws| ws.name.to_lowercase() == name.to_lowercase())
        {
            if ws.name != name {
                return Err("workspace_name_taken");
            }
            if ws.path != path {
                // Missing is distinct from inaccessible. Never replace a
                // workspace on a permissions or I/O error, or on auto-add.
                if local
                    || !fs::metadata(&ws.path).is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
                {
                    return Err("workspace_name_taken");
                }
                if self.counter == MAX_GENERATION {
                    return Err("generation_exhausted");
                }
                let mut next = self.clone();
                next.counter += 1;
                // A pending ticket was issued for the previous registration.
                next.pairings.unregister(name);
                let moved = next.workspaces.iter_mut().find(|w| w.name == name).unwrap();
                moved.path = path;
                moved.local = false;
                moved.generation = next.counter;
                let moved = moved.clone();
                next.generations.insert(name.to_owned(), next.counter);
                self.commit(next)?;
                journal::record(
                    self.path.parent().unwrap(),
                    "workspace_registered",
                    Some(name),
                    true,
                );
                return Ok(moved);
            }
            if !ws.local || local {
                return Ok(ws.clone());
            }
            let mut shared = ws.clone();
            shared.local = false;
            let mut next = self.clone();
            *next.workspaces.iter_mut().find(|w| w.name == name).unwrap() = shared.clone();
            self.commit(next)?;
            journal::record(
                self.path.parent().unwrap(),
                "workspace_registered",
                Some(name),
                true,
            );
            return Ok(shared);
        }
        if self.counter == MAX_GENERATION {
            return Err("generation_exhausted");
        }
        let mut next = self.clone();
        next.counter += 1;
        let ws = Workspace {
            name: name.to_owned(),
            path,
            generation: next.counter,
            local,
            tools_blocked: false,
        };
        next.generations.insert(ws.name.clone(), ws.generation);
        next.workspaces.retain(|w| w.name != name);
        next.workspaces.push(ws.clone());
        self.commit(next)?;
        journal::record(
            self.path.parent().unwrap(),
            "workspace_registered",
            Some(name),
            true,
        );
        Ok(ws)
    }
    pub fn remove(&mut self, name: &str) -> Result<Workspace, &'static str> {
        let mut details = object! {"source":"state_only_fallback"};
        let result = self.remove_with_details(name, &mut details);
        journal::activity(
            self.path.parent().unwrap(),
            "workspace_unregistered",
            Some(name),
            Some(details),
            result.as_ref().err().copied(),
        );
        result
    }
    // The caller owns the audit: a phone also reports the requesting stream
    // and the effects of retiring the registration after the durable change.
    pub(crate) fn remove_with_details(
        &mut self,
        name: &str,
        details: &mut Value,
    ) -> Result<Workspace, &'static str> {
        let mut ids: Vec<_> = self
            .worktrees
            .iter()
            .filter(|tree| tree.string("workspaceName") == Some(name))
            .filter_map(|tree| tree.string("id"))
            .collect();
        if !ids.is_empty() {
            ids.sort_unstable();
            details.set("worktreeCount", ids.len() as i64);
            details.set(
                "worktreeIds",
                ids.into_iter().map(Value::from).collect::<Vec<_>>(),
            );
            Err("workspace_has_worktrees")
        } else if let Some(index) = self.workspaces.iter().position(|w| w.name == name) {
            let mut next = self.clone();
            let removed = next.workspaces.remove(index);
            next.pairings.unregister(name);
            self.commit(next).map(|()| removed)
        } else {
            Err("not_found")
        }
    }
}
