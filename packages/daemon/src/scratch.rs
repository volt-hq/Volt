//! Sweep only the isolated profile's scratch space or a dedicated external
//! root explicitly marked for this profile, never shared production temp.
use crate::{
    instance::{digest, file},
    wire::{self, Value},
};
use std::{
    fs,
    path::Path,
    time::{Duration, SystemTime},
};

pub const INTERVAL: Duration = Duration::from_secs(6 * 3600);

pub fn sweep(agent: &Path) {
    let settings = match fs::read_to_string(agent.join("settings.json")) {
        Ok(data) => match wire::parse(&data) {
            Some(v) => v,
            None => return,
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Value::Null,
        Err(_) => return,
    };
    let options = settings.get("scratch");
    let days = match options.and_then(|s| s.get("retentionDays")) {
        Some(Value::Number(n)) => *n as f64,
        Some(Value::Decimal(n)) => n.parse::<f64>().unwrap_or(30.0),
        _ => 30.0,
    };
    let days = if days < 0.0 { 30.0 } else { days };
    let Ok(retention) = Duration::try_from_secs_f64(days * 86400.0) else {
        return;
    };
    if retention.is_zero() {
        return;
    }
    let Some(cutoff) = SystemTime::now().checked_sub(retention) else {
        return;
    };
    let path = options.and_then(|s| s.string("root")).unwrap_or("").trim();
    let root = if path == "~" || path.starts_with("~/") {
        let Some(home) = std::env::home_dir() else {
            return;
        };
        home.join(path.trim_start_matches('~').trim_start_matches('/'))
    } else if Path::new(path).is_absolute() {
        path.into()
    } else {
        agent.join("tmp")
    };
    let (Ok(root), Ok(agent)) = (root.canonicalize(), agent.canonicalize()) else {
        return;
    };
    if !root.starts_with(&agent) {
        let marker = root.join(".rust-voltd-scratch");
        if !fs::symlink_metadata(&marker).is_ok_and(|m| m.is_file() && m.len() <= 16384) {
            return;
        }
        let Ok(owner) = fs::read_to_string(marker) else {
            return;
        };
        let owner = Path::new(owner.trim_end_matches(['\r', '\n']));
        if !owner.is_absolute() || owner.canonicalize().as_deref().ok() != Some(agent.as_path()) {
            return;
        }
    }
    #[cfg(unix)]
    let sessions = root.join(format!("volt-{}", crate::instance::uid()));
    #[cfg(windows)]
    let sessions = root.join("volt");
    let locks = sessions.join(".locks");
    for path in [&sessions, &locks] {
        let Ok(meta) = fs::symlink_metadata(path) else {
            return;
        };
        if !meta.is_dir() {
            return;
        }
        #[cfg(unix)]
        if std::os::unix::fs::MetadataExt::uid(&meta) != crate::instance::uid() {
            return;
        }
    }
    let Ok(entries) = fs::read_dir(sessions) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if name.len() != 16
            || !name
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            continue;
        }
        let path = entry.path();
        let idle = || {
            fs::symlink_metadata(&path)
                .is_ok_and(|m| m.is_dir() && m.modified().is_ok_and(|t| t < cutoff))
        };
        if !idle() {
            continue;
        }
        // Never replace a lease file: workers share the same inode with us.
        let lock = locks.join(format!("{}.lock", digest(name.as_bytes())));
        if fs::symlink_metadata(&lock).is_ok_and(|m| !m.is_file()) {
            continue;
        }
        let Ok(lease) = file().read(true).create(true).open(lock) else {
            continue;
        };
        if lease.try_lock().is_ok() && idle() {
            let _ = fs::remove_dir_all(path);
        }
    }
}
