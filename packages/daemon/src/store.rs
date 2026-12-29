//! Read the worker's session index through its configured Node runtime. The
//! worker reopens the exact (directory, store, session, generation) tuple.
use crate::{
    state::{directory, valid_reference},
    wire::{self, Value, object},
};
use std::{
    ffi::OsString,
    io::{Read, Write},
    path::Path,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

pub struct Location {
    pub cwd: String,
    pub reference: Value,
}

fn runtime(command: &[OsString], module: &str) -> Option<Command> {
    let node = Path::new(command.first()?);
    if !node.file_stem()?.to_str()?.eq_ignore_ascii_case("node") {
        return None;
    }
    let mut cmd = Command::new(node);
    cmd.env_clear()
        .args([
            "--conditions=volt-source",
            "--input-type=module",
            "--eval",
            module,
            "--",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.env("SystemRoot", std::env::var_os("SystemRoot")?)
            .creation_flags(0x08000000);
    }
    Some(cmd)
}

fn run(cmd: &mut Command, timeout: Duration) -> Option<Value> {
    run_bounded(cmd, timeout, None, 65536)
}

fn run_bounded(
    cmd: &mut Command,
    timeout: Duration,
    input: Option<Value>,
    limit: u64,
) -> Option<Value> {
    if input.is_some() {
        cmd.stdin(Stdio::piped());
    }
    let mut child = cmd.spawn().ok()?;
    let stdin = child.stdin.take();
    let stdout = child.stdout.take()?;
    let output = thread::spawn(move || {
        if let (Some(mut stdin), Some(input)) = (stdin, input) {
            stdin.write_all(input.to_string().as_bytes()).ok()?;
        }
        let mut data = String::new();
        if stdout.take(limit + 1).read_to_string(&mut data).ok()? as u64 > limit {
            return None;
        }
        Some(data)
    });
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(None) if start.elapsed() < timeout => thread::sleep(Duration::from_millis(5)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    wire::parse(&output.join().ok()??)
}

const INDEX: &str = concat!(
    include_str!("index.mjs"),
    r#"
const [, path, sessionId, runId] = process.argv;
const index = openSessionIndex(path);
try {
    const row = index.lookup(sessionId, runId);
    if (row) process.stdout.write(JSON.stringify(row));
} finally {
    index.close();
}"#
);

// A fork or explicit cwd override needs the log identity, not access to
// the original checkout. Never use an unchecked cwd for placement.
fn indexed(
    command: &[OsString],
    store: &Path,
    sid: &str,
    run: Option<&str>,
) -> Option<(Value, Value)> {
    let path = store.join("sessions.sqlite");
    if !store.is_absolute() || !path.is_file() {
        return None;
    }
    let mut cmd = runtime(command, INDEX)?;
    cmd.arg(path).arg(sid);
    if let Some(run) = run {
        cmd.arg(run);
    }
    let row = run_bounded(&mut cmd, Duration::from_secs(2), None, 131072)?;
    let reference = object! {"sessionDirectory":store.to_str()?,"sessionId":sid,"sessionGeneration":row.string("sessionGeneration")?,"storeId":row.string("storeId")?};
    (row.string("sessionId") == Some(sid) && valid_reference(&reference))
        .then_some((reference, row))
}

pub fn reference(command: &[OsString], store: &Path, sid: &str) -> Option<Value> {
    Some(indexed(command, store, sid, None)?.0)
}

// The only lookup allowed to return a missing directory. The caller must
// match it to an archive and verify canonical placement after restoration.
pub fn for_restore(command: &[OsString], store: &Path, sid: &str) -> Option<Location> {
    let (reference, row) = indexed(command, store, sid, None)?;
    location(reference, &row)
}

// An empty run selector asks for checkout membership; a specific run
// additionally identifies the canonical source of a device's findings chat.
pub fn review_log(
    command: &[OsString],
    store: &Path,
    sid: &str,
    run: &str,
) -> Option<(Location, Value)> {
    let (reference, row) = indexed(command, store, sid, Some(run))?;
    let loc = location(reference, &row)?;
    (row.string("cwd") == Some(&loc.cwd)
        && row.string("cwdKey") == Some(&loc.cwd)
        && directory(&loc.cwd)? == loc.cwd)
        .then_some((loc, row))
}

fn location(reference: Value, row: &Value) -> Option<Location> {
    let raw = row.string("cwd")?;
    let key = row.string("cwdKey")?;
    let cwd = if let Some(actual) = directory(raw) {
        if directory(key)? != actual {
            return None;
        }
        actual
    } else {
        let path = Path::new(raw);
        if key != raw
            || !path.is_absolute()
            || path
                .components()
                .any(|v| matches!(v, std::path::Component::ParentDir))
            || !path.try_exists().is_ok_and(|present| !present)
        {
            return None;
        }
        raw.to_owned()
    };
    Some(Location { reference, cwd })
}

pub fn lookup(command: &[OsString], store: &Path, sid: &str) -> Option<Location> {
    let location = for_restore(command, store, sid)?;
    (directory(&location.cwd)? == location.cwd).then_some(location)
}

fn source_runtime(command: &[OsString], agent: &Path, module: &str) -> Option<Command> {
    let [_, launcher] = command else { return None };
    let launcher = Path::new(launcher);
    if !launcher.is_absolute() || launcher.file_name()? != "run-coding-agent-source.mjs" {
        return None;
    }
    let root = launcher.parent()?.parent()?.join("packages/coding-agent");
    let mut cmd = runtime(command, module)?;
    cmd.current_dir(root)
        .env("VOLT_CODING_AGENT_DIR", agent)
        .env("VOLT_SYSTEM_TEMP_DIR", agent.join("tmp"));
    Some(cmd)
}

pub fn sessions(command: &[OsString], agent: &Path, input: Value) -> Option<Value> {
    let mut cmd = source_runtime(
        command,
        agent,
        concat!(include_str!("index.mjs"), include_str!("sessions.mjs")),
    )?;
    run_bounded(
        &mut cmd,
        Duration::from_secs(10),
        Some(input),
        wire::MAX_LINE as u64,
    )
}

pub fn review(command: &[OsString], agent: &Path, input: Value) -> Option<Value> {
    let mut cmd = source_runtime(command, agent, include_str!("review.mjs"))?;
    cmd.envs(crate::environment::phone_worker());
    let limit = match input.string("operation") {
        Some("repositories" | "pull_requests") => crate::sessions::FRAME_BYTES as u64,
        _ => 65536,
    };
    run_bounded(&mut cmd, Duration::from_secs(35), Some(input), limit)
}

pub fn phone(command: &[OsString], agent: &Path, input: Value) -> Option<Value> {
    let mut cmd = source_runtime(
        command,
        agent,
        concat!(include_str!("index.mjs"), include_str!("phone.mjs")),
    )?;
    run_bounded(&mut cmd, Duration::from_secs(10), Some(input), 65536)
}

pub fn fork(
    command: &[OsString],
    agent: &Path,
    source: &Value,
    cwd: &str,
    store: &Path,
    sid: &str,
) -> Option<Value> {
    let mut cmd = source_runtime(command, agent, include_str!("fork.mjs"))?;
    cmd.arg(source.to_string()).arg(cwd).arg(store).arg(sid);
    let created = run(&mut cmd, Duration::from_secs(15))?;
    let stored = lookup(command, store, sid)?;
    (stored.reference == created && stored.cwd == cwd).then_some(created)
}
