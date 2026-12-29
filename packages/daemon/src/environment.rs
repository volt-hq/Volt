use crate::wire::{Value, object};
use std::{collections::BTreeMap, process::Command};

type Vars = BTreeMap<String, String>;
static RESOLVED: std::sync::OnceLock<Vars> = std::sync::OnceLock::new();

// Only daemon-owned subprocesses use the login environment. A TUI worker
// always runs with its own supplied, validated environment.
pub fn command(exe: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut cmd = Command::new(exe);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // A detached daemon has no console for background commands to inherit.
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    if let Some(vars) = RESOLVED.get() {
        cmd.env_clear().envs(vars);
    }
    cmd.env_remove("OSC7577_TOKEN")
        .env_remove("VOLT_SCRATCH_DIR");
    cmd
}
// A phone never supplies environment overrides. Keep daemon-only credentials
// and terminal identity out of the agent process and all its child commands.
pub fn phone_worker() -> Vars {
    let mut vars = RESOLVED.get().cloned().unwrap_or_else(|| {
        std::env::vars_os()
            .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
            .collect()
    });
    vars.retain(|name, _| {
        !matches!(
            name.to_ascii_uppercase().as_str(),
            "VOLT_IROH_RELAY_AUTH_TOKEN"
                | "VOLT_PUSH_RELAY_AUTH_TOKEN"
                | "OSC7577_TOKEN"
                | "VOLT_SCRATCH_DIR"
                | "VOLT_CODING_AGENT_DIR"
                | "VOLT_CODING_AGENT_SESSION_DIR"
                | "WT_SESSION"
                | "TERM_SESSION_ID"
                | "ITERM_SESSION_ID"
        )
    });
    vars
}

pub fn resolve(service: bool) -> Value {
    if std::env::var("VOLT_DAEMON_INHERIT_ENV")
        .is_ok_and(|s| matches!(s.to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
    {
        return object! {"source":"inherited","reason":"VOLT_DAEMON_INHERIT_ENV is set"};
    }
    #[cfg(windows)]
    {
        let _ = service;
        object! {"source":"inherited","reason":"login shell resolution is not supported on Windows"}
    }
    #[cfg(unix)]
    {
        login(service).unwrap_or_else(
            || object! {"source":"inherited","reason":"login shell environment unavailable"},
        )
    }
}

#[cfg(unix)]
fn compose(payload: &[u8], marker: &str, inherited: &Vars) -> Option<Vars> {
    let marker = format!("{marker}\0");
    let (_, body) = std::str::from_utf8(payload).ok()?.split_once(&marker)?;
    // The marker is itself an environment value. Only a standalone record ends the payload.
    let (entries, _) = body.split_once(&format!("\0{marker}"))?;
    let mut result = Vars::new();
    for entry in entries.split_terminator('\0') {
        let (key, value) = entry.split_once('=')?;
        if key.is_empty() {
            return None;
        }
        result.insert(key.to_owned(), value.to_owned());
    }
    result.extend(
        inherited
            .iter()
            .filter(|(k, _)| k.starts_with("VOLT_"))
            .map(|(k, v)| (k.clone(), v.clone())),
    );
    for key in [
        "VOLT_RESOLVING_ENVIRONMENT",
        "VOLT_ENV_MARKER",
        "VOLT_ENV_NODE",
        "VOLT_ENV_SCRIPT",
        "SHLVL",
        "OLDPWD",
        "PWD",
        "_",
        "OSC7577_TOKEN",
        "VOLT_SCRATCH_DIR",
    ] {
        result.remove(key);
    }
    Some(result)
}

#[cfg(unix)]
fn capture(cmd: &mut Command, seconds: u64) -> Option<Vec<u8>> {
    use std::{
        io::Read,
        os::unix::process::CommandExt,
        process::Stdio,
        thread,
        time::{Duration, Instant},
    };
    unsafe extern "C" {
        fn setsid() -> i32;
    }
    // SAFETY: setsid is async-signal-safe; no allocations on the successful
    // path. An interactive login shell must not acquire voltd's terminal.
    unsafe {
        cmd.pre_exec(|| {
            if setsid() < 0 {
                Err(std::io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    }
    let mut child = cmd
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
        .ok()?;
    let tree = crate::lifecycle::Tree::attach(&child)
        .inspect_err(|_| {
            let _ = child.kill();
            let _ = child.wait();
        })
        .ok()?;
    let stdout = child.stdout.take()?;
    let (send, recv) = std::sync::mpsc::channel();
    thread::spawn(move || {
        let mut data = Vec::new();
        if stdout.take(8388609).read_to_end(&mut data).is_ok() && data.len() <= 8388608 {
            let _ = send.send(data);
        }
    });
    let deadline = Instant::now() + Duration::from_secs(seconds);
    loop {
        match child.try_wait() {
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(10)),
            Ok(Some(_)) => {
                drop(tree);
                return recv.recv_timeout(Duration::from_millis(100)).ok();
            }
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

#[cfg(unix)]
fn systemd() -> Option<Vars> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    let data = capture(
        command("/usr/bin/busctl").args([
            "--user",
            "--json=short",
            "get-property",
            "org.freedesktop.systemd1",
            "/org/freedesktop/systemd1",
            "org.freedesktop.systemd1.Manager",
            "Environment",
        ]),
        2,
    )?;
    let response = crate::wire::parse(std::str::from_utf8(&data).ok()?)?;
    if response.string("type") != Some("as") {
        return None;
    }
    let Value::Array(entries) = response.get("data")? else {
        return None;
    };
    let mut base = Vars::new();
    for entry in entries {
        let (key, value) = entry.text()?.split_once('=')?;
        if key.is_empty() || key.contains('\0') || value.contains('\0') {
            return None;
        }
        base.insert(key.to_owned(), value.to_owned());
    }
    Some(base)
}
#[cfg(unix)]
fn login(service: bool) -> Option<Value> {
    let inherited: Vars = std::env::vars_os()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .collect();
    let home = inherited.get("HOME")?;
    let passwd = std::fs::read_to_string("/etc/passwd").unwrap_or_default();
    let uid = crate::instance::uid().to_string();
    let shell = passwd
        .lines()
        .find(|line| line.split(':').nth(2) == Some(uid.as_str()))
        .and_then(|line| line.split(':').nth(6))
        .filter(|s| !s.is_empty())
        .or_else(|| inherited.get("SHELL").map(String::as_str))?;
    let path = std::path::Path::new(shell);
    if !path.is_absolute()
        || !matches!(
            path.file_name()?.to_str()?,
            "sh" | "dash" | "bash" | "zsh" | "fish" | "ksh"
        )
    {
        return None;
    }
    let started = std::time::Instant::now();
    let (base, mut vars) = if service {
        ("service", inherited.clone())
    } else if let Some(vars) = systemd() {
        ("systemd", vars)
    } else {
        let mut vars = Vars::new();
        for (k, v) in &inherited {
            if matches!(
                k.as_str(),
                "USER"
                    | "LOGNAME"
                    | "TMPDIR"
                    | "LANG"
                    | "SSH_AUTH_SOCK"
                    | "__CF_USER_TEXT_ENCODING"
                    | "DBUS_SESSION_BUS_ADDRESS"
                    | "DISPLAY"
                    | "WAYLAND_DISPLAY"
                    | "XAUTHORITY"
            ) || k.starts_with("LC_")
                || k.starts_with("XDG_")
            {
                vars.insert(k.clone(), v.clone());
            }
        }
        ("minimal", vars)
    };
    vars.remove("OSC7577_TOKEN");
    vars.remove("VOLT_SCRATCH_DIR");
    vars.entry("PATH".into()).or_insert_with(|| {
        if cfg!(target_os = "macos") {
            "/usr/bin:/bin:/usr/sbin:/sbin"
        } else {
            "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
        }
        .to_owned()
    });
    let marker = crate::proof::uuid().ok()?;
    let mut cmd = Command::new(shell);
    cmd.current_dir(home).env_clear().envs(vars).env("HOME",home).env("SHELL",shell).env("VOLT_RESOLVING_ENVIRONMENT","1").env("VOLT_ENV_MARKER",&marker)
        .args(["-i","-l","-c",r#"printf '%s\0' "$VOLT_ENV_MARKER"; /usr/bin/env -0; printf '%s\0' "$VOLT_ENV_MARKER""#]);
    let resolved = compose(&capture(&mut cmd, 10)?, &marker, &inherited)?;
    RESOLVED.set(resolved).ok()?;
    Some(
        object! {"source":"login-shell","base":base,"shell":shell,"durationMs":started.elapsed().as_millis() as i64},
    )
}

#[cfg(windows)]
#[test]
fn background_command_has_no_console_window() {
    use std::{env, os::windows::process::CommandExt};

    const PROBE: &str = "VOLTD_CONSOLE_PROBE";
    let role = env::var(PROBE).unwrap_or_default();
    if role == "child" {
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetConsoleWindow() -> *mut std::ffi::c_void;
        }
        // SAFETY: query only the current process's console.
        assert!(unsafe { GetConsoleWindow() }.is_null());
        return;
    }
    let exe = env::current_exe().unwrap();
    let (mut cmd, next) = if role == "daemon" {
        (command(exe), "child")
    } else {
        // Match the detached daemon: a test runner's hidden console can mask the bug.
        let mut daemon = Command::new(exe);
        daemon.creation_flags(8); // DETACHED_PROCESS
        (daemon, "daemon")
    };
    let output = cmd
        .args(["--exact", std::thread::current().name().unwrap()])
        .env(PROBE, next)
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    // daemon-login-environment.test.ts: ignore profile chatter, keep the
    // caller's Volt configuration but never adopt shell helpers or tokens.
    #[test]
    fn shell_environment_replaces_terminal_exports_without_leaking_helpers() {
        let vars = Vars::from([
            ("VOLT_CODING_AGENT_DIR".into(), "profile".into()),
            ("TERMINAL_EXPORT".into(), "only".into()),
        ]);
        let payload=b"greeting\nmark\0PATH=/bin\0VOLT_CODING_AGENT_DIR=wrong\0OSC7577_TOKEN=private\0VOLT_ENV_MARKER=mark\0SHLVL=1\0LINE=a=b\nnext\0mark\0logout";
        let resolved = compose(payload, "mark", &vars).unwrap();
        assert_eq!(
            resolved,
            Vars::from([
                ("PATH".into(), "/bin".into()),
                ("LINE".into(), "a=b\nnext".into()),
                ("VOLT_CODING_AGENT_DIR".into(), "profile".into())
            ])
        );
        assert!(compose(b"mark\0PARTIAL=yes", "mark", &vars).is_none());
    }
}
