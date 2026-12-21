//! Opt-in TTY owner. The bootstrap child exits before the first frame.
//! No project code or terminal input is interpreted as a command here.
use std::{
    env,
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

fn connect() -> io::Result<(TcpStream, Vec<u8>)> {
    let mut args = env::args_os().skip(1);
    let Some(program) = args.next() else {
        return Err(io::Error::other(
            "usage: volt-ui <absolute path to volt> OR volt-ui <node> <path to cli.js>",
        ));
    };
    let mut child = Command::new(PathBuf::from(program).canonicalize()?);
    if let Some(cli) = args.next() {
        child.arg(std::path::absolute(cli)?);
    }
    if args.next().is_some() {
        return Err(io::Error::other(
            "the shared UI opens a new interactive session",
        ));
    }
    let output = child
        .arg("--terminal-adapter")
        .stdin(Stdio::null())
        .stderr(Stdio::inherit())
        .output()?;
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
    stream.set_read_timeout(None)?;
    Ok((stream, payload.to_vec()))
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
    if !io::stdin().is_terminal() || !io::stdout().is_terminal() {
        return Err(io::Error::other("interactive terminal required"));
    }
    let (mut stream, payload) = connect()?;
    let mut input = tty::Terminal::open()?;
    let mut size = input.size()?;
    let mut attach = size.to_vec();
    attach.extend(payload);
    frame(&mut stream, b'A', &attach)?;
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
            eprintln!("volt-ui: {e}");
            ExitCode::FAILURE
        }
    }
}

const RESET: &[u8] = b"\x1b[?2026l\x1b[?2004l\x1b[?1004l\x1b[?1000l\x1b[?1002l\x1b[?1006l\x1b[<u\x1b[>4;0m\x1b[?1049l\x1b[?25h\x1b[0m";
