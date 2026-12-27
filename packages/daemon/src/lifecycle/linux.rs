//! Follow only the worker's task child lists, including detached subtrees.
//! Pin each identity before checking its parent; never signal a numeric PID.
use super::{MAX_PROCESSES, SWEEP_TIMEOUT};
use std::{
    ffi::c_long,
    fs,
    io::Read,
    os::fd::{AsRawFd, FromRawFd, OwnedFd},
    thread,
    time::{Duration, Instant},
};

const SIGSTOP: i32 = 19;
const SIGKILL: i32 = 9;
const PIDFD_OPEN: c_long = 434;
const PIDFD_SEND_SIGNAL: c_long = 424;

#[repr(C)]
struct PollFd {
    fd: i32,
    events: i16,
    revents: i16,
}

unsafe extern "C" {
    fn syscall(number: c_long, ...) -> c_long;
    fn poll(fds: *mut PollFd, count: usize, timeout: i32) -> i32;
}

pub(super) struct Process {
    id: i32,
    fd: OwnedFd,
}

impl Process {
    pub(super) fn open(id: i32) -> Option<Self> {
        // Linux x86-64 and arm64 share these syscall numbers. Older kernels
        // lack pidfds; leave crash/force recovery to the private group.
        if !cfg!(any(target_arch = "x86_64", target_arch = "aarch64")) || id <= 1 {
            return None;
        }
        // SAFETY: pidfd_open takes a PID and flags and returns a new fd.
        let fd = unsafe { syscall(PIDFD_OPEN, id, 0u32) };
        (fd >= 0).then(|| Self {
            id,
            fd: unsafe { OwnedFd::from_raw_fd(fd as i32) },
        })
    }

    fn signal(&self, number: i32) -> bool {
        // SAFETY: the pidfd is live, siginfo is null and flags are zero.
        unsafe { syscall(PIDFD_SEND_SIGNAL, self.fd.as_raw_fd(), number, 0usize, 0u32) == 0 }
    }

    pub(super) fn freeze(&self) -> bool {
        self.signal(SIGSTOP)
    }

    pub(super) fn kill(&self) -> bool {
        self.signal(SIGKILL)
    }

    // Signal 0 also succeeds for zombies. A pidfd becomes readable on exit,
    // before wait(), when the children are no longer reachable through it.
    fn poll_exit(&self, timeout: i32) -> Option<bool> {
        const POLLIN: i16 = 1;
        const POLLHUP: i16 = 16;
        let mut fd = PollFd {
            fd: self.fd.as_raw_fd(),
            events: POLLIN,
            revents: 0,
        };
        // SAFETY: a single live pollfd with the Linux ABI, valid for the call.
        match unsafe { poll(&mut fd, 1, timeout) } {
            0 => Some(false),
            1 if fd.revents & (POLLIN | POLLHUP) != 0 => Some(true),
            _ => None,
        }
    }

    pub(super) fn exited(&self) -> bool {
        self.poll_exit(0) == Some(true)
    }

    fn state_and_parent(&self) -> Option<(u8, i32)> {
        let stat = fs::read(format!("/proc/{}/stat", self.id)).ok()?;
        // The command name can contain arbitrary bytes, including ')'.
        let suffix = stat.rsplit(|&b| b == b')').next()?;
        let mut fields = std::str::from_utf8(suffix).ok()?.split_whitespace();
        Some((fields.next()?.bytes().next()?, fields.next()?.parse().ok()?))
    }

    fn children(&self, limit: usize, deadline: Instant) -> Option<Vec<Self>> {
        let mut found = Vec::new();
        let mut tasks = fs::read_dir(format!("/proc/{}/task", self.id))
            .ok()?
            .peekable();
        tasks.peek()?; // An empty task directory is not a live process snapshot.
        for task in tasks {
            if Instant::now() >= deadline {
                return None;
            }
            // Bound each read, and reject rather than parse a truncated PID.
            const MAX_BYTES: u64 = (MAX_PROCESSES * 11 + 1) as u64;
            let mut list = String::new();
            if fs::File::open(task.ok()?.path().join("children"))
                .ok()?
                .take(MAX_BYTES)
                .read_to_string(&mut list)
                .ok()? as u64
                == MAX_BYTES
            {
                return None;
            }
            for word in list.split_whitespace() {
                if found.len() >= limit || Instant::now() >= deadline {
                    return None;
                }
                let id = word.parse().ok()?;
                let child = Self::open(id)?;
                let (state, parent) = child.state_and_parent()?;
                if parent == self.id && !matches!(state, b'Z' | b'X') {
                    found.push(child);
                }
            }
        }
        // A stale /proc path must never let us walk a replacement process.
        (!self.poll_exit(0)?).then_some(found)
    }

    fn frozen_children(&self, limit: usize, deadline: Instant) -> Option<Vec<Self>> {
        // SIGSTOP delivery is asynchronous. Wait before walking a subtree so
        // a late fork cannot escape when we kill its parent.
        if !self.freeze() {
            return None;
        }
        while Instant::now() < deadline {
            match self.state_and_parent()?.0 {
                b'T' | b't' => return self.children(limit, deadline),
                b'Z' | b'X' => break,
                _ => thread::sleep(Duration::from_millis(1)),
            }
        }
        None
    }

    pub(super) fn end_descendants(&self) -> bool {
        let deadline = Instant::now() + SWEEP_TIMEOUT;
        if self.poll_exit(0) != Some(false) {
            return false;
        }
        // Recheck the live worker for children launched during the walk. A
        // partial read, a timeout or an unconfirmed kill is not a clean sweep.
        loop {
            let Some(mut found) = self.children(MAX_PROCESSES, deadline) else {
                return false;
            };
            if found.is_empty() {
                return true;
            }
            let mut index = 0;
            while index < found.len() {
                let Some(next) =
                    found[index].frozen_children(MAX_PROCESSES - found.len(), deadline)
                else {
                    break;
                };
                found.extend(next);
                index += 1;
            }
            // Never return early with stopped descendants, even on expiry.
            for child in found.iter().rev() {
                child.kill();
            }
            if index != found.len()
                || !found.iter().all(|child| {
                    let left = deadline.saturating_duration_since(Instant::now());
                    child.poll_exit(left.as_millis() as i32) == Some(true)
                })
            {
                return false;
            }
        }
    }
}
