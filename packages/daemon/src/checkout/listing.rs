//! Display-only probes. Missing evidence never retires a session or changes V1.
use super::{HashSet, Path, Value, object, run_git, top_level};
use crate::{store, wire};
use std::{ffi::OsString, time::Duration};

// Cleanup independently inspects ignored files and index flags. For a review
// checkout disable configured filters as in pr-review-git-policy.ts: the PR
// controls .gitattributes and must not cause a clean/process driver to run.
pub(crate) fn dirty(path: &str, review: bool) -> Result<bool, &'static str> {
    if top_level(path)?.as_str() != path {
        return Err("git_failed");
    }
    let mut args = vec![
        "--no-optional-locks",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
    ];
    let mut overrides = Vec::new();
    if review {
        let keys = run_git(path, &["config", "--null", "--list", "--name-only"])?;
        for key in keys.split_terminator('\0') {
            if !key.starts_with("filter.") {
                continue;
            }
            let Some((_, kind @ ("clean" | "smudge" | "process" | "required"))) =
                key.rsplit_once('.')
            else {
                continue;
            };
            if key
                .chars()
                .any(|c| c.is_whitespace() || c.is_ascii_control() || c == '=')
            {
                return Err("git_failed");
            }
            let value = if kind == "required" { "false" } else { "" };
            overrides.push(format!("{key}={value}"));
        }
        for setting in &overrides {
            args.extend(["-c", setting.as_str()]);
        }
    }
    args.extend(["status", "--porcelain=v1", "-z"]);
    Ok(!run_git(path, &args)?.is_empty())
}

// A single bounded, read-only index probe for the entire listing, not a
// process per binding. The probe can only subtract ids from the public DTO.
pub(crate) fn filter_bindings(
    command: &[OsString],
    agent: &Path,
    bound: &[(usize, &Value)],
    statuses: &mut [Value],
) {
    let Some(mut cmd) = store::source_runtime(
        command,
        agent,
        concat!(include_str!("../index.mjs"), include_str!("listing.mjs")),
    ) else {
        return;
    };
    let input = bound
        .iter()
        .map(|(_, tree)| {
            let mut query = object! {};
            for key in [
                "path",
                "createdAt",
                "sessionIds",
                "defaultSessionIds",
                "customSessionRefs",
            ] {
                if let Some(value) = tree.get(key) {
                    query.set(key, value.clone());
                }
            }
            query
        })
        .collect();
    let Some(Value::Array(rows)) = store::run_bounded(
        &mut cmd,
        Duration::from_secs(2),
        Some(Value::Array(input)),
        wire::MAX_LINE as u64,
    ) else {
        return;
    };
    if rows.len() != bound.len() {
        return;
    }
    for ((index, _), row) in bound.iter().zip(rows) {
        if let Value::Array(stale) = row
            && !stale.is_empty()
            && let Value::Object(status) = &mut statuses[*index]
            && let Some(Value::Array(ids)) = status.get_mut("sessionIds")
        {
            let stale: HashSet<_> = stale.iter().filter_map(Value::text).collect();
            ids.retain(|id| id.text().is_none_or(|id| !stale.contains(id)));
        }
    }
}
