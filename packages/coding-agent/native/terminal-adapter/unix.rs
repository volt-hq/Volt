use std::ffi::{c_int, c_ulong};
use std::io::{self, Read, Write};
use std::process::{Command, Stdio};

#[repr(C)]
struct PollFd {
    fd: c_int,
    events: i16,
    returned: i16,
}

#[cfg(target_os = "macos")]
type Count = u32;
#[cfg(not(target_os = "macos"))]
type Count = usize;

unsafe extern "C" {
    fn poll(fds: *mut PollFd, count: Count, timeout: c_int) -> c_int;
    fn ioctl(fd: c_int, request: c_ulong, ...) -> c_int;
    fn raise(signal: c_int) -> c_int;
}

#[cfg(target_os = "macos")]
const GET_SIZE: c_ulong = 0x40087468;
#[cfg(not(target_os = "macos"))]
const GET_SIZE: c_ulong = 0x5413;

fn stty(args: &[&str]) -> io::Result<String> {
    let out = Command::new("/bin/stty")
        .args(args)
        .stdin(Stdio::inherit())
        .env_remove("OSC7577_TOKEN")
        .output()?;
    if !out.status.success() {
        return Err(io::Error::other("stty failed"));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

pub struct Terminal {
    saved: String,
    active: bool,
}

impl Terminal {
    pub fn open() -> io::Result<Self> {
        let mut terminal = Self {
            saved: stty(&["-g"])?,
            active: false,
        };
        terminal.raw()?;
        Ok(terminal)
    }

    pub fn raw(&mut self) -> io::Result<()> {
        stty(&["raw", "-echo", "opost"])?;
        self.active = true;
        Ok(())
    }

    pub fn restore(&mut self) -> io::Result<()> {
        stty(&[&self.saved])?;
        self.active = false;
        Ok(())
    }

    pub fn size(&self) -> io::Result<[u8; 4]> {
        // winsize has four unsigned shorts on Linux and Darwin.
        let mut size = [0u16; 4];
        if unsafe { ioctl(1, GET_SIZE, size.as_mut_ptr()) } < 0 {
            return Err(io::Error::last_os_error());
        }
        let [a, b] = size[1].to_be_bytes();
        let [c, d] = size[0].to_be_bytes();
        Ok([a, b, c, d])
    }

    pub fn read(&mut self) -> io::Result<Vec<u8>> {
        let mut fd = PollFd {
            fd: 0,
            events: 1,
            returned: 0,
        };
        // Probe one valid pollfd. Keep stdin available to the foreground editor.
        match unsafe { poll(&mut fd, 1, 0) } {
            0 => Ok(Vec::new()),
            -1 => Err(io::Error::last_os_error()),
            _ => {
                let mut data = [0; 8192];
                let n = io::stdin().read(&mut data)?;
                if n == 0 {
                    return Err(io::Error::other("terminal closed"));
                }
                Ok(data[..n].to_vec())
            }
        }
    }
}

impl Drop for Terminal {
    fn drop(&mut self) {
        if self.active {
            let _ = io::stdout().write_all(super::RESET);
            let _ = self.restore();
        }
    }
}

pub fn suspend() -> bool {
    // SIGTSTP targets only the foreground adapter. The renderer keeps serving siblings.
    #[cfg(target_os = "macos")]
    let signal = 18;
    #[cfg(not(target_os = "macos"))]
    let signal = 20;
    unsafe { raise(signal) == 0 }
}
