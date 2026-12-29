//! The local subset of VoltdStateFileV1. Unsupported authority or worktree
//! records stop startup; a partial reader must never drop them on write.
use crate::{
    devices::{Devices, Pairings, pairing},
    instance::{now, publish},
    journal,
    wire::{self, Value, object},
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
    counter: i64,
    generations: BTreeMap<String, i64>,
    pub workspaces: Vec<Workspace>,
    worktrees: Vec<Value>,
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
            counter: 0,
            generations: BTreeMap::new(),
            workspaces: vec![],
            worktrees: vec![],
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
            counter,
            generations,
            workspaces,
            worktrees: worktrees.clone(),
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
        next.save().map_err(|_| "storage_error")?;
        *self = next;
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
    pub fn issue_pairing(&mut self, request: &Value, hash: &str) -> Result<i64, &'static str> {
        let mut next = self.clone();
        let expires = next
            .pairings
            .issue(&next.workspaces, request, hash, now())?;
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
        let decision = next
            .devices
            .admit(&mut next.pairings, &next.workspaces, node, request, now);
        if !current() {
            return Err("cancelled");
        }
        if decision.is_ok() || pruned {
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
    pub fn provision(&mut self, request: &Value) -> Result<Value, &'static str> {
        self.provision_for(request, None)
    }
    pub fn provision_for(
        &mut self,
        request: &Value,
        origin: Option<crate::checkout::WorkerOrigin<'_>>,
    ) -> Result<Value, &'static str> {
        let name = request.string("workspaceName").ok_or("invalid_request")?;
        let ws = self
            .workspaces
            .iter()
            .find(|w| w.name == name)
            .ok_or("not_found")?;
        // No events interleave the generation check, Git operation and publication.
        let record = crate::checkout::provision(
            self.path.parent().unwrap().parent().unwrap(),
            name,
            &ws.path,
            &self.worktrees,
            request,
            now(),
            origin,
        )?;
        let mut next = self.clone();
        next.worktrees.push(record);
        self.commit(next)?;
        Ok(self.trees(Some(name)).unwrap().pop().unwrap())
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
    fn save_tree(&mut self, index: usize, tree: Value) -> Result<(), &'static str> {
        let mut next = self.clone();
        next.worktrees[index] = tree;
        self.commit(next)
    }
    pub fn sweep_checkouts(&mut self, workers: &crate::workers::Registry) {
        let retention = self
            .settings
            .get("worktreeCleanup")
            .and_then(|c| c.get("retention"));
        let ttl = match retention {
            None => 3_600_000,
            Some(policy) if policy.get("enabled") == Some(&Value::Bool(true)) => {
                let Some(Value::Number(ms @ 1..=MAX_GENERATION)) = policy.get("ttlMs") else {
                    return;
                };
                *ms
            }
            _ => return,
        };
        let cutoff = now() - ttl;
        let agent = self.path.parent().unwrap().parent().unwrap().to_owned();
        for index in 0..self.worktrees.len() {
            let tree = &self.worktrees[index];
            if tree.get("checkoutArchive").is_some()
                || review::recorded(tree)
                || tree.get("disposable") != Some(&Value::Bool(true))
                || !matches!(tree.get("inactiveAt").or_else(|| tree.get("createdAt")), Some(Value::Number(t)) if *t <= cutoff)
            {
                continue;
            }
            let name = tree.string("workspaceName").unwrap().to_owned();
            let Some(source) = self
                .workspaces
                .iter()
                .find(|w| w.name == name)
                .and_then(|w| Self::source(w, tree))
            else {
                continue;
            };
            let records = self.worktrees.clone();
            let result = crate::checkout::archive(&agent, &source, &records, index, workers, |v| {
                self.save_tree(index, v)
            });
            journal::activity(
                self.path.parent().unwrap(),
                "worktree_archive",
                Some(&name),
                None,
                result.err(),
            );
        }
    }
    // Only a current, independently indexed session may initiate recovery.
    pub fn prepare_checkout(
        &mut self,
        cwd: &str,
        stored: &crate::store::Location,
        command: &[std::ffi::OsString],
    ) -> Result<Option<String>, &'static str> {
        let Some(tree) = self.checkout(cwd) else {
            return Ok(None);
        };
        if review::recorded(tree) {
            return self
                .stored_review_project(command, stored)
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
            let records = self.worktrees.clone();
            crate::checkout::restore(&agent, &source, &records, index, |mut v| {
                if v.get("checkoutArchive").is_none() {
                    v.set("inactiveAt", now());
                }
                self.save_tree(index, v)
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
        command: &[std::ffi::OsString],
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
            command,
            Path::new(reference.string("sessionDirectory").unwrap()),
            sid,
        )
        .ok_or("worktree_restore_failed")?;
        if stored.reference != *reference {
            return Err("worktree_restore_failed");
        }
        self.prepare_checkout(&cwd, &stored, command)?;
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
        if request
            .get("force")
            .is_some_and(|v| !matches!(v, Value::Bool(_)))
        {
            return Err("invalid_request");
        }
        let ws = self
            .workspaces
            .iter()
            .find(|w| w.name == name)
            .ok_or("not_found")?;
        let index = self
            .worktrees
            .iter()
            .position(|tree| {
                tree.string("workspaceName") == Some(name) && tree.string("id") == Some(id)
            })
            .ok_or("worktree_not_found")?;
        let tree = &self.worktrees[index];
        if review::recorded(tree) {
            return Err("worktree_busy");
        }
        if tree.get("checkoutArchive").is_some() {
            return Err("recovery_required");
        }
        let path = tree.string("path").unwrap().to_owned();
        let Some(Value::Array(ids)) = tree.get("sessionIds") else {
            return Err("storage_error");
        };
        if workers.checkout_busy(&path, ids) {
            return Err("worktree_busy");
        }
        let agent = self.path.parent().unwrap().parent().unwrap();
        let _lease = crate::checkout::lease(agent, &path, false)?;
        if tree.get("disposable") != Some(&Value::Bool(true)) {
            return Err("worktree_source_unregistered");
        }
        // Force never authorizes discarding data in an isolated profile.
        let source = Self::source(ws, tree).ok_or("worktree_source_unregistered")?;
        let (recovery, clean) = crate::checkout::quarantine(agent, &ws.path, &source, id, &path)?;
        let mut next = self.clone();
        if clean {
            next.worktrees.remove(index);
        } else {
            next.worktrees[index].set("path", recovery.as_str());
        }
        if let Err(e) = self.commit(next) {
            // No state was published. Only roll back to an unoccupied path.
            if fs::symlink_metadata(&path).is_err_and(|e| e.kind() == io::ErrorKind::NotFound) {
                let _ = fs::rename(&recovery, &path);
            }
            return Err(e);
        }
        if !clean {
            return Err("worktree_dirty");
        }
        crate::checkout::finish_removal(&source, &path, &recovery, name);
        Ok(())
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
    pub fn tree_path(&self, name: &str, id: &str) -> Option<&str> {
        self.worktrees
            .iter()
            .find(|t| t.string("workspaceName") == Some(name) && t.string("id") == Some(id))?
            .string("path")
    }
    // Never lend the parent's grant to a nested repository registered separately.
    // Browsing does not run Git or restore archives. Opening also verifies the
    // linked checkout against the source repository under a shared lease.
    fn phone_tree(&self, ws: &Workspace, tree: &Value) -> bool {
        if tree.string("workspaceName") != Some(&ws.name) {
            return false;
        }
        let source = Self::source_path(ws, tree);
        let root = tree.string("path").unwrap();
        self.placement(source.to_str().unwrap())
            .is_some_and(|owner| owner.path == ws.path)
            && (tree.get("checkoutArchive").is_some() || directory(root).as_deref() == Some(root))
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
            let managed = self.path.parent()?.parent()?.join("worktrees");
            if self.placement(cwd)?.path != ws.path || Path::new(cwd).starts_with(managed) {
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
    pub fn bound_elsewhere(&self, sid: &str, home: Option<&Value>) -> bool {
        self.worktrees.iter().any(|tree| {
            tree.string("path") != home.and_then(|t| t.string("path"))
                && (matches!(tree.get("sessionIds"), Some(Value::Array(ids)) if ids.iter().any(|id| id.text() == Some(sid)))
                    || review::entries(tree).iter().any(|entry| entry.string("sessionId") == Some(sid)))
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
    pub fn trees(&self, name: Option<&str>) -> Option<Vec<Value>> {
        if name.is_some_and(|n| !self.workspaces.iter().any(|ws| ws.name == n)) {
            return None;
        }
        Some(
            self.worktrees
                .iter()
                .filter(|tree| name.is_none() || tree.string("workspaceName") == name)
                .map(|tree| {
                    let mut status = object! {};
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
                    let path = tree.string("path").unwrap();
                    let available = Path::new(path).is_dir();
                    status.set("available", available);
                    if available
                        && !review::recorded(tree)
                        && let Ok(dirty) = crate::checkout::dirty(path)
                    {
                        status.set("dirty", dirty);
                    }
                    status
                })
                .collect(),
        )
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
        let mut ids: Vec<_> = self
            .worktrees
            .iter()
            .filter(|tree| tree.string("workspaceName") == Some(name))
            .filter_map(|tree| tree.string("id"))
            .collect();
        let result = if !ids.is_empty() {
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
        };
        journal::activity(
            self.path.parent().unwrap(),
            "workspace_unregistered",
            Some(name),
            Some(details),
            result.as_ref().err().copied(),
        );
        result
    }
}
