//! Signal handlers request a normal shutdown. Only the daemon's event loop
//! stops workers, waits for their exits and releases their process trees.
use std::{
    cell::{Cell, OnceCell},
    io,
    process::Child,
    sync::atomic::{AtomicUsize, Ordering},
};

pub use platform::install;

static SIGNALS: AtomicUsize = AtomicUsize::new(0);

/// A signal received after shutdown began (even via CLI or idle) escalates it.
pub fn signal_count() -> usize {
    SIGNALS.load(Ordering::Relaxed)
}

pub fn stopping() -> bool {
    signal_count() != 0
}

// The control loop performs sweeps synchronously. Bound both its wait and
// the number of identities it holds, even if descendants keep spawning.
#[cfg(any(target_os = "linux", windows))]
const SWEEP_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(500);
#[cfg(any(target_os = "linux", windows))]
const MAX_PROCESSES: usize = 1024;

/// Attach before writing the bootstrap. Keep the guard through graceful
/// `worker_stop` / `worker_exit`, dropping it immediately on observing exit.
pub struct Tree {
    group: platform::Group,
    swept: Cell<bool>,
    sent: OnceCell<bool>,
}

impl Tree {
    pub fn attach(child: &Child) -> io::Result<Self> {
        Ok(Self {
            group: platform::Group::attach(child)?,
            swept: Cell::new(false),
            sent: OnceCell::new(),
        })
    }

    /// `worker_exit`: end only current descendants. A true reply requires a
    /// complete sweep with the worker alive throughout. Keep force-stop armed
    /// if it hangs, but never kill the entire group on its subsequent exit.
    pub fn end_descendants(&self) -> bool {
        if self.sent.get().is_some() || !self.group.end_descendants() {
            return false;
        }
        self.swept.set(true);
        true
    }

    /// Force-stop, not a graceful exit request. Fall back to Child::kill on
    /// failure. The caller still owns the child and must reap it either way.
    pub fn terminate(&self) -> bool {
        // Never retry a numeric group ID once the original group could be gone.
        *self
            .sent
            .get_or_init(|| self.group.terminate(self.swept.get()))
    }
}

impl Drop for Tree {
    fn drop(&mut self) {
        self.terminate();
    }
}

#[cfg(target_os = "linux")]
mod linux;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
use windows as platform;

#[cfg(unix)]
mod platform {
    use super::*;

    const SIGINT: i32 = 2;
    const SIGKILL: i32 = 9;
    const SIGTERM: i32 = 15;
    const SIG_ERR: usize = usize::MAX;

    unsafe extern "C" {
        fn signal(number: i32, handler: extern "C" fn(i32)) -> usize;
        fn getpgid(pid: i32) -> i32;
        fn kill(pid: i32, signal: i32) -> i32;
    }

    extern "C" fn stop(_: i32) {
        SIGNALS.fetch_add(1, Ordering::Relaxed);
    }

    pub fn install() -> io::Result<()> {
        for number in [SIGINT, SIGTERM] {
            // SAFETY: the process-lifetime handler only increments a lock-free counter.
            // The prior disposition can be SIG_DFL, SIG_IGN or SIG_ERR, not a fn.
            if unsafe { signal(number, stop) } == SIG_ERR {
                return Err(io::Error::last_os_error());
            }
        }
        Ok(())
    }

    pub(super) struct Group {
        id: i32,
        #[cfg(target_os = "linux")]
        leader: Option<linux::Process>,
    }

    impl Group {
        pub(super) fn attach(child: &Child) -> io::Result<Self> {
            let id = i32::try_from(child.id()).map_err(io::Error::other)?;
            // SAFETY: only accept the fresh group from Command::process_group(0).
            // In particular, kill(0, ...) and kill(-1, ...) must be impossible.
            if id <= 1 || unsafe { getpgid(id) } != id {
                return Err(io::Error::other("worker must lead its own process group"));
            }
            Ok(Self {
                id,
                #[cfg(target_os = "linux")]
                leader: linux::Process::open(id),
            })
        }

        pub(super) fn end_descendants(&self) -> bool {
            #[cfg(target_os = "linux")]
            if let Some(leader) = &self.leader {
                return leader.end_descendants();
            }
            false // No safe way to walk and signal individual descendants.
        }

        pub(super) fn terminate(&self, _swept: bool) -> bool {
            #[cfg(target_os = "linux")]
            if let Some(leader) = &self.leader {
                const ESRCH: i32 = 3;
                if _swept && leader.exited() {
                    return true;
                }
                if leader.freeze() {
                    if leader.end_descendants() && leader.kill() {
                        return true;
                    }
                } else if io::Error::last_os_error().raw_os_error() == Some(ESRCH)
                    // SAFETY: query only. If the PID was reused, never target its new group.
                    && unsafe { getpgid(self.id) } >= 0
                {
                    return false;
                }
            }
            // SAFETY: attach verified this private group. Its ID remains reserved
            // while any member survives, even after the worker has been reaped.
            unsafe { kill(-self.id, SIGKILL) == 0 }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::os::unix::process::CommandExt;
    #[cfg(windows)]
    use std::os::windows::process::CommandExt;
    use std::{
        env,
        io::{Read, Write},
        process::{ChildStdin, Command, Stdio},
        sync::mpsc,
        thread,
        time::Duration,
    };

    const ROLE: &str = "VOLTD_LIFECYCLE_TEST_CHILD";
    const TIMEOUT: Duration = Duration::from_secs(5);

    fn fixture(role: &str) -> Command {
        let mut command = Command::new(env::current_exe().unwrap());
        command
            .args(["--nocapture", "lifecycle_fixture"])
            .env(ROLE, role)
            .stdout(Stdio::null());
        command
    }

    fn isolated(role: &str) -> Command {
        let mut command = fixture(role);
        #[cfg(unix)]
        command.process_group(0);
        #[cfg(windows)]
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW: private console.
        command
    }

    // Only a subprocess changes signal handlers. The tree fixture's leaf
    // holds stderr open until killed, or until the test closes its stdin
    // (including on a failed assertion). No PID files or process scans.
    #[test]
    fn lifecycle_fixture_can_exit_gracefully() {
        let Ok(role) = env::var(ROLE) else {
            let mut worker = isolated("worker")
                .stdin(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            let _tree = Tree::attach(&worker).unwrap();
            worker.stdin.as_mut().unwrap().write_all(b"!").unwrap();
            // wait closes stdin. The leaf, its parent and the worker can all drain.
            assert!(worker.wait().unwrap().success());
            return;
        };
        match role.as_str() {
            "worker" | "detached" => {
                io::stdin().read_exact(&mut [0]).unwrap(); // bootstrap
                let mut child = fixture("middle");
                if role == "detached" {
                    #[cfg(unix)]
                    child.process_group(0);
                    #[cfg(windows)]
                    child.creation_flags(8); // DETACHED_PROCESS
                }
                assert!(child.status().unwrap().success());
            }
            "tree" => {
                io::stdin().read_exact(&mut [0]).unwrap();
                assert!(fixture("launcher").status().unwrap().success());
                // The orphan's parent is gone. Keep an ordinary child and a
                // detached subtree alive until the daemon ends them.
                let mut plain = fixture("sleeper").spawn().unwrap();
                let mut detached = fixture("middle");
                #[cfg(unix)]
                detached.process_group(0);
                #[cfg(windows)]
                detached.creation_flags(8);
                let mut middle = detached.spawn().unwrap();
                assert!(!plain.wait().unwrap().success());
                assert!(!middle.wait().unwrap().success());
                io::stderr().write_all(b"D").unwrap();
                // The test controls the instant of worker exit after the sweep.
                thread::park_timeout(TIMEOUT * 2);
            }
            "launcher" => {
                // Deliberate orphan: the outer test owns its stdin until cleanup.
                #[allow(clippy::zombie_processes)]
                let _orphan = fixture("orphan").spawn().unwrap();
            }
            "orphan" | "sleeper" | "leaf" => {
                #[cfg(windows)]
                if role == "leaf" {
                    #[link(name = "kernel32")]
                    unsafe extern "system" {
                        fn GetConsoleWindow() -> *mut std::ffi::c_void;
                    }
                    // SAFETY: query only this fixture's console before signaling readiness.
                    assert!(unsafe { GetConsoleWindow() }.is_null());
                }
                let marker = match role.as_str() {
                    "orphan" => b"O",
                    "sleeper" => b"P",
                    _ => b"!",
                };
                io::stderr().write_all(marker).unwrap();
                let _ = io::stdin().read_exact(&mut [0]);
                io::stderr().write_all(marker).unwrap();
            }
            "middle" => {
                // A DETACHED_PROCESS middle has no console to inherit. Its
                // child would otherwise open a new Windows Terminal window.
                let mut leaf = fixture("leaf");
                #[cfg(windows)]
                leaf.creation_flags(0x08000000); // CREATE_NO_WINDOW
                assert!(leaf.status().unwrap().success());
            }
            event => {
                install().unwrap();
                assert!(!stopping());
                for count in 1..=2 {
                    deliver(event.parse().unwrap());
                    let start = std::time::Instant::now();
                    while signal_count() < count {
                        assert!(
                            start.elapsed() < TIMEOUT,
                            "missing shutdown request {count}"
                        );
                        thread::sleep(Duration::from_millis(10));
                    }
                    assert_eq!(signal_count(), count);
                    assert!(stopping());
                }
            }
        }
    }

    #[cfg(unix)]
    fn deliver(signal: i32) {
        unsafe extern "C" {
            fn raise(signal: i32) -> i32;
        }
        // SAFETY: deliver only to the current synthetic process.
        assert_eq!(unsafe { raise(signal) }, 0);
    }

    #[cfg(windows)]
    fn deliver(event: u32) {
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetConsoleProcessList(ids: *mut u32, count: u32) -> u32;
            fn GenerateConsoleCtrlEvent(event: u32, group: u32) -> i32;
        }
        if event == 2 {
            // CTRL_CLOSE_EVENT can't be generated. Exercise its callback on
            // another thread, as Windows would, without closing a real console.
            thread::spawn(move || platform::control(event));
            return;
        }
        let mut pid = 0;
        // SAFETY: generate events only on this fixture's private console.
        unsafe {
            assert_eq!(GetConsoleProcessList(&mut pid, 1), 1);
            assert_eq!(pid, std::process::id());
            assert_ne!(GenerateConsoleCtrlEvent(event, 0), 0);
        }
    }

    #[test]
    fn counts_repeated_shutdown_requests_instead_of_exiting() {
        #[cfg(unix)]
        let events = ["2", "15"];
        #[cfg(windows)]
        let events = ["0", "1", "2"];
        for event in events {
            let status = isolated(event).status().unwrap();
            assert!(status.success(), "event {event}: {status}");
        }
    }

    fn start(role: &str) -> (Child, Tree, ChildStdin, mpsc::Receiver<u8>) {
        let mut worker = isolated(role)
            .stdin(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let tree = Tree::attach(&worker).unwrap();
        let mut input = worker.stdin.take().unwrap();
        let output = worker.stderr.take().unwrap();
        let (send, received) = mpsc::channel();
        thread::spawn(move || {
            for byte in io::BufReader::new(output).bytes() {
                if send.send(byte.unwrap()).is_err() {
                    break;
                }
            }
        });
        input.write_all(b"!").unwrap();
        (worker, tree, input, received)
    }

    fn check_tree(role: &str, crash: bool) {
        let (mut worker, tree, input, received) = start(role);
        assert_eq!(received.recv_timeout(TIMEOUT).unwrap(), b'!');
        assert!(worker.try_wait().unwrap().is_none());
        if crash {
            worker.kill().unwrap();
            worker.wait().unwrap();
            assert!(!tree.end_descendants());
            drop(tree);
        } else {
            assert!(tree.terminate());
        }
        let ended = received.recv_timeout(TIMEOUT);
        drop(input);
        let status = worker.wait().unwrap();
        assert_eq!(
            ended,
            Err(mpsc::RecvTimeoutError::Disconnected),
            "worker descendant survived"
        );
        assert!(!status.success());
    }

    #[test]
    fn force_stop_ends_worker_and_descendants() {
        check_tree("worker", false);
    }

    #[test]
    fn crash_cleanup_ends_descendants_even_after_wait() {
        check_tree("worker", true);
    }

    #[cfg(any(
        windows,
        all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )
    ))]
    #[test]
    fn force_stop_reaches_a_child_outside_the_worker_group() {
        check_tree("detached", false);
    }

    // #1616 and daemon-worker-process: membership in a worker's private
    // group (or Windows Job) outlasts ancestry. A confirmed sweep must not
    // kill the orphan, including when the guard is released after wait.
    #[cfg(any(
        windows,
        all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )
    ))]
    fn check_orphan(force: bool) {
        let (mut worker, tree, input, received) = start("tree");
        let read = || received.recv_timeout(TIMEOUT);
        let mut ready = [read().unwrap(), read().unwrap(), read().unwrap()];
        ready.sort();
        assert_eq!(&ready, b"!OP");
        if force {
            assert!(tree.terminate());
        } else {
            assert!(tree.end_descendants());
            assert_eq!(read(), Ok(b'D'), "worker could not acknowledge the sweep");
            assert!(worker.try_wait().unwrap().is_none());
            worker.kill().unwrap(); // exit after worker_exit_result
        }
        worker.wait().unwrap();
        tree.terminate(); // current registry calls this even after observing exit
        drop(tree);
        drop(input);
        assert_eq!(read(), Ok(b'O'), "orphan did not survive");
        assert_eq!(read(), Err(mpsc::RecvTimeoutError::Disconnected));
    }

    #[cfg(any(
        windows,
        all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )
    ))]
    #[test]
    fn worker_exit_spares_an_orphan_in_the_same_group() {
        check_orphan(false);
    }

    #[cfg(any(
        windows,
        all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )
    ))]
    #[test]
    fn force_stop_spares_an_orphan_in_the_same_group() {
        check_orphan(true);
    }

    #[cfg(any(
        windows,
        all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )
    ))]
    #[test]
    fn a_swept_worker_can_finish_or_still_be_forced_to_exit() {
        for force in [false, true] {
            let mut worker = isolated("leaf")
                .stdin(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            let tree = Tree::attach(&worker).unwrap();
            assert!(tree.end_descendants());
            if force {
                assert!(tree.terminate());
            }
            // wait closes stdin, allowing the graceful worker to finish.
            assert_eq!(worker.wait().unwrap().success(), !force);
            assert!(!tree.end_descendants());
        }
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_worker_without_its_own_group() {
        let mut child = fixture("leaf")
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let result = Tree::attach(&child);
        child.wait().unwrap();
        if let Ok(tree) = result {
            std::mem::forget(tree); // Never signal the test runner's group.
            panic!("accepted a shared group");
        }
    }
}
