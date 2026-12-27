//! Read only the workstation policy. A selected profile or registered
//! workspace cannot override the daemon's global restrictions.
use crate::{
    journal,
    wire::{self, Value, object},
};
use std::{fs, io, path::Path};

// Discovery settings use the active profile, unlike the global deny list
// and relay deployment. A null profile override clears the inherited key.
pub fn discovery<'a>(settings: &'a Value, key: &str) -> Option<&'a Value> {
    let base = settings.get("remote").and_then(|remote| remote.get(key));
    let overlay = settings
        .string("defaultProfile")
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .and_then(|name| settings.get("profiles")?.get(name)?.get("remote"));
    match overlay {
        Some(Value::Object(map)) => match map.get(key) {
            Some(Value::Null) => None,
            value => value.or(base),
        },
        None => base,
        _ => None,
    }
}

pub fn load(dir: &Path, ttl: i64) -> Result<Value, &'static str> {
    const INVALID: &str = "failed to load global settings";
    let settings = match fs::read_to_string(dir.parent().unwrap().join("settings.json")) {
        Ok(data) => wire::parse(&data)
            .filter(|v| v.fields().is_some())
            .ok_or(INVALID)?,
        Err(e) if e.kind() == io::ErrorKind::NotFound => object! {},
        Err(_) => return Err(INVALID),
    };
    for (key, reason) in [
        (
            "lanDiscovery",
            "invalid remote.lanDiscovery setting: expected a boolean",
        ),
        (
            "pullRequestDiscovery",
            "invalid remote.pullRequestDiscovery setting: expected a boolean",
        ),
    ] {
        if discovery(&settings, key).is_some_and(|v| !matches!(v, Value::Bool(_))) {
            return Err(reason);
        }
    }
    let remote = settings.get("remote");
    if remote
        .and_then(|r| r.get("relay"))
        .is_some_and(|v| !matches!(v.text(), Some("production" | "testflight")))
    {
        return Err("invalid remote.relay setting: expected \"production\" or \"testflight\"");
    }
    let mut denied = Vec::new();
    if let Some(value) = remote.and_then(|r| r.get("denyTools")) {
        const MESSAGE: &str = "invalid remote.denyTools setting: expected an array of tool names";
        let Value::Array(names) = value else {
            return Err(MESSAGE);
        };
        for name in names {
            let name = name.text().ok_or(MESSAGE)?.trim();
            if !name.is_empty() && !denied.iter().any(|v: &Value| v.text() == Some(name)) {
                denied.push(name.into());
            }
        }
    }
    let mut blocked = Vec::new();
    if remote.and_then(|r| r.get("allowTools")).is_some() {
        blocked.push(Value::from("remote.allowTools"));
    }
    if let Some(profiles) = settings.get("profiles").and_then(Value::fields) {
        for (name, profile) in profiles {
            if profile
                .get("remote")
                .and_then(|r| r.get("allowTools"))
                .is_some()
            {
                blocked.push(format!("profiles.{name}.remote.allowTools").into());
            }
            if profile
                .get("prompts")
                .is_some_and(|v| !matches!(v, Value::Array(_)))
            {
                journal::log(
                    dir,
                    "warn",
                    &format!("daemon global settings: \"profiles.{name}.prompts\" must be a list"),
                );
            }
        }
    }
    for key in &blocked {
        journal::log(
            dir,
            "warn",
            &format!(
                "daemon `{}` is no longer supported; configure `remote.denyTools` and run `volt daemon restart`",
                key.text().unwrap()
            ),
        );
    }
    Ok(object! {"denyTools":denied,"toolsBlockedBy":blocked,"detachedRuntimeTtlMs":ttl})
}
