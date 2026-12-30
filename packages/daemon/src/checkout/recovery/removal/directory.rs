//! Never route a deletion through a replaced recovery directory. On Windows
//! keep the directory open without delete sharing; on Linux address children
//! through the open descriptor. Refuse raw deletion without either facility.
use super::{FAILED, Path, PathBuf, Result, directory, fs};

pub(super) struct Directory<'a> {
    path: &'a Path,
    handle: fs::File,
}

impl<'a> Directory<'a> {
    pub(super) fn open(path: &'a Path) -> Result<Self> {
        let mut options = fs::OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // BACKUP_SEMANTICS | OPEN_REPARSE_POINT, no FILE_SHARE_DELETE.
            options.custom_flags(0x0220_0000).share_mode(3);
        }
        let handle = options.open(path).map_err(|_| FAILED)?;
        let pin = Self { path, handle };
        pin.check()?;
        Ok(pin)
    }

    pub(super) fn check(&self) -> Result<()> {
        let name = self.path.to_str().ok_or(FAILED)?;
        let opened = self.handle.metadata().map_err(|_| FAILED)?;
        if !opened.is_dir() || directory(name).as_deref() != Some(name) {
            return Err(FAILED);
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if opened.file_attributes() & 0x400 != 0 {
                return Err(FAILED); // FILE_ATTRIBUTE_REPARSE_POINT
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let current = fs::symlink_metadata(self.path).map_err(|_| FAILED)?;
            if (opened.dev(), opened.ino()) != (current.dev(), current.ino()) {
                return Err(FAILED);
            }
        }
        Ok(())
    }

    #[cfg(target_os = "macos")]
    pub(super) fn identity(&self) -> Result<super::Value> {
        use crate::wire::object;
        use std::os::unix::fs::MetadataExt;
        self.check()?;
        let meta = self.handle.metadata().map_err(|_| FAILED)?;
        Ok(object! {"dev":meta.dev().to_string(), "ino":meta.ino().to_string()})
    }

    fn child(&self, path: &Path) -> Result<PathBuf> {
        self.check()?;
        if path.parent() != Some(self.path) {
            return Err(FAILED);
        }
        #[cfg(windows)]
        return Ok(path.to_owned());
        #[cfg(target_os = "linux")]
        {
            use std::os::fd::AsRawFd;
            let fd = self.handle.as_raw_fd();
            Ok(Path::new(&format!("/proc/self/fd/{fd}")).join(path.file_name().ok_or(FAILED)?))
        }
        #[cfg(not(any(windows, target_os = "linux")))]
        Err(FAILED)
    }

    pub(super) fn remove(&self, path: &Path, dir: bool) -> Result<()> {
        let target = self.child(path)?;
        let meta = fs::symlink_metadata(&target).map_err(|_| FAILED)?;
        let removed = if dir && meta.is_dir() {
            fs::remove_dir_all(target)
        } else if !dir && (meta.is_file() || meta.is_symlink()) {
            fs::remove_file(target)
        } else {
            return Err(FAILED);
        };
        removed.map_err(|_| FAILED)
    }
}
