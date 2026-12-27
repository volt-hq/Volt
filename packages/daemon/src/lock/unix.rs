use super::{Node, Process};
use crate::instance;
use std::{
    fs, io,
    os::{fd::AsRawFd, unix::fs::MetadataExt},
    path::Path,
    process::Command,
    time::UNIX_EPOCH,
};

fn gone(pid: u32) -> bool {
    unsafe extern "C" {
        fn kill(pid: i32, signal: i32) -> i32;
    }
    // SAFETY: the owner parser accepts only positive signed PIDs. Signal zero
    // probes existence; only ESRCH is conclusive, not a permission error.
    unsafe { kill(pid as i32, 0) < 0 && io::Error::last_os_error().raw_os_error() == Some(3) }
}

// POSIX ps etime: [[dd-]hh:]mm:ss, rounded to whole seconds.
fn elapsed(text: &str) -> Option<i64> {
    let (days, clock) = text.trim().split_once('-').unwrap_or(("0", text.trim()));
    let (time, seconds) = clock.rsplit_once(':')?;
    let (hours, minutes) = time.split_once(':').unwrap_or(("0", time));
    let days = days.parse::<u32>().ok()?;
    let hours = hours.parse::<u8>().ok()?;
    let minutes = minutes.parse::<u8>().ok()?;
    let seconds = seconds.parse::<u8>().ok()?;
    if hours >= 24 || minutes >= 60 || seconds >= 60 {
        return None;
    }
    Some(
        1000 * (86400 * i64::from(days)
            + 3600 * i64::from(hours)
            + 60 * i64::from(minutes)
            + i64::from(seconds)),
    )
}

pub(super) fn inspect(pid: u32) -> Process {
    if gone(pid) {
        return Process::Gone;
    }
    // Like process-identity.ts, use elapsed time on both macOS and Linux.
    // Measure before the query so a delayed ps cannot make a PID look newer.
    let before = instance::now();
    let age = Command::new("/bin/ps")
        .env_clear()
        .env("LC_ALL", "C")
        .args(["-p", &pid.to_string(), "-o", "etime="])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| elapsed(std::str::from_utf8(&output.stdout).ok()?));
    match age {
        Some(ms) if before > ms => Process::Started(before - ms),
        _ if gone(pid) => Process::Gone,
        _ => Process::Unknown,
    }
}

pub(super) fn mark(path: &Path, expected: &fs::Metadata) -> io::Result<()> {
    #[cfg(any(
        target_vendor = "apple",
        target_os = "freebsd",
        target_os = "dragonfly"
    ))]
    type Mode = u16;
    #[cfg(not(any(
        target_vendor = "apple",
        target_os = "freebsd",
        target_os = "dragonfly"
    )))]
    type Mode = u32;
    unsafe extern "C" {
        fn mkdirat(dir: i32, name: *const std::ffi::c_char, mode: Mode) -> i32;
    }
    // A delayed recovery must not put its marker into a replacement lock.
    let dir = fs::File::open(path)?;
    let current = dir.metadata()?;
    if current.dev() != expected.dev() || current.ino() != expected.ino() {
        return Err(io::ErrorKind::WouldBlock.into());
    }
    // SAFETY: the directory stays open through the call and the name is a
    // constant NUL-terminated component, relative to that exact directory.
    if unsafe { mkdirat(dir.as_raw_fd(), c".stale-claim".as_ptr(), 0o700) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub(super) fn node(path: &Path) -> io::Result<Node> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_dir() && !meta.is_file() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let changed = meta.ctime() * 1000 + meta.ctime_nsec() / 1_000_000;
    let created = meta
        .created()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(changed, |d| d.as_millis() as i64);
    Ok(Node {
        dev: meta.dev(),
        ino: meta.ino(),
        mode: meta.mode(),
        size: meta.len(),
        created,
        changed,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_posix_elapsed_times() {
        assert_eq!(elapsed(" 05:09\n"), Some(309_000));
        assert_eq!(elapsed("01:00:00"), Some(3_600_000));
        assert_eq!(elapsed("2-03:04:05"), Some(183_845_000));
        assert_eq!(elapsed("not-a-time"), None);
    }
}
