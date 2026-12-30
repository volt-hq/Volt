//! Git probes and recovery helpers share one deadline, including pipe EOF.
use crate::lifecycle::Tree;
use std::{
    io::Read,
    process::{Command, Output, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};

const LIMIT: u64 = 1024 * 1024;
const FAILED: &str = "git_failed";

pub(crate) fn run(cmd: &mut Command) -> Result<Output, &'static str> {
    capture(
        cmd,
        Instant::now() + Duration::from_secs(30),
        &AtomicBool::new(false),
    )
}

pub(super) fn capture(
    cmd: &mut Command,
    deadline: Instant,
    cancelled: &AtomicBool,
) -> Result<Output, &'static str> {
    let budget = crate::workers::jobs::budget();
    let deadline = budget
        .as_ref()
        .map_or(deadline, |(end, _)| deadline.min(*end));
    let expired = || {
        Instant::now() >= deadline
            || cancelled.load(Ordering::Relaxed)
            || budget
                .as_ref()
                .is_some_and(|(_, flag)| flag.load(Ordering::Relaxed))
    };
    if expired() {
        return Err(FAILED);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW | CREATE_SUSPENDED: attach the job before a hook
        // can inherit output handles or start its own descendants.
        cmd.creation_flags(0x08000004);
    }
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| FAILED)?;
    let result = (|| {
        let _tree = Tree::attach(&child).map_err(|_| FAILED)?;
        #[cfg(windows)]
        {
            use std::os::windows::io::{AsRawHandle, RawHandle};
            #[link(name = "ntdll")]
            unsafe extern "system" {
                fn NtResumeProcess(process: RawHandle) -> i32;
            }
            // SAFETY: the suspended child's process handle is held throughout.
            if unsafe { NtResumeProcess(child.as_raw_handle()) } < 0 {
                return Err(FAILED);
            }
        }
        let (send, recv) = mpsc::channel();
        let streams: [Box<dyn Read + Send>; 2] = [
            Box::new(child.stdout.take().unwrap()),
            Box::new(child.stderr.take().unwrap()),
        ];
        for (index, stream) in streams.into_iter().enumerate() {
            let send = send.clone();
            thread::Builder::new()
                .spawn(move || {
                    let mut data = Vec::new();
                    let valid = stream
                        .take(LIMIT + 1)
                        .read_to_end(&mut data)
                        .is_ok_and(|n| n as u64 <= LIMIT);
                    let _ = send.send((index, valid.then_some(data)));
                })
                .map_err(|_| FAILED)?;
        }
        drop(send);
        let mut pipes = [Vec::new(), Vec::new()];
        let mut remaining = 2;
        while !expired() {
            let pause = deadline
                .saturating_duration_since(Instant::now())
                .min(Duration::from_millis(10));
            if remaining == 0 {
                if let Some(status) = child.try_wait().map_err(|_| FAILED)? {
                    let [stdout, stderr] = pipes;
                    return Ok(Output {
                        status,
                        stdout,
                        stderr,
                    });
                }
                thread::sleep(pause);
            } else {
                match recv.recv_timeout(pause) {
                    Ok((i, Some(data))) => {
                        pipes[i] = data;
                        remaining -= 1;
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => (),
                    _ => return Err(FAILED),
                }
            }
        }
        Err(FAILED)
    })();
    // Dropping Tree terminates the entire group, even if only a descendant
    // kept a pipe open. Reap the leader also on attachment or reader failure.
    if result.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    result
}
