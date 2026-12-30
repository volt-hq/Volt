//! A discovery request owns its authority and checkout lease. Only a validated,
//! redacted extension prediction is shared, never a stream's response frame.
use super::{FRAME_BYTES, MAX_READS, Request, query_error};
use crate::{
    Host, checkout,
    state::{State, Workspace, directory, review, valid_id},
    store,
    wire::{Value, object},
};
use std::{
    fs::File,
    thread,
    time::{Duration, Instant},
};

const MAX_EXTENSION_PROBES: usize = 2;
const MAX_KEPT: usize = 32;
const MAX_AGE: Duration = Duration::from_secs(60);
const NOT_FOUND: &str = "worktree_not_found";
const FAILED: &str = "extension_inventory_failed";
const TOO_LARGE: &str = "The result is larger than a frame";
const NO_MODELS: &str = "No authenticated models are available for agent configuration";

type Answer = Result<Value, &'static str>;

// Entries without a task are queued in arrival order or kept in LRU order.
// Options never participate in sharing. Resolve the source policy before
// looking up even an in-flight probe; a device cannot supply either field.
pub struct Inventory {
    project: Project,
    phase: Phase,
    callers: Vec<Caller>,
    task: Option<thread::JoinHandle<Answer>>,
    hold: Option<tokio::sync::oneshot::Receiver<std::io::PipeWriter>>,
}

enum Phase {
    Options,
    Resolve,
    Probe(Context),
    // A trust transition while queued or running. Never rejoin this task,
    // even if the previous decision is restored before the probe returns.
    Invalidated,
    Kept(Context, Instant, Value),
}

#[derive(PartialEq, Eq)]
struct Project {
    name: String,
    generation: i64,
    workspace: String,
    root: String,
}

#[derive(PartialEq, Eq)]
struct Context {
    trusted: bool,
    profile: Option<String>,
}

impl Context {
    fn parse(data: Value) -> Result<Self, &'static str> {
        let Some(Value::Bool(trusted)) = data.get("projectTrusted") else {
            return Err(FAILED);
        };
        let profile = match data.get("profile") {
            Some(Value::Null) => None,
            Some(Value::String(profile)) => Some(profile.clone()),
            _ => return Err(FAILED),
        };
        Ok(Self {
            trusted: *trusted,
            profile,
        })
    }
}

struct Caller {
    request: Request,
    checkout: Option<(Checkout, File)>,
}

#[derive(PartialEq, Eq)]
struct Checkout {
    id: String,
    path: String,
    source: String,
    created: i64,
    review: bool,
}

impl Checkout {
    fn resolve(state: &State, ws: &Workspace, id: &str) -> Option<Self> {
        let path = state.tree_path(&ws.name, id)?;
        let tree = state.checkout(path)?;
        let source = State::source_path(ws, tree)
            .into_os_string()
            .into_string()
            .ok()?;
        let Value::Number(created) = tree.get("createdAt")? else {
            return None;
        };
        if tree.string("workspaceName")? != ws.name
            || tree.string("id")? != id
            || tree.string("path")? != path
            || tree.get("checkoutArchive").is_some()
            || directory(path)? != path
            || directory(&source)? != source
            || state.checkout(&source).is_some()
            || state.placement(&source)?.generation != ws.generation
        {
            return None;
        }
        Some(Self {
            id: id.to_owned(),
            path: path.to_owned(),
            source,
            created: *created,
            review: review::recorded(tree),
        })
    }
}

impl Caller {
    fn current(self, host: &Host) -> Option<Self> {
        let Some((ws, None)) = self.request.current(host) else {
            self.request.send(host, None);
            return None;
        };
        if host.state.checkout(&ws.path).is_some() {
            self.request.send(host, None);
            return None;
        }
        if self.checkout.as_ref().is_some_and(|(tree, _)| {
            Checkout::resolve(&host.state, ws, &tree.id).as_ref() != Some(tree)
        }) {
            let error = query_error(&self.request.query_id, "failed", NOT_FOUND);
            self.request.send(host, Some(error));
            return None;
        }
        Some(self)
    }

    fn answer(self, host: &Host, result: Answer) {
        let id = self.request.query_id.as_str();
        let frame = match result {
            Ok(mut data) => {
                if let Some((tree, _)) = &self.checkout {
                    data.set("worktreeId", tree.id.as_str());
                }
                let frame = object! {"type":"result", "queryId":id, "data":data};
                if frame.to_string().len() > FRAME_BYTES {
                    query_error(id, "failed", TOO_LARGE)
                } else {
                    frame
                }
            }
            Err(message) => query_error(id, "failed", message),
        };
        self.request.send(host, Some(frame));
    }
}

impl Inventory {
    fn recheck(&mut self, host: &Host) {
        self.callers = std::mem::take(&mut self.callers)
            .into_iter()
            .filter_map(|caller| caller.current(host))
            .collect();
    }

    fn start(&mut self, host: &Host) {
        let project = &self.project;
        let mut input = object! {"workspaceName":project.name.as_str(), "workspaceGeneration":project.generation,
        "workspace":project.workspace.as_str(), "root":project.root.as_str()};
        let caller = &self.callers[0];
        let options = matches!(self.phase, Phase::Options);
        let resolving = matches!(self.phase, Phase::Resolve);
        let mut hold = None;
        match &self.phase {
            Phase::Options => {
                input.set("query", "agent_options");
                input.set("queryId", caller.request.query_id.as_str());
            }
            Phase::Resolve => input.set("query", "inventory_context"),
            Phase::Probe(context) => {
                let (sender, receiver) = tokio::sync::oneshot::channel();
                self.hold = Some(receiver);
                hold = Some(sender);
                input.set("query", "extension_inventory");
                input.set("queryId", "inventory");
                input.set("projectTrusted", context.trusted);
                input.set(
                    "profile",
                    context.profile.as_deref().map_or(Value::Null, Value::from),
                );
            }
            Phase::Invalidated | Phase::Kept(..) => unreachable!(),
        }
        // Check Git membership off-loop for each caller, including cache hits.
        let selected = caller
            .checkout
            .as_ref()
            .map(|(tree, _)| (tree.source.clone(), tree.path.clone()));
        let command = host.workers.command.clone();
        let agent = host.instance.dir.parent().unwrap().to_owned();
        self.task = Some(thread::spawn(move || {
            if resolving
                && let Some((source, path)) = selected
                && (checkout::top_level(&path).as_deref() != Ok(path.as_str())
                    || checkout::adopted_branch(&source, &path).is_err())
            {
                return Err(NOT_FOUND);
            }
            let failed = if options { "request_failed" } else { FAILED };
            let data = store::inventory(&command, &agent, input, hold).ok_or(failed)?;
            match data.string("error") {
                Some("no_models") if options => Err(NO_MODELS),
                Some("too_large") => Err(TOO_LARGE),
                Some(_) => Err(failed),
                None => Ok(data),
            }
        }));
    }
}

// Only one policy reader at a time: resolution can't reorder the FIFO, and
// a second caller can join a busy probe even if both probe slots are taken.
fn next(jobs: &[Inventory]) -> Option<usize> {
    let mut running = 0;
    let mut probes = 0;
    let mut resolving = false;
    for job in jobs.iter().filter(|job| job.task.is_some()) {
        running += 1;
        probes += usize::from(matches!(job.phase, Phase::Probe(_) | Phase::Invalidated));
        resolving |= matches!(job.phase, Phase::Resolve);
    }
    if running >= MAX_READS {
        return None;
    }
    jobs.iter().position(|job| {
        job.task.is_none()
            && match job.phase {
                Phase::Resolve => !resolving,
                Phase::Probe(_) => probes < MAX_EXTENSION_PROBES,
                Phase::Options => true,
                Phase::Invalidated | Phase::Kept(..) => false,
            }
    })
}

fn lookup<'a>(
    jobs: &'a mut Vec<Inventory>,
    project: &Project,
    context: &Context,
    now: Instant,
) -> Option<&'a mut Inventory> {
    // Do not revive a previous trust decision if it is later restored.
    jobs.retain_mut(|job| {
        let current =
            |policy: &Context| job.project != *project || policy.trusted == context.trusted;
        match &job.phase {
            Phase::Kept(policy, kept, _) => {
                return now.duration_since(*kept) < MAX_AGE && current(policy);
            }
            Phase::Probe(policy) if !current(policy) => job.phase = Phase::Invalidated,
            _ => {}
        }
        true
    });
    let hit = jobs.iter().position(|job| {
        job.project == *project
            && match &job.phase {
                Phase::Probe(policy) | Phase::Kept(policy, ..) => policy == context,
                _ => false,
            }
    })?;
    if matches!(jobs[hit].phase, Phase::Kept(..)) {
        let recent = jobs.remove(hit);
        jobs.push(recent);
        jobs.last_mut()
    } else {
        jobs.get_mut(hit)
    }
}

fn keep(jobs: &mut Vec<Inventory>, project: Project, context: Context, data: Value, now: Instant) {
    let mut kept = jobs
        .iter()
        .enumerate()
        .filter(|(_, job)| matches!(job.phase, Phase::Kept(..)));
    if let Some((oldest, _)) = kept.next()
        && kept.count() >= MAX_KEPT - 1
    {
        jobs.remove(oldest);
    }
    jobs.push(Inventory {
        project,
        phase: Phase::Kept(context, now, data),
        callers: vec![],
        task: None,
        hold: None,
    });
}

impl Host {
    pub fn begin_inventory(&mut self, request: Request, frame: &Value) {
        let Some((ws, None)) = request.current(self) else {
            return request.send(self, None);
        };
        let query = frame.string("query").unwrap_or_default();
        let empty = object! {};
        let params = frame.get("params").unwrap_or(&empty);
        let valid = match query {
            "agent_options" => params.only(&[]),
            "extension_inventory" => {
                params.only(&["worktreeId"])
                    && params
                        .get("worktreeId")
                        .is_none_or(|v| v.text().is_some_and(valid_id))
            }
            _ => false,
        };
        if !valid {
            let error = query_error(
                &request.query_id,
                "invalid_input",
                "Invalid query parameters",
            );
            return request.send(self, Some(error));
        }
        if query == "agent_options"
            && self
                .inventory
                .iter()
                .filter(|job| job.task.is_some())
                .count()
                >= MAX_READS
        {
            let error = query_error(
                &request.query_id,
                "unavailable",
                "Too many reads; retry later",
            );
            return request.send(self, Some(error));
        }
        if self.state.checkout(&ws.path).is_some() {
            return request.send(self, None);
        }
        let mut root = ws.path.clone();
        let checkout = if let Some(id) = params.string("worktreeId") {
            let Some(tree) = Checkout::resolve(&self.state, ws, id) else {
                let error = query_error(&request.query_id, "failed", NOT_FOUND);
                return request.send(self, Some(error));
            };
            let agent = self.instance.dir.parent().unwrap();
            let Ok(lease) = checkout::lease(agent, &tree.path, true) else {
                let error = query_error(&request.query_id, "failed", FAILED);
                return request.send(self, Some(error));
            };
            // Never run a pull request author's extensions. Review checkouts
            // use the source repository's project, like phone conversations.
            root = if tree.review {
                tree.source.clone()
            } else {
                tree.path.clone()
            };
            Some((tree, lease))
        } else {
            None
        };
        self.inventory.push(Inventory {
            project: Project {
                name: ws.name.clone(),
                generation: ws.generation,
                workspace: ws.path.clone(),
                root,
            },
            phase: if query == "agent_options" {
                Phase::Options
            } else {
                Phase::Resolve
            },
            callers: vec![Caller { request, checkout }],
            task: None,
            hold: None,
        });
    }

    pub fn finish_inventory(&mut self) {
        while let Some(i) = self.inventory.iter().position(|job| match &job.task {
            Some(task) => task.is_finished(),
            None => matches!(job.phase, Phase::Invalidated),
        }) {
            let mut job = self.inventory.remove(i);
            let failed = if matches!(job.phase, Phase::Options) {
                "request_failed"
            } else {
                FAILED
            };
            let result = match job.task.take() {
                Some(task) => task.join().unwrap_or(Err(failed)),
                None => Err(failed),
            };
            job.recheck(self);
            if job.callers.is_empty() {
                continue;
            }
            if matches!(job.phase, Phase::Resolve) {
                let context = match result.and_then(Context::parse) {
                    Ok(context) => context,
                    Err(error) => {
                        job.callers.pop().unwrap().answer(self, Err(error));
                        continue;
                    }
                };
                if let Some(hit) =
                    lookup(&mut self.inventory, &job.project, &context, Instant::now())
                {
                    if let Phase::Kept(_, _, data) = &hit.phase {
                        let cached = Ok(data.clone());
                        job.callers.pop().unwrap().answer(self, cached);
                    } else {
                        hit.callers.append(&mut job.callers);
                    }
                } else {
                    job.phase = Phase::Probe(context);
                    self.inventory.push(job);
                }
                continue;
            }
            let result = result.and_then(|data| {
                if matches!(job.phase, Phase::Invalidated)
                    || data.string("workspaceName") != Some(&job.project.name)
                    || data.get("worktreeId").is_some()
                    || matches!(&job.phase, Phase::Probe(policy) if data.get("projectTrusted") != Some(&Value::Bool(policy.trusted)))
                {
                    return Err(failed);
                }
                Ok(data)
            });
            for caller in job.callers {
                caller.answer(self, result.clone());
            }
            if let (Phase::Probe(context), Ok(data)) = (job.phase, result) {
                keep(
                    &mut self.inventory,
                    job.project,
                    context,
                    data,
                    Instant::now(),
                );
            }
        }
        // A caller can leave independently. Withdraw a running probe only
        // when the host stops, its key changes trust, or no grant remains.
        for job in &mut self.inventory {
            if job.hold.is_some()
                && (self.stopping.is_some()
                    || matches!(job.phase, Phase::Invalidated)
                    || !job
                        .callers
                        .iter()
                        .any(|c| self.state.phone_workspace(&c.request.auth).is_some()))
            {
                job.phase = Phase::Invalidated;
                job.hold = None;
            }
        }
        if self.stopping.is_some() {
            self.inventory.retain(|job| job.task.is_some());
            return;
        }
        // Each discovery stream has one outstanding read. Drop departed
        // waiters while the queue is blocked, including their checkout leases.
        // A running job keeps its leases until the process has finished.
        self.inventory.retain_mut(|job| {
            if job.task.is_some() || matches!(job.phase, Phase::Kept(..)) {
                return true;
            }
            job.callers.retain(|caller| {
                matches!(&caller.request.target, super::Target::Discovery(_, reply) if !reply.is_closed())
            });
            !job.callers.is_empty()
        });
        while let Some(i) = next(&self.inventory) {
            let mut job = self.inventory.remove(i);
            job.recheck(self);
            if !job.callers.is_empty() {
                job.start(self);
                self.inventory.insert(i, job);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(n: i64) -> Project {
        Project {
            name: "ws".into(),
            generation: 1,
            workspace: "workspace".into(),
            root: format!("root-{n}"),
        }
    }

    fn context() -> Context {
        Context {
            trusted: true,
            profile: None,
        }
    }

    fn probe(n: i64) -> Inventory {
        Inventory {
            project: project(n),
            phase: Phase::Probe(context()),
            callers: vec![],
            task: None,
            hold: None,
        }
    }

    #[test]
    fn hits_promote_without_extending_the_minute() {
        let start = Instant::now();
        let mut jobs = vec![];
        keep(&mut jobs, project(0), context(), Value::Null, start);
        assert!(
            lookup(
                &mut jobs,
                &project(0),
                &context(),
                start + Duration::from_millis(59_999)
            )
            .is_some()
        );
        assert!(
            lookup(
                &mut jobs,
                &project(0),
                &context(),
                start + Duration::from_secs(60)
            )
            .is_none()
        );
    }

    #[test]
    fn only_completed_predictions_count_towards_the_lru_limit() {
        let now = Instant::now();
        let mut jobs = vec![probe(99)];
        for n in 0..32 {
            keep(&mut jobs, project(n), context(), Value::Number(n), now);
        }
        assert!(lookup(&mut jobs, &project(0), &context(), now).is_some());
        keep(&mut jobs, project(32), context(), Value::Number(32), now);
        assert!(lookup(&mut jobs, &project(1), &context(), now).is_none());
        for n in [0, 2, 32, 99] {
            assert!(lookup(&mut jobs, &project(n), &context(), now).is_some());
        }
    }

    #[test]
    fn sharing_requires_the_same_generation_root_trust_and_profile() {
        let now = Instant::now();
        let mut jobs = vec![probe(0)];
        let untrusted = Context {
            trusted: false,
            profile: None,
        };
        let profile = Context {
            trusted: true,
            profile: Some("other".into()),
        };
        let successor = Project {
            generation: 2,
            ..project(0)
        };
        assert!(lookup(&mut jobs, &project(0), &context(), now).is_some());
        assert!(lookup(&mut jobs, &successor, &context(), now).is_none());
        assert!(lookup(&mut jobs, &project(1), &context(), now).is_none());
        assert!(lookup(&mut jobs, &project(0), &profile, now).is_none());
        assert!(lookup(&mut jobs, &project(0), &untrusted, now).is_none());
        assert!(lookup(&mut jobs, &project(0), &context(), now).is_none());
        jobs.clear();
        keep(&mut jobs, project(0), context(), Value::Null, now);
        assert!(lookup(&mut jobs, &project(0), &untrusted, now).is_none());
        assert!(lookup(&mut jobs, &project(0), &context(), now).is_none());
    }

    #[test]
    fn two_probes_at_a_time_with_fifo_waiters_and_policy_reads_at_capacity() {
        let mut jobs = vec![probe(1), probe(2), probe(3), probe(4)];
        for i in 0..2 {
            assert_eq!(next(&jobs), Some(i));
            jobs[i].task = Some(thread::spawn(|| Ok(Value::Null)));
        }
        assert_eq!(next(&jobs), None);
        assert!(lookup(&mut jobs, &project(1), &context(), Instant::now()).is_some());
        jobs.push(Inventory {
            phase: Phase::Resolve,
            ..probe(5)
        });
        assert_eq!(next(&jobs), Some(4));
        for n in [3, 4] {
            let _ = jobs.remove(0).task.unwrap().join().unwrap();
            let i = next(&jobs).unwrap();
            assert!(jobs[i].project == project(n));
            jobs.remove(i);
        }
    }
}
