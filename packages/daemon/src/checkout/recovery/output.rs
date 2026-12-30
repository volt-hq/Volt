//! Use the source classifier for custom patterns. The workerless control
//! plane recognizes a conservative subset. Invalid lists never use defaults.
use super::{HashSet, Instant, Path, PathBuf, Registry, Result, Value, directory, fs};
use std::ffi::OsString;

// Keep in sync with DEFAULT_REGENERABLE_IGNORED in daemon/state.ts.
const DEFAULTS: &[&str] = &[
    "node_modules/",
    "dist/",
    "build/",
    "coverage/",
    ".vitest/",
    ".turbo/",
    ".next/",
    ".nuxt/",
    ".svelte-kit/",
    ".astro/",
    ".parcel-cache/",
    "*.tsbuildinfo",
    "target/",
    "__pycache__/",
    ".pytest_cache/",
    ".mypy_cache/",
    ".ruff_cache/",
    ".build/",
    "DerivedData/",
    "/.volt/npm/",
    "/.volt/git/",
    "**/.husky/_/",
    ".DS_Store",
];

#[derive(Default)]
pub(super) struct Output<'a> {
    patterns: Vec<&'a str>,
    pub(super) source: Option<(&'a [OsString], &'a Path, &'a Value)>,
}

impl<'a> Output<'a> {
    pub(super) fn configured(cleanup: &'a Value, agent: &'a Path, workers: &'a Registry) -> Self {
        if !workers.command.is_empty()
            && (cleanup.get("regenerableIgnored").is_some() || cfg!(target_os = "macos"))
        {
            return Self {
                source: Some((&workers.command, agent, cleanup)),
                ..Self::default()
            };
        }
        Self::from_settings(cleanup)
    }

    pub(super) fn from_settings(cleanup: &'a Value) -> Self {
        let none = Self::default();
        let values = match cleanup.get("regenerableIgnored") {
            None => {
                return Self {
                    patterns: DEFAULTS.to_vec(),
                    ..Self::default()
                };
            }
            Some(Value::Array(list)) if list.len() <= 100 => list,
            _ => return none,
        };
        let mut patterns = Vec::new();
        for value in values {
            let Some(pattern) = value.text() else {
                return none;
            };
            // Multiple wildcards, negation, escapes, character classes and
            // whitespace ambiguities could broaden a collapsed directory.
            if pattern.trim().is_empty()
                || pattern.encode_utf16().count() > 256
                || pattern.starts_with('!')
                || pattern.contains(['[', '?', '\\', '\0'])
                || pattern.contains("//")
                || pattern.contains(" /")
                || pattern.chars().any(|c| c != ' ' && c.is_whitespace())
                || (pattern.matches('*').count() > 1
                    && pattern
                        .strip_prefix("**/")
                        .is_none_or(|rest| rest.contains('*')))
            {
                return none;
            }
            if !pattern.starts_with('#') {
                patterns.push(pattern.trim_end_matches(' '));
            }
        }
        Self {
            patterns,
            ..Self::default()
        }
    }

    // No slash: any component. A path pattern is anchored unless it has
    // the explicit **/ prefix. A single * cannot consume a separator.
    fn matches(&self, path: &str, dir: bool) -> bool {
        self.patterns.iter().any(|&pattern| {
            let pattern = match pattern.strip_suffix('/') {
                Some(p) if dir => p,
                Some(_) => return false,
                None => pattern,
            };
            if let Some(suffix) = pattern.strip_prefix("**/") {
                return path
                    .strip_suffix(suffix)
                    .is_some_and(|p| p.is_empty() || p.ends_with('/'));
            }
            let target = if pattern.contains('/') {
                path
            } else {
                path.rsplit('/').next().unwrap()
            };
            let pattern = pattern.strip_prefix('/').unwrap_or(pattern);
            match pattern.split_once('*') {
                Some((prefix, suffix)) => target
                    .strip_prefix(prefix)
                    .and_then(|rest| rest.strip_suffix(suffix))
                    .is_some_and(|middle| !middle.contains('/')),
                None => target == pattern,
            }
        })
    }

    fn covered(&self, entry: &str, tracked: &HashSet<String>) -> bool {
        let Some(path) = entry.strip_prefix("!! ") else {
            return false;
        };
        let mut dir = path.ends_with('/');
        let mut path = path.strip_suffix('/').unwrap_or(path);
        if path.contains(['\\', '\u{fffd}'])
            || (cfg!(windows) && path.contains(':'))
            || path.split('/').any(|s| {
                matches!(s, "" | "." | "..")
                    || s.eq_ignore_ascii_case(".git")
                    || s.eq_ignore_ascii_case("sessions.sqlite")
            })
        {
            return false;
        }
        loop {
            if dir && tracked.contains(&path.to_lowercase()) {
                return false;
            }
            if self.matches(path, dir) {
                return true;
            }
            let Some((parent, _)) = path.rsplit_once('/') else {
                return false;
            };
            path = parent;
            dir = true;
        }
    }

    pub(super) fn check(
        &self,
        root: &Path,
        status: &str,
        dirs: &HashSet<PathBuf>,
        deadline: Instant,
    ) -> Result<()> {
        let tracked: HashSet<_> = dirs
            .iter()
            .filter_map(|dir| dir.strip_prefix(root).ok()?.to_str())
            .map(|p| p.replace(std::path::MAIN_SEPARATOR, "/").to_lowercase())
            .collect();
        for entry in status.split_terminator('\0') {
            if !self.covered(entry, &tracked) {
                return Err("dirty");
            }
            let relative = &entry[3..];
            let path = root.join(
                relative
                    .trim_end_matches('/')
                    .replace('/', std::path::MAIN_SEPARATOR_STR),
            );
            let parent = path.parent().and_then(Path::to_str).ok_or("dirty")?;
            if directory(parent).as_deref() != Some(parent)
                || fs::symlink_metadata(&path).map_err(|_| "dirty")?.is_dir()
                    != relative.ends_with('/')
            {
                return Err("dirty");
            }
        }
        Self::check_tree(root, deadline)
    }

    // Status may collapse ignored directories. Even an explicit checkout
    // removal must not destroy another repository or a session database.
    pub(super) fn check_tree(root: &Path, deadline: Instant) -> Result<()> {
        let mut pending = vec![root.to_owned()];
        while let Some(dir) = pending.pop() {
            if Instant::now() >= deadline {
                return Err("git_failed");
            }
            let path = dir.to_str().ok_or("dirty")?;
            if directory(path).as_deref() != Some(path) {
                return Err("dirty");
            }
            for entry in fs::read_dir(&dir).map_err(|_| "dirty")? {
                let entry = entry.map_err(|_| "dirty")?;
                let name = entry.file_name();
                let name = name.to_str().ok_or("dirty")?;
                let kind = entry.file_type().map_err(|_| "dirty")?;
                if dir == root && name == ".git" && kind.is_file() {
                    continue;
                }
                if name.eq_ignore_ascii_case(".git") || name.eq_ignore_ascii_case("sessions.sqlite")
                {
                    return Err("dirty");
                }
                if kind.is_dir() {
                    pending.push(entry.path());
                }
            }
        }
        Ok(())
    }
}
