//! Host-only change associations. A worker may observe only a hosted session;
//! neither a checkout path nor a remote URL comes from that worker.
use crate::{
    instance::{digest, hex_string, now, publish},
    proof,
    wire::{self, MAX_VALUES, Value, object, value_count},
};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

mod sessions;

struct Observation<'a> {
    name: &'a str,
    generation: i64,
    session: &'a str,
    common: &'a str,
    display: &'a str,
    branch: &'a str,
    head: &'a str,
    base: Option<&'a str>,
}
struct Active {
    fence: Value,
    input: Value,
    // Only a fresh observation of a terminal PR may rediscover it. A peer
    // sharing the change, or an observation before the poll, cannot rearm it.
    terminal_checked_at: Option<i64>,
    // An exact checkout match is not the session's historical PR. In
    // particular, a status poll cannot renew this discovery's lifetime.
    discovery: Option<Discovery>,
}
struct Discovery {
    checked_at: i64,
    failures: i64,
    pull_request: Option<Value>,
    // A repeat on the linked branch also arms the change's current deadline.
    // Later status polls cannot postpone this checkout's scheduled discovery.
    refresh_at: Option<i64>,
}
impl Discovery {
    fn due(&self, at: i64) -> bool {
        self.refresh_at.is_some_and(|due| due <= at)
            || at >= self.checked_at + discovery_ttl(self.pull_request.is_some(), self.failures)
    }
}
#[derive(Clone)]
struct Store {
    path: PathBuf,
    salt: String,
    repos: Vec<Value>,
    bindings: Vec<Value>,
    changes: Vec<Value>,
}
const LIMIT: usize = 2 * 1024 * 1024;
const MAX_REPOS: usize = 512;
const MAX_CHANGES: usize = 2048;
const MAX_BINDINGS: usize = 4096;
const WATCH_LIMIT: usize = 200;
const ACTIVE_INTERVAL: i64 = 60_000;
const IDLE_INTERVAL: i64 = 900_000;
const MIN_SPACING: i64 = 15_000;
const ACTIVITY_WINDOW: i64 = 180_000;
const STALE_GRACE: i64 = 30_000;

fn backoff(failures: i64) -> i64 {
    (30_000_i64 << failures.min(5)).min(900_000)
}
fn discovery_ttl(resolved: bool, failures: i64) -> i64 {
    if failures > 0 {
        backoff(failures - 1)
    } else if resolved {
        300_000
    } else {
        60_000
    }
}
// Linked worktrees share a repository name, not a checkout basename.
fn repository_display_name(common: &str) -> &str {
    let dir = Path::new(common);
    let name = match dir.file_name().and_then(|s| s.to_str()) {
        Some(".git") => dir
            .parent()
            .and_then(Path::file_name)
            .and_then(|s| s.to_str()),
        Some(name) => Some(name.strip_suffix(".git").unwrap_or(name)),
        None => None,
    }
    .unwrap_or("repository");
    let mut units = 0;
    for (index, ch) in name.char_indices() {
        units += ch.len_utf16();
        if units > 256 {
            return &name[..index];
        }
    }
    name
}
fn normalized_branch(branch: &str) -> &str {
    let branch = branch.trim();
    let branch = branch.strip_prefix("refs/heads/").unwrap_or(branch);
    branch
        .strip_prefix("refs/remotes/")
        .and_then(|remote| remote.split_once('/'))
        .map_or(branch, |(_, name)| name)
}
// The review head ref survives removal of the worktree and its launch
// record. A user branch with the same shape but no marker is still ordinary.
fn generated_review_branch(common: &str, branch: &str) -> bool {
    let Some(suffix) = branch.strip_prefix("volt/review-") else {
        return false;
    };
    if suffix.len() != 24 || !hex(suffix) {
        return false;
    }
    checkout::run_command(
        crate::environment::command("git")
            .current_dir(common)
            .env_remove("GIT_DIR")
            .env_remove("GIT_COMMON_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE")
            .env_remove("GIT_OBJECT_DIRECTORY")
            .env_remove("GIT_ALTERNATE_OBJECT_DIRECTORIES")
            .env_remove("GIT_NAMESPACE")
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_ALLOW_PROTOCOL", "")
            .args([
                "show-ref",
                "--verify",
                "--quiet",
                &format!("refs/volt/reviews/review-{suffix}/head"),
            ]),
    )
    .is_ok_and(|output| output.status.success())
}
fn watched(c: &Value) -> bool {
    c.string("resolutionState") == Some("resolved")
        && matches!(
            c.get("pullRequest").and_then(|pr| pr.string("status")),
            Some("draft" | "open")
        )
}
// One provider call per host. Each target has one or more independent
// change snapshots, in the same order as the provider's result array.
struct Batch {
    input: Value,
    fences: Vec<Vec<StatusFence>>,
}
struct StatusFence {
    change_id: String,
    checked_at: i64,
    pr: Value,
}
fn number(v: &Value, key: &str) -> Option<i64> {
    match v.get(key)? {
        Value::Number(n @ 0..=9007199254740991) => Some(*n),
        _ => None,
    }
}
fn text(s: &str, max: usize) -> bool {
    !s.is_empty() && s.encode_utf16().count() <= max && !s.contains(['\0', '\n', '\r'])
}
fn hex(s: &str) -> bool {
    s.bytes()
        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn oid(s: &str) -> bool {
    matches!(s.len(), 40 | 64) && hex(s)
}
fn valid_pr(pr: &Value) -> bool {
    pr.only(&[
        "provider",
        "repository",
        "number",
        "title",
        "status",
        "matchedHeadOid",
    ]) && pr.string("provider").is_some_and(|s| text(s, 64))
        && number(pr, "number").is_some_and(|n| n > 0)
        && pr.get("repository").is_some_and(|r| {
            r.only(&["host", "path"])
                && r.string("host").is_some_and(|s| {
                    text(s, 253)
                        && !s.contains([' ', '/'])
                        && !s.bytes().any(|b| b.is_ascii_control())
                })
                && r.string("path").is_some_and(|s| {
                    text(s, 256)
                        && !s.bytes().any(|b| b.is_ascii_control())
                        && s.split('/').all(|p| text(p, 100))
                })
        })
        && pr
            .string("title")
            .is_some_and(|s| s.encode_utf16().count() <= 512)
        && matches!(
            pr.string("status"),
            Some("open" | "draft" | "closed" | "merged")
        )
        && pr.string("matchedHeadOid").is_some_and(oid)
}
fn matched_pr<'a>(fence: &Value, outcome: &'a Value) -> Option<&'a Value> {
    outcome.get("pullRequest").filter(|pr| {
        outcome.string("state") == Some("resolved")
            && valid_pr(pr)
            && pr.get("matchedHeadOid") == fence.get("observedHeadOid")
    })
}
fn matches_binding(b: &Value, name: &str, generation: i64, sid: &str) -> bool {
    b.string("workspaceName") == Some(name)
        && number(b, "workspaceGeneration") == Some(generation)
        && b.string("sessionId") == Some(sid)
}
fn repo_ids(row: &Value) -> impl Iterator<Item = &str> {
    ["repositoryId", "observedRepositoryId"]
        .into_iter()
        .filter_map(|k| row.string(k))
}
fn evict(rows: &mut Vec<Value>, eligible: impl Fn(&Value) -> bool) -> Option<(Value, usize)> {
    let (index, _) = rows
        .iter()
        .enumerate()
        .filter(|(_, row)| eligible(row))
        .min_by_key(|(_, row)| number(row, "updatedAt"))?;
    let row = rows.remove(index);
    // Removing the last row from an array does not remove a comma.
    Some((row, usize::from(!rows.is_empty())))
}
impl Store {
    fn load(dir: &Path) -> io::Result<Self> {
        let path = dir.join("changes.json");
        match fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_file() => {
                if meta.len() <= LIMIT as u64
                    && let Ok(content) = std::str::from_utf8(&fs::read(&path)?)
                    && let Some(store) = Self::parse(&path, content)
                {
                    return Ok(store);
                }
                // Never replace unreadable state or lose the original on a failed backup.
                let mut backup = dir.join(format!("changes.json.corrupt-{}", now()));
                if backup.try_exists()? {
                    backup = dir.join(format!("changes.json.corrupt-{}-{}", now(), proof::uuid()?));
                }
                fs::rename(&path, backup)?;
            }
            Ok(_) => return Err(io::ErrorKind::InvalidData.into()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e),
        }
        let mut store = Self {
            path,
            salt: digest(proof::token()?.as_bytes()),
            repos: vec![],
            bindings: vec![],
            changes: vec![],
        };
        store.save(None)?;
        Ok(store)
    }
    fn parse(path: &Path, content: &str) -> Option<Self> {
        let data = wire::parse(content)?;
        let list = |key, max| match data.get(key) {
            Some(Value::Array(a)) if a.len() <= max => Some(a.clone()),
            _ => None,
        };
        let salt = data
            .string("repositoryHashSalt")
            .filter(|s| s.len() == 64 && hex(s))?;
        if !data.only(&[
            "version",
            "repositories",
            "changes",
            "bindings",
            "repositoryHashSalt",
        ]) || number(&data, "version") != Some(1)
        {
            return None;
        }
        let store = Self {
            path: path.to_owned(),
            salt: salt.to_owned(),
            repos: list("repositories", MAX_REPOS)?,
            bindings: list("bindings", MAX_BINDINGS)?,
            changes: list("changes", MAX_CHANGES)?,
        };
        let valid_scope = |v: &Value| {
            v.string("workspaceName").is_some_and(|s| text(s, 256))
                && number(v, "workspaceGeneration").is_some_and(|n| n > 0)
        };
        let mut repos = HashSet::new();
        for r in &store.repos {
            if !r.only(&[
                "id",
                "workspaceName",
                "workspaceGeneration",
                "commonGitDirHash",
                "displayName",
                "updatedAt",
            ]) || !valid_scope(r)
                || !repos.insert(r.string("id").filter(|s| text(s, 128))?)
                || !r
                    .string("commonGitDirHash")
                    .is_some_and(|s| s.len() == 64 && hex(s))
                || !r.string("displayName").is_some_and(|s| text(s, 256))
                || number(r, "updatedAt").is_none()
            {
                return None;
            }
        }
        let mut changes = HashSet::new();
        for c in &store.changes {
            if !c.only(&[
                "id",
                "repositoryId",
                "branch",
                "headOid",
                "baseBranch",
                "resolutionState",
                "pullRequest",
                "checkedAt",
                "nextRefreshAt",
                "failureCount",
                "lastRefreshSucceeded",
                "updatedAt",
            ]) || !changes.insert(c.string("id").filter(|s| text(s, 128))?)
                || !repos.contains(c.string("repositoryId")?)
                || !c.string("branch").is_some_and(|s| text(s, 1024))
                || !oid(c.string("headOid")?)
                || !matches!(c.get("baseBranch")?, Value::Bool(_))
                || !matches!(c.get("lastRefreshSucceeded")?, Value::Bool(_))
                || ["checkedAt", "nextRefreshAt", "failureCount", "updatedAt"]
                    .iter()
                    .any(|k| number(c, k).is_none())
                || !match c.string("resolutionState")? {
                    "resolved" => c.get("pullRequest").is_some_and(valid_pr),
                    "none" | "unavailable" | "ambiguous" => c.get("pullRequest").is_none(),
                    _ => false,
                }
            {
                return None;
            }
        }
        let mut sessions = HashSet::new();
        for b in &store.bindings {
            if !b.only(&[
                "workspaceName",
                "workspaceGeneration",
                "sessionId",
                "bindingGeneration",
                "repositoryId",
                "changeId",
                "observedRepositoryId",
                "observedBranch",
                "observedHeadOid",
                "updatedAt",
            ]) || !valid_scope(b)
                || !sessions.insert((
                    b.string("workspaceName")?,
                    number(b, "workspaceGeneration")?,
                    b.string("sessionId").filter(|s| text(s, 128))?,
                ))
                || number(b, "bindingGeneration")? == 0
                || !repos.contains(b.string("repositoryId")?)
                || !repos.contains(b.string("observedRepositoryId")?)
                || !changes.contains(b.string("changeId")?)
                || !b.string("observedBranch").is_some_and(|s| text(s, 1024))
                || !oid(b.string("observedHeadOid")?)
                || number(b, "updatedAt").is_none()
            {
                return None;
            }
        }
        Some(store)
    }
    fn trim_counts(&mut self, protected: Option<&Value>) {
        use std::cmp::Reverse;
        if self.bindings.len() > MAX_BINDINGS {
            self.bindings
                .sort_by_key(|b| Reverse((Some(b) == protected, number(b, "updatedAt"))));
            self.bindings.truncate(MAX_BINDINGS);
        }
        let change_id = protected.and_then(|b| b.string("changeId"));
        if self.changes.len() > MAX_CHANGES {
            let bound: HashSet<_> = self
                .bindings
                .iter()
                .filter_map(|b| b.string("changeId"))
                .collect();
            self.changes.sort_by_key(|c| {
                let id = c.string("id").unwrap();
                Reverse((
                    Some(id) == change_id,
                    bound.contains(id),
                    number(c, "updatedAt"),
                ))
            });
            self.changes.truncate(MAX_CHANGES);
            let kept: HashSet<_> = self.changes.iter().filter_map(|c| c.string("id")).collect();
            self.bindings
                .retain(|b| kept.contains(b.string("changeId").unwrap()));
        }
        if self.repos.len() > MAX_REPOS {
            let pinned: HashSet<_> = protected
                .into_iter()
                .chain(self.changes.iter().filter(|c| c.string("id") == change_id))
                .flat_map(repo_ids)
                .collect();
            let used: HashSet<_> = self
                .changes
                .iter()
                .chain(&self.bindings)
                .flat_map(repo_ids)
                .collect();
            self.repos.sort_by_key(|r| {
                let id = r.string("id").unwrap();
                Reverse((
                    pinned.contains(id),
                    used.contains(id),
                    number(r, "updatedAt"),
                ))
            });
            self.repos.truncate(MAX_REPOS);
            let kept: HashSet<_> = self.repos.iter().filter_map(|r| r.string("id")).collect();
            self.changes
                .retain(|c| repo_ids(c).all(|id| kept.contains(id)));
            let changes: HashSet<_> = self.changes.iter().filter_map(|c| c.string("id")).collect();
            self.bindings.retain(|b| {
                repo_ids(b).all(|id| kept.contains(id))
                    && changes.contains(b.string("changeId").unwrap())
            });
        }
    }
    fn snapshot(&self) -> String {
        // Keep Value's sorted field order and escaping, but borrow all three tables.
        format!(
            r#"{{"bindings":{},"changes":{},"repositories":{},"repositoryHashSalt":{},"version":1}}"#,
            wire::Array(&self.bindings),
            wire::Array(&self.changes),
            wire::Array(&self.repos),
            Value::from(self.salt.as_str()),
        )
    }
    fn save(&mut self, protected: Option<&Value>) -> io::Result<()> {
        self.trim_counts(protected);
        let snapshot = self.snapshot();
        let mut bytes = snapshot.len() + 1; // publish appends a newline
        // Root object, three arrays, salt and version, followed by each row's subtree.
        let mut values = 6 + self
            .repos
            .iter()
            .chain(&self.bindings)
            .chain(&self.changes)
            .map(value_count)
            .sum::<usize>();
        if bytes <= LIMIT && values <= MAX_VALUES {
            return publish(&self.path, &snapshot);
        }
        drop(snapshot);
        // Drop unused repositories, then unbound changes, then old bindings.
        // Count references so each eviction can expose a new unused record
        // without repeatedly serializing or rebuilding the entire store.
        let mut used = HashMap::new();
        let mut bound = HashMap::new();
        for id in self.changes.iter().chain(&self.bindings).flat_map(repo_ids) {
            *used.entry(id.to_owned()).or_insert(0usize) += 1;
        }
        for id in self.bindings.iter().filter_map(|b| b.string("changeId")) {
            *bound.entry(id.to_owned()).or_insert(0usize) += 1;
        }
        while bytes > LIMIT || values > MAX_VALUES {
            let (row, comma) = evict(&mut self.repos, |r| {
                used.get(r.string("id").unwrap()).is_none_or(|n| *n == 0)
            })
            .or_else(|| {
                evict(&mut self.changes, |c| {
                    bound.get(c.string("id").unwrap()).is_none_or(|n| *n == 0)
                })
            })
            .or_else(|| evict(&mut self.bindings, |b| Some(b) != protected))
            .ok_or(io::ErrorKind::InvalidData)?;
            for id in repo_ids(&row) {
                *used.get_mut(id).unwrap() -= 1;
            }
            if let Some(id) = row.string("changeId") {
                *bound.get_mut(id).unwrap() -= 1;
            }
            bytes -= row.to_string().len() + comma;
            values -= value_count(&row);
        }
        publish(&self.path, &self.snapshot())
    }
    fn observe(&mut self, o: Observation<'_>) -> Option<Value> {
        if !text(o.name, 256)
            || !(1..=9007199254740991).contains(&o.generation)
            || !text(o.session, 128)
            || !text(o.display, 256)
            || !text(o.branch, 1024)
            || !oid(o.head)
        {
            return None;
        }
        let mut next = self.clone();
        let time = now();
        let key = (0..64)
            .step_by(2)
            .map(|i| u8::from_str_radix(&self.salt[i..i + 2], 16).unwrap())
            .collect::<Vec<_>>();
        let hash = hex_string(&proof::hmac(&key, o.common.as_bytes()));
        let scope = |v: &Value| {
            v.string("workspaceName") == Some(o.name)
                && number(v, "workspaceGeneration") == Some(o.generation)
        };
        let rid = if let Some(r) = next
            .repos
            .iter_mut()
            .find(|r| scope(r) && r.string("commonGitDirHash") == Some(&hash))
        {
            r.set("updatedAt", time);
            r.set("displayName", o.display);
            r.string("id")?.to_owned()
        } else {
            let id = proof::uuid().ok()?;
            next.repos.push(object!{"id":id.as_str(),"workspaceName":o.name,"workspaceGeneration":o.generation,"commonGitDirHash":hash,"displayName":o.display,"updatedAt":time});
            id
        };
        let prior = self
            .bindings
            .iter()
            .find(|b| matches_binding(b, o.name, o.generation, o.session));
        let branch = normalized_branch(o.branch);
        let base = ["main", "master", "trunk", "development", "develop"].contains(&branch)
            || o.base.map(normalized_branch) == Some(branch);
        let same = |c: &Value| {
            c.string("repositoryId") == Some(&rid) && c.string("branch") == Some(o.branch)
        };
        let existing = prior
            .and_then(|b| {
                next.changes.iter().position(|c| {
                    c.string("id") == b.string("changeId")
                        && (same(c) || c.string("resolutionState") == Some("resolved"))
                })
            })
            .or_else(|| next.changes.iter().position(|c| !base && same(c)));
        let index = if let Some(n) = existing {
            n
        } else {
            next.changes.push(object!{"id":proof::uuid().ok()?,"repositoryId":rid.as_str(),"branch":o.branch,"headOid":o.head,"baseBranch":base,"resolutionState":"unavailable","checkedAt":0,"nextRefreshAt":0,"failureCount":0,"lastRefreshSucceeded":false,"updatedAt":time});
            next.changes.len() - 1
        };
        let c = &mut next.changes[index];
        if same(c) && c.string("headOid") != Some(o.head) {
            c.set("headOid", o.head);
            c.set("nextRefreshAt", 0);
        }
        c.set("updatedAt", time);
        let changed = prior.is_none_or(|b| {
            b.string("changeId") != c.string("id")
                || b.string("observedRepositoryId") != Some(&rid)
                || b.string("observedBranch") != Some(o.branch)
                || b.string("observedHeadOid") != Some(o.head)
        });
        let revision = prior
            .and_then(|b| number(b, "bindingGeneration"))
            .unwrap_or(0)
            + i64::from(changed);
        if revision > 9007199254740991 {
            return None;
        }
        let b = object! {"workspaceName":o.name,"workspaceGeneration":o.generation,"sessionId":o.session,"bindingGeneration":revision,"repositoryId":c.string("repositoryId")?,"changeId":c.string("id")?,"observedRepositoryId":rid,"observedBranch":o.branch,"observedHeadOid":o.head,"updatedAt":time};
        next.bindings
            .retain(|v| !matches_binding(v, o.name, o.generation, o.session));
        next.bindings.push(b.clone());
        next.save(Some(&b)).ok()?;
        *self = next;
        Some(b)
    }
    fn current(&self, b: &Value) -> Option<&Value> {
        self.changes.iter().find(|c| {
            c.string("id") == b.string("changeId")
                && b.string("observedRepositoryId") == c.string("repositoryId")
                && b.string("observedBranch") == c.string("branch")
        })
    }
    fn linked(&self, name: &str, generation: i64, sid: &str) -> Option<Value> {
        let binding = self
            .bindings
            .iter()
            .find(|b| matches_binding(b, name, generation, sid))?;
        let c = self.current(binding)?;
        let pr = c
            .get("pullRequest")
            .filter(|_| c.string("resolutionState") == Some("resolved"))?;
        Some(
            object! {"provider":pr.string("provider")?,"number":number(pr,"number")?,"title":pr.string("title")?,"repository":pr.get("repository")?.clone(),"branch":c.string("branch")?},
        )
    }
    fn watching(&self, fence: &Value) -> bool {
        self.changes
            .iter()
            .any(|c| c.string("id") == fence.string("changeId") && watched(c))
    }
    fn discovery_due(&self, active: &Active, at: i64) -> bool {
        if !self.bindings.contains(&active.fence) {
            return false;
        }
        let Some(c) = self.current(&active.fence) else {
            // Off the linked branch there is no persisted deadline for this checkout.
            return active.discovery.as_ref().is_none_or(|d| d.due(at));
        };
        if c.get("headOid") != active.fence.get("observedHeadOid") {
            return false;
        }
        let refresh_due = number(c, "nextRefreshAt").is_some_and(|due| due <= at);
        match c.get("pullRequest").and_then(|pr| pr.string("status")) {
            Some("merged" | "closed") => {
                active
                    .terminal_checked_at
                    .is_some_and(|checked| number(c, "checkedAt") == Some(checked))
                    && (refresh_due || active.discovery.as_ref().is_none_or(|d| d.due(at)))
            }
            _ => active.discovery.as_ref().map_or_else(
                || {
                    // A status poll for the old head can still advance the
                    // historical deadline while the new head is resolving.
                    c.get("pullRequest")
                        .is_some_and(|pr| pr.get("matchedHeadOid") != c.get("headOid"))
                        || refresh_due
                },
                |d| d.due(at),
            ),
        }
    }
    fn complete(&mut self, active: &mut Active, outcome: &Value, at: i64) {
        let pull_request = matched_pr(&active.fence, outcome).cloned();
        let answered =
            pull_request.is_some() || matches!(outcome.string("state"), Some("none" | "ambiguous"));
        // A new checkout can find a different PR, or lose its match, without
        // touching the sticky link or its independent status poll.
        let current = self.current(&active.fence);
        let failures = current
            .and_then(|c| number(c, "failureCount"))
            .or_else(|| active.discovery.as_ref().map(|d| d.failures))
            .unwrap_or(0);
        let persisted = current.is_none() || self.apply_at(&active.fence, outcome, at);
        active.discovery = Some(Discovery {
            checked_at: at,
            refresh_at: None,
            failures: if answered && persisted {
                0
            } else {
                failures + 1
            },
            pull_request,
        });
    }
    fn apply_at(&mut self, fence: &Value, outcome: &Value, at: i64) -> bool {
        let mut next = self.clone();
        let Some(c) = next
            .changes
            .iter_mut()
            .find(|c| c.string("id") == fence.string("changeId"))
        else {
            return false;
        };
        if !self.bindings.contains(fence)
            || self.current(fence).is_none()
            || fence.get("observedHeadOid") != c.get("headOid")
        {
            return false;
        }
        let mut success = false;
        if let Some(pr) = matched_pr(fence, outcome)
            && c.get("pullRequest").is_none_or(|prior| {
                ["provider", "repository", "number"]
                    .iter()
                    .all(|key| prior.get(key) == pr.get(key))
            })
        {
            c.set("pullRequest", pr.clone());
            c.set("resolutionState", "resolved");
            success = true;
        } else if c.get("pullRequest").is_none() {
            if let Some(state @ ("none" | "ambiguous")) = outcome.string("state") {
                c.set("resolutionState", state);
                success = true;
            } else {
                c.set("resolutionState", "unavailable");
            }
        }
        let checked = at.max(number(c, "checkedAt").unwrap_or(0) + 1);
        let failures = if success {
            0
        } else {
            number(c, "failureCount").unwrap_or(0) + 1
        };
        let ttl = discovery_ttl(c.get("pullRequest").is_some(), failures);
        c.set("checkedAt", checked);
        c.set("nextRefreshAt", checked + ttl);
        c.set("lastRefreshSucceeded", success);
        c.set("updatedAt", checked);
        c.set("failureCount", failures);
        if next.save(Some(fence)).is_err() {
            return false;
        }
        *self = next;
        true
    }
    fn watch(&self) -> Vec<Batch> {
        let bound: HashSet<_> = self
            .bindings
            .iter()
            .filter_map(|b| b.string("changeId"))
            .collect();
        let mut changes: Vec<_> = self
            .changes
            .iter()
            .filter(|c| watched(c) && c.string("id").is_some_and(|id| bound.contains(id)))
            .collect();
        changes.sort_by_key(|c| std::cmp::Reverse(number(c, "updatedAt")));
        type Targets<'a> = BTreeMap<(&'a str, i64), Vec<StatusFence>>;
        let mut hosts = BTreeMap::<_, Targets>::new();
        for c in changes.into_iter().take(WATCH_LIMIT) {
            // The PR and its repository were validated on load or discovery.
            let pr = c.get("pullRequest").unwrap();
            let repo = pr.get("repository").unwrap();
            let host = (pr.string("provider").unwrap(), repo.string("host").unwrap());
            let target = (repo.string("path").unwrap(), number(pr, "number").unwrap());
            if let Some(checked_at) = number(c, "checkedAt") {
                let fence = StatusFence {
                    change_id: c.string("id").unwrap().to_owned(),
                    checked_at,
                    pr: pr.clone(),
                };
                hosts
                    .entry(host)
                    .or_default()
                    .entry(target)
                    .or_default()
                    .push(fence);
            }
        }
        hosts
            .into_iter()
            .map(|((provider, host), targets)| {
                let (requests, fences): (Vec<_>, _) = targets
                    .into_iter()
                    .map(|((path, n), fences)| (object! {"path":path,"number":n}, fences))
                    .unzip();
                Batch {
                    input: object! {"provider":provider,"host":host,"pullRequests":requests},
                    fences,
                }
            })
            .collect()
    }
    fn apply_statuses(&mut self, batch: &Batch, result: &Value, at: i64, interval: i64) -> bool {
        let results = match result {
            Value::Array(values) => values.as_slice(),
            _ => &[],
        };
        let mut next = self.clone();
        let mut success = false;
        let mut touched = false;
        for (index, fences) in batch.fences.iter().enumerate() {
            let outcome = results.get(index).unwrap_or(&Value::Null);
            for fence in fences {
                let Some(c) = next
                    .changes
                    .iter_mut()
                    .find(|c| c.string("id") == Some(&fence.change_id))
                else {
                    continue;
                };
                if !watched(c)
                    || number(c, "checkedAt") != Some(fence.checked_at)
                    || c.get("pullRequest") != Some(&fence.pr)
                {
                    continue;
                }
                touched = true;
                c.set("lastRefreshSucceeded", false);
                if outcome.string("state") == Some("resolved")
                    && let (Some(title), Some(status)) =
                        (outcome.string("title"), outcome.string("status"))
                {
                    let mut pr = fence.pr.clone();
                    pr.set("title", title);
                    pr.set("status", status);
                    if valid_pr(&pr) {
                        let checked = at.max(fence.checked_at + 1);
                        c.set("pullRequest", pr);
                        c.set("checkedAt", checked);
                        c.set("nextRefreshAt", checked + interval + STALE_GRACE);
                        c.set("lastRefreshSucceeded", true);
                        success = true;
                    }
                }
            }
        }
        if !touched || next.save(None).is_err() {
            return false;
        }
        *self = next;
        success
    }
}
use crate::{
    checkout,
    control::{Id, error},
    state::{State, Workspace},
};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    ffi::OsString,
    io::{Read, Write},
    process::{Child, Stdio},
    thread,
    time::{Duration, Instant},
};

// A poll snapshots all hosts once. Run one host batch at a time and keep
// requests received during a poll as a single, minimum-spaced follow-up.
#[derive(Default)]
struct Poll {
    connected: bool,
    active_until: i64,
    started: i64,
    due: i64,
    failures: i64,
    pending: Vec<Batch>,
    succeeded: bool,
}
impl Poll {
    fn request(&mut self) {
        self.due = self.due.min(self.started + MIN_SPACING);
    }
    fn activity(&mut self, open: bool, at: i64) {
        if open && !self.connected && at >= self.active_until {
            self.request();
        } else if !open && self.connected {
            self.active_until = at + ACTIVITY_WINDOW;
        }
        self.connected = open;
    }
    fn interval(&self, at: i64) -> i64 {
        if self.connected || at < self.active_until {
            ACTIVE_INTERVAL
        } else {
            IDLE_INTERVAL
        }
    }
    fn next(&mut self, store: &Store, at: i64) -> Option<Batch> {
        if self.pending.is_empty() && at >= self.due {
            self.started = at;
            self.succeeded = false;
            self.pending = store.watch();
            self.due = if self.pending.is_empty() {
                at + self.interval(at)
            } else {
                i64::MAX
            };
        }
        self.pending.pop()
    }
    fn finish(&mut self, at: i64, success: bool) {
        self.succeeded |= success;
        if !self.pending.is_empty() {
            return;
        }
        self.failures = if self.succeeded { 0 } else { self.failures + 1 };
        let interval = self.interval(at).max(backoff(self.failures));
        self.due = self.due.min(self.started + interval);
    }
}

struct Job {
    child: Child,
    result: std::sync::mpsc::Receiver<Option<Value>>,
    started: Instant,
}
impl Job {
    fn completed(&self) -> Option<Value> {
        match self.result.try_recv() {
            Err(std::sync::mpsc::TryRecvError::Empty)
                if self.started.elapsed() < Duration::from_secs(25) =>
            {
                None
            }
            Ok(Some(result)) => Some(result),
            _ => Some(Value::Null),
        }
    }
}
impl Drop for Job {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
struct Provider {
    node: PathBuf,
    source: PathBuf,
    agent: PathBuf,
}
impl Provider {
    fn configured(command: &[OsString], agent: &Path) -> Option<Self> {
        let [node, launcher] = command else {
            return None;
        };
        let launcher = Path::new(launcher);
        if !launcher.is_absolute()
            || launcher.file_name()? != "run-coding-agent-source.mjs"
            || !Path::new(node)
                .file_stem()?
                .to_str()?
                .eq_ignore_ascii_case("node")
        {
            return None;
        }
        let source = launcher.parent()?.parent()?.join("packages/coding-agent");
        if !source.join("src/core/code-host/registry.ts").is_file() {
            return None;
        }
        let settings = match fs::read_to_string(agent.join("settings.json")) {
            Ok(data) => wire::parse(&data).filter(|s| s.fields().is_some())?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => object! {},
            Err(_) => return None,
        };
        let discovery = crate::policy::discovery(&settings, "pullRequestDiscovery");
        if discovery.is_some_and(|v| *v != Value::Bool(true)) {
            return None;
        }
        Some(Self {
            node: node.into(),
            source,
            agent: agent.to_owned(),
        })
    }
    fn launch(&self, input: &Value) -> io::Result<Job> {
        let mut cmd = crate::environment::command(&self.node);
        cmd.current_dir(&self.source)
            .env("VOLT_CODING_AGENT_DIR", &self.agent)
            .env_remove("NODE_OPTIONS")
            .env_remove("VOLT_SCRATCH_DIR")
            .args([
                "--conditions=volt-source",
                "--input-type=module",
                "--eval",
                include_str!("provider.mjs"),
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        let mut child = cmd.spawn()?;
        let (send, result) = std::sync::mpsc::channel();
        let stdout = child.stdout.take().unwrap();
        let mut stdin = child.stdin.take().unwrap();
        let job = Job {
            child,
            result,
            started: Instant::now(),
        };
        // A batch can exceed a pipe buffer. Neither writing it nor waiting
        // for up to 200 escaped titles should block the control loop.
        let limit = if input.get("pullRequests").is_some() {
            1024 * 1024
        } else {
            65536
        };
        let request = input.to_string();
        thread::spawn(move || {
            if stdin.write_all(request.as_bytes()).is_err() {
                return;
            }
            drop(stdin);
            let mut data = String::new();
            let result = stdout
                .take(limit + 1)
                .read_to_string(&mut data)
                .ok()
                .filter(|&len| len as u64 <= limit)
                .and_then(|_| wire::parse(&data));
            let _ = send.send(result);
        });
        Ok(job)
    }
}

// Recheck a completion against the exact observation that launched it. A
// worker disconnect invalidates pending discovery, not a persisted PR link.
pub struct Service {
    store: Store,
    provider: Option<Provider>,
    active: HashMap<(Id, String), Active>,
    // An unborn branch or detached HEAD still has a checkout, but no discovery.
    checkouts: HashMap<(Id, String), Value>,
    jobs: HashMap<(Id, String), (Value, Job)>,
    poll: Poll,
    status_job: Option<(Batch, Job)>,
    next: Instant,
}
impl Service {
    pub fn load(dir: &Path, command: &[OsString]) -> io::Result<Self> {
        Ok(Self {
            store: Store::load(dir)?,
            provider: Provider::configured(command, dir.parent().unwrap()),
            active: HashMap::new(),
            checkouts: HashMap::new(),
            jobs: HashMap::new(),
            poll: Poll::default(),
            status_job: None,
            next: Instant::now(),
        })
    }
    pub fn set_client_activity(&mut self, open: bool) {
        self.poll.activity(open, now());
    }
    // The caller has verified both sessions in the worker's workspace. Never
    // guess among historical registrations or copy a live discovery request.
    pub fn inherit(&mut self, name: &str, generation: i64, from: &str, to: &str) {
        if !text(from, 128) || !text(to, 128) || from == to {
            return;
        }
        let Some(source) = self
            .store
            .bindings
            .iter()
            .find(|b| matches_binding(b, name, generation, from))
        else {
            return;
        };
        if self
            .store
            .bindings
            .iter()
            .any(|b| matches_binding(b, name, generation, to))
        {
            return;
        }
        let mut binding = source.clone();
        binding.set("sessionId", to);
        binding.set("bindingGeneration", 1);
        binding.set("updatedAt", now());
        let mut next = self.store.clone();
        next.bindings.push(binding.clone());
        if next.save(Some(&binding)).is_ok() {
            self.store = next;
        }
    }
    fn retire(&mut self, key: &(Id, String)) -> Option<Active> {
        self.jobs.remove(key);
        self.active.remove(key)
    }
    fn observe(
        &mut self,
        worker: Id,
        observation: Observation<'_>,
        input: Value,
    ) -> Option<&Active> {
        let key = (worker, observation.session.to_owned());
        let on_linked_branch = self
            .store
            .bindings
            .iter()
            .find(|b| {
                matches_binding(
                    b,
                    observation.name,
                    observation.generation,
                    observation.session,
                )
            })
            .and_then(|b| self.store.current(b))
            .is_some_and(watched);
        let previous = self.active.remove(&key).filter(|a| a.input == input);
        let Some(fence) = self.store.observe(observation) else {
            if let Some(repeated) = previous {
                self.active.insert(key, repeated);
            } else {
                self.jobs.remove(&key);
            }
            return None;
        };
        let repeated = previous.filter(|a| {
            a.fence.get("changeId") == fence.get("changeId")
                && a.fence.get("bindingGeneration") == fence.get("bindingGeneration")
        });
        let current = self.store.current(&fence);
        if on_linked_branch && current.is_none() {
            self.poll.request();
        }
        let terminal_checked_at = current
            .filter(|c| {
                matches!(
                    c.get("pullRequest").and_then(|pr| pr.string("status")),
                    Some("closed" | "merged")
                )
            })
            .and_then(|c| number(c, "checkedAt"));
        if let Some((pending, _)) = self.jobs.get_mut(&key) {
            // Even a repeat rewrites updatedAt. Carry the job to the new
            // fence only if the exact checkout and its authority still match.
            if repeated.as_ref().is_some_and(|a| {
                a.fence == *pending && a.terminal_checked_at == terminal_checked_at
            }) {
                *pending = fence.clone();
            } else {
                self.jobs.remove(&key);
            }
        }
        let mut discovery = repeated.and_then(|a| a.discovery);
        if let Some(d) = &mut discovery {
            d.refresh_at = current.and_then(|c| number(c, "nextRefreshAt"));
        }
        let active = Active {
            fence,
            input,
            terminal_checked_at,
            discovery,
        };
        self.next = Instant::now();
        Some(self.active.entry(key).insert_entry(active).into_mut())
    }
    pub fn handle(
        &mut self,
        state: &State,
        worker: Id,
        workspace: &Workspace,
        location: Option<&crate::store::Location>,
        request: &Value,
    ) -> Value {
        let id = request.string("id").unwrap();
        let sid = request.string("sessionId").unwrap();
        if request.string("type") == Some("worker_change_pull_request") {
            let mut result = object! {"type":"worker_change_pull_request_result","id":id};
            if let Some(pr) = self
                .store
                .linked(&workspace.name, workspace.generation, sid)
            {
                result.set("pullRequest", pr);
            }
            return result;
        }
        let ok = object! {"type":"ok","id":id};
        let key = (worker, sid.to_owned());
        self.checkouts.remove(&key);
        let mut reject = |code: &str, message: &str| {
            self.retire(&key);
            error(id, code, message)
        };
        let Some(ctx) = request.get("gitContext") else {
            return reject("invalid_request", "Missing Git context");
        };
        if *ctx == Value::Null {
            if let Some(active) = self.retire(&key)
                && self.store.watching(&active.fence)
            {
                self.poll.request();
            }
            return ok;
        }
        let Some(location) = location else {
            return reject("not_found", "No such stored session");
        };
        // Project resources belong to the stored session. A worker's move
        // changes where Git runs, not which project must be trusted.
        let root = match state.checkout(&location.cwd) {
            None => workspace.path.clone(),
            // A checkout that has held a review loads its project from the
            // source repository, not from the pull request author's tree.
            Some(home) if matches!(home.get("prReviewLaunches"), Some(Value::Array(launches)) if !launches.is_empty()) =>
            {
                let Some(source) = State::source(workspace, home) else {
                    return reject("session_unavailable", "Review source is unavailable");
                };
                source
            }
            Some(home) => home.string("path").unwrap().to_owned(),
        };
        let mut cwd = location.cwd.as_str();
        let Ok(common) = checkout::common_dir(cwd) else {
            return reject("not_git", "Session is not in Git");
        };
        let worktree = ctx.get("worktree");
        let tree_id = worktree.and_then(|t| t.string("id"));
        if let Some(tree) = tree_id {
            let Some(path) = state.tree_path(&workspace.name, tree) else {
                return reject("not_found", "Unknown checkout");
            };
            if checkout::common_dir(path).as_ref() != Ok(&common) {
                return reject(
                    "session_unavailable",
                    "Checkout belongs to another repository",
                );
            }
            cwd = path;
        }
        let Ok(top) = checkout::top_level(cwd) else {
            return reject("not_git", "Session is not in Git");
        };
        let Some(context) = sessions::checkout(state, workspace, ctx, &common, &top) else {
            return reject("invalid_request", "Invalid Git context");
        };
        self.checkouts.insert(key.clone(), context);
        let (Some(branch), Some(head)) = (ctx.string("branch"), ctx.string("headOid")) else {
            if let Some(active) = self.retire(&key)
                && self.store.watching(&active.fence)
            {
                self.poll.request();
            }
            return ok;
        };
        let mut input = object! {"cwd":cwd,"root":root,"workspace":workspace.status(),"branch":branch,"headOid":head};
        // Unmanaged moves still read refs at home. Their display name is
        // part of checkout identity, never a path to run Git in.
        if let Some(tree) = tree_id {
            input.set("worktreeId", tree);
        } else if let Some(name) = worktree.and_then(|t| t.string("name")) {
            input.set("worktreeName", name);
        }
        // Only the exact completed launch may identify a PR by its head ref.
        // The local branch remains the key of the historical change.
        let review = tree_id
            .and_then(|id| state.tree_record(&workspace.name, id))
            .filter(|tree| {
                tree.string("branch") == Some(branch)
                    && location.cwd == cwd
                    && location.reference.string("sessionId") == Some(sid)
            })
            .and_then(|tree| state.bound_review(workspace, tree, cwd, &location.reference))
            .filter(|place| {
                place.string("commonDirectory") == Some(&common)
                    && place
                        .get("pullRequest")
                        .and_then(|pr| pr.string("headRefOid"))
                        == Some(head)
            });
        if let Some(place) = review {
            let pr = place.get("pullRequest").unwrap();
            input.set("branch", pr.string("headRefName").unwrap());
            input.set("review", object! {"remote":place.string("remote").unwrap(),
                "repositoryId":place.string("repositoryId").unwrap(),"headRepositoryId":place.string("headRepositoryId").unwrap(),
                "number":pr.get("number").unwrap().clone()});
        }
        let recorded = self
            .observe(
                worker,
                Observation {
                    name: &workspace.name,
                    generation: workspace.generation,
                    session: sid,
                    common: &common,
                    display: repository_display_name(&common),
                    branch,
                    head,
                    base: ctx.string("baseRef"),
                },
                input,
            )
            .is_some();
        // Never infer a PR from the name of a generated branch.
        if review.is_none() && generated_review_branch(&common, branch) {
            self.retire(&key);
        }
        if !recorded {
            return error(id, "storage_error", "Could not record change");
        }
        ok
    }
    pub fn tick(&mut self, live: impl Fn(Id, &str) -> bool) {
        self.checkouts.retain(|(worker, sid), _| live(*worker, sid));
        self.active.retain(|(worker, sid), active| {
            let keep = live(*worker, sid);
            if !keep && self.store.watching(&active.fence) {
                self.poll.request();
            }
            keep
        });
        let at = now();
        self.jobs.retain(|key, (fence, job)| {
            let Some(active) = self.active.get_mut(key) else {
                return false;
            };
            if active.fence != *fence || !self.store.discovery_due(active, at) {
                return false;
            }
            let Some(result) = job.completed() else {
                return true;
            };
            self.store.complete(active, &result, at);
            false
        });
        if let Some((batch, job)) = &self.status_job
            && let Some(result) = job.completed()
        {
            let success = self
                .store
                .apply_statuses(batch, &result, at, self.poll.interval(at));
            self.poll.finish(at, success);
            self.status_job = None;
        }
        if let Some(provider) = &self.provider
            && self.status_job.is_none()
            && self.jobs.len() < 2
            && let Some(batch) = self.poll.next(&self.store, at)
        {
            match provider.launch(&batch.input) {
                Ok(job) => self.status_job = Some((batch, job)),
                Err(_) => {
                    self.store
                        .apply_statuses(&batch, &Value::Null, at, self.poll.interval(at));
                    self.poll.finish(at, false);
                }
            }
        }
        if Instant::now() < self.next {
            return;
        }
        self.next = Instant::now() + Duration::from_secs(1);
        for (key, active) in &mut self.active {
            let fence = &active.fence;
            if self.jobs.len() + usize::from(self.status_job.is_some()) >= 2 {
                break;
            }
            if !self.store.discovery_due(active, at)
                || self
                    .jobs
                    .values()
                    .any(|(f, _)| f.get("changeId") == fence.get("changeId"))
            {
                continue;
            }
            if let Some(provider) = &self.provider
                && let Ok(job) = provider.launch(&active.input)
            {
                self.jobs.insert(key.clone(), (fence.clone(), job));
            } else {
                // Disabled discovery and launch failures both back off without
                // dropping an existing association or starting a status poll.
                self.store
                    .complete(active, &object! {"state":"unavailable"}, at);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    mod observations;
    mod regressions;

    use super::*;
    use crate::{instance, proof};
    use std::{env, fs};
    const OID: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    impl Store {
        fn apply(&mut self, fence: &Value, outcome: &Value) -> bool {
            self.apply_at(fence, outcome, now())
        }
    }
    fn observation<'a>(session: &'a str, branch: &'a str) -> Observation<'a> {
        Observation {
            name: "ws",
            generation: 3,
            session,
            common: "/private/checkout/.git",
            display: "sample",
            branch,
            head: OID,
            base: None,
        }
    }
    struct Fixture(std::path::PathBuf);
    impl Fixture {
        fn new() -> Self {
            let dir = env::temp_dir().join(proof::uuid().unwrap());
            instance::private_dir(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn resolved(n: i64, status: &str) -> Value {
        object! {"state":"resolved","pullRequest":object! {
            "provider":"github","repository":object!{"host":"github.com","path":"owner/repo"},
            "number":n,"title":"Review","status":status,"matchedHeadOid":OID
        }}
    }
    #[test]
    fn persisted_snapshot_preserves_the_exact_json_encoding() {
        let f = Fixture::new();
        let mut store = Store::load(&f.0).unwrap();
        store
            .observe(observation("one", "feature/\"café\""))
            .unwrap();
        let original = object! {
            "version":1, "repositoryHashSalt":store.salt,
            "repositories":store.repos, "bindings":store.bindings, "changes":store.changes,
        };
        assert_eq!(
            fs::read_to_string(store.path).unwrap(),
            format!("{original}\n")
        );
    }

    // change-association.test.ts: store identity, branch sharing and privacy.
    #[test]
    fn shares_feature_but_not_base_branches_and_never_saves_checkout_paths() {
        let f = Fixture::new();
        let mut s = Store::load(&f.0).unwrap();
        let feature = s.observe(observation("one", "feature/main")).unwrap();
        let other = s.observe(observation("two", "feature/main")).unwrap();
        assert_eq!(feature.string("changeId"), other.string("changeId"));
        let first = s.observe(observation("one", "main")).unwrap();
        let second = s.observe(observation("two", "main")).unwrap();
        assert_ne!(first.string("changeId"), second.string("changeId"));
        assert!(!s.apply(&feature, &object! {"state":"none"}));
        assert!(
            !fs::read_to_string(f.0.join("changes.json"))
                .unwrap()
                .contains("/private")
        );
    }
    #[test]
    fn configured_base_refs_are_not_shared_across_sessions() {
        let f = Fixture::new();
        let mut s = Store::load(&f.0).unwrap();
        for branch in ["refs/heads/main", "release/v2"] {
            let mut first = observation("one", branch);
            first.base = Some("refs/remotes/origin/release/v2");
            let mut second = observation("two", branch);
            second.base = first.base;
            let a = s.observe(first).unwrap();
            let b = s.observe(second).unwrap();
            assert_ne!(a.string("changeId"), b.string("changeId"));
        }
    }
    #[test]
    fn startup_watches_freshly_checked_open_and_draft_changes_only() {
        let f = Fixture::new();
        let mut s = Store::load(&f.0).unwrap();
        for (n, status) in [(1, "draft"), (2, "open"), (3, "merged"), (4, "closed")] {
            let b = s.observe(observation(status, status)).unwrap();
            assert!(s.apply(&b, &resolved(n, status)));
        }
        s.observe(observation("open", "other")).unwrap();
        s.observe(observation("shared", "draft")).unwrap();
        let s = Store::load(&f.0).unwrap();
        let watch = Poll::default().next(&s, now()).unwrap();
        assert!(
            watch.input.get("pullRequests")
                == Some(&Value::Array(vec![
                    object! {"path":"owner/repo","number":1},
                    object! {"path":"owner/repo","number":2}
                ]))
        );
    }
    #[test]
    fn rediscovery_is_armed_by_returning_to_a_closed_pr_branch() {
        let f = Fixture::new();
        let mut service = Service::load(&f.0, &[]).unwrap();
        let b = service
            .observe(1, observation("one", "topic"), Value::Null)
            .unwrap()
            .fence
            .clone();
        assert!(service.store.apply(&b, &resolved(10, "open")));
        service
            .observe(2, observation("peer", "topic"), Value::Null)
            .unwrap();
        let poll = service.store.watch().pop().unwrap();
        assert!(service.store.apply_statuses(
            &poll,
            &Value::Array(vec![
                object! {"state":"resolved","status":"closed","title":"Closed"}
            ]),
            now(),
            60_000
        ));
        assert!(service.store.watch().is_empty());
        assert!(
            service
                .active
                .values()
                .all(|a| !service.store.discovery_due(a, i64::MAX))
        );
        let other = service
            .observe(1, observation("one", "main"), Value::Null)
            .unwrap()
            .fence
            .clone();
        assert!(!service.store.apply(&other, &resolved(10, "open")));
        service
            .observe(1, observation("one", "topic"), Value::Null)
            .unwrap();
        let peer = &service.active[&(2, "peer".to_owned())];
        let back = &service.active[&(1, "one".to_owned())];
        assert!(
            !service.store.discovery_due(peer, now()),
            "another session rearmed"
        );
        assert!(service.store.discovery_due(back, now()));
        assert!(service.store.apply(&back.fence, &resolved(10, "open")));
        let deadline =
            number(service.store.current(&back.fence).unwrap(), "nextRefreshAt").unwrap();
        assert!(!service.store.discovery_due(back, deadline - 1));
        assert!(service.store.discovery_due(back, deadline));
        assert_eq!(service.store.watch().len(), 1);
    }
    #[test]
    fn branch_reuse_cannot_retarget_a_sticky_pr() {
        let f = Fixture::new();
        let mut s = Store::load(&f.0).unwrap();
        let b = s.observe(observation("one", "topic")).unwrap();
        assert!(s.apply(&b, &resolved(10, "closed")));
        let reused = s.observe(observation("two", "topic")).unwrap();
        assert!(s.apply(&reused, &resolved(11, "open")));
        assert_eq!(
            number(&s.linked("ws", 3, "one").unwrap(), "number"),
            Some(10)
        );
        assert!(s.watch().is_empty());
        let mut wrong = resolved(10, "open").get("pullRequest").unwrap().clone();
        wrong.set(
            "repository",
            object! {"host":"github.com","path":"another/repo"},
        );
        assert!(s.apply(&reused, &object! {"state":"resolved","pullRequest":wrong}));
        assert!(s.watch().is_empty());
    }
    #[test]
    fn failed_poll_marks_stale_without_advancing_discovery_or_recency() {
        let f = Fixture::new();
        let mut s = Store::load(&f.0).unwrap();
        let b = s.observe(observation("one", "topic")).unwrap();
        assert!(s.apply(&b, &resolved(10, "open")));
        let mut expected = s.current(&b).unwrap().clone();
        expected.set("lastRefreshSucceeded", false);
        let poll = s.watch().pop().unwrap();
        assert!(!s.apply_statuses(
            &poll,
            &Value::Array(vec![object! {"state":"unavailable"}]),
            now(),
            60_000
        ));
        assert!(s.current(&b) == Some(&expected));
    }
    // Exercise the poller with an explicit clock and synthetic responses. No
    // provider process, workspace, or checkout is needed to drive the service.
    #[test]
    fn status_poll_catches_up_then_slows_after_clients_disconnect() {
        let f = Fixture::new();
        let mut s = Store::load(&f.0).unwrap();
        let b = s.observe(observation("one", "topic")).unwrap();
        assert!(s.apply(&b, &resolved(10, "open")));
        let mut poll = Poll::default();
        assert!(poll.next(&s, 1000).is_some());
        poll.finish(1100, true);
        assert!(poll.next(&s, 900_999).is_none());
        assert!(poll.next(&s, 901_000).is_some());
        poll.finish(901_000, true);
        poll.activity(true, 906_000);
        assert!(poll.next(&s, 915_999).is_none());
        for at in [916_000, 976_000] {
            assert!(poll.next(&s, at).is_some());
            poll.finish(at, true);
        }
        poll.activity(false, 976_000);
        for at in [1_036_000, 1_096_000, 1_156_000, 2_056_000] {
            assert!(poll.next(&s, at - 1).is_none());
            assert!(poll.next(&s, at).is_some());
            poll.finish(at, true);
        }
    }
    #[test]
    fn status_failures_back_off_until_a_poll_succeeds() {
        let f = Fixture::new();
        let mut service = Service::load(&f.0, &[]).unwrap();
        service.set_client_activity(true);
        let s = &mut service.store;
        let b = s.observe(observation("one", "topic")).unwrap();
        assert!(s.apply(&b, &resolved(10, "open")));
        let poll = &mut service.poll;
        for (at, success) in [
            (1000, false),
            (61_000, false),
            (181_000, false),
            (421_000, true),
            (481_000, true),
        ] {
            if at > 1000 {
                assert!(poll.next(s, at - 1).is_none());
            }
            assert!(poll.next(s, at).is_some());
            poll.finish(at, success);
        }
    }
    #[test]
    fn leaving_a_branch_and_retiring_the_session_coalesce_urgent_polls() {
        let f = Fixture::new();
        let mut service = Service::load(&f.0, &[]).unwrap();
        assert!(service.poll.next(&service.store, 1000).is_none());
        let b = service
            .observe(1, observation("one", "topic"), Value::Null)
            .unwrap()
            .fence
            .clone();
        assert!(service.store.apply(&b, &resolved(10, "open")));
        service
            .observe(1, observation("one", "topic"), Value::Null)
            .unwrap();
        assert!(service.poll.next(&service.store, 21_000).is_none());
        service
            .observe(1, observation("one", "main"), Value::Null)
            .unwrap();
        assert!(service.poll.next(&service.store, 21_000).is_some());
        service.tick(|_, _| false);
        service.poll.finish(22_000, true);
        assert!(service.poll.next(&service.store, 35_999).is_none());
        assert!(service.poll.next(&service.store, 36_000).is_some());
        service.poll.finish(36_000, true);
        service.tick(|_, _| false);
        assert!(service.poll.next(&service.store, 60_000).is_none());
    }
    #[test]
    fn status_batches_group_by_provider_and_host_and_fan_out_by_path_and_number() {
        let f = Fixture::new();
        let mut s = Store::load(&f.0).unwrap();
        for (sid, provider, host, path, n) in [
            ("a", "github", "github.com", "owner/repo", 42),
            ("b", "github", "github.com", "owner/repo", 42),
            ("c", "github", "github.com", "owner/repo", 43),
            ("d", "github", "github.com", "second/repo", 42),
            ("e", "github", "example.org", "owner/repo", 42),
            ("f", "azure-devops", "example.org", "org/project/repo", 42),
        ] {
            let b = s.observe(observation(sid, sid)).unwrap();
            let pr = object! {"provider":provider,"repository":object!{"host":host,"path":path},"number":n,"title":"Review","status":"open","matchedHeadOid":OID};
            assert!(s.apply(&b, &object! {"state":"resolved","pullRequest":pr}));
        }
        let batches = s.watch();
        assert_eq!(batches.len(), 3);
        let batch = batches
            .iter()
            .find(|b| b.input.string("host") == Some("github.com"))
            .unwrap();
        assert!(
            batch.input
                == object! {"provider":"github","host":"github.com","pullRequests":vec![
                    object!{"path":"owner/repo","number":42},object!{"path":"owner/repo","number":43},object!{"path":"second/repo","number":42}
                ]}
        );
        let results = Value::Array(vec![
            object! {"state":"resolved","status":"merged","title":"Merged"},
            object! {"state":"resolved","status":"draft","title":"Draft"},
        ]);
        assert!(s.apply_statuses(batch, &results, now(), 60_000));
        let s = Store::load(&f.0).unwrap();
        for (sid, title) in [
            ("a", "Merged"),
            ("b", "Merged"),
            ("c", "Draft"),
            ("d", "Review"),
            ("e", "Review"),
            ("f", "Review"),
        ] {
            assert_eq!(s.linked("ws", 3, sid).unwrap().string("title"), Some(title));
        }
        let c = &s.changes[2];
        assert_eq!(
            number(c, "nextRefreshAt").unwrap() - number(c, "checkedAt").unwrap(),
            90_000
        );
        assert!(s.changes[3].get("lastRefreshSucceeded") == Some(&Value::Bool(false)));
    }
    #[test]
    fn inherited_sessions_keep_the_source_and_never_replace_an_existing_binding() {
        let f = Fixture::new();
        let mut service = Service::load(&f.0, &[]).unwrap();
        let b = service
            .observe(1, observation("source", "topic"), Value::Null)
            .unwrap()
            .fence
            .clone();
        assert!(service.store.apply(&b, &resolved(10, "open")));
        let existing = service
            .store
            .observe(observation("existing", "different"))
            .unwrap();
        service.inherit("ws", 3, "source", "fork");
        service.inherit("ws", 3, "source", "existing");
        service.inherit("ws", 3, "missing", "unknown");
        let s = Store::load(&f.0).unwrap();
        assert_eq!(s.bindings.len(), 3);
        assert!(s.bindings.contains(&b) && s.bindings.contains(&existing));
        assert!(s.linked("ws", 3, "fork") == s.linked("ws", 3, "source"));
        assert!(s.linked("ws", 4, "fork").is_none());
    }
    #[test]
    fn moved_session_never_inherits_from_a_retired_registration() {
        let f = Fixture::new();
        let mut service = Service::load(&f.0, &[]).unwrap();
        let old = service.store.observe(observation("source", "old")).unwrap();
        assert!(service.store.apply(&old, &resolved(1, "open")));
        let mut current = observation("source", "current");
        current.generation = 4;
        let binding = service.store.observe(current).unwrap();
        assert!(service.store.apply(&binding, &resolved(2, "open")));
        service.inherit("ws", 4, "source", "moved");
        let store = Store::load(&f.0).unwrap();
        assert!(store.linked("ws", 3, "moved").is_none());
        assert!(store.linked("ws", 4, "moved") == store.linked("ws", 4, "source"));
    }
    // A resolved historical PR follows the stored session but the worker can
    // see it only on its own branch. Stale status completions cannot roll back.
    #[test]
    fn fences_discovery_and_status_refresh_across_repository_and_branch_moves() {
        let f = Fixture::new();
        let mut s = Store::load(&f.0).unwrap();
        let fence = s.observe(observation("one", "topic")).unwrap();
        let pr = object! {"provider":"github","repository":object!{"host":"github.com","path":"owner/repo"},"number":4,"title":"Review","status":"open","matchedHeadOid":OID};
        assert!(s.apply(&fence, &object! {"state":"resolved","pullRequest":pr}));
        let mut s = Store::load(&f.0).unwrap();
        assert_eq!(
            s.linked("ws", 3, "one").unwrap().string("title"),
            Some("Review")
        );
        assert!(s.linked("ws", 4, "one").is_none());
        let watch = s.watch().pop().unwrap();
        s.observe(observation("one", "different")).unwrap();
        assert!(s.linked("ws", 3, "one").is_none());
        assert!(s.apply_statuses(
            &watch,
            &Value::Array(vec![
                object! {"state":"resolved","title":"Updated","status":"merged"}
            ]),
            now(),
            900_000
        ));
        assert!(!s.apply_statuses(
            &watch,
            &Value::Array(vec![
                object! {"state":"resolved","title":"Old","status":"draft"}
            ]),
            now(),
            900_000
        ));
        assert!(s.watch().is_empty());
        s.observe(observation("one", "topic")).unwrap();
        assert_eq!(
            s.linked("ws", 3, "one").unwrap().string("title"),
            Some("Updated")
        );
    }
}
