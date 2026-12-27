use super::{MAX_PROCESSES, SIGNALS, SWEEP_TIMEOUT};
use std::{
    collections::HashMap,
    ffi::c_void,
    io,
    os::windows::io::{AsHandle, AsRawHandle, FromRawHandle, OwnedHandle, RawHandle},
    process::Child,
    ptr,
    sync::atomic::Ordering,
    time::Instant,
};

#[repr(C)]
struct JobIds {
    assigned: u32,
    count: u32,
    ids: [usize; MAX_PROCESSES],
}

#[repr(C)]
#[derive(Default)]
struct ProcessBasicInformation {
    exit_status: i32,
    peb: *mut c_void,
    affinity: usize,
    priority: i32,
    pid: usize,
    parent: usize,
}

#[link(name = "ntdll")]
unsafe extern "system" {
    fn NtQueryInformationProcess(
        process: RawHandle,
        class: i32,
        info: *mut ProcessBasicInformation,
        size: u32,
        returned: *mut u32,
    ) -> i32;
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn SetConsoleCtrlHandler(handler: Option<extern "system" fn(u32) -> i32>, add: i32) -> i32;
    fn Sleep(milliseconds: u32);
    fn CreateJobObjectW(attributes: *const c_void, name: *const u16) -> RawHandle;
    fn AssignProcessToJobObject(job: RawHandle, process: RawHandle) -> i32;
    fn TerminateJobObject(job: RawHandle, code: u32) -> i32;
    fn QueryInformationJobObject(
        job: RawHandle,
        class: i32,
        info: *mut JobIds,
        size: u32,
        returned: *mut u32,
    ) -> i32;
    fn IsProcessInJob(process: RawHandle, job: RawHandle, member: *mut i32) -> i32;
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> RawHandle;
    fn WaitForSingleObject(process: RawHandle, timeout: u32) -> u32;
    fn GetProcessTimes(
        process: RawHandle,
        creation: *mut u64,
        exit: *mut u64,
        kernel: *mut u64,
        user: *mut u64,
    ) -> i32;
    fn TerminateProcess(process: RawHandle, code: u32) -> i32;
}

pub(super) extern "system" fn control(event: u32) -> i32 {
    if !matches!(event, 0 | 1 | 2 | 5 | 6) {
        return 0;
    }
    SIGNALS.fetch_add(1, Ordering::Relaxed);
    if matches!(event, 2 | 5 | 6) {
        // Returning from close/logoff/shutdown would terminate the process
        // immediately. Let main exit, subject to Windows' limit.
        // SAFETY: only the dedicated console handler thread blocks.
        unsafe { Sleep(u32::MAX) };
    }
    1
}

pub fn install() -> io::Result<()> {
    // SAFETY: register a process-lifetime callback and clear any inherited
    // ignore-Ctrl+C setting (e.g. from CREATE_NEW_PROCESS_GROUP).
    if unsafe {
        SetConsoleCtrlHandler(Some(control), 1) == 0 || SetConsoleCtrlHandler(None, 0) == 0
    } {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

struct Process {
    handle: OwnedHandle,
    id: usize,
    created: u64,
}

impl Process {
    fn new(handle: OwnedHandle, id: usize) -> io::Result<Self> {
        let (mut created, mut exit, mut kernel, mut user) = (0, 0, 0, 0);
        // SAFETY: the live handle grants query access; these are four aligned
        // eight-byte FILETIME outputs (little endian, 100 ns units).
        if unsafe {
            GetProcessTimes(
                handle.as_raw_handle(),
                &mut created,
                &mut exit,
                &mut kernel,
                &mut user,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            handle,
            id,
            created,
        })
    }

    fn running(&self) -> bool {
        // SAFETY: the process handle grants SYNCHRONIZE. WAIT_TIMEOUT means live.
        unsafe { WaitForSingleObject(self.handle.as_raw_handle(), 0) == 258 }
    }

    fn kill(&self) -> bool {
        // SAFETY: this held identity grants PROCESS_TERMINATE.
        unsafe { TerminateProcess(self.handle.as_raw_handle(), 1) != 0 }
    }
}

pub(super) struct Group {
    job: OwnedHandle,
    worker: Process,
}

impl Group {
    pub(super) fn attach(child: &Child) -> io::Result<Self> {
        let worker = Process::new(child.as_handle().try_clone_to_owned()?, child.id() as usize)?;
        // SAFETY: create an unnamed, non-inheritable job and retain its only
        // handle. No kill-on-close: both daemon loss and a confirmed sweep
        // must leave processes that left the worker tree alone.
        let job = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
        if job.is_null() {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: the job is newly owned and the child handle is borrowed.
        let job = unsafe { OwnedHandle::from_raw_handle(job) };
        if unsafe { AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self { job, worker })
    }

    // Restrict the walk to the private Job, including DETACHED_PROCESS. Job
    // membership alone is not ancestry: a dead parent's child remains a member.
    fn children(&self, deadline: Instant, limit: usize) -> Option<HashMap<usize, Vec<Process>>> {
        const JOB_OBJECT_BASIC_PROCESS_ID_LIST: i32 = 3;
        const PROCESS_QUERY_INFORMATION: u32 = 0x0400;
        const PROCESS_TERMINATE: u32 = 1;
        const SYNCHRONIZE: u32 = 0x0010_0000;
        let job = self.job.as_raw_handle();
        let mut list = JobIds {
            assigned: 0,
            count: 0,
            ids: [0; MAX_PROCESSES],
        };
        // SAFETY: JobIds is JOBOBJECT_BASIC_PROCESS_ID_LIST with space for
        // MAX_PROCESSES entries. A truncated list cannot confirm a sweep.
        if unsafe {
            QueryInformationJobObject(
                job,
                JOB_OBJECT_BASIC_PROCESS_ID_LIST,
                &mut list,
                size_of::<JobIds>() as u32,
                ptr::null_mut(),
            )
        } == 0
            || list.assigned != list.count
            || list.count as usize > limit
        {
            return None;
        }
        let mut children: HashMap<usize, Vec<Process>> = HashMap::new();
        for &id in list.ids.get(..list.count as usize)? {
            if id == self.worker.id {
                continue;
            }
            if Instant::now() >= deadline {
                return None;
            }
            // SAFETY: a non-null handle is newly owned and non-inheritable.
            let access = PROCESS_QUERY_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE;
            let raw = unsafe { OpenProcess(access, 0, u32::try_from(id).ok()?) };
            if raw.is_null() {
                if io::Error::last_os_error().raw_os_error() == Some(87) {
                    continue; // ERROR_INVALID_PARAMETER: gone since the snapshot.
                }
                return None;
            }
            let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
            let mut member = 0;
            // SAFETY: confirm membership on the opened handle, not a PID that
            // may have been reused since QueryInformationJobObject.
            if unsafe { IsProcessInJob(raw, job, &mut member) } == 0 {
                return None;
            }
            if member == 0 {
                continue;
            }
            let process = Process::new(handle, id).ok()?;
            // SAFETY: the handle was opened with SYNCHRONIZE. Only a
            // signalled handle proves this job member can be skipped.
            match unsafe { WaitForSingleObject(raw, 0) } {
                0 => continue,
                258 => (),
                _ => return None,
            }
            let mut info = ProcessBasicInformation::default();
            // SAFETY: class 0 queries PROCESS_BASIC_INFORMATION on this exact
            // handle. The parent ID cannot change after creation on Windows.
            if unsafe {
                NtQueryInformationProcess(
                    raw,
                    0,
                    &mut info,
                    size_of::<ProcessBasicInformation>() as u32,
                    ptr::null_mut(),
                )
            } < 0
                || info.pid != id
            {
                return None;
            }
            children.entry(info.parent).or_default().push(process);
        }
        Some(children)
    }

    fn sweep(&self) -> bool {
        let deadline = Instant::now() + SWEEP_TIMEOUT;
        let mut held = Vec::new();
        // Keep ended parents pinned through the final scan: their children
        // may have started between the preceding snapshot and termination.
        for _ in 0..8 {
            let Some(mut children) = self.children(deadline, MAX_PROCESSES - held.len()) else {
                return false;
            };
            let start = held.len();
            let mut index = 0;
            while index <= held.len() {
                let parent = if index == 0 {
                    &self.worker
                } else {
                    &held[index - 1]
                };
                if let Some(next) = children.remove(&parent.id) {
                    // An older child names a previous owner of its parent's ID.
                    let created = parent.created;
                    held.extend(next.into_iter().filter(|child| child.created >= created));
                }
                index += 1;
            }
            if held.len() == start {
                return true;
            }
            for child in held[start..].iter().rev() {
                child.kill();
            }
            for child in &held[start..] {
                let left = deadline.saturating_duration_since(Instant::now());
                // SAFETY: held SYNCHRONIZE handle; all waits share one deadline.
                if unsafe {
                    WaitForSingleObject(child.handle.as_raw_handle(), left.as_millis() as u32)
                } != 0
                {
                    return false;
                }
            }
        }
        false
    }

    pub(super) fn end_descendants(&self) -> bool {
        self.worker.running() && self.sweep() && self.worker.running()
    }

    pub(super) fn terminate(&self, swept: bool) -> bool {
        if self.worker.running() {
            // Stop new launches first. The held worker still anchors the walk.
            if self.worker.kill() && self.sweep() {
                return true;
            }
        } else if swept {
            return true;
        }
        // SAFETY: after a crash or incomplete sweep only, recover the private job.
        unsafe { TerminateJobObject(self.job.as_raw_handle(), 1) != 0 }
    }
}
