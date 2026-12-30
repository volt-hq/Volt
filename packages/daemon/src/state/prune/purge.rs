//! Recovery purge. Markers are written only after a clean removal
//! was durably published. Unmarked copies may contain the only copy of edits.
use super::{Value, checkout, contains, directory};
use crate::wire;
use std::{
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    time::SystemTime,
};

const MARKER: &str = ".volt-safe-to-purge.json";

fn physical_dir(path: &Path) -> bool {
    path.to_str().is_some_and(|s| {
        fs::symlink_metadata(path).is_ok_and(|m| m.is_dir()) && directory(s).as_deref() == Some(s)
    })
}

fn marked_at(path: &Path, workspace: Option<&str>) -> Option<SystemTime> {
    if !physical_dir(path) {
        return None;
    }
    let marker = path.join(MARKER);
    let meta = fs::symlink_metadata(&marker).ok()?;
    if !meta.is_file() || meta.len() > 4096 {
        return None;
    }
    let mut data = String::new();
    fs::File::open(&marker)
        .ok()?
        .take(4097)
        .read_to_string(&mut data)
        .ok()?;
    let value = wire::parse(&data)?;
    if data.len() as u64 != meta.len()
        || !value.only(&["workspaceName"])
        || value.string("workspaceName")?.is_empty()
        || workspace.is_some_and(|ws| value.string("workspaceName") != Some(ws))
    {
        return None;
    }
    meta.modified().ok()
}

// A recovery copy no longer has a live Git index. Do not run Git there or
// follow links. Preserve newer output, session stores and independent repos
// even if an old marker survives. Only the outer linked .git file is normal.
fn unchanged(root: &Path, marked: SystemTime) -> io::Result<bool> {
    let mut dirs = vec![root.to_owned()];
    while let Some(dir) = dirs.pop() {
        if !physical_dir(&dir) {
            return Ok(false);
        }
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let meta = fs::symlink_metadata(entry.path())?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                return Ok(false);
            };
            if meta.modified()? > marked
                || name.eq_ignore_ascii_case("sessions.sqlite")
                || (name.eq_ignore_ascii_case(".git")
                    && !(dir == root && name == ".git" && meta.is_file()))
            {
                return Ok(false);
            }
            if meta.is_dir() {
                dirs.push(entry.path());
            } else if !meta.is_file() && !meta.is_symlink() {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

pub(super) fn marked(
    agent: &Path,
    workspace: Option<&str>,
    protected: &[PathBuf],
    required: Option<usize>,
) -> Result<Vec<Value>, &'static str> {
    let root = agent.join("worktrees").join("recovery");
    if !physical_dir(&root) || protected.iter().any(|p| contains(p, &root)) {
        return if required.is_some() {
            Err("storage_error")
        } else {
            Ok(vec![])
        };
    }
    let mut candidates = Vec::new();
    for entry in fs::read_dir(&root).map_err(|_| "storage_error")? {
        let entry = entry.map_err(|_| "storage_error")?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let path = entry.path();
        if protected.iter().any(|p| contains(&path, p)) {
            continue;
        }
        if let Some(time) = marked_at(&path, workspace) {
            candidates.push((time, name));
        }
    }
    // Match the manager's oldest-marker-first order, by basename on ties.
    candidates.sort_unstable();
    let mut selected = Vec::new();
    for (time, name) in candidates {
        let path = root.join(&name);
        let Some(source) = path.to_str() else {
            continue;
        };
        let Ok(_lease) = checkout::lease(agent, source, false) else {
            continue;
        };
        if marked_at(&path, workspace) != Some(time)
            || !unchanged(&path, time).unwrap_or(false)
            || marked_at(&path, workspace) != Some(time)
        {
            continue;
        }
        selected.push((name, time, _lease));
        if required == Some(selected.len()) {
            break;
        }
    }
    // If there is no way to admit the incoming copy, preserve every candidate.
    if required.is_some_and(|count| selected.len() < count) {
        return Err("storage_error");
    }
    let mut purged = Vec::new();
    for (name, time, _lease) in selected {
        let path = root.join(&name);
        if marked_at(&path, workspace) != Some(time) || !unchanged(&path, time).unwrap_or(false) {
            return Err("storage_error");
        }
        fs::remove_dir_all(path).map_err(|_| "storage_error")?;
        purged.push(Value::from(name));
    }
    Ok(purged)
}
