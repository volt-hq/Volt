//! Only the control loop can publish a launch. Recheck the stream and the
//! selected repository between provider lookup, fetch and checkout creation.
mod code_host;

use super::*;
use crate::{
    Host,
    instance::{digest, now},
    sessions::{FRAME_BYTES, Request, query_error},
    state::{phone_session_id, valid_reference, valid_source_root},
    store,
};
use std::{fs::File, thread};

pub struct Preparation {
    pub(crate) request: Request,
    review: Review,
    // Queued prepares count against the same admission limit but hold no leases.
    task: Option<thread::JoinHandle<Option<Value>>>,
    control: Option<code_host::Control>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Operation {
    Prepare,
    Resolve,
    Repositories,
    PullRequests,
    Issues,
    ReviewRefs,
    Merge,
}

impl Operation {
    pub fn query(name: &str) -> Option<Self> {
        match name {
            "pr_review" => Some(Self::Resolve),
            "repositories" => Some(Self::Repositories),
            "pull_requests" => Some(Self::PullRequests),
            "issues" => Some(Self::Issues),
            "review_refs" => Some(Self::ReviewRefs),
            _ => None,
        }
    }

    fn intent(self) -> bool {
        matches!(self, Self::Prepare | Self::Merge)
    }
}

fn granted(auth: &Authority, capability: &str) -> bool {
    matches!(auth.rpc.get("capabilities"), Some(Value::Array(caps)) if caps.iter().any(|v| v.text() == Some(capability)))
}

struct Review {
    operation: Operation,
    input: Value,
    fingerprint: String,
    source: String,
    source_lease: Option<File>,
    leases: Vec<File>,
    step: Step,
}

enum Step {
    Repositories(Vec<Value>),
    Selected(String),
    Resolve,
    Stage {
        placement: Value,
        candidates: Vec<Value>,
    },
    Create(Value),
    Validate(Value),
}

enum Next {
    Capacity,
    Run(Value),
    Reply(Value),
}

// Direct children owned elsewhere count toward the visible-folder budget,
// but must never be probed or enter repository deduplication.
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
    if matches!(
        operation,
        Operation::PullRequests | Operation::Issues | Operation::ReviewRefs
    ) {
        return input.only(&["workingDirectory", "sourceWorktreeId"]);
    }
    if operation == Operation::Merge {
        return input.only(&[
            "workingDirectory",
            "sourceWorktreeId",
            "number",
            "method",
            "headRefOid",
        ]) && input.get("number").is_some()
            && input.string("method").is_some_and(|method| {
                method.len() <= 32
                    && method
                        .as_bytes()
                        .first()
                        .is_some_and(u8::is_ascii_lowercase)
                    && method
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
            })
            && input
                .string("headRefOid")
                .is_some_and(|oid| matches!(oid.len(), 40 | 64) && lower_hex(oid));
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
        Operation::Issues => match reason {
            "unsupported" => "issue_list_unsupported",
            "issues_disabled" => "issue_list_disabled",
            "not_authenticated" => "issue_list_not_authenticated",
            _ => "issue_list_failed",
        },
        Operation::ReviewRefs => "review_refs_failed",
        Operation::Merge => code_host::merge_failure(reason),
        Operation::Resolve | Operation::Prepare => match reason {
            STALE | CONFLICT | "worktree_limit_reached" => reason,
            _ => FAILED,
        },
    };
    if operation.intent() {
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
        let Some((ws, None)) = request.current(self) else {
            return request.send(self, None);
        };
        let prepare = operation == Operation::Prepare;
        let id = request.query_id.as_str();
        let input = frame
            .get(if operation.intent() {
                "input"
            } else {
                "params"
            })
            .cloned()
            .unwrap_or_else(|| object! {});
        let missing = match operation {
            Operation::Prepare => missing_grant(&request.auth),
            Operation::Merge => {
                (!granted(&request.auth, "code_host.write.v1")).then_some("code_host.write.v1")
            }
            _ => (!granted(&request.auth, "conversation.observe.v1"))
                .then_some("conversation.observe.v1"),
        };
        let result = if let Some(cap) = missing {
            let reason = object! {"code":"not_allowed","requiredCapability":cap,"message":"Capability required"};
            let denied = if operation.intent() {
                object! {"type":"rejected","intentId":id,"reason":reason}
            } else {
                object! {"type":"query_error","queryId":id,"reason":reason}
            };
            return request.send(self, Some(denied));
        } else if !valid(&input, operation) {
            Err("invalid_input")
        } else if self.reviews.len() >= 4
            || self.workers.checkouts.busy()
            || self.workers.checkouts.review_pending()
        {
            Err("unavailable")
        } else {
            let mut review = Review {
                operation,
                input,
                fingerprint: String::new(),
                source: String::new(),
                source_lease: None,
                leases: vec![],
                step: Step::Resolve,
            };
            if prepare
                && self.reviews.iter().any(|p| {
                    p.review.operation == Operation::Prepare
                        && (p.request.auth.workspace == ws.name
                            || p.review.input.get("sessionId") == review.input.get("sessionId"))
                })
            {
                self.reviews.push(Preparation {
                    request,
                    review,
                    task: None,
                    control: None,
                });
                return;
            }
            match review.start(self, ws, &request.auth) {
                Ok(next) => Ok((review, next)),
                Err(_) if operation == Operation::Merge => {
                    return self.complete_merge(request, &review, None);
                }
                Err(reason) => Err(reason),
            }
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
            Ok((review, Next::Capacity)) => {
                let ws = self
                    .state
                    .workspaces
                    .iter()
                    .find(|ws| ws.generation == request.auth.generation)
                    .unwrap()
                    .clone();
                return self.queue_review_capacity(
                    ws,
                    Preparation {
                        request,
                        review,
                        task: None,
                        control: None,
                    },
                );
            }
            Ok((review, Next::Run(input))) => {
                let command = self.workers.command.clone();
                let agent = self.instance.dir.parent().unwrap().to_owned();
                let (task, control) = code_host::launch(command, agent, input);
                self.reviews.push(Preparation {
                    request,
                    review,
                    task: Some(task),
                    control: Some(control),
                });
                return;
            }
        };
        if frame.to_string().len() > FRAME_BYTES {
            let error = failure(id, operation, FAILED);
            return request.send(self, Some(error));
        }
        request.send(self, Some(frame));
    }

    pub(crate) fn review_capacity_ready(
        &mut self,
        pending: Preparation,
        result: Result<(), &'static str>,
    ) {
        let Preparation {
            request, review, ..
        } = pending;
        let Some((ws, _)) = request.current(self) else {
            return request.send(self, None);
        };
        let next = result.and_then(|()| {
            let Step::Create(place) = &review.step else {
                return Err(FAILED);
            };
            if !review.current(&self.state, ws) || !review.available(self, ws, place) {
                return Err(STALE);
            }
            if at_capacity(&self.state, ws) {
                return Err("worktree_limit_reached");
            }
            Ok(Next::Run(
                object! {"operation":"create","placement":place.clone()},
            ))
        });
        self.dispatch_review(request, review.operation, next.map(|next| (review, next)));
    }
    pub fn finish_reviews(&mut self) {
        for i in 0..self.reviews.len() {
            let Some(mut control) = self.reviews[i].control.take() else {
                continue;
            };
            let pending = &self.reviews[i];
            // Close stdin on stream loss, revocation or shutdown. Keep the
            // task and its leases until Git or the provider has settled.
            if !crate::lifecycle::stopping()
                && let Some((ws, None)) = pending.request.current(self)
                && control.poll(|| {
                    pending.review.allow_mutation(self, ws)
                        && pending.request.current(self).is_some()
                        && !crate::lifecycle::stopping()
                })
            {
                self.reviews[i].control = Some(control);
            }
        }
        if !self
            .reviews
            .iter()
            .any(|p| p.task.as_ref().is_some_and(thread::JoinHandle::is_finished))
        {
            return;
        }
        // Preserve arrival order across every stage. Each waiter re-enters
        // admission against current authority and its predecessor's receipt.
        for pending in std::mem::take(&mut self.reviews) {
            if pending
                .task
                .as_ref()
                .is_some_and(|task| !task.is_finished())
            {
                self.reviews.push(pending);
                continue;
            }
            if pending.task.is_none() && self.workers.checkouts.review_pending() {
                self.reviews.push(pending);
                continue;
            }
            let Preparation {
                request,
                mut review,
                task,
                ..
            } = pending;
            let Some(task) = task else {
                self.begin_review(request, &object! {"input":review.input}, Operation::Prepare);
                continue;
            };
            let result = task.join().ok().flatten();
            if review.operation == Operation::Merge {
                self.complete_merge(request, &review, result.as_ref());
                continue;
            }
            let Some((ws, _)) = request.current(self) else {
                // A local write already authorized by the control loop may have
                // completed after EOF. Retain only its pending receipt in the
                // original registration. Never continue to provider validation
                // or reply with success on behalf of the lost stream.
                if let Step::Create(place) = &review.step
                    && result.as_ref().and_then(|data| data.get("created"))
                        == Some(&Value::Bool(true))
                    && let Some(ws) = self.state.placement(&review.source).cloned()
                    && ws.name == request.auth.workspace
                    && ws.generation == request.auth.generation
                    && review.current(&self.state, &ws)
                    && review.publish(self, &ws, place, None).is_err()
                {
                    crate::journal::log(
                        &self.instance.dir,
                        "warn",
                        "Could not retain the interrupted review checkout receipt",
                    );
                }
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
    fn start(
        &mut self,
        host: &Host,
        ws: &Workspace,
        auth: &Authority,
    ) -> Result<Next, &'static str> {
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
                return Ok(self.validate(prior.clone()));
            }
            if state.bound_elsewhere(sid, None) || host.workers.reserved(sid) {
                return Err(CONFLICT);
            }
        }
        let mut resources = ws.path.as_str();
        let cwd = if let Some(id) = self.input.string("sourceWorktreeId") {
            let path = state.tree_path(&ws.name, id).ok_or(FAILED)?;
            let tree = state.checkout(path).ok_or(FAILED)?;
            if !state.phone_tree(ws, tree) || tree.get("checkoutArchive").is_some() {
                return Err(FAILED);
            }
            self.source_lease = Some(checkout::lease(agent, path, true)?);
            self.source = state.repository(ws, path)?;
            checkout::adopted_branch(&self.source, path)?;
            resources = if recorded(tree) { &self.source } else { path };
            path
        } else {
            let dir =
                Path::new(&ws.path).join(self.input.string("workingDirectory").unwrap_or_default());
            let path = dir.to_str().ok_or(FAILED)?;
            let resolved = directory(path).ok_or(FAILED)?;
            if Path::new(&resolved) != dir || state.checkout(path).is_some() {
                return Err(FAILED);
            }
            // Ref completions inspect the conversation directory itself,
            // including folders outside Git and unborn repositories.
            self.source = if self.operation == Operation::ReviewRefs {
                resolved
            } else {
                state.repository(ws, path)?
            };
            &self.source
        };
        if !self.current(state, ws) {
            return Err(FAILED);
        }
        let operation = match self.operation {
            Operation::PullRequests => Some("pull_requests"),
            Operation::Issues => Some("issues"),
            Operation::ReviewRefs => Some("review_refs"),
            Operation::Merge => Some("merge_pull_request"),
            _ => None,
        };
        if let Some(operation) = operation {
            self.step = Step::Selected(cwd.to_owned());
            let mut input = object! {"operation":operation, "workspace":ws.path.as_str(),
            "workspaceName":ws.name.as_str(), "cwd":cwd};
            match self.operation {
                Operation::PullRequests => {
                    input.set("canMerge", granted(auth, "code_host.write.v1"))
                }
                Operation::ReviewRefs => {
                    input.set("resourcesRoot", resources);
                    input.set("grant", auth.rpc.clone());
                }
                Operation::Merge => {
                    for key in ["number", "method", "headRefOid"] {
                        input.set(key, self.input.get(key).unwrap().clone());
                    }
                }
                _ => {}
            }
            return Ok(Next::Run(input));
        }
        let mut lookup = object! {"operation":"resolve","workspace":ws.path.as_str(),"cwd":cwd};
        for field in ["sessionId", "number"] {
            if let Some(value) = self.input.get(field) {
                lookup.set(field, value.clone());
            }
        }
        Ok(Next::Run(lookup))
    }

    fn validate(&mut self, launch: Value) -> Next {
        let place = launch.get("placement").unwrap();
        self.source = place.string("sourceCwd").unwrap().into();
        let input = object! {"operation":"validate","placement":place.clone()};
        self.step = Step::Validate(launch);
        Next::Run(input)
    }

    fn current(&self, state: &State, ws: &Workspace) -> bool {
        directory(&self.source).as_deref() == Some(&self.source)
            && state
                .placement(&self.source)
                .is_some_and(|owner| owner.generation == ws.generation)
            && Path::new(&self.source).starts_with(&ws.path)
    }

    fn available(&self, host: &Host, ws: &Workspace, place: &Value) -> bool {
        let sid = self.input.string("sessionId").unwrap();
        let id = place.string("worktreeId").unwrap();
        host.state.checkout(place.string("cwd").unwrap()).is_none()
            && host.state.tree_record(&ws.name, id).is_none()
            && !host.state.bound_elsewhere(sid, None)
            && !host.workers.reserved(sid)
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
            Step::Selected(cwd) => {
                self.selected(&host.state, ws, cwd)?;
                let rows = match self.operation {
                    Operation::PullRequests => "pullRequests",
                    Operation::Issues => "issues",
                    Operation::ReviewRefs => "baseBranches",
                    _ => return Err(FAILED),
                };
                match data.string("error") {
                    Some("unsupported") => Err("unsupported"),
                    Some("issues_disabled") => Err("issues_disabled"),
                    Some("not_authenticated") => Err("not_authenticated"),
                    None if data.string("workspaceName") == Some(&ws.name)
                        && matches!(data.get(rows), Some(Value::Array(_))) =>
                    {
                        Ok(Next::Reply(data))
                    }
                    _ => Err(FAILED),
                }
            }
            Step::Validate(launch) => {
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
                let mut candidates = vec![];
                for tree in &host.state.worktrees {
                    if !reusable(host, ws, tree, &place) {
                        continue;
                    }
                    let root = tree.string("path").unwrap();
                    // The selected source can itself be the matching checkout.
                    // Never mistake our own shared reservation for another user.
                    if tree.get("id") == self.input.get("sourceWorktreeId") {
                        drop(self.source_lease.take());
                        match checkout::lease(agent, root, false) {
                            Ok(lease) => self.source_lease = Some(lease),
                            Err(_) => {
                                self.source_lease = Some(checkout::lease(agent, root, true)?);
                                continue;
                            }
                        }
                    } else if let Ok(lease) = checkout::lease(agent, root, false) {
                        self.leases.push(lease);
                    } else {
                        continue;
                    }
                    let mut candidate = place.clone();
                    candidate.set("worktreeId", tree.string("id").unwrap());
                    candidate.set("cwd", root);
                    let first = !recorded(tree);
                    let mut input = object! {"placement":candidate,"firstReview":first};
                    if first && let Some(defaults) = tree.get("defaultSessionIds") {
                        input.set("defaultSessionIds", defaults.clone());
                    }
                    if tree.get("disposable") == Some(&Value::Bool(true)) {
                        input.set("since", tree.get("createdAt").unwrap().clone());
                    }
                    candidates.push(input);
                }
                let input = object! {"operation":"stage","id":id,"target":data,"root":self.source.as_str(),
                "candidates":candidates.clone()};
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
                        .filter_map(|candidate| candidate.get("placement"))
                        .find(|p| p.string("worktreeId") == Some(id))
                        .ok_or(FAILED)?;
                    return self
                        .publish(host, ws, place, Some(&data))
                        .map(|launch| response(&launch));
                }
                if data.string("head") != placement.get("pullRequest").unwrap().string("headRefOid")
                {
                    return Err(STALE);
                }
                let cwd = placement.string("cwd").unwrap();
                if !self.available(host, ws, placement) {
                    return Err(CONFLICT);
                }
                // No candidate matched. Release their locks before the guarded
                // sweep, keeping the selected source pinned through creation.
                self.leases.clear();
                checkout::prepare_destination(Path::new(cwd))?;
                self.leases.push(checkout::lease(agent, cwd, false)?);
                let input = object! {"operation":"create","placement":placement.clone()};
                self.step = Step::Create(placement.clone());
                if at_capacity(&host.state, ws) {
                    return Ok(Next::Capacity);
                }
                Ok(Next::Run(input))
            }
            Step::Create(place) => {
                if data.get("created") != Some(&Value::Bool(true)) {
                    return Err(FAILED);
                }
                // Keep the created checkout recoverable even if the provider
                // moved or went away. Only a validated pending launch may reply.
                let launch = self.publish(host, ws, place, None)?;
                Ok(self.validate(launch))
            }
        }
    }

    fn publish(
        &self,
        host: &mut Host,
        ws: &Workspace,
        place: &Value,
        reuse: Option<&Value>,
    ) -> Result<Value, &'static str> {
        let create = reuse.is_none();
        let sid = self.input.string("sessionId").unwrap();
        let state = &host.state;
        if state.review_launch(ws, sid)?.is_some()
            || state.bound_elsewhere(sid, None)
            || host.workers.reserved(sid)
        {
            return Err(CONFLICT);
        }
        let id = place.string("worktreeId").unwrap();
        let cwd = place.string("cwd").unwrap();
        if directory(cwd).as_deref() != Some(cwd) {
            return Err(STALE);
        }
        let branch = checkout::adopted_branch(&self.source, cwd).map_err(|_| STALE)?;
        if create {
            if branch != format!("volt/{id}")
                || checkout::common_dir(&self.source).ok().as_deref()
                    != place.string("commonDirectory")
            {
                return Err(STALE);
            }
        } else {
            let tree = state.tree_record(&ws.name, id).ok_or(STALE)?;
            if tree.string("path") != Some(cwd)
                || !reusable(host, ws, tree, place)
                || (!recorded(tree)
                    && place.get("pullRequest").unwrap().string("headRefName") != Some(&branch))
            {
                return Err(STALE);
            }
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
        if let Some(reuse) = reuse
            && !recorded(tree)
        {
            let Some(Value::Array(refs)) = reuse.get("ordinaryRefs") else {
                return Err(STALE);
            };
            let default = host.instance.dir.parent().unwrap().join("sessions");
            let mut captured = HashSet::new();
            for reference in refs {
                let id = reference.string("sessionId").ok_or(STALE)?;
                if !valid_reference(reference)
                    || reference.string("sessionDirectory").map(Path::new) != Some(&default)
                    || id == sid
                    || !captured.insert(id)
                    || state.bound_elsewhere(id, Some(tree))
                    || host.workers.reserved(id)
                {
                    return Err(STALE);
                }
            }
            // A binding added while staging must not escape the snapshot.
            if let Some(Value::Array(defaults)) = tree.get("defaultSessionIds")
                && defaults
                    .iter()
                    .any(|id| !captured.contains(id.text().unwrap()))
            {
                return Err(STALE);
            }
            if !refs.is_empty() {
                // V1's ID lists track ownership, but not store generations. Also
                // keep exact host-only references and never widen them on retry.
                bind_defaults(tree, refs);
                let mut exact = match tree.get("customSessionRefs") {
                    Some(Value::Array(existing)) => existing.clone(),
                    _ => vec![],
                };
                exact.extend_from_slice(refs);
                tree.set("customSessionRefs", exact);
            }
        }
        let launch = object! {"sessionId":sid,"requestFingerprint":self.fingerprint.as_str(),"placement":place.clone(),
        "disposition":if create { "created" } else { "reused" }};
        let mut records = entries(tree).to_vec();
        records.push(launch.clone());
        tree.set("prReviewLaunches", records);
        if next.review_launch(ws, sid)? != Some(&launch) {
            return Err(STALE);
        }
        host.state.commit(next)?;
        Ok(launch)
    }
}

fn reusable(host: &Host, ws: &Workspace, tree: &Value, place: &Value) -> bool {
    let previous = entries(tree);
    let Some(Value::Array(ids)) = tree.get("sessionIds") else {
        return false;
    };
    let root = tree.string("path").unwrap();
    tree.get("checkoutArchive").is_none()
        && tree.get("sourceRootRelativePath") == place.get("sourceRootRelativePath")
        && host.state.phone_tree(ws, tree)
        && host.state.checkout(root) == Some(tree)
        && previous.len() < 64
        && previous.iter().all(|entry| {
            entry.get("sessionGeneration").is_some()
                && entry
                    .get("placement")
                    .and_then(|p| p.get("pullRequest"))
                    .and_then(|p| p.string("url"))
                    == place.get("pullRequest").unwrap().string("url")
        })
        && !host.workers.checkout_busy(root, ids)
        && !ids
            .iter()
            .any(|id| id.text().is_some_and(|sid| host.workers.reserved(sid)))
}

fn at_capacity(state: &State, ws: &Workspace) -> bool {
    state
        .worktrees
        .iter()
        .filter(|tree| tree.string("workspaceName") == Some(&ws.name) && checkout::retained(tree))
        .count()
        >= checkout::WORKSPACE_LIMIT
}
