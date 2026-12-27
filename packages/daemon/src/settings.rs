use crate::wire::{self, Value, object};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::Path,
    time::{Duration, Instant},
};

#[cfg(test)]
mod tests;

// ThemeJsonSchema in coding-agent/src/core/theme/theme.ts. Only scrollbarThumb,
// searchMatchBg and searchMatchText have fallbacks.
const REQUIRED_COLORS: [&str; 54] = [
    "accent",
    "border",
    "borderAccent",
    "borderMuted",
    "success",
    "error",
    "warning",
    "info",
    "muted",
    "dim",
    "text",
    "thinkingText",
    "selectedBg",
    "userMessageBg",
    "userMessageText",
    "customMessageBg",
    "customMessageText",
    "customMessageLabel",
    "toolPendingBg",
    "toolSuccessBg",
    "toolErrorBg",
    "toolTitle",
    "toolTarget",
    "toolOutput",
    "mdHeading",
    "mdLink",
    "mdLinkUrl",
    "mdCode",
    "mdCodeBlock",
    "mdCodeBlockBorder",
    "mdQuote",
    "mdQuoteBorder",
    "mdHr",
    "mdListBullet",
    "toolDiffAdded",
    "toolDiffRemoved",
    "toolDiffContext",
    "syntaxComment",
    "syntaxKeyword",
    "syntaxFunction",
    "syntaxVariable",
    "syntaxString",
    "syntaxNumber",
    "syntaxType",
    "syntaxOperator",
    "syntaxPunctuation",
    "thinkingOff",
    "thinkingMinimal",
    "thinkingLow",
    "thinkingMedium",
    "thinkingHigh",
    "thinkingXhigh",
    "bashMode",
    "planMode",
];

pub fn theme(agent: &Path, name: &str) -> Option<Value> {
    let data = match name {
        "dark" => wire::parse(include_str!("themes/dark.json")),
        "light" => wire::parse(include_str!("themes/light.json")),
        _ if !name.is_empty() && name.len() <= 255 && !name.contains(['/', '\\', ':', '\0']) => {
            let path = agent.join("themes").join(format!("{name}.json"));
            let meta = fs::symlink_metadata(&path).ok()?;
            if !meta.is_file() || meta.len() > 1024 * 1024 {
                return None;
            }
            wire::parse(&fs::read_to_string(path).ok()?)
        }
        _ => None,
    }?;
    data.string("name")?;
    if let Some(schema) = data.get("$schema") {
        schema.text()?;
    }
    let palette = data.get("colors")?.fields()?;
    for key in REQUIRED_COLORS {
        palette.get(key)?;
    }
    // Check every declaration, but only follow references used by the snapshot.
    if let Some(export) = data.get("export") {
        let fields = export.fields()?;
        for key in ["pageBg", "cardBg", "infoBg"] {
            if let Some(value) = fields.get(key) {
                color_value(value)?;
            }
        }
    }
    let mut vars = HashMap::new();
    if let Some(values) = data.get("vars") {
        for (key, value) in values.fields()? {
            vars.insert(key.as_str(), color_value(value)?);
        }
    }
    let mut colors = BTreeMap::new();
    for (key, value) in palette {
        let mut color = color_value(value)?;
        let mut chain = Vec::new();
        // Removing each variable during the walk rejects cycles just like missing
        // references. Restore the resolved value for other tokens sharing the chain.
        while !color.is_empty() && !color.starts_with('#') {
            let (var, next) = vars.remove_entry(color.as_str())?;
            chain.push(var);
            color = next;
        }
        if color.is_empty() {
            color = if name == "light" {
                "#000000"
            } else {
                "#e5e5e7"
            }
            .to_owned();
        } else if color.len() != 7 || !color[1..].bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        for var in chain {
            vars.insert(var, color.clone());
        }
        colors.insert(key.clone(), Value::String(color));
    }
    for (key, base) in [
        ("scrollbarThumb", "selectedBg"),
        ("searchMatchBg", "selectedBg"),
        ("searchMatchText", "text"),
    ] {
        let fallback = colors.get(base)?.clone();
        colors.entry(key.to_owned()).or_insert(fallback);
    }
    Some(Value::Object(colors))
}

fn color_value(value: &Value) -> Option<String> {
    match value {
        Value::String(s) => Some(s.clone()),
        Value::Number(n @ 0..=255) => Some(ansi(*n)),
        // JSON.parse and Type.Integer accept e.g. 24.0 and 2.4e1 as index 24.
        Value::Decimal(raw) => {
            let n = raw.parse::<f64>().ok()?;
            (n.fract() == 0.0 && (0.0..=255.0).contains(&n)).then(|| ansi(n as i64))
        }
        _ => None,
    }
}

fn ansi(n: i64) -> String {
    if n < 16 {
        return [
            "#000000", "#800000", "#008000", "#808000", "#000080", "#800080", "#008080", "#c0c0c0",
            "#808080", "#ff0000", "#00ff00", "#ffff00", "#0000ff", "#ff00ff", "#00ffff", "#ffffff",
        ][n as usize]
            .to_owned();
    }
    if n >= 232 {
        let c = 8 + (n - 232) * 10;
        return format!("#{c:02x}{c:02x}{c:02x}");
    }
    let n = n - 16;
    let component = |c| if c == 0 { 0 } else { 55 + c * 40 };
    format!(
        "#{:02x}{:02x}{:02x}",
        component(n / 36),
        component(n / 6 % 6),
        component(n % 6)
    )
}

#[derive(Default)]
pub struct Awake {
    enabled: bool,
    active: bool,
    retry: Option<Instant>,
    failures: usize,
    #[cfg(unix)]
    child: Option<std::process::Child>,
}
impl Awake {
    pub fn status(&self) -> Value {
        let state = if !self.enabled {
            "disabled"
        } else if self.active {
            "active"
        } else {
            "degraded"
        };
        let mut status = object! {"enabled":self.enabled,"state":state};
        if state == "degraded" {
            status.set("reason", "Sleep prevention unavailable");
        }
        #[cfg(target_os = "macos")]
        status.set("method", "caffeinate");
        #[cfg(target_os = "linux")]
        status.set("method", "systemd-inhibit");
        status
    }
    #[cfg(windows)]
    fn hold(&mut self, on: bool) -> bool {
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn SetThreadExecutionState(flags: u32) -> u32;
        }
        // SAFETY: the single event-loop thread owns and releases this assertion.
        unsafe { SetThreadExecutionState(0x80000000 | u32::from(on)) != 0 }
    }
    #[cfg(unix)]
    fn hold(&mut self, on: bool) -> bool {
        use std::process::Stdio;
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        if !on {
            return true;
        }
        let (exe, args): (&str, &[&str]) = if cfg!(target_os = "macos") {
            ("/usr/bin/caffeinate", &["-i", "-s"])
        } else if cfg!(target_os = "linux") {
            (
                "/usr/bin/systemd-inhibit",
                &[
                    "--what=sleep:idle",
                    "--who=volt",
                    "--mode=block",
                    "sleep",
                    "infinity",
                ],
            )
        } else {
            return false;
        };
        self.child = crate::environment::command(exe)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .ok();
        self.child.is_some()
    }
    pub fn set(&mut self, enabled: bool) -> bool {
        if self.enabled == enabled {
            return false;
        }
        self.enabled = enabled;
        self.failures = 0;
        self.retry = None;
        if enabled {
            self.tick();
        } else {
            self.hold(false);
            self.active = false;
        }
        true
    }
    pub fn tick(&mut self) -> bool {
        if !self.enabled {
            return false;
        }
        let was = self.active;
        #[cfg(unix)]
        if self
            .child
            .as_mut()
            .is_some_and(|child| !matches!(child.try_wait(), Ok(None)))
        {
            self.active = false;
        }
        if self.active {
            return false;
        }
        if !was && self.retry.is_none_or(|deadline| Instant::now() >= deadline) {
            self.active = self.hold(true);
        }
        if !self.active && (was || self.retry.is_none_or(|d| Instant::now() >= d)) {
            self.retry =
                Some(Instant::now() + Duration::from_secs([1, 5, 30][self.failures.min(2)]));
            self.failures += 1;
        }
        self.active != was
    }
}
impl Drop for Awake {
    fn drop(&mut self) {
        self.set(false);
    }
}
