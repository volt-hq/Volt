//! Validate protocol-11 TUI spawn options before registration or launch.
//! The normalized options and base environment, not the terminal IDs or
//! session-level options, determine whether two conversations may share.
use crate::wire::{self, Value, object};
use std::{collections::BTreeMap, fs, io, path::Path};

pub type Environment = BTreeMap<String, String>;
pub const CONFIG_KEYS: &[&str] = &[
    "trust",
    "profile",
    "extensions",
    "noExtensions",
    "skills",
    "noSkills",
    "promptTemplates",
    "noPromptTemplates",
    "themes",
    "noThemes",
    "noContextFiles",
    "systemPrompt",
    "appendSystemPrompt",
    "tools",
    "noTools",
    "noBuiltinTools",
    "excludeTools",
    "allowUnlistedExtensionTools",
    "lsp",
    "apiKey",
    "flags",
];

fn line(s: &str, max: usize) -> bool {
    !s.is_empty() && s.chars().count() <= max && !s.contains(['\0', '\n', '\r'])
}

fn list(v: &Value, max: usize, valid: impl Fn(&str) -> bool) -> bool {
    matches!(v,Value::Array(a) if a.len()<=max && a.iter().all(|item|item.text().is_some_and(&valid)))
}

pub fn absolute(s: &str) -> bool {
    line(s, 4096) && Path::new(s).is_absolute()
}

pub fn trust(v: &Value) -> bool {
    v.only(&["path", "trusted"])
        && v.string("path").is_some_and(absolute)
        && matches!(v.get("trusted"), Some(Value::Bool(_)))
}

fn config(input: &Value) -> Option<Value> {
    if !input.only(CONFIG_KEYS) {
        return None;
    }
    let mut result = object! {};
    for (key, value) in input.fields()? {
        let valid = match key.as_str() {
            "extensions" | "skills" | "themes" | "promptTemplates" => list(value, 256, |s| {
                line(s, 4096)
                    && (Path::new(s).is_absolute()
                        || ["npm:", "git:", "github:", "http:", "https:", "ssh:"]
                            .iter()
                            .any(|prefix| s.trim_start().starts_with(prefix)))
            }),
            "tools" | "excludeTools" => list(value, 256, |s| line(s, 256)),
            "systemPrompt" => value.text().is_some(),
            "appendSystemPrompt" => list(value, 64, |_| true),
            "profile" => value.text().is_some_and(|s| line(s, 256)),
            "apiKey" => value.text().is_some_and(|s| line(s, 4096)),
            "flags" => {
                let flags = value.fields()?;
                if flags.is_empty() {
                    continue;
                }
                flags.iter().all(|(name, v)| {
                    line(name, 128)
                        && !name.contains('=')
                        && matches!(v, Value::Bool(_) | Value::String(_))
                })
            }
            _ => matches!(value, Value::Bool(_)),
        };
        if !valid {
            return None;
        }
        if key == "trust" || value != &Value::Bool(false) {
            result.set(key, value.clone());
        }
    }
    Some(result)
}

// Metadata is a hint, not admission. The worker still validates the package
// before loading it, and can request one process-scoped retry.
fn metadata(path: &Path) -> io::Result<Value> {
    match fs::metadata(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(object! {}),
        Ok(meta) if meta.is_file() && meta.len() <= wire::MAX_LINE as u64 => {
            wire::parse(&fs::read_to_string(path)?)
                .filter(|v| v.fields().is_some())
                .ok_or(io::ErrorKind::InvalidData.into())
        }
        _ => Err(io::ErrorKind::InvalidData.into()),
    }
}

fn thread_package(dir: &Path) -> io::Result<bool> {
    let pkg = metadata(&dir.join("package.json"))?;
    let Some(entry) = pkg.get("volt").and_then(|v| v.string("entry")) else {
        return Ok(false);
    };
    let host = pkg.get("voltExtensionHost");
    let thread = host.and_then(Value::text) == Some("worker-thread");
    Ok((entry.ends_with(".ts") && (thread || host.is_none()))
        || (thread
            && [".js", ".mjs", ".cjs"]
                .iter()
                .any(|suffix| entry.ends_with(suffix))))
}

fn can_isolate(agent: &Path) -> io::Result<bool> {
    let settings = metadata(&agent.join("settings.json"))?;
    let profiles = settings.get("profiles").and_then(Value::fields);
    for profile in std::iter::once(&settings).chain(profiles.into_iter().flat_map(|p| p.values())) {
        if profile.fields().is_none()
            || ["packages", "extensionPaths"].iter().any(|k| {
                profile
                    .get(k)
                    .is_some_and(|v| !matches!(v,Value::Array(a) if a.is_empty()))
            })
        {
            return Ok(false);
        }
    }
    let dir = agent.join("extensions");
    let entries = match fs::read_dir(&dir) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(true),
        other => other?,
    };
    if thread_package(&dir)? {
        return Ok(true);
    }
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with('.') || name == "node_modules" {
            continue;
        }
        let kind = entry.file_type()?;
        if kind.is_dir() {
            if !thread_package(&entry.path())? && !entry.path().join("index.ts").is_file() {
                return Ok(false);
            }
        } else if !kind.is_file() || !name.ends_with(".ts") {
            return Ok(false);
        }
    }
    Ok(true)
}

fn environment(
    value: &Value,
    mut scope: bool,
    isolate: bool,
) -> Option<(Environment, Option<Value>)> {
    const IDS: [&str; 3] = ["WT_SESSION", "TERM_SESSION_ID", "ITERM_SESSION_ID"];
    let mut env = Environment::new();
    for (name, value) in value.fields()? {
        let v = value.text()?;
        if name.is_empty()
            || name.contains('=')
            || name.bytes().any(|b| b.is_ascii_control())
            || v.contains('\0')
        {
            return None;
        }
        let upper = name.to_ascii_uppercase();
        match upper.as_str() {
            "VOLT_IROH_RELAY_AUTH_TOKEN"
            | "VOLT_PUSH_RELAY_AUTH_TOKEN"
            | "OSC7577_TOKEN"
            | "VOLT_CODING_AGENT_DIR" => continue,
            "NODE_OPTIONS" => scope = false,
            id if name != id && IDS.contains(&id) => scope = false,
            _ => (),
        }
        env.insert(name.to_owned(), v.to_owned());
    }
    let mut terminal = None;
    if scope
        && isolate
        && IDS
            .iter()
            .any(|name| env.get(*name).is_some_and(|s| !line(s, 256)))
    {
        scope = false;
    }
    if scope {
        if isolate {
            terminal = Some(object! {});
        }
        for name in IDS {
            if env.get(name).is_some_and(|s| line(s, 256)) {
                terminal
                    .get_or_insert_with(|| object! {})
                    .set(name, env.remove(name)?);
            }
        }
    }
    Some((env, terminal))
}

pub struct Spawn<'a> {
    pub config: Value,
    pub env: Environment,
    pub terminal: Option<Value>,
    pub options: &'a Value,
    pub cwd: &'a str,
    pub persist: bool,
    pub key: &'a str,
    pub scope: Option<&'a Value>,
}

impl<'a> Spawn<'a> {
    pub fn parse(request: &'a Value, agent: &Path) -> Option<Self> {
        let key = request.string("clientKey").filter(|k| line(k, 128))?;
        if request.get("workspaceRegistration").is_some()
            && !matches!(
                request.string("workspaceRegistration"),
                Some("local" | "shared")
            )
        {
            return None;
        }
        if request.get("projectTrust").is_some_and(|v| !trust(v)) {
            return None;
        }
        let spawn = request.get("spawn")?;
        if !spawn.only(&[
            "env",
            "cwd",
            "persist",
            "config",
            "session",
            "modelScopePatterns",
        ]) {
            return None;
        }
        let cwd = spawn.string("cwd").filter(|s| absolute(s))?;
        let Value::Bool(persist) = *spawn.get("persist")? else {
            return None;
        };
        let config = config(spawn.get("config")?)?;
        let shared = request.string("type") == Some("conversation_open")
            && (persist || request.get("target").and_then(|t| t.string("kind")) == Some("session"))
            && !matches!(config.get("extensions"),Some(Value::Array(paths)) if !paths.is_empty());
        let builtin = config.get("noExtensions") == Some(&Value::Bool(true));
        let isolate = shared && !builtin && can_isolate(agent).unwrap_or(false);
        let (env, terminal) =
            environment(spawn.get("env")?, shared && (builtin || isolate), isolate)?;
        let options = spawn.get("session")?;
        for (k, v) in options.fields()? {
            if !match k.as_str() {
                "model" => v.text().is_some_and(|s| line(s, 1024)),
                "provider" => v.text().is_some_and(|s| line(s, 256)),
                "plan" => matches!(v, Value::Bool(_)),
                "thinking" => matches!(
                    v.text(),
                    Some("off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max")
                ),
                _ => false,
            } {
                return None;
            }
        }
        let scope = spawn.get("modelScopePatterns");
        if scope.is_some_and(|v| !list(v, 256, |s| line(s, 1024))) {
            return None;
        }
        Some(Self {
            key,
            config,
            env,
            terminal,
            options,
            cwd,
            persist,
            scope,
        })
    }
}
