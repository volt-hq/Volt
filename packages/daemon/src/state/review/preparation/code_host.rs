//! The adapters return to the control loop before a fetch, checkout or
//! merge. EOF cancels outstanding reads and preflight work.
use super::*;
use crate::{environment, journal, lifecycle, wire};
use std::{
    ffi::OsString,
    io::{BufRead, BufReader, Read, Write},
    path::PathBuf,
    process::{ChildStdin, Stdio},
    sync::mpsc,
    time::{Duration, Instant},
};

impl Review {
    // Check both the repository and the original selector: a new workspace
    // registration can take ownership of a subdirectory during a lookup.
    pub(super) fn selected(
        &self,
        state: &State,
        ws: &Workspace,
        cwd: &str,
    ) -> Result<(), &'static str> {
        if let Some(id) = self.input.string("sourceWorktreeId") {
            let tree = state.checkout(cwd).ok_or(FAILED)?;
            if state.tree_path(&ws.name, id) != Some(cwd)
                || !state.phone_tree(ws, tree)
                || tree.get("checkoutArchive").is_some()
                || State::source_path(ws, tree) != Path::new(&self.source)
            {
                return Err(FAILED);
            }
            if matches!(self.operation, Operation::Merge | Operation::ReviewRefs) {
                checkout::adopted_branch(&self.source, cwd)?;
            }
        } else {
            let selected =
                Path::new(&ws.path).join(self.input.string("workingDirectory").unwrap_or_default());
            let path = selected.to_str().ok_or(FAILED)?;
            if directory(path).as_deref().map(Path::new) != Some(&selected)
                || state.checkout(path).is_some()
                || state
                    .placement(path)
                    .is_none_or(|owner| owner.generation != ws.generation)
                || (self.operation == Operation::Merge
                    && state.repository(ws, path)? != self.source)
            {
                return Err(FAILED);
            }
        }
        Ok(())
    }

    pub(super) fn allow_mutation(&self, host: &Host, ws: &Workspace) -> bool {
        let state = &host.state;
        self.current(state, ws)
            && match (&self.operation, &self.step) {
                (Operation::Merge, Step::Selected(cwd)) => self.selected(state, ws, cwd).is_ok(),
                (Operation::Prepare, Step::Stage { .. }) => true,
                (Operation::Prepare, Step::Create(place)) => {
                    self.available(host, ws, place) && !at_capacity(state, ws)
                }
                _ => false,
            }
    }
}

pub(super) fn merge_failure(reason: &str) -> &'static str {
    match reason {
        "unsupported_repository" => "pull_request_merge_unsupported",
        "head_moved" => "pull_request_merge_head_moved",
        "not_open" => "pull_request_merge_not_open",
        "blocked" => "pull_request_merge_blocked",
        "method_not_allowed" => "pull_request_merge_method_not_allowed",
        "not_permitted" => "pull_request_merge_not_permitted",
        "not_authenticated" => "pull_request_merge_not_authenticated",
        _ => "pull_request_merge_failed",
    }
}

impl Host {
    pub(super) fn complete_merge(&self, request: Request, review: &Review, result: Option<&Value>) {
        let input = &review.input;
        let number = input.string("number").unwrap().parse::<i64>().unwrap();
        let workspace = request.auth.workspace.as_str();
        let mut details = object! {"source":"remote_workspace_management_stream", "number":number,
        "method":input.string("method").unwrap(), "headRefOid":input.string("headRefOid").unwrap(),
        "clientNodeId":request.auth.node.as_str()};
        let merged = result.is_some_and(|v| v.get("merged") == Some(&Value::Bool(true)));
        let error = merge_failure(result.and_then(|v| v.string("error")).unwrap_or_default());
        let repository = result
            .filter(|_| merged)
            .and_then(|v| v.string("repository"))
            .filter(|name| {
                (1..=256).contains(&name.chars().count())
                    && !name.chars().any(|ch| ch.is_ascii_control())
            });
        if let Some(name) = repository {
            details.set("repository", name);
        }
        // A successful mutation stays successful in the audit even when the
        // provider's reply cannot be projected or the stream has since gone.
        journal::activity(
            &self.instance.dir,
            "pull_request_merged",
            Some(workspace),
            Some(details),
            (!merged).then_some(error),
        );
        if request.current(self).is_none() {
            return request.send(self, None);
        }
        let id = request.query_id.as_str();
        let frame = if let Some(repository) = repository {
            let result = object! {"workspaceName":workspace,"repository":repository,"number":number,"merged":true};
            object! {"type":"accepted","intentId":id,"ordinals":vec![],"result":result}
        } else {
            object! {"type":"rejected","intentId":id,"reason":object!{"code":"failed","message":error}}
        };
        request.send(self, Some(frame));
    }
}

enum Event {
    Started(ChildStdin),
    Ready,
}

pub(super) struct Control {
    events: mpsc::Receiver<Event>,
    stdin: Option<ChildStdin>,
}

impl Control {
    pub(super) fn poll(&mut self, approve: impl FnOnce() -> bool) -> bool {
        while let Ok(event) = self.events.try_recv() {
            match event {
                Event::Started(stdin) => self.stdin = Some(stdin),
                // The initial request has already been consumed, so this
                // one small write cannot wait for a full pipe to drain.
                Event::Ready => {
                    return approve()
                        && self
                            .stdin
                            .as_mut()
                            .is_some_and(|pipe| pipe.write_all(b"proceed\n").is_ok());
                }
            }
        }
        true
    }
}

pub(super) fn launch(
    command: Vec<OsString>,
    agent: PathBuf,
    input: Value,
) -> (thread::JoinHandle<Option<Value>>, Control) {
    let (sender, events) = mpsc::channel();
    let task = thread::spawn(move || run(&command, &agent, input, sender));
    (
        task,
        Control {
            events,
            stdin: None,
        },
    )
}

fn run(
    command: &[OsString],
    agent: &Path,
    input: Value,
    sender: mpsc::Sender<Event>,
) -> Option<Value> {
    // Load only the worker installation's providers, never checkout code.
    let module = match input.string("operation")? {
        "issues" | "review_refs" | "merge_pull_request" => include_str!("../../../code-host.mjs"),
        _ => store::REVIEW,
    };
    let mut cmd = store::source_runtime(command, agent, module)?;
    cmd.envs(environment::phone_worker()).stdin(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().ok()?;
    let tree = lifecycle::Tree::attach(&child)
        .inspect_err(|_| {
            let _ = child.kill();
            let _ = child.wait();
        })
        .ok()?;
    let mut stdin = child.stdin.take()?;
    let stdout = child.stdout.take()?;
    // Once a mutation is on the wire both built-ins deliberately ignore
    // cancellation while obtaining its outcome. Allow time for that read.
    let timeout = Duration::from_secs(if input.string("operation") == Some("merge_pull_request") {
        100
    } else {
        35
    });
    let limit = match input.string("operation") {
        Some("resolve" | "create" | "validate") => 65536,
        _ => FRAME_BYTES,
    };
    let output = thread::spawn(move || {
        writeln!(stdin, "{input}").ok()?;
        sender.send(Event::Started(stdin)).ok()?;
        let mut out = BufReader::new(stdout.take((limit + 7) as u64));
        let mut line = String::new();
        out.read_line(&mut line).ok()?;
        if line == "ready\n" {
            sender.send(Event::Ready).ok()?;
            line.clear();
        }
        out.read_to_string(&mut line).ok()?;
        if line.len() > limit {
            return None;
        }
        wire::parse(&line)
    });
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return output.join().ok()?,
            Ok(None) if start.elapsed() < timeout => thread::sleep(Duration::from_millis(10)),
            _ => {
                if !tree.terminate() {
                    let _ = child.kill();
                }
                let _ = child.wait();
                return None;
            }
        }
    }
}
