//! Only the control loop can publish a launch. Recheck the stream and the
//! selected repository between provider lookup, fetch and checkout creation.
use super::*;
use crate::{
    Host,
    instance::{digest, now},
    sessions::{FRAME_BYTES, Request, query_error},
    state::{phone_session_id, valid_source_root},
    store,
};
use std::{fs::File, thread};

pub struct Preparation {
    request: Request,
    review: Review,
    task: thread::JoinHandle<Option<Value>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Operation {
    Prepare,
    Resolve,
    Repositories,
    PullRequests,
}

impl Operation {
    pub fn query(name: &str) -> Option<Self> {
        match name {
            "pr_review" => Some(Self::Resolve),
            "repositories" => Some(Self::Repositories),
            "pull_requests" => Some(Self::PullRequests),
            _ => None,
        }
    }
}

struct Review {
    operation: Operation,
    input: Value,
    fingerprint: String,
    source: String,
    leases: Vec<File>,
    step: Step,
}

enum Step {
    Repositories(Vec<Value>),
    PullRequests(String),
    Resolve,
    Stage {
        placement: Value,
        candidates: Vec<Value>,
    },
    Create(Value),
    Retry(Value),
}

enum Next {
    Run(Value),
    Reply(Value),
}

// Exclude other registrations and managed checkouts before the scan budget
// and deduplication. Only direct children can enter the scan.
fn exclusions(state: &State, ws: &Workspace) -> Vec<Value> {
    state
        .workspaces
        .iter()
        .map(|w| w.path.as_str())
        .chain(
            state
                .worktrees
                .iter()
                .filter_map(|tree| tree.string("path")),
        )
        .filter(|path| Path::new(path).parent() == Some(Path::new(&ws.path)))
        .map(Value::from)
        .collect()
}

fn valid(input: &Value, operation: Operation) -> bool {
    if operation == Operation::Repositories {
        return input.only(&[]);
    }
    if input.get("workingDirectory").is_some() && input.get("sourceWorktreeId").is_some()
        || input
            .get("workingDirectory")
            .is_some_and(|v| !v.text().is_some_and(valid_source_root))
        || input
            .get("sourceWorktreeId")
            .is_some_and(|v| !v.text().is_some_and(valid_id))
        || input.get("number").is_some_and(|v| {
            !v.text()
                .is_some_and(|s| s.parse::<i32>().is_ok_and(|n| n > 0 && n.to_string() == s))
        })
    {
        return false;
    }
    if operation == Operation::PullRequests {
        return input.only(&["workingDirectory", "sourceWorktreeId"]);
    }
    if operation == Operation::Resolve {
        return input.only(&["workingDirectory", "sourceWorktreeId", "number"]);
    }
    input.only(&[
        "workingDirectory",
        "sourceWorktreeId",
        "number",
        "sessionId",
        "expectedPullRequest",
    ]) && input.string("sessionId").is_some_and(phone_session_id)
        && input.get("expectedPullRequest").is_some_and(|pr| {
            pr.only(&["url", "headRefOid"])
                && pr.string("url").is_some_and(|url| {
                    url.starts_with("https://")
                        && url.len() > 8
                        && url.chars().count() <= 2048
                        && !url.chars().any(char::is_whitespace)
                })
                && pr
                    .string("headRefOid")
                    .is_some_and(|oid| matches!(oid.len(), 40 | 64) && lower_hex(oid))
        })
}

// V1 hashes JSON in this field order, including nulls for omitted selectors.
fn fingerprint(ws: &Workspace, input: &Value) -> String {
    let field = |name| input.get(name).unwrap_or(&Value::Null);
    let pr = field("expectedPullRequest");
    digest(format!(r#"{{"workspace":{},"generation":{},"workingDirectory":{},"sourceWorktreeId":{},"number":{},"expected":{{"url":{},"headRefOid":{}}}}}"#,
        Value::from(ws.name.as_str()), ws.generation, field("workingDirectory"), field("sourceWorktreeId"), field("number"),
        pr.get("url").unwrap(), pr.get("headRefOid").unwrap()).as_bytes())
}

fn failure(id: &str, operation: Operation, reason: &'static str) -> Value {
    let code = match reason {
        "invalid_input" | "unavailable" => reason,
        _ => "failed",
    };
    let message = match operation {
        Operation::Repositories => "request_failed",
        Operation::PullRequests => match reason {
            "unsupported" => "pull_request_list_unsupported",
            "not_authenticated" => "pull_request_list_not_authenticated",
            _ => "pull_request_list_failed",
        },
        Operation::Resolve | Operation::Prepare => match reason {
            STALE | CONFLICT | "worktree_limit_reached" => reason,
            _ => FAILED,
        },
    };
    if operation == Operation::Prepare {
        object! {"type":"rejected","intentId":id,"reason":object!{"code":code,"message":message}}
    } else {
        query_error(id, code, message)
    }
}

#[test]
fn repository_read_failure_is_not_a_preparation_error() {
    assert!(
        failure("list", Operation::Repositories, STALE)
            == query_error("list", "failed", "request_failed")
    );
}

fn response(launch: &Value) -> Next {
    let place = launch.get("placement").unwrap();
    let mut data = object! {"workspaceName":place.string("workspaceName").unwrap(),"sessionId":launch.string("sessionId").unwrap(),
    "worktreeId":place.string("worktreeId").unwrap(),"pullRequest":place.get("pullRequest").unwrap().clone(),
    "disposition":launch.string("disposition").unwrap()};
    if let Some(relative) = place.string("sourceRootRelativePath") {
        data.set("workingDirectory", relative);
    }
    Next::Reply(data)
}

impl Host {
    pub fn begin_review(&mut self, request: Request, frame: &Value, operation: Operation) {
        let Some((ws, _)) = request.current(self) else {
            return request.send(self, None);
        };
        let prepare = operation == Operation::Prepare;
        let id = request.query_id.as_str();
        let input = frame
            .get(if prepare { "input" } else { "params" })
            .cloned()
            .unwrap_or_else(|| object! {});
        let result = if prepare && let Some(cap) = missing_grant(&request.auth) {
            let rejected = object! {"type":"rejected","intentId":id,"reason":object!{"code":"not_allowed","requiredCapability":cap,"message":"Capability required"}};
            return request.send(self, Some(rejected));
        } else if !valid(&input, operation) {
            Err("invalid_input")
        } else if self.reviews.len() >= 4
            || self.reviews.iter().any(|p| {
                prepare
                    && p.review.operation == Operation::Prepare
                    && (p.request.auth.workspace == ws.name
                        || p.review.input.get("sessionId") == input.get("sessionId"))
            })
        {
            Err("unavailable")
        } else {
            let mut review = Review {
                operation,
                input,
                fingerprint: String::new(),
                source: String::new(),
                leases: vec![],
                step: Step::Resolve,
            };
            review.start(self, ws).map(|next| (review, next))
        };
        self.dispatch_review(request, operation, result);
    }

    fn dispatch_review(
        &mut self,
        request: Request,
        operation: Operation,
        result: Result<(Review, Next), &'static str>,
    ) {
        let id = request.query_id.as_str();
        let frame = match result {
            Err(reason) => failure(id, operation, reason),
            Ok((_, Next::Reply(data))) if operation == Operation::Prepare => {
                object! {"type":"accepted","intentId":id,"ordinals":vec![],"result":data}
            }
            Ok((_, Next::Reply(data))) => object! {"type":"result","queryId":id,"data":data},
            Ok((review, Next::Run(input))) => {
                let command = self.workers.command.clone();
                let agent = self.instance.dir.parent().unwrap().to_owned();
                let task = thread::spawn(move || store::review(&command, &agent, input));
                self.reviews.push(Preparation {
                    request,
                    review,
                    task,
                });
                return;
            }
        };
        if matches!(operation, Operation::Repositories | Operation::PullRequests)
            && frame.to_string().len() > FRAME_BYTES
        {
            let error = failure(id, operation, FAILED);
            return request.send(self, Some(error));
        }
        request.send(self, Some(frame));
    }

    pub fn finish_reviews(&mut self) {
        while let Some(i) = self.reviews.iter().position(|p| p.task.is_finished()) {
            let Preparation {
                request,
                mut review,
                task,
            } = self.reviews.swap_remove(i);
            let result = task.join().ok().flatten();
            let Some((ws, _)) = request.current(self) else {
                request.send(self, None);
                continue;
            };
            let ws = ws.clone();
            let operation = review.operation;
            let next = result
                .ok_or(FAILED)
                .and_then(|data| review.advance(self, &ws, data));
            self.dispatch_review(request, operation, next.map(|next| (review, next)));
        }
    }
}

impl Review {
    fn start(&mut self, host: &Host, ws: &Workspace) -> Result<Next, &'static str> {
        let state = &host.state;
        let agent = host.instance.dir.parent().unwrap();
        if self.operation == Operation::Repositories {
            self.source = ws.path.clone();
            if !self.current(state, ws) || state.checkout(&self.source).is_some() {
                return Err(FAILED);
            }
            let excluded = exclusions(state, ws);
            self.step = Step::Repositories(excluded.clone());
            return Ok(Next::Run(
                object! {"operation":"repositories", "workspace":ws.path.as_str(),
                "workspaceName":ws.name.as_str(), "excluded":excluded},
            ));
        }
        if let Some(sid) = self.input.string("sessionId") {
            self.fingerprint = fingerprint(ws, &self.input);
            if let Some(prior) = state.review_launch(ws, sid)? {
                if prior.string("requestFingerprint") != Some(&self.fingerprint) {
                    return Err(CONFLICT);
                }
                let place = prior.get("placement").unwrap();
                let cwd = place.string("cwd").unwrap();
                self.leases.push(checkout::lease(agent, cwd, true)?);
                if prior.get("sessionGeneration").is_some() {
                    let saved = store::lookup(&host.workers.command, &agent.join("sessions"), sid)
                        .ok_or(STALE)?;
                    if saved.cwd != cwd || state.review_project(cwd, &saved.reference).is_none() {
                        return Err(STALE);
                    }
                    return Ok(response(prior));
                }
                self.source = place.string("sourceCwd").unwrap().into();
                self.step = Step::Retry(prior.clone());
                return Ok(Next::Run(
                    object! {"operation":"validate","placement":place.clone()},
                ));
            }
            if state.bound_elsewhere(sid, None) || host.workers.reserved(sid) {
                return Err(CONFLICT);
            }
        }
        let cwd = if let Some(id) = self.input.string("sourceWorktreeId") {
            let path = state.tree_path(&ws.name, id).ok_or(FAILED)?;
            let tree = state.checkout(path).ok_or(FAILED)?;
            if !state.phone_tree(ws, tree) || tree.get("checkoutArchive").is_some() {
                return Err(FAILED);
            }
            self.leases.push(checkout::lease(agent, path, true)?);
            self.source = state.repository(ws, path)?;
            checkout::adopted_branch(&self.source, path)?;
            path
        } else {
            let dir =
                Path::new(&ws.path).join(self.input.string("workingDirectory").unwrap_or_default());
            let path = dir.to_str().ok_or(FAILED)?;
            if directory(path).as_deref().map(Path::new) != Some(&dir)
                || state.checkout(path).is_some()
            {
                return Err(FAILED);
            }
            self.source = state.repository(ws, path)?;
            &self.source
        };
        if !self.current(state, ws) {
            return Err(FAILED);
        }
        if self.operation == Operation::PullRequests {
            self.step = Step::PullRequests(cwd.to_owned());
            return Ok(Next::Run(
                object! {"operation":"pull_requests", "workspace":ws.path.as_str(),
                "workspaceName":ws.name.as_str(), "cwd":cwd},
            ));
        }
        let mut lookup = object! {"operation":"resolve","workspace":ws.path.as_str(),"cwd":cwd};
        for field in ["sessionId", "number"] {
            if let Some(value) = self.input.get(field) {
                lookup.set(field, value.clone());
            }
        }
        Ok(Next::Run(lookup))
    }

    fn current(&self, state: &State, ws: &Workspace) -> bool {
        directory(&self.source).as_deref() == Some(&self.source)
            && state
                .placement(&self.source)
                .is_some_and(|owner| owner.generation == ws.generation)
            && Path::new(&self.source).starts_with(&ws.path)
    }

    fn advance(
        &mut self,
        host: &mut Host,
        ws: &Workspace,
        data: Value,
    ) -> Result<Next, &'static str> {
        if !self.current(&host.state, ws) || data.get("stale").is_some() {
            return Err(STALE);
        }
        if data.get("conflict").is_some() {
            return Err(CONFLICT);
        }
        let sid = self.input.string("sessionId");
        let agent = host.instance.dir.parent().unwrap();
        match &self.step {
            Step::Repositories(excluded) => {
                let Some(Value::Array(entries)) = data.get("repositories") else {
                    return Err(FAILED);
                };
                if host.state.checkout(&self.source).is_some()
                    || *excluded != exclusions(&host.state, ws)
                    || data.string("workspaceName") != Some(&ws.name)
                    || entries
                        .iter()
                        .filter_map(|item| item.string("workingDirectory"))
                        .any(|folder| {
                            let path = Path::new(&ws.path).join(folder);
                            !valid_source_root(folder)
                                || folder.contains('/')
                                || path.to_str().and_then(directory).as_deref() != path.to_str()
                        })
                {
                    return Err(FAILED);
                }
                Ok(Next::Reply(data))
            }
            Step::PullRequests(cwd) => {
                if let Some(id) = self.input.string("sourceWorktreeId") {
                    let tree = host.state.checkout(cwd).ok_or(FAILED)?;
                    if host.state.tree_path(&ws.name, id) != Some(cwd.as_str())
                        || !host.state.phone_tree(ws, tree)
                        || tree.get("checkoutArchive").is_some()
                        || directory(cwd).as_deref() != Some(cwd)
                        || State::source_path(ws, tree) != Path::new(&self.source)
                    {
                        return Err(FAILED);
                    }
                } else {
                    let selected = Path::new(&ws.path)
                        .join(self.input.string("workingDirectory").unwrap_or_default());
                    let path = selected.to_str().ok_or(FAILED)?;
                    if directory(path).as_deref().map(Path::new) != Some(&selected)
                        || host.state.checkout(path).is_some()
                        || host
                            .state
                            .placement(path)
                            .is_none_or(|owner| owner.generation != ws.generation)
                    {
                        return Err(FAILED);
                    }
                }
                match data.string("error") {
                    Some("unsupported") => Err("unsupported"),
                    Some("not_authenticated") => Err("not_authenticated"),
                    None if data.string("workspaceName") == Some(&ws.name)
                        && matches!(data.get("pullRequests"), Some(Value::Array(_))) =>
                    {
                        Ok(Next::Reply(data))
                    }
                    _ => Err(FAILED),
                }
            }
            Step::Retry(launch) => {
                if data.get("valid") != Some(&Value::Bool(true))
                    || host.state.review_launch(ws, sid.unwrap())? != Some(launch)
                {
                    return Err(STALE);
                }
                Ok(response(launch))
            }
            Step::Resolve => {
                let pr = data
                    .get("pullRequest")
                    .filter(|pr| pull_request(pr))
                    .ok_or(FAILED)?;
                if self
                    .input
                    .string("number")
                    .is_some_and(|n| pr.get("number").unwrap().to_string() != n)
                {
                    return Err(FAILED);
                }
                let Some(sid) = sid else {
                    return Ok(Next::Reply(
                        object! {"workspaceName":ws.name.as_str(),"pullRequest":pr.clone()},
                    ));
                };
                let expected = self.input.get("expectedPullRequest").unwrap();
                if ["url", "headRefOid"]
                    .iter()
                    .any(|k| pr.get(k) != expected.get(k))
                {
                    return Err(STALE);
                }
                let id = format!("review-{}", &digest(sid.as_bytes())[..24]);
                let path = checkout::checkout_path(agent, &ws.path, &id)?;
                let relative = Path::new(&self.source)
                    .strip_prefix(&ws.path)
                    .map_err(|_| STALE)?
                    .to_str()
                    .ok_or(STALE)?
                    .replace(std::path::MAIN_SEPARATOR, "/");
                let mut place = object! {"workspaceName":ws.name.as_str(),"workspaceGeneration":ws.generation,
                "worktreeId":id.as_str(),"cwd":path,"sourceCwd":self.source.as_str(),"commonDirectory":checkout::common_dir(&self.source)?,
                "pullRequest":pr.clone(),"repositoryId":data.string("repositoryId").ok_or(FAILED)?,
                "headRepositoryId":data.string("headRepositoryId").ok_or(FAILED)?,"remote":data.string("remote").ok_or(FAILED)?};
                if !relative.is_empty() {
                    if !valid_source_root(&relative) {
                        return Err(FAILED);
                    }
                    place.set("sourceRootRelativePath", relative);
                }
                if !placement(&place) {
                    return Err(FAILED);
                }
                // Never convert a normal checkout (or its existing sessions) into a review.
                let mut candidates = vec![];
                for tree in &host.state.worktrees {
                    let previous = entries(tree);
                    if previous.is_empty()
                        || previous.len() >= 64
                        || tree.get("checkoutArchive").is_some()
                        || !host.state.phone_tree(ws, tree)
                        || tree.get("sourceRootRelativePath") != place.get("sourceRootRelativePath")
                        || !previous.iter().all(|entry| {
                            entry.get("sessionGeneration").is_some()
                                && entry
                                    .get("placement")
                                    .and_then(|p| p.get("pullRequest"))
                                    .and_then(|p| p.string("url"))
                                    == pr.string("url")
                        })
                    {
                        continue;
                    }
                    let root = tree.string("path").unwrap();
                    let Ok(lease) = checkout::lease(agent, root, false) else {
                        continue;
                    };
                    self.leases.push(lease);
                    let mut candidate = place.clone();
                    candidate.set("worktreeId", tree.string("id").unwrap());
                    candidate.set("cwd", root);
                    candidates.push(candidate);
                }
                let input = object! {"operation":"stage","id":id,"target":data,"root":self.source.as_str(),
                "candidates":candidates.clone(),"atCapacity":at_capacity(&host.state, ws)};
                self.step = Step::Stage {
                    placement: place,
                    candidates,
                };
                Ok(Next::Run(input))
            }
            Step::Stage {
                placement,
                candidates,
            } => {
                if let Some(id) = data.string("reuse") {
                    let place = candidates
                        .iter()
                        .find(|p| p.string("worktreeId") == Some(id))
                        .ok_or(FAILED)?;
                    return self.publish(host, ws, place, false);
                }
                if data.get("limit").is_some() || at_capacity(&host.state, ws) {
                    return Err("worktree_limit_reached");
                }
                if data.string("head") != placement.get("pullRequest").unwrap().string("headRefOid")
                {
                    return Err(STALE);
                }
                let cwd = placement.string("cwd").unwrap();
                if host.state.checkout(cwd).is_some() || host.workers.reserved(sid.unwrap()) {
                    return Err(CONFLICT);
                }
                checkout::prepare_destination(Path::new(cwd))?;
                self.leases.push(checkout::lease(agent, cwd, false)?);
                let input = object! {"operation":"create","placement":placement.clone()};
                self.step = Step::Create(placement.clone());
                Ok(Next::Run(input))
            }
            Step::Create(place) => {
                if data.get("valid") != Some(&Value::Bool(true)) {
                    return Err(FAILED);
                }
                self.publish(host, ws, place, true)
            }
        }
    }

    fn publish(
        &self,
        host: &mut Host,
        ws: &Workspace,
        place: &Value,
        create: bool,
    ) -> Result<Next, &'static str> {
        let sid = self.input.string("sessionId").unwrap();
        let state = &mut host.state;
        if state.review_launch(ws, sid)?.is_some()
            || state.bound_elsewhere(sid, None)
            || host.workers.reserved(sid)
        {
            return Err(CONFLICT);
        }
        let id = place.string("worktreeId").unwrap();
        let cwd = place.string("cwd").unwrap();
        if directory(cwd).as_deref() != Some(cwd)
            || checkout::adopted_branch(&self.source, cwd).is_err()
        {
            return Err(STALE);
        }
        let mut next = state.clone();
        if create {
            if at_capacity(state, ws) {
                return Err("worktree_limit_reached");
            }
            if state.tree_path(&ws.name, id).is_some() || state.checkout(cwd).is_some() {
                return Err(CONFLICT);
            }
            let mut tree = object! {"id":id,"workspaceName":ws.name.as_str(),"path":cwd,"branch":format!("volt/{id}"),
            "baseRef":place.get("pullRequest").unwrap().string("headRefOid").unwrap(),"createdAt":now(),"sessionIds":vec![],"disposable":true};
            if let Some(relative) = place.string("sourceRootRelativePath") {
                tree.set("sourceRootRelativePath", relative);
            }
            next.worktrees.push(tree);
        }
        let tree = next
            .worktrees
            .iter_mut()
            .find(|t| t.string("path") == Some(cwd))
            .ok_or(STALE)?;
        let launch = object! {"sessionId":sid,"requestFingerprint":self.fingerprint.as_str(),"placement":place.clone(),
        "disposition":if create { "created" } else { "reused" }};
        let mut records = entries(tree).to_vec();
        records.push(launch.clone());
        tree.set("prReviewLaunches", records);
        if next.review_launch(ws, sid)? != Some(&launch) {
            return Err(STALE);
        }
        state.commit(next)?;
        Ok(response(&launch))
    }
}

fn at_capacity(state: &State, ws: &Workspace) -> bool {
    state
        .worktrees
        .iter()
        .filter(|tree| tree.string("workspaceName") == Some(&ws.name) && checkout::retained(tree))
        .count()
        >= checkout::WORKSPACE_LIMIT
}
