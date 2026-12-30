//! Append only allowlisted activity, never frames, paths, proofs or environment.
use crate::{
    instance::{file, now},
    wire::{Value, object},
};
use std::{fs, io::Write, path::Path};

fn timestamp(ms: i64) -> String {
    let mut days = ms / 86_400_000;
    let mut year = 1970;
    let leap = loop {
        let leap = i64::from(year % 4 == 0 && (year % 100 != 0 || year % 400 == 0));
        if days < 365 + leap {
            break leap;
        }
        days -= 365 + leap;
        year += 1;
    };
    let mut month = 1;
    for len in [31, 28 + leap, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] {
        if days < len {
            break;
        }
        days -= len;
        month += 1;
    }
    format!(
        "{year:04}-{month:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        days + 1,
        ms / 3600000 % 24,
        ms / 60000 % 60,
        ms / 1000 % 60,
        ms % 1000
    )
}

pub fn prune_workers(dir: &Path, active: impl Fn(&str) -> bool) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut logs: Vec<_> = entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            let id = path.file_name()?.to_str()?.strip_suffix(".log")?;
            if active(id) {
                return None;
            }
            let metadata = path.symlink_metadata().ok()?;
            if !metadata.is_file() {
                return None;
            }
            Some((metadata.modified().ok()?, path))
        })
        .collect();
    logs.sort_unstable_by(|a, b| b.cmp(a));
    for (_, path) in logs.into_iter().skip(49) {
        let _ = fs::remove_file(path);
    }
}

fn append_audit(dir: &Path, event: &Value) -> std::io::Result<()> {
    let path = dir.join("audit.jsonl");
    let line = format!("{event}\n");
    if line.len() > 64 * 1024 {
        return Ok(());
    }
    if let Ok(meta) = path.symlink_metadata() {
        if !meta.is_file() {
            return Ok(());
        }
        if meta.len() + line.len() as u64 > 8 * 1024 * 1024 {
            let previous = dir.join("audit.jsonl.1");
            if let Ok(meta) = previous.symlink_metadata() {
                if !meta.is_file() {
                    return Ok(());
                }
                fs::rename(&previous, dir.join("audit.jsonl.2"))?;
            }
            fs::rename(&path, previous)?;
        }
    }
    file()
        .append(true)
        .create(true)
        .open(path)?
        .write_all(line.as_bytes())
}

pub fn record(dir: &Path, kind: &'static str, workspace: Option<&str>, success: bool) {
    activity(dir, kind, workspace, None, (!success).then_some("failed"));
}

pub fn activity(
    dir: &Path,
    kind: &'static str,
    workspace: Option<&str>,
    details: Option<Value>,
    failure: Option<&str>,
) {
    outcome(dir, kind, workspace, details, failure.is_none(), failure);
}

pub fn outcome(
    dir: &Path,
    kind: &'static str,
    workspace: Option<&str>,
    details: Option<Value>,
    success: bool,
    failure: Option<&str>,
) {
    let time = now();
    let mut event = object! {"type":kind,"timestamp":time,"success":success};
    if let Some(mut fields) = details {
        if let Value::Object(values) = &mut fields
            && let Some(node) = values.remove("clientNodeId")
        {
            event.set("clientNodeId", node);
        }
        // A failed log upload has an authenticated caller but no public details.
        if event.get("clientNodeId").is_none() || !fields.only(&[]) {
            event.set("details", fields);
        }
    }
    if let Some(code) = failure {
        event.set("error", code);
    }
    if let Some(name) = workspace {
        event.set("workspace", name);
    }
    let _ = append_audit(dir, &event);
    let level = if success { "info" } else { "warn" };
    let subsystem = kind.split('_').next().unwrap();
    log(dir, level, &format!("{subsystem} {kind} {event}"));
}

pub fn log(dir: &Path, level: &str, message: &str) {
    let log = dir.join("voltd.log");
    if log.metadata().is_ok_and(|m| m.len() >= 10 * 1024 * 1024) {
        let _ = fs::rename(&log, dir.join("voltd.log.1"));
    }
    if let Ok(mut out) = file().append(true).create(true).open(log) {
        let _ = writeln!(
            out,
            "{} {level} {}",
            timestamp(now()),
            message.replace(['\n', '\r'], " ")
        );
    }
}
