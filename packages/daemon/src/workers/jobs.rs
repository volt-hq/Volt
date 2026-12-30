//! One checkout operation at a time. The job thread owns the filesystem leases;
//! only the host can grant a mutation, publish an individual record or reply.
use super::*;
use crate::{Host, removal::Caller, sessions::Request};
use std::{
    cell::OnceCell,
    collections::VecDeque,
    fs::File,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
};

const LIMIT: usize = 16;
type Result<T> = std::result::Result<T, &'static str>;
pub(super) enum Output {
    Value(Value),
    Pin(String, File),
    Prepared(Option<String>, File),
}
impl From<Value> for Output {
    fn from(value: Value) -> Self {
        Self::Value(value)
    }
}
type Task = Box<dyn FnOnce(&mut State, &Registry) -> Result<Output> + Send>;

enum Reply {
    Local(Id, String),
    Worker(Id, Value, Option<Value>),
    Remote(Request, bool),
    Removal(Caller, bool, usize, usize),
    Resume(Id, Value, Value),
    PhoneResume(phone::Deferred),
    Review(Box<crate::state::review::Preparation>),
    Retention,
}
struct Job {
    workspace: Option<Workspace>,
    record: Option<Value>,
    reply: Reply,
    task: Task,
}
#[derive(Default)]
pub(crate) struct Queue {
    pending: VecDeque<Job>,
    sweep: VecDeque<Value>,
    active: Option<Active>,
}
struct Active {
    workspace: Option<Workspace>,
    record: Option<Value>,
    reply: Reply,
    checks: mpsc::Receiver<Check>,
    task: thread::JoinHandle<Result<Output>>,
    cancel: Arc<AtomicBool>,
    authorized: bool,
}

pub(crate) enum Step {
    Create(String, String),
    Remove(Value),
    Archive(Value, Value),
    Restore(Value),
    Publish(Option<Value>, Option<Value>),
    Cleanup(Value, Option<&'static str>),
}
struct Check {
    step: Step,
    result: mpsc::Sender<Result<()>>,
}
struct Context {
    send: mpsc::Sender<Check>,
    cancel: Arc<AtomicBool>,
    deadline: Instant,
    destination: OnceCell<File>,
}
// A fresh, single-use thread per job. Nested capacity/recovery operations
// share its absolute deadline and synchronous host checkpoint channel.
thread_local! { static JOB: OnceCell<Context> = const { OnceCell::new() }; }
pub(crate) fn budget() -> Option<(Instant, Arc<AtomicBool>)> {
    JOB.with(|cell| cell.get().map(|job| (job.deadline, job.cancel.clone())))
}
pub(crate) fn reserve_destination(agent: &Path, path: &str) -> Result<()> {
    JOB.with(|cell| {
        if let Some(job) = cell.get() {
            job.destination
                .set(crate::checkout::lease(agent, path, false)?)
                .map_err(|_| "worktree_busy")?;
        }
        Ok(())
    })
}
pub(crate) fn checkpoint(step: Step) -> Result<()> {
    JOB.with(|cell| {
        let Some(job) = cell.get() else { return Ok(()) };
        let (result, receive) = mpsc::channel();
        job.send
            .send(Check { step, result })
            .map_err(|_| "shutting_down")?;
        receive.recv().map_err(|_| "shutting_down")?
    })
}

impl Reply {
    fn current(&self, host: &Host, ws: Option<&Workspace>) -> bool {
        if host.stopping.is_some()
            || ws.is_some_and(|expected| {
                !host.state.workspaces.iter().any(|w| {
                    w.generation == expected.generation
                        && w.name == expected.name
                        && w.path == expected.path
                })
            })
        {
            return false;
        }
        match self {
            Self::Retention => true,
            Self::Local(from, _)
            | Self::Resume(from, ..)
            | Self::Removal(Caller::Local(from, _), ..) => host.peers.contains_key(from),
            Self::Remote(request, _) | Self::Removal(Caller::Phone(request), ..) => {
                request.current(host).is_some()
            }
            Self::Review(pending) => pending.request.current(host).is_some(),
            Self::PhoneResume(pending) => {
                !pending.open.cancelled()
                    && host.state.phone_workspace(&pending.open.auth).is_some()
            }
            Self::Worker(from, request, creator) => {
                host.peers.contains_key(from)
                    && host
                        .workers
                        .worker_checkout(&host.state, *from, request)
                        .is_ok_and(|(w, c)| {
                            ws.is_some_and(|ws| ws.generation == w.generation) && c == *creator
                        })
            }
        }
    }
    fn finish(self, host: &mut Host, record: Option<&Value>, result: Result<Output>) {
        match self {
            Self::Retention => (),
            Self::Local(from, id) => {
                let Some(peer) = host.peers.get_mut(&from) else {
                    return;
                };
                let response = match result {
                    Ok(Output::Value(value)) => value,
                    Ok(Output::Pin(path, lease)) => {
                        peer.checkouts.insert(path, lease);
                        object! {"type":"ok","id":id.as_str()}
                    }
                    Ok(_) => unreachable!(),
                    Err(code) => error(&id, code, "Could not manage checkout"),
                };
                peer.send(response);
            }
            Self::Worker(from, request, _) => {
                let id = request.string("id").unwrap();
                if let Some(peer) = host.peers.get(&from) {
                    peer.send(
                        host.workers
                            .worker_checkout_reply(from, id, result)
                            .unwrap_or_else(|code| error(id, code, "Could not manage checkout")),
                    );
                }
            }
            Self::Remote(request, query) => host.remote_checkout_reply(
                request,
                query,
                result.map(|out| match out {
                    Output::Value(value) => value,
                    _ => unreachable!(),
                }),
            ),
            Self::Removal(caller, force, runtimes, streams) => {
                let record = record.unwrap();
                caller.reply(
                    host,
                    record.string("workspaceName").unwrap(),
                    record.string("id").unwrap(),
                    force,
                    result.map(|_| (runtimes, streams)),
                );
            }
            Self::Resume(from, request, reference) => {
                let result = match result {
                    Ok(Output::Prepared(home, _lease)) => host.workers.open_prepared(
                        &host.instance,
                        &mut host.state,
                        &host.peers,
                        from,
                        &request,
                        Some((&reference, home)),
                    ),
                    Err(code) => Err(error(
                        request.string("id").unwrap(),
                        code,
                        "Could not restore checkout",
                    )),
                    _ => unreachable!(),
                };
                if let Err(err) = result
                    && let Some(peer) = host.peers.get(&from)
                {
                    peer.send(err)
                }
            }
            Self::Review(pending) => host.review_capacity_ready(*pending, result.map(|_| ())),
            Self::PhoneResume(pending) => match result {
                Ok(Output::Prepared(_, _lease)) => {
                    host.workers
                        .start_phone(&host.instance, &host.state, pending)
                }
                _ => pending.open.reject("workspace_unavailable"),
            },
        }
    }
}

impl Active {
    fn check(&mut self, host: &mut Host, step: Step) -> Result<()> {
        let current = self.reply.current(host, self.workspace.as_ref());
        let ws = self.workspace.as_ref().ok_or("not_found")?;
        match step {
            Step::Publish(before, after) => {
                // Once authorized, a disconnect must not strand a checkout or
                // discard recovery state. Never give a stale caller the result.
                if !self.authorized {
                    return Err("not_current");
                }
                host.state.publish_tree(ws, before.as_ref(), after)?;
            }
            Step::Cleanup(tree, reason) => host.state.note_cleanup(&tree, reason),
            action => {
                if !current || self.cancel.load(Ordering::Relaxed) {
                    return Err("not_current");
                }
                let check_record = |tree: &Value| {
                    if tree.string("workspaceName") != Some(&ws.name)
                        || host.state.tree_record(&ws.name, tree.string("id").unwrap())
                            != Some(tree)
                    {
                        Err("worktree_busy")
                    } else {
                        Ok(())
                    }
                };
                match action {
                    Step::Create(id, path) => host.state.allow_add(ws, &id, &path)?,
                    Step::Remove(tree) => {
                        check_record(&tree)?;
                        if matches!(self.reply, Reply::Removal(Caller::Phone(_), ..))
                            && !host.state.phone_tree(ws, &tree)
                        {
                            return Err("worktree_not_found");
                        }
                        if host.state.tree_busy(&tree, &host.workers) {
                            return Err("worktree_busy");
                        }
                    }
                    Step::Archive(tree, bound) => {
                        check_record(&tree)?;
                        if host.state.tree_busy(&bound, &host.workers)
                            || bound
                                .string("createdBySessionId")
                                .is_some_and(|sid| host.workers.reserved(sid))
                        {
                            return Err("worktree_busy");
                        }
                    }
                    Step::Restore(tree) => {
                        check_record(&tree)?;
                        if matches!(self.reply, Reply::PhoneResume(_))
                            && !host.state.phone_tree(ws, &tree)
                        {
                            return Err("worktree_not_found");
                        }
                        host.state.allow_restore(ws, &tree)?;
                    }
                    _ => unreachable!(),
                }
                self.authorized = true;
            }
        }
        Ok(())
    }
}

impl Queue {
    pub fn busy(&self) -> bool {
        self.active.is_some()
    }
    pub fn review_pending(&self) -> bool {
        self.pending
            .front()
            .is_some_and(|job| matches!(job.reply, Reply::Review(_)))
    }
    pub fn full(&self) -> bool {
        self.pending.len() >= LIMIT
    }
    pub(super) fn restoring(&self, sid: &str) -> bool {
        let matches = |reply: &Reply| matches!(reply,Reply::PhoneResume(p) if p.requested.as_deref()==Some(sid));
        self.active.as_ref().is_some_and(|a| matches(&a.reply))
            || self.pending.iter().any(|job| matches(&job.reply))
    }
    pub(super) fn resume(
        &mut self,
        state: &State,
        loc: store::Location,
        from: Id,
        request: &Value,
    ) -> Result<()> {
        let reply = Reply::Resume(from, request.clone(), loc.reference.clone());
        self.prepare(state, loc, reply)
    }
    pub(super) fn phone_resume(
        &mut self,
        state: &State,
        loc: store::Location,
        pending: phone::Deferred,
    ) {
        if self.full() {
            return pending.open.reject("workspace_unavailable");
        }
        let _ = self.prepare(state, loc, Reply::PhoneResume(pending));
    }
    fn prepare(&mut self, state: &State, loc: store::Location, reply: Reply) -> Result<()> {
        if self.full() {
            return Err("busy");
        }
        let ws = state
            .placement(&loc.cwd)
            .ok_or("workspace_unregistered")?
            .clone();
        let record = state
            .checkout(&loc.cwd)
            .ok_or("worktree_not_found")?
            .clone();
        self.pending.push_back(Job {
            workspace: Some(ws),
            record: Some(record),
            reply,
            task: Box::new(move |state, workers| {
                let reference = &loc.reference;
                let actual = store::for_restore(
                    &workers.command,
                    Path::new(reference.string("sessionDirectory").unwrap()),
                    reference.string("sessionId").unwrap(),
                )
                .ok_or("worktree_restore_failed")?;
                if actual.reference != *reference || actual.cwd != loc.cwd {
                    return Err("worktree_restore_failed");
                }
                let home = state.prepare_checkout(&loc.cwd, &loc, workers)?;
                let root = state
                    .checkout(&loc.cwd)
                    .and_then(|t| t.string("path"))
                    .ok_or("worktree_not_found")?;
                let lease =
                    crate::checkout::lease(state.journal_dir().parent().unwrap(), root, true)?;
                Ok(Output::Prepared(home, lease))
            }),
        });
        Ok(())
    }
}

impl Host {
    fn enqueue(&mut self, job: Job) {
        if self.workers.checkouts.full() {
            job.reply.finish(self, job.record.as_ref(), Err("busy"));
        } else {
            self.workers.checkouts.pending.push_back(job);
        }
    }
    pub fn checkout_request(&mut self, from: Id, request: Value, worker: bool) {
        let id = request.string("id").unwrap().to_owned();
        let kind = request.string("type").unwrap();
        let record = match kind {
            "worktree_restore" | "worker_worktree_restore" => request
                .string("path")
                .and_then(|path| {
                    self.state
                        .checkout(directory(path).as_deref().unwrap_or(path))
                })
                .cloned(),
            _ => None,
        };
        if worker {
            let (ws, creator) = match self.workers.worker_checkout(&self.state, from, &request) {
                Ok(info) => info,
                Err(code) => {
                    return self.peers[&from].send(error(&id, code, "Could not manage checkout"));
                }
            };
            let record = if kind == "worker_worktree_remove" {
                request
                    .string("worktreeId")
                    .and_then(|id| self.state.tree_record(&ws.name, id))
                    .cloned()
            } else {
                record
            };
            if kind == "worker_worktree_remove" && record.is_none() {
                return self.peers[&from].send(error(
                    &id,
                    "worktree_not_found",
                    "Could not manage checkout",
                ));
            }
            return self.enqueue(Job {
                workspace: Some(ws.clone()),
                record,
                reply: Reply::Worker(from, request.clone(), creator.clone()),
                task: Box::new(move |state, workers| {
                    workers.run_worker_checkout(state, &ws, &request, creator)
                }),
            });
        }
        if kind == "worktree_restore" && record.is_none() {
            return self.peers[&from].send(error(
                &id,
                if request.string("path").is_none()
                    || !request.get("sessionRef").is_some_and(valid_reference)
                {
                    "invalid_request"
                } else {
                    "not_found"
                },
                "Could not pin checkout",
            ));
        }
        let name = request
            .string("workspaceName")
            .or_else(|| record.as_ref()?.string("workspaceName"));
        let workspace = self
            .state
            .workspaces
            .iter()
            .find(|ws| Some(ws.name.as_str()) == name)
            .cloned();
        if name.is_some() && workspace.is_none() {
            return self.peers[&from].send(error(&id, "not_found", "Workspace not registered"));
        }
        self.enqueue(Job {
            workspace,
            record,
            reply: Reply::Local(from, id.clone()),
            task: Box::new(
                move |state, workers| match request.string("type").unwrap() {
                    "worktree_list" => {
                        let trees = state
                            .trees(request.string("workspaceName"), &workers.command)
                            .ok_or("not_found")?;
                        Ok(Output::Value(
                            object! {"type":"worktrees_result","id":id,"worktrees":trees},
                        ))
                    }
                    "worktree_restore" => {
                        let (path, lease) = state.pin_checkout(&request, workers)?;
                        Ok(Output::Pin(path, lease))
                    }
                    _ => {
                        let tree = state.provision_for(&request, None, workers)?;
                        Ok(Output::Value(
                            object! {"type":"worktree_result","id":id,"worktree":tree},
                        ))
                    }
                },
            ),
        });
    }
    pub fn queue_remote(&mut self, request: Request, ws: Workspace, input: Value, query: bool) {
        self.enqueue(Job {
            workspace: Some(ws.clone()),
            record: None,
            reply: Reply::Remote(request, query),
            task: Box::new(move |state, workers| {
                if query {
                    Ok(Output::Value(Value::Array(
                        state
                            .trees(Some(&ws.name), &workers.command)
                            .ok_or("workspace_unregistered")?,
                    )))
                } else {
                    Self::create_remote_tree(state, workers, &ws, &input).map(Output::Value)
                }
            }),
        });
    }
    pub fn queue_removal(
        &mut self,
        caller: Caller,
        ws: Workspace,
        record: Value,
        force: bool,
        runtimes: usize,
        streams: usize,
    ) {
        let command = object! {"type":"worktree_remove","workspaceName":ws.name.as_str(),"worktreeId":record.string("id").unwrap(),"force":force};
        self.enqueue(Job {
            workspace: Some(ws),
            record: Some(record),
            reply: Reply::Removal(caller, force, runtimes, streams),
            task: Box::new(move |state, workers| {
                state.remove_checkout(&command, workers)?;
                Ok(Output::Value(Value::Null))
            }),
        });
    }
    pub(crate) fn queue_review_capacity(
        &mut self,
        ws: Workspace,
        pending: crate::state::review::Preparation,
    ) {
        if self.workers.checkouts.full() {
            return self.review_capacity_ready(pending, Err("busy"));
        }
        // Continue an already admitted review before releasing its leases.
        self.workers.checkouts.pending.push_front(Job {
            workspace: Some(ws.clone()),
            record: None,
            reply: Reply::Review(Box::new(pending)),
            task: Box::new(move |state, workers| {
                if !state.sweep_expired(workers, Some(&ws.name)) {
                    return Err("worktree_limit_reached");
                }
                Ok(Output::Value(Value::Null))
            }),
        });
    }
    pub(crate) fn schedule_sweep(&mut self) {
        let queue = &mut self.workers.checkouts;
        if queue.sweep.is_empty()
            && !queue
                .active
                .as_ref()
                .is_some_and(|a| matches!(a.reply, Reply::Retention))
        {
            queue.sweep = self.state.begin_sweep();
        }
    }
    fn next_checkout(&mut self) -> Option<Job> {
        if let Some(job) = self.workers.checkouts.pending.pop_front() {
            return Some(job);
        }
        if self.stopping.is_some() {
            return None;
        }
        while let Some(tree) = self.workers.checkouts.sweep.pop_front() {
            let Some(ws) = self
                .state
                .workspaces
                .iter()
                .find(|w| tree.string("workspaceName") == Some(&w.name))
            else {
                continue;
            };
            return Some(Job {
                workspace: Some(ws.clone()),
                record: Some(tree.clone()),
                reply: Reply::Retention,
                task: Box::new(move |state, workers| {
                    state.sweep_candidate(workers, &tree);
                    Ok(Output::Value(Value::Null))
                }),
            });
        }
        None
    }
    pub fn poll_checkouts(&mut self) {
        if let Some(mut active) = self.workers.checkouts.active.take() {
            let current = active.reply.current(self, active.workspace.as_ref());
            if !current && !active.authorized {
                active.cancel.store(true, Ordering::Relaxed);
            }
            while let Ok(check) = active.checks.try_recv() {
                let _ = check.result.send(active.check(self, check.step));
            }
            if !active.task.is_finished() {
                self.workers.checkouts.active = Some(active);
                return;
            }
            let result = active.task.join().unwrap_or(Err("git_failed"));
            active.reply.finish(
                self,
                active.record.as_ref(),
                if current { result } else { Err("not_current") },
            );
        }
        if !self.reviews.is_empty()
            && !self.workers.checkouts.review_pending()
            && self.stopping.is_none()
        {
            return;
        }
        while let Some(job) = self.next_checkout() {
            if !job.reply.current(self, job.workspace.as_ref())
                || job.record.as_ref().is_some_and(|t| {
                    self.state
                        .tree_record(t.string("workspaceName").unwrap(), t.string("id").unwrap())
                        != Some(t)
                })
            {
                job.reply
                    .finish(self, job.record.as_ref(), Err("not_current"));
                continue;
            }
            let (send, checks) = mpsc::channel();
            let cancel = Arc::new(AtomicBool::new(false));
            let context = Context {
                send,
                cancel: cancel.clone(),
                deadline: Instant::now() + Duration::from_secs(30),
                destination: OnceCell::new(),
            };
            let mut state = self.state.clone();
            let command = self.workers.command.clone();
            let task = thread::Builder::new()
                .name("checkout".into())
                .spawn(move || {
                    JOB.with(|cell| assert!(cell.set(context).is_ok()));
                    // No live processes, relays or peers cross threads. The host
                    // checks current reservations at each mutation boundary.
                    let workers = Registry {
                        command,
                        ..Default::default()
                    };
                    (job.task)(&mut state, &workers)
                });
            let Ok(task) = task else {
                job.reply.finish(self, job.record.as_ref(), Err("busy"));
                continue;
            };
            self.workers.checkouts.active = Some(Active {
                workspace: job.workspace,
                record: job.record,
                reply: job.reply,
                checks,
                task,
                cancel,
                authorized: false,
            });
            break;
        }
    }
}
