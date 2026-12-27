use std::ffi::{CStr, c_char, c_void};
use std::io::{self, Read, Write};
use std::mem::MaybeUninit;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::ptr::{self, null_mut};
use std::sync::{Arc, Mutex};

pub struct Listener {
    path: String,
    pending: Mutex<OwnedHandle>,
}

impl Listener {
    pub fn bind(path: &str) -> io::Result<Self> {
        if path.contains('\0')
            || !(path.starts_with(r"\\.\pipe\") || path.starts_with(r"\\?\pipe\"))
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "expected a local pipe name",
            ));
        }
        Ok(Self {
            path: path.to_owned(),
            pending: Mutex::new(create_pipe(path, true)?),
        })
    }

    pub fn accept(&self) -> io::Result<Stream> {
        let mut pending = self.pending.lock().unwrap();
        loop {
            let result = perform(&pending, Operation::Connect);
            // Keep the name and its ACL continuously owned, even if the peer already left.
            let pipe = std::mem::replace(&mut *pending, create_pipe(&self.path, false)?);
            if let Err(error) = result {
                match error.raw_os_error() {
                    Some(ERROR_PIPE_CONNECTED) => {} // Connected before ConnectNamedPipe.
                    Some(ERROR_NO_DATA | ERROR_BROKEN_PIPE) => continue,
                    _ => return Err(error),
                }
            }
            return Ok(Stream(Arc::new(pipe)));
        }
    }
}

fn create_pipe(path: &str, first: bool) -> io::Result<OwnedHandle> {
    let name: Vec<u16> = path.encode_utf16().chain([0]).collect();
    // Windows applies the security descriptor to the pipe, not individual instances.
    let security = first.then(SecurityAttributes::private).transpose()?;
    let flags = PIPE_ACCESS_DUPLEX
        | FILE_FLAG_OVERLAPPED
        | if first {
            FILE_FLAG_FIRST_PIPE_INSTANCE
        } else {
            0
        };
    // SAFETY: the terminated name and optional descriptor outlive the call. Byte
    // type, byte read mode and blocking wait are all zero-valued mode flags.
    let handle = unsafe {
        CreateNamedPipeW(
            name.as_ptr(),
            flags,
            PIPE_REJECT_REMOTE_CLIENTS,
            PIPE_UNLIMITED_INSTANCES,
            65536,
            65536,
            0,
            security.as_ref().map_or(ptr::null(), ptr::from_ref),
        )
    };
    if handle == -1isize as RawHandle {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: CreateNamedPipeW returned a new handle owned by this instance.
    Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
}

pub struct Stream(Arc<OwnedHandle>);

impl Stream {
    pub fn try_clone(&self) -> io::Result<Self> {
        Ok(Self(Arc::clone(&self.0)))
    }

    pub fn shutdown(&self) {
        // SAFETY: all clones retain this server handle. Disconnect also prevents
        // new I/O on this instance from blocking after the cancellation.
        unsafe {
            CancelIoEx(self.0.as_raw_handle(), null_mut());
            DisconnectNamedPipe(self.0.as_raw_handle());
        }
    }
}

impl Read for Stream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        match perform(&self.0, Operation::Read(buf)) {
            Err(e)
                if matches!(
                    e.raw_os_error(),
                    Some(ERROR_BROKEN_PIPE | ERROR_NO_DATA | ERROR_PIPE_NOT_CONNECTED)
                ) =>
            {
                Ok(0)
            }
            result => result,
        }
    }
}

impl Write for Stream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        perform(&self.0, Operation::Write(buf))
    }

    fn flush(&mut self) -> io::Result<()> {
        // No userspace buffering. FlushFileBuffers would wait for the peer to read.
        Ok(())
    }
}

enum Operation<'a> {
    Connect,
    Read(&'a mut [u8]),
    Write(&'a [u8]),
}

// A synchronous pipe handle serializes reads and writes. Give each operation its
// own manual-reset event so callers can block independently in both directions.
fn perform(pipe: &OwnedHandle, operation: Operation<'_>) -> io::Result<usize> {
    // SAFETY: unnamed event with default security and no inherited handles.
    let event = unsafe { CreateEventW(ptr::null(), 1, 0, ptr::null()) };
    if event.is_null() {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: CreateEventW returned a newly owned handle.
    let event = unsafe { OwnedHandle::from_raw_handle(event) };
    let mut state = Overlapped {
        internal: [0; 2],
        offset: [0; 2],
        event: event.as_raw_handle(),
    };
    let pending = &raw mut state;
    let handle = pipe.as_raw_handle();
    // SAFETY: the pipe, event, OVERLAPPED and borrowed buffer stay live and
    // untouched until completion. Even cancellation must finish before return.
    unsafe {
        let started = match operation {
            Operation::Connect => ConnectNamedPipe(handle, pending),
            Operation::Read(buf) => {
                let len = buf.len().min(u32::MAX as usize) as u32;
                ReadFile(handle, buf.as_mut_ptr(), len, null_mut(), pending)
            }
            Operation::Write(buf) => {
                let len = buf.len().min(u32::MAX as usize) as u32;
                WriteFile(handle, buf.as_ptr(), len, null_mut(), pending)
            }
        };
        if started == 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(ERROR_IO_PENDING) {
                return Err(error);
            }
        }
        let mut transferred = 0;
        if GetOverlappedResult(handle, pending, &mut transferred, 1) == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(transferred as usize)
    }
}

#[repr(C)]
struct SecurityAttributes {
    size: u32,
    descriptor: *mut c_void,
    inherit: i32,
}

impl SecurityAttributes {
    fn private() -> io::Result<Self> {
        // An elevated token's default owner can be Administrators. Use its user
        // SID explicitly so the same user's ordinary Node clients can connect.
        const CURRENT_PROCESS_TOKEN: RawHandle = -4isize as RawHandle;
        const TOKEN_USER: u32 = 1;
        const SDDL_REVISION_1: u32 = 1;
        let mut token = [MaybeUninit::<*mut c_void>::uninit(); 24];
        let capacity = size_of_val(&token) as u32;
        let mut size = 0;
        let mut sid = null_mut();
        let mut descriptor = null_mut();
        // SAFETY: TOKEN_USER starts with PSID. The pointer-aligned buffer holds
        // the header (<=16 bytes) and SECURITY_MAX_SID_SIZE (68 bytes). Both
        // conversions allocate with LocalAlloc; the SID string is ASCII.
        unsafe {
            if GetTokenInformation(
                CURRENT_PROCESS_TOKEN,
                TOKEN_USER,
                token.as_mut_ptr().cast(),
                capacity,
                &mut size,
            ) == 0
                || ConvertSidToStringSidA(token[0].assume_init(), &mut sid) == 0
            {
                return Err(io::Error::last_os_error());
            }
            let user = CStr::from_ptr(sid).to_string_lossy().into_owned();
            LocalFree(sid.cast());
            let sddl = format!("O:{user}D:P(A;;GA;;;{user})(A;;GA;;;SY)\0");
            if ConvertStringSecurityDescriptorToSecurityDescriptorA(
                sddl.as_ptr().cast(),
                SDDL_REVISION_1,
                &mut descriptor,
                null_mut(),
            ) == 0
            {
                return Err(io::Error::last_os_error());
            }
        }
        Ok(Self {
            size: size_of::<Self>() as u32,
            descriptor,
            inherit: 0,
        })
    }
}

impl Drop for SecurityAttributes {
    fn drop(&mut self) {
        // SAFETY: private() transferred ownership of the converted descriptor.
        unsafe {
            LocalFree(self.descriptor);
        }
    }
}

#[repr(C)]
struct Overlapped {
    internal: [usize; 2],
    offset: [u32; 2],
    event: RawHandle,
}

const PIPE_ACCESS_DUPLEX: u32 = 3;
const FILE_FLAG_OVERLAPPED: u32 = 0x40000000;
const FILE_FLAG_FIRST_PIPE_INSTANCE: u32 = 0x00080000;
const PIPE_REJECT_REMOTE_CLIENTS: u32 = 8;
const PIPE_UNLIMITED_INSTANCES: u32 = 255;
const ERROR_BROKEN_PIPE: i32 = 109;
const ERROR_NO_DATA: i32 = 232;
const ERROR_PIPE_NOT_CONNECTED: i32 = 233;
const ERROR_PIPE_CONNECTED: i32 = 535;
const ERROR_IO_PENDING: i32 = 997;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateNamedPipeW(
        name: *const u16,
        flags: u32,
        mode: u32,
        instances: u32,
        output: u32,
        input: u32,
        timeout: u32,
        security: *const SecurityAttributes,
    ) -> RawHandle;
    fn ConnectNamedPipe(pipe: RawHandle, state: *mut Overlapped) -> i32;
    fn DisconnectNamedPipe(pipe: RawHandle) -> i32;
    fn CreateEventW(
        security: *const SecurityAttributes,
        manual: i32,
        set: i32,
        name: *const u16,
    ) -> RawHandle;
    fn ReadFile(
        pipe: RawHandle,
        buf: *mut u8,
        len: u32,
        read: *mut u32,
        state: *mut Overlapped,
    ) -> i32;
    fn WriteFile(
        pipe: RawHandle,
        buf: *const u8,
        len: u32,
        written: *mut u32,
        state: *mut Overlapped,
    ) -> i32;
    fn GetOverlappedResult(
        pipe: RawHandle,
        state: *mut Overlapped,
        count: *mut u32,
        wait: i32,
    ) -> i32;
    fn CancelIoEx(pipe: RawHandle, state: *mut Overlapped) -> i32;
    fn LocalFree(memory: *mut c_void) -> *mut c_void;
}

#[link(name = "advapi32")]
unsafe extern "system" {
    fn GetTokenInformation(
        token: RawHandle,
        class: u32,
        buf: *mut c_void,
        size: u32,
        needed: *mut u32,
    ) -> i32;
    fn ConvertSidToStringSidA(sid: *mut c_void, text: *mut *mut c_char) -> i32;
    fn ConvertStringSecurityDescriptorToSecurityDescriptorA(
        text: *const c_char,
        revision: u32,
        descriptor: *mut *mut c_void,
        size: *mut u32,
    ) -> i32;
}
