use super::{Node, Owner, Process};
use std::{
    fs, io,
    os::windows::{
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle},
    },
    path::Path,
};

#[repr(C)]
#[derive(Default)]
struct ByHandleFileInformation {
    attributes: u32,
    times: [u32; 6],
    volume: u32,
    size: [u32; 2],
    links: u32,
    index_high: u32,
    index_low: u32,
}

#[repr(C)]
#[derive(Default)]
struct FileBasicInfo {
    creation: i64,
    access: i64,
    write: i64,
    change: i64,
    attributes: u32,
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> RawHandle;
    fn WaitForSingleObject(process: RawHandle, timeout: u32) -> u32;
    fn GetProcessTimes(
        process: RawHandle,
        creation: *mut u64,
        exit: *mut u64,
        kernel: *mut u64,
        user: *mut u64,
    ) -> i32;
    fn GetFileInformationByHandle(file: RawHandle, info: *mut ByHandleFileInformation) -> i32;
    fn GetFileInformationByHandleEx(
        file: RawHandle,
        class: u32,
        info: *mut FileBasicInfo,
        len: u32,
    ) -> i32;
}

// FILETIME counts 100 ns intervals since 1601.
const UNIX_EPOCH_MS: i64 = 11_644_473_600_000;

pub(super) fn inspect(pid: u32) -> Process {
    const SYNCHRONIZE: u32 = 0x0010_0000;
    const QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    // SAFETY: only query and wait on one process handle. Nothing is signalled.
    let raw = unsafe { OpenProcess(SYNCHRONIZE | QUERY_LIMITED_INFORMATION, 0, pid) };
    if raw.is_null() {
        return if io::Error::last_os_error().raw_os_error() == Some(87) {
            Process::Gone // ERROR_INVALID_PARAMETER for a nonexistent positive PID.
        } else {
            Process::Unknown
        };
    }
    // SAFETY: the non-null handle is ours, and all FILETIME outputs are live,
    // aligned eight-byte buffers (Windows is little-endian).
    unsafe {
        let handle = OwnedHandle::from_raw_handle(raw);
        let (mut creation, mut exit, mut kernel, mut user) = (0, 0, 0, 0);
        match WaitForSingleObject(handle.as_raw_handle(), 0) {
            0 => Process::Gone,
            258 if GetProcessTimes(
                handle.as_raw_handle(),
                &mut creation,
                &mut exit,
                &mut kernel,
                &mut user,
            ) != 0 =>
            {
                Process::Started((creation / 10_000) as i64 - UNIX_EPOCH_MS)
            }
            _ => Process::Unknown,
        }
    }
}

pub(super) fn mark(path: &Path, expected: &fs::Metadata) -> io::Result<()> {
    // Deny FILE_SHARE_DELETE just while confirming and marking this directory,
    // so a replacement lock cannot receive a delayed recovery's marker.
    let dir = fs::OpenOptions::new()
        .access_mode(0x80)
        .custom_flags(0x0220_0000)
        .share_mode(3)
        .open(path)?;
    let current = dir.metadata()?;
    if !current.is_dir()
        || current.modified()? != expected.modified()?
        || Owner::read(path)?.is_some()
    {
        return Err(io::ErrorKind::WouldBlock.into());
    }
    fs::create_dir(path.join(".stale-claim"))
}

pub(super) fn node(path: &Path) -> io::Result<Node> {
    // Stable MetadataExt lacks both file ID and change time. Open the node
    // itself (including directories), never the target of a reparse point.
    let file = fs::OpenOptions::new()
        .access_mode(0x80) // FILE_READ_ATTRIBUTES
        .custom_flags(0x0220_0000) // BACKUP_SEMANTICS | OPEN_REPARSE_POINT
        .open(path)?;
    let mut info = ByHandleFileInformation::default();
    let mut basic = FileBasicInfo::default();
    // SAFETY: both queries use one live handle and matching Win32 output
    // layouts. Information class 0 is FileBasicInfo.
    unsafe {
        if GetFileInformationByHandle(file.as_raw_handle(), &mut info) == 0
            || GetFileInformationByHandleEx(
                file.as_raw_handle(),
                0,
                &mut basic,
                size_of::<FileBasicInfo>() as u32,
            ) == 0
        {
            return Err(io::Error::last_os_error());
        }
    }
    if info.attributes & 0x400 != 0 {
        return Err(io::ErrorKind::InvalidData.into()); // FILE_ATTRIBUTE_REPARSE_POINT
    }
    Ok(Node {
        dev: u64::from(info.volume),
        ino: (u64::from(info.index_high) << 32) | u64::from(info.index_low),
        mode: if info.attributes & 1 != 0 {
            0o100444
        } else {
            0o100666
        },
        size: (u64::from(info.size[0]) << 32) | u64::from(info.size[1]),
        created: basic.creation / 10_000 - UNIX_EPOCH_MS,
        changed: basic.change / 10_000 - UNIX_EPOCH_MS,
    })
}
