use crate::{
    proof,
    wire::{self, Value, object},
};
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::{
    fs::{self, OpenOptions},
    io,
    path::{Path, PathBuf},
    process,
    time::{SystemTime, UNIX_EPOCH},
};

pub fn private_dir(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    let result = fs::DirBuilder::new().mode(0o700).create(path);
    #[cfg(windows)]
    let result = fs::create_dir(path);
    if let Err(e) = result
        && e.kind() != io::ErrorKind::AlreadyExists
    {
        return Err(e);
    }
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_dir() {
        return Err(io::Error::other("expected a private directory"));
    }
    #[cfg(unix)]
    if meta.permissions().mode() & 0o077 != 0 || std::os::unix::fs::MetadataExt::uid(&meta) != uid()
    {
        return Err(io::Error::other("directory must be private (0700)"));
    }
    Ok(())
}

pub fn file() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.write(true);
    #[cfg(unix)]
    options.mode(0o600);
    options
}

pub fn publish(path: &Path, value: &impl std::fmt::Display) -> io::Result<()> {
    let temp = path.with_extension(format!("{}.tmp", proof::uuid()?));
    let mut out = file().create_new(true).open(&temp)?;
    let result = (|| {
        wire::write_snapshot(&mut out, value)?;
        out.sync_all()?;
        drop(out);
        fs::rename(&temp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

pub fn digest(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    hex_string(&Sha256::digest(bytes))
}

pub fn hex_string(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut text = String::with_capacity(2 * bytes.len());
    for byte in bytes {
        write!(text, "{byte:02x}").unwrap();
    }
    text
}

#[cfg(unix)]
pub fn uid() -> u32 {
    unsafe extern "C" {
        fn getuid() -> u32;
    }
    // SAFETY: no arguments or pointers.
    unsafe { getuid() }
}

#[cfg(unix)]
fn socket_name(agent: &Path, dir: &Path) -> io::Result<String> {
    let mut path = dir.join("voltd.sock");
    if path.as_os_str().len() > 100 {
        let hash = digest(agent.as_os_str().as_encoded_bytes());
        let scope = &hash[..32];
        let runtime = std::env::var_os("XDG_RUNTIME_DIR")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute() && p.is_dir() && private_dir(p).is_ok())
            .map(|p| p.join(format!("voltd-{}-{scope}.sock", uid())));
        path = if let Some(runtime) = runtime.filter(|p| p.as_os_str().len() <= 100) {
            runtime
        } else {
            let fallback = PathBuf::from(format!("/tmp/voltd-{}", uid()));
            private_dir(&fallback)?;
            fallback.join(format!("voltd-{scope}.sock"))
        };
    }
    // Only the lock owner may reclaim an abandoned socket in a private directory.
    use std::os::unix::{fs::FileTypeExt, net::UnixStream};
    if let Ok(meta) = fs::symlink_metadata(&path) {
        if !meta.file_type().is_socket()
            || !matches!(UnixStream::connect(&path),Err(e) if e.kind()==io::ErrorKind::ConnectionRefused)
        {
            return Err(io::ErrorKind::AddrInUse.into());
        }
        fs::remove_file(&path)?;
    }
    path.into_os_string()
        .into_string()
        .map_err(|_| io::ErrorKind::InvalidInput.into())
}

// A startup lock is held before the worker gate drains. Only a peer
// proving the published token can distinguish a ready daemon from a
// delayed starter (#395). Neither refusal nor timeout releases its lock.
const ALREADY_RUNNING: u8 = 3;
const INCOMPATIBLE: u8 = 5;
const CONTENDED: u8 = 6;

fn probe(pidfile: &Path) -> Option<u8> {
    let meta = fs::symlink_metadata(pidfile).ok()?;
    if !meta.is_file() || meta.len() > 65536 {
        return None;
    }
    let pid = wire::parse(&fs::read_to_string(pidfile).ok()?)?;
    let path = pid.string("socketPath")?;
    let token = pid.string("token")?;
    if !matches!(pid.get("pid"), Some(Value::Number(1..)))
        || pid.string("version").is_none()
        || !matches!(
            pid.get("startedAtMs"),
            Some(Value::Number(_) | Value::Decimal(_))
        )
    {
        return None;
    }
    #[cfg(windows)]
    let socket = {
        let suffix = path.strip_prefix(r"\\.\pipe\voltd-")?;
        if suffix.is_empty()
            || !suffix
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return None;
        }
        OpenOptions::new().read(true).write(true).open(path).ok()?
    };
    #[cfg(unix)]
    let socket = {
        if !Path::new(path).is_absolute() {
            return None;
        }
        std::os::unix::net::UnixStream::connect(path).ok()?
    };
    let mut input = io::BufReader::new(socket);
    let greeting = wire::frame(&mut input, 4096).ok()??;
    if greeting.string("type") != Some("hello_challenge") {
        return None;
    }
    let (client, expected) = proof::control(token, path, greeting.string("nonce")?)?;
    let hello = object! {"type":"hello","role":"control","client":"cli","protocolVersion":wire::VERSION,
    "version":env!("CARGO_PKG_VERSION"),"pid":i64::from(process::id()),"controlProof":client};
    wire::send(input.get_mut(), &hello).ok()?;
    let ack = wire::frame(&mut input, 4096).ok()??;
    if ack.string("type") != Some("hello_ack")
        || !proof::matches(&expected, ack.string("daemonProof")?)
    {
        return None;
    }
    match ack.get("ok")? {
        Value::Bool(false) if ack.string("error") == Some("protocol_mismatch") => {
            return Some(INCOMPATIBLE);
        }
        Value::Bool(true) => (),
        _ => return None,
    }
    wire::send(input.get_mut(), &object! {"type":"status","id":"probe"}).ok()?;
    loop {
        let reply = wire::frame(&mut input, wire::MAX_LINE).ok()??;
        match reply.string("type")? {
            "status_result" if reply.string("id") == Some("probe") => return Some(ALREADY_RUNNING),
            "fatal" | "error" | "daemon_shutdown" => return None,
            _ => (),
        }
    }
}

pub fn contended_exit(agent: &Path) -> process::ExitCode {
    // This is the losing starter's final operation. A single deadline covers
    // connect, challenge and status, even for blocking Windows pipe reads.
    let pidfile = agent.join("daemon/voltd.pid");
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let _ = tx.send(probe(&pidfile));
    });
    let result = rx.recv_timeout(std::time::Duration::from_millis(500));
    process::ExitCode::from(result.ok().flatten().unwrap_or(CONTENDED))
}

pub struct Instance {
    pub dir: PathBuf,
    pub socket: String,
    pub token: String,
    pub started: i64,
    pub version: String,
    _lock: crate::lock::Generation,
}
impl Instance {
    pub fn claim(agent: &Path) -> io::Result<Option<Self>> {
        if !agent.is_absolute() {
            return Err(io::Error::other("--agent-dir must be absolute"));
        }
        // Only a dedicated development profile may be used until this binary
        // implements all the services that own production state.
        if agent.try_exists()? {
            if !agent.join(".rust-voltd").is_file() {
                return Err(io::Error::other("use a new agent directory for Rust voltd"));
            }
            private_dir(agent)?;
        } else {
            private_dir(agent)?;
            file().create_new(true).open(agent.join(".rust-voltd"))?;
        }
        let dir = agent.join("daemon");
        private_dir(&dir)?;
        let started = now();
        let Some(lock) = crate::lock::Generation::claim(&dir, started)? else {
            return Ok(None);
        };
        #[cfg(windows)]
        let socket = format!(r"\\.\pipe\voltd-{}", proof::token()?);
        #[cfg(unix)]
        let socket = socket_name(agent, &dir)?;
        Ok(Some(Self {
            dir,
            socket,
            token: proof::token()?,
            started,
            version: env!("CARGO_PKG_VERSION").to_owned(),
            _lock: lock,
        }))
    }
    /// Workers take a shared native lock for their whole lifetime. Before
    /// publishing an endpoint, wait for all shares from the previous epoch.
    pub fn wait_for_workers(&self) -> io::Result<bool> {
        use std::time::{Duration, Instant};
        let locks = self.dir.join("locks");
        private_dir(&locks)?;
        let hash = digest(b"conversation-workers");
        let gate = file()
            .read(true)
            .create(true)
            .open(locks.join(format!("{hash}.lock")))?;
        let deadline = Instant::now() + Duration::from_secs(75);
        loop {
            match gate.try_lock() {
                Ok(()) => return Ok(true),
                Err(fs::TryLockError::WouldBlock) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(100))
                }
                Err(fs::TryLockError::WouldBlock) => return Ok(false),
                Err(fs::TryLockError::Error(e)) => return Err(e),
            }
        }
    }
    pub fn ready(&self) -> io::Result<()> {
        let pid = object! {"pid":i64::from(process::id()), "version":self.version.as_str(), "startedAtMs":self.started,
        "socketPath":self.socket.as_str(), "token":self.token.as_str()};
        publish(&self.dir.join("voltd.pid"), &pid)?;
        crate::journal::activity(
            &self.dir,
            "daemon_started",
            None,
            Some(object! {"version":self.version.as_str()}),
            None,
        );
        Ok(())
    }
}
impl Drop for Instance {
    fn drop(&mut self) {
        let path = self.dir.join("voltd.pid");
        if let Ok(data) = fs::read_to_string(&path)
            && let Some(pid) = wire::parse(&data)
            && pid.string("token") == Some(&self.token)
        {
            let _ = fs::remove_file(path);
        }
    }
}
