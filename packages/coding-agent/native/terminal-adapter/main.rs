//! Foreground TTY owner for both installed distributions. The bootstrap child exits before the first frame.
//! No project code or terminal input is interpreted as a command here.
use std::{
    env,
    ffi::OsString,
    io::{self, IsTerminal, Read, Write},
    net::{Ipv4Addr, TcpStream},
    path::PathBuf,
    process::{Command, ExitCode, Stdio},
    sync::mpsc::{self, RecvTimeoutError},
    thread,
    time::{Duration, Instant},
};

#[cfg(unix)]
mod unix;
#[cfg(unix)]
use unix as tty;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
use windows as tty;

fn frame(stream: &mut TcpStream, tag: u8, data: &[u8]) -> io::Result<()> {
    let mut bytes = Vec::with_capacity(5 + data.len());
    bytes.push(tag);
    bytes.extend((data.len() as u32).to_be_bytes());
    bytes.extend(data);
    stream.write_all(&bytes)
}

fn receive(stream: &mut TcpStream) -> io::Result<(u8, Vec<u8>)> {
    let mut header = [0; 5];
    stream.read_exact(&mut header)?;
    let size = u32::from_be_bytes(header[1..].try_into().unwrap()) as usize;
    if size > 8 * 1024 * 1024 {
        return Err(io::Error::other("oversized terminal frame"));
    }
    let mut data = vec![0; size];
    stream.read_exact(&mut data)?;
    Ok((header[0], data))
}

struct Runtime {
    program: PathBuf,
    entry: Option<PathBuf>,
    args: Vec<OsString>,
}

impl Runtime {
    fn locate() -> io::Result<Self> {
        let launcher = env::current_exe()?;
        let mut args = env::args_os().skip(1);
        // The packaged npm adapter receives absolute paths from the JS bin. A
        // standalone launcher never takes its executable from the environment.
        let (program, entry) = if launcher.file_stem() == Some("volt-ui".as_ref()) {
            let mut path = || {
                args.next()
                    .map(PathBuf::from)
                    .filter(|p| p.is_absolute())
                    .ok_or_else(|| io::Error::other("missing absolute npm runtime path"))
            };
            (path()?, Some(path()?))
        } else {
            let runtime = launcher.with_file_name(if cfg!(windows) {
                "volt-runtime.exe"
            } else {
                "volt-runtime"
            });
            if !runtime.symlink_metadata()?.is_file() {
                return Err(io::Error::other("invalid Volt runtime"));
            }
            (runtime, None)
        };
        Ok(Self {
            program,
            entry,
            args: args.collect(),
        })
    }

    fn command(&self) -> Command {
        let mut child = Command::new(&self.program);
        if let Some(cli) = &self.entry {
            child.arg(cli);
        }
        child
    }

    fn direct(&self) -> io::Result<u8> {
        let mut child = self.command();
        if self.entry.is_some() {
            child.arg("--terminal-direct");
        }
        child.args(&self.args);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            Err(child.exec())
        }
        #[cfg(windows)]
        {
            tty::wait_for_child()?;
            std::process::exit(child.status()?.code().unwrap_or(1))
        }
    }

    fn request(&self) -> Option<Vec<u8>> {
        if !io::stdin().is_terminal()
            || !io::stdout().is_terminal()
            || env::var_os("VOLT_SHARED_UI").as_deref() == Some("0".as_ref())
            || env::var_os("VOLT_STARTUP_BENCHMARK").is_some()
            || env::var_os("NODE_OPTIONS").is_some()
        {
            return None;
        }
        #[cfg(windows)]
        if tty::elevated() {
            return None;
        }
        let mut bytes = Vec::new();
        for arg in &self.args {
            bytes.extend_from_slice(arg.to_str()?.as_bytes());
            bytes.push(0);
            if bytes.len() > 120000 {
                return None;
            }
        }
        Some(bytes)
    }
}

fn connect(runtime: &Runtime, request: &[u8]) -> io::Result<Option<(TcpStream, Vec<u8>)>> {
    let mut child = runtime
        .command()
        .arg("--terminal-adapter")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()?;
    let written = child.stdin.take().unwrap().write_all(request);
    let output = child.wait_with_output()?;
    written?;
    if output.stdout == b"direct" && output.status.success() {
        return Ok(None);
    }
    if !output.status.success() {
        return Err(io::Error::other("terminal bootstrap failed"));
    }
    let mut lines = output.stdout.splitn(4, |b| *b == b'\n');
    let invalid = || io::Error::other("invalid terminal bootstrap");
    let port = std::str::from_utf8(lines.next().ok_or_else(invalid)?)
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(invalid)?;
    let hello = lines
        .next()
        .filter(|s| s.len() == 112)
        .ok_or_else(invalid)?;
    let expected = lines.next().filter(|s| s.len() == 64).ok_or_else(invalid)?;
    let payload = lines.next().ok_or_else(invalid)?;
    let timeout = Duration::from_secs(5);
    let mut stream = TcpStream::connect_timeout(&(Ipv4Addr::LOCALHOST, port).into(), timeout)?;
    stream.set_nodelay(true)?;
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;
    stream.write_all(hello)?;
    let mut proof = [0; 64];
    stream.read_exact(&mut proof)?;
    if expected != proof {
        return Err(io::Error::other("unrecognized terminal host"));
    }
    Ok(Some((stream, payload.to_vec())))
}

fn edit(draft: &[u8]) -> bool {
    let Ok(path) = std::str::from_utf8(draft) else {
        return false;
    };
    let Some(editor) = ["VISUAL", "EDITOR"]
        .iter()
        .find_map(|k| env::var(k).ok().filter(|s| !s.is_empty()))
    else {
        return false;
    };
    let mut args = editor.split_whitespace();
    let Some(program) = args.next() else {
        return false;
    };
    Command::new(program)
        .args(args)
        .arg(path)
        .env_remove("OSC7577_TOKEN")
        .status()
        .is_ok_and(|s| s.success())
}

fn run() -> io::Result<u8> {
    let runtime = Runtime::locate()?;
    let Some(request) = runtime.request() else {
        return runtime.direct();
    };
    // A host can retire between discovery and connect. Retry only before
    // sending an attach. Never automatically repeat a conversation open.
    let result = match connect(&runtime, &request) {
        Err(e) if e.kind() == io::ErrorKind::ConnectionRefused => connect(&runtime, &request),
        other => other,
    }?;
    let Some((mut stream, payload)) = result else {
        return runtime.direct();
    };
    let mut input = tty::Terminal::open()?; // Only after mutual authentication.
    let mut size = input.size()?;
    let mut attach = size.to_vec();
    attach.extend(payload);
    frame(&mut stream, b'A', &attach)?;
    let (tag, data) = receive(&mut stream)?;
    if tag != b'A' || !data.is_empty() {
        return Err(io::Error::other("invalid terminal attachment"));
    }
    stream.set_read_timeout(None)?;
    let mut reader = stream.try_clone()?;
    let (tx, rx) = mpsc::sync_channel(4);
    thread::spawn(move || {
        while let Ok(message) = receive(&mut reader) {
            if tx.send(message).is_err() {
                break;
            }
        }
    });
    let mut resize = Instant::now();
    let mut out = io::stdout().lock();
    let mut last_input = Instant::now();
    loop {
        // Only this thread reads the TTY. No background read can race the editor.
        #[cfg(unix)]
        input.signals()?;
        let bytes = input.read()?;
        if !bytes.is_empty() {
            frame(&mut stream, b'I', &bytes)?;
            last_input = Instant::now();
        }
        if resize.elapsed() > Duration::from_millis(80) {
            let next = input.size()?;
            if next != size {
                frame(&mut stream, b'R', &next)?;
                size = next;
            }
            resize = Instant::now();
        }
        let wait = if last_input.elapsed() < Duration::from_millis(150) {
            3
        } else {
            15
        };
        match rx.recv_timeout(Duration::from_millis(wait)) {
            Ok((b'O', bytes)) => {
                out.write_all(&bytes)?;
                out.flush()?;
            }
            Ok((tag @ (b'E' | b'S'), draft)) => {
                input.restore()?;
                let ok = if tag == b'E' {
                    edit(&draft)
                } else {
                    tty::suspend()
                };
                input.raw()?;
                frame(&mut stream, b'F', &[u8::from(ok)])?;
            }
            Ok((b'Q', bytes)) if bytes.len() == 1 => {
                input.restore()?;
                return Ok(bytes[0]);
            }
            Err(RecvTimeoutError::Timeout) => (),
            _ => return Err(io::Error::other("terminal host disconnected")),
        }
    }
}

fn main() -> ExitCode {
    match run() {
        Ok(code) => ExitCode::from(code),
        Err(e) => {
            eprintln!("volt: {e}");
            ExitCode::FAILURE
        }
    }
}

const RESET: &[u8] = b"\x1b[?2026l\x1b[?2004l\x1b[?1004l\x1b[?1000l\x1b[?1002l\x1b[?1006l\x1b[<u\x1b[>4;0m\x1b[?1049l\x1b[?25h\x1b[0m";
