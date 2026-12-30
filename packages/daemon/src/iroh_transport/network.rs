//! Resolve one relay deployment per process. Never copy managed credentials
//! into tickets, or send them to an environment-selected origin set.
use crate::{
    instance::now,
    journal,
    state::State,
    store,
    wire::{self, Value, object},
};
use iroh::{RelayMap, RelayMode, RelayUrl};
use std::{collections::HashSet, env, ffi::OsString, fs, path::Path};

#[derive(Clone, Default)]
pub struct Network {
    pub mode: &'static str,
    pub loopback: bool,
    pub urls: Vec<String>,
    pub service: Option<String>,
    pub token: Option<String>,
    pub in_use: String,
    pub pinned: bool,
}

pub fn setting(dir: &Path) -> Option<String> {
    let data = fs::read_to_string(dir.parent()?.join("settings.json")).ok()?;
    wire::parse(&data)?
        .get("remote")?
        .string("relay")
        .filter(|s| matches!(*s, "production" | "testflight"))
        .map(str::to_owned)
}

// Match JS String.trim, including a BOM but excluding NEXT LINE. A valid
// disabled override must not become an invalid override and enable relays.
fn trim(value: &str) -> &str {
    value.trim_matches(|c: char| c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace()))
}

// Isolation also applies to the default selected after an invalid override.
// The journal never records the contents of environment variables.
pub(super) fn relay_mode(dir: &Path, configured: &str, isolated: bool) -> Option<&'static str> {
    let mode = match trim(configured) {
        "disabled" => return Some("disabled"),
        "development" => "development",
        "production" | "" => "production",
        _ => {
            journal::log(
                dir,
                "warn",
                "ignoring invalid VOLT_IROH_RELAY_MODE (expected disabled, development, or production)",
            );
            "production"
        }
    };
    (!isolated).then_some(mode)
}

impl Network {
    pub fn direct(loopback: bool) -> Self {
        Self {
            mode: "disabled",
            in_use: "disabled".into(),
            loopback,
            ..Default::default()
        }
    }

    pub fn resolve(
        state: &mut State,
        dir: &Path,
        command: &[OsString],
    ) -> Result<Option<(Self, i64)>, &'static str> {
        let offline = env::var("VOLT_OFFLINE").as_deref() == Ok("1");
        let configured = env::var("VOLT_IROH_RELAY_MODE").unwrap_or_default();
        let source =
            matches!(command,[_,file] if Path::new(file).ends_with("run-coding-agent-source.mjs"));
        let isolated = offline || !source;
        match relay_mode(dir, &configured, isolated) {
            None => return Ok(None),
            Some("disabled") => return Ok(Some((Self::direct(isolated), 0))),
            Some("development") => {
                return Ok(Some((
                    Self {
                        mode: "development",
                        in_use: "development".into(),
                        ..Default::default()
                    },
                    0,
                )));
            }
            Some(_) => (),
        }
        let invalid = "Invalid Iroh relay configuration";
        let explicit = env::var("VOLT_IROH_RELAY_AUTH_TOKEN")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        let urls: Vec<Value> = env::var("VOLT_IROH_RELAY_URLS")
            .unwrap_or_default()
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(Value::from)
            .collect();
        let pinned = !urls.is_empty();
        let mut input =
            object! {"operation":"config","testflight":setting(dir).as_deref()==Some("testflight")};
        if pinned {
            input.set("urls", urls);
        }
        for (name, field) in [
            ("credential", "relayCredential"),
            ("claim", "relayCredentialClaim"),
            ("revocation", "relayCredentialRevocation"),
        ] {
            if let Some(record) = state.settings.get(field) {
                if explicit.is_some() {
                    return Err(invalid);
                }
                input.set(name, record.clone());
            }
        }
        if let Some(Value::Array(eps)) = state.settings.get("relayCredentialAppEndpoints") {
            for key in ["claimId", "endpointId"] {
                let mut seen = HashSet::new();
                if eps.iter().any(|e| !seen.insert(e.string(key))) {
                    return Err(invalid);
                }
            }
        }
        let config = store::broker(command, dir.parent().unwrap(), input).ok_or(invalid)?;
        let Some(Value::Array(values)) = config.get("urls") else {
            return Err(invalid);
        };
        let urls = values
            .iter()
            .map(|v| v.text().map(str::to_owned))
            .collect::<Option<Vec<_>>>()
            .ok_or(invalid)?;
        if urls.is_empty() || urls.iter().any(|s| s.parse::<RelayUrl>().is_err()) {
            return Err(invalid);
        }
        let token = if state.settings.get("relayCredential").is_some()
            || state.settings.get("relayCredentialRevocation").is_some()
            || state.settings.get("relayCredentialClaim").is_some()
        {
            None
        } else if let Some(token) = explicit {
            state.setting("relayAuthToken", token.as_str())?;
            Some(token)
        } else {
            state.settings.string("relayAuthToken").map(str::to_owned)
        };
        let refresh = match config.get("refreshAt") {
            Some(Value::Number(t)) => *t,
            _ => 0,
        };
        Ok(Some((
            Self {
                mode: "production",
                loopback: false,
                urls,
                service: config.string("service").map(str::to_owned),
                token,
                in_use: config.string("inUse").ok_or(invalid)?.into(),
                pinned,
            },
            refresh,
        )))
    }

    // Both the engine response and worker preamble advertise the same fleet,
    // never the authentication token used to reach it.
    pub(super) fn set_relay_metadata(&self, target: &mut Value) {
        target.set("relayMode", self.mode);
        if self.mode == "production" {
            target.set(
                "relayUrls",
                self.urls
                    .iter()
                    .cloned()
                    .map(Value::from)
                    .collect::<Vec<_>>(),
            );
        }
    }

    pub fn managed(&self) -> bool {
        self.mode == "production" && self.service.is_some() && self.token.is_none()
    }

    pub fn access(&self, state: &State) -> Option<String> {
        let c = state.settings.get("relayCredential")?;
        if !self.managed()
            || state.settings.get("relayCredentialRevocation").is_some()
            || !matches!(c.get("accessTokenExpiresAt"), Some(Value::Number(t)) if *t>now())
        {
            return None;
        }
        Some(c.string("accessToken")?.into())
    }

    pub fn relays(&self, access: Option<&str>) -> RelayMode {
        match self.mode {
            "development" => RelayMode::Default,
            "production" => {
                let mut map = RelayMap::try_from_iter(self.urls.iter().map(String::as_str))
                    .expect("validated URLs");
                if let Some(token) = self.token.as_deref().or(access) {
                    map = map.with_auth_token(token);
                } else if self.managed() {
                    map = RelayMap::empty();
                }
                RelayMode::Custom(map)
            }
            _ => RelayMode::Disabled,
        }
    }
}

// Match daemon/host-display-name.ts. Only the network hostname loses its
// mDNS suffix; a macOS Computer Name is already a display label.
pub(super) fn display_name(computer: Option<&str>, hostname: Option<&str>) -> Option<String> {
    if let Some(name) = computer.map(trim).filter(|s| !s.is_empty()) {
        return Some(name.to_owned());
    }
    let mut name = trim(hostname?);
    if let Some((prefix, suffix)) = name.rsplit_once('.')
        && suffix.eq_ignore_ascii_case("local")
    {
        name = prefix;
    }
    (!name.is_empty()).then(|| name.to_owned())
}

pub(super) fn host_display_name() -> Option<String> {
    #[cfg(target_os = "macos")]
    let computer = mac_computer_name();
    #[cfg(not(target_os = "macos"))]
    let computer: Option<String> = None;
    display_name(computer.as_deref(), hostname().as_deref())
}

#[cfg(unix)]
fn hostname() -> Option<String> {
    unsafe extern "C" {
        fn gethostname(name: *mut std::ffi::c_char, len: usize) -> i32;
    }
    let mut buf = [0u8; 256];
    // SAFETY: the buffer is writable for len bytes. Reject truncated names.
    if unsafe { gethostname(buf.as_mut_ptr().cast(), buf.len()) } != 0 {
        return None;
    }
    let name = std::ffi::CStr::from_bytes_until_nul(&buf).ok()?;
    Some(name.to_string_lossy().into_owned())
}

#[cfg(windows)]
fn hostname() -> Option<String> {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetComputerNameExW(format: i32, buffer: *mut u16, size: *mut u32) -> i32;
    }
    const COMPUTER_NAME_DNS_HOSTNAME: i32 = 1;
    let mut buf = [0u16; 256];
    let mut size = buf.len() as u32;
    // SAFETY: size is the writable capacity in UTF-16 units; success returns
    // the number written excluding the terminating NUL.
    if unsafe { GetComputerNameExW(COMPUTER_NAME_DNS_HOSTNAME, buf.as_mut_ptr(), &mut size) } == 0 {
        return None;
    }
    String::from_utf16(&buf[..size as usize]).ok()
}

#[cfg(target_os = "macos")]
fn mac_computer_name() -> Option<String> {
    use std::{
        process::Stdio,
        thread,
        time::{Duration, Instant},
    };
    let mut child = crate::environment::command("/usr/sbin/scutil")
        .env_clear()
        .args(["--get", "ComputerName"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + Duration::from_secs(1);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) => return None,
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    String::from_utf8(child.wait_with_output().ok()?.stdout).ok()
}
