//! Publish and retire the same nonempty generations as daemon-lock.ts.
use crate::{
    instance::{digest, publish},
    proof,
    wire::{self, object},
};
use std::{
    fs, io,
    path::{Path, PathBuf},
    process,
    time::Duration,
};

#[cfg_attr(unix, path = "lock/unix.rs")]
#[cfg_attr(windows, path = "lock/windows.rs")]
mod platform;

enum Process {
    Gone,
    Started(i64),
    Unknown,
}

// The fields used by daemon-lock.ts's bigint stat identities, in milliseconds.
struct Node {
    dev: u64,
    ino: u64,
    mode: u32,
    size: u64,
    created: i64,
    changed: i64,
}

#[derive(PartialEq)]
struct Owner {
    pid: u32,
    started: f64,
    token: String,
}

impl Owner {
    fn parse(contents: &str) -> Option<Self> {
        let value = wire::parse(contents)?;
        let pid = value.get("pid")?.to_string().parse::<f64>().ok()?;
        let started = value.get("startedAtMs")?.to_string().parse::<f64>().ok()?;
        let token = value.string("token")?;
        if !(1.0..=f64::from(i32::MAX)).contains(&pid)
            || pid.fract() != 0.0
            || !started.is_finite()
            || token.is_empty()
        {
            return None;
        }
        Some(Self {
            pid: pid as u32,
            started,
            token: token.to_owned(),
        })
    }

    fn read(path: &Path) -> io::Result<Option<Self>> {
        let file = path.join("owner.json");
        match fs::symlink_metadata(&file) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
            Ok(meta) if !meta.is_file() => return Err(io::ErrorKind::InvalidData.into()),
            Ok(_) => (),
        }
        // Unreadable is not the same as malformed: never retire on an I/O error.
        let contents = fs::read(file)?;
        Ok(std::str::from_utf8(&contents).ok().and_then(Self::parse))
    }

    fn identity(&self) -> String {
        // JS spells fractional milliseconds using the shortest decimal, ties to
        // even. Rust shortest rounds halfway up; explicit precision uses even.
        let ms = self.started;
        let start = if ms == 0.0 {
            "0".to_owned()
        } else if (1e-6..1e21).contains(&ms.abs()) {
            let raw = ms.to_string();
            match raw.split_once('.') {
                Some((_, digits)) => format!("{ms:.prec$}", prec = digits.len()),
                None => raw,
            }
        } else if ms.abs() >= 1e21 {
            format!("{ms:e}").replace('e', "e+")
        } else {
            format!("{ms:e}")
        };
        format!("{}\0{}\0{start}", self.token, self.pid)
    }
}

// A competing release and every stale observer must use the same destination.
// Once occupied, its nonempty directory fences a delayed rename of a successor.
fn retire(path: &Path, identity: &str) -> io::Result<()> {
    let hash = digest(identity.as_bytes());
    let retired = path.with_file_name(format!("voltd.lock.retired-{}", &hash[..32]));
    fs::rename(path, retired)
}

fn recover(
    path: &Path,
    meta: &fs::Metadata,
    inspect: &mut impl FnMut(u32) -> Process,
) -> io::Result<bool> {
    if meta.is_dir()
        && let Some(owner) = Owner::read(path)?
    {
        let stale = match inspect(owner.pid) {
            Process::Gone => true,
            // Only a newer process proves reuse. Rust currently records the
            // time of claim, which can be later than creation on slow startup.
            Process::Started(actual) => {
                owner.started > 0.0 && actual as f64 - owner.started > 2_000.0
            }
            Process::Unknown => false,
        };
        if Owner::read(path)?.as_ref() != Some(&owner) {
            return Ok(true); // released or replaced during the query
        }
        if stale {
            retire(path, &owner.identity())?;
        }
        return Ok(stale);
    }

    if !meta
        .modified()?
        .elapsed()
        .is_ok_and(|age| age >= Duration::from_secs(10))
    {
        return Ok(false);
    }
    let identity = if meta.is_dir() {
        // Give an abandoned directory a stable nonempty generation, even if a
        // previous recovery left just a partial marker file behind.
        let marker = path.join(".stale-claim");
        if let Err(e) = platform::mark(path, meta)
            && e.kind() != io::ErrorKind::AlreadyExists
        {
            return Err(e);
        }
        let Node {
            dev,
            ino,
            created,
            changed,
            ..
        } = platform::node(&marker)?;
        if Owner::read(path)?.is_some() {
            return Ok(true);
        }
        format!("empty\0{dev}\0{ino}\0{created}\0{changed}")
    } else if meta.is_file() {
        let Node {
            dev,
            ino,
            mode,
            size,
            created,
            changed,
        } = platform::node(path)?;
        let current = fs::symlink_metadata(path)?;
        if !current.is_file() || current.modified()? != meta.modified()? {
            return Ok(true);
        }
        format!("malformed\0{dev}\0{ino}\0{mode}\0{size}\0{created}\0{changed}")
    } else {
        return Ok(false);
    };
    retire(path, &identity)?;
    Ok(true)
}

pub struct Generation {
    path: PathBuf,
    owner: Owner,
}
impl Generation {
    pub fn claim(dir: &Path, started: i64) -> io::Result<Option<Self>> {
        Self::claim_with(dir, started, platform::inspect)
    }

    fn claim_with(
        dir: &Path,
        started: i64,
        mut inspect: impl FnMut(u32) -> Process,
    ) -> io::Result<Option<Self>> {
        let token = proof::uuid()?;
        let candidate = dir.join(format!("voltd.lock.candidate-{token}"));
        let owner = Owner {
            pid: process::id(),
            started: started as f64,
            token,
        };
        let path = dir.join("voltd.lock");
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new().mode(0o700).create(&candidate)?;
        }
        #[cfg(windows)]
        fs::create_dir(&candidate)?;
        let result = (|| {
            let record = object! {"pid":i64::from(owner.pid),"startedAtMs":started,"token":owner.token.as_str()};
            publish(&candidate.join("owner.json"), &record)?;
            for _ in 0..8 {
                match fs::symlink_metadata(&path) {
                    Err(e) if e.kind() == io::ErrorKind::NotFound => {
                        match fs::rename(&candidate, &path) {
                            Ok(()) => return Ok(Some(Self { path, owner })),
                            Err(e) if fs::symlink_metadata(&path).is_err() => return Err(e),
                            Err(_) => (),
                        }
                    }
                    Err(e) => return Err(e),
                    Ok(meta) => match recover(&path, &meta, &mut inspect) {
                        Ok(true) => (),
                        Err(e) if e.kind() == io::ErrorKind::NotFound => (),
                        _ => return Ok(None), // held, contended, or unverifiable
                    },
                }
            }
            Ok(None)
        })();
        if !matches!(result, Ok(Some(_))) {
            let _ = fs::remove_dir_all(candidate);
        }
        result
    }
}
impl Drop for Generation {
    fn drop(&mut self) {
        if Owner::read(&self.path).ok().flatten().as_ref() == Some(&self.owner) {
            let _ = retire(&self.path, &self.owner.identity());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::instance;
    use std::time::{Duration, SystemTime};

    struct Fixture {
        dir: PathBuf,
        lock: PathBuf,
    }
    impl Fixture {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(proof::uuid().unwrap());
            fs::create_dir(&dir).unwrap();
            Self {
                lock: dir.join("voltd.lock"),
                dir,
            }
        }
        fn seed(&self, start: &str) -> String {
            let owner = format!(
                r#"{{"pid":{},"startedAtMs":{start},"token":"original"}}"#,
                process::id()
            );
            fs::create_dir(&self.lock).unwrap();
            fs::write(self.lock.join("owner.json"), &owner).unwrap();
            owner
        }
        fn age(&self) {
            let mut options = fs::OpenOptions::new();
            options.read(true);
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                // FILE_WRITE_ATTRIBUTES and FILE_FLAG_BACKUP_SEMANTICS for directories.
                options.access_mode(0x100).custom_flags(0x02000000);
            }
            options
                .open(&self.lock)
                .unwrap()
                .set_modified(SystemTime::now() - Duration::from_secs(60))
                .unwrap();
        }
        fn claim(&self) -> Option<Generation> {
            Generation::claim(&self.dir, instance::now()).unwrap()
        }
        fn retired(&self) -> PathBuf {
            let mut entries = fs::read_dir(&self.dir)
                .unwrap()
                .map(|e| e.unwrap().path())
                .filter(|path| path != &self.lock);
            let retired = entries.next().unwrap();
            assert!(
                retired
                    .file_name()
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .starts_with("voltd.lock.retired-")
            );
            assert!(entries.next().is_none());
            retired
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    // daemon-lock.test.ts: PID reuse, unverifiable creation, and malformed locks.
    #[test]
    fn reclaims_a_live_pid_with_a_different_creation_time() {
        let f = Fixture::new();
        let old = f.seed("1");
        let _held = f.claim().expect("recycled pid");
        assert_eq!(
            fs::read_to_string(f.retired().join("owner.json")).unwrap(),
            old
        );
    }

    #[test]
    fn keeps_a_live_owner_with_unknown_creation_time() {
        let f = Fixture::new();
        let owner = f.seed("0");
        f.age();
        assert!(f.claim().is_none());
        assert_eq!(
            fs::read_to_string(f.lock.join("owner.json")).unwrap(),
            owner
        );
    }

    #[test]
    fn leaves_a_matching_or_unverifiable_process_alone() {
        let f = Fixture::new();
        let owner = f.seed("1");
        f.age();
        for created in [None, Some(1), Some(2001)] {
            let attempt = Generation::claim_with(&f.dir, instance::now(), |pid| {
                assert_eq!(pid, process::id());
                created.map_or(Process::Unknown, Process::Started)
            })
            .unwrap();
            assert!(attempt.is_none());
            assert_eq!(
                fs::read_to_string(f.lock.join("owner.json")).unwrap(),
                owner
            );
            assert_eq!(fs::read_dir(&f.dir).unwrap().count(), 1);
        }
    }

    #[test]
    fn rechecks_the_owner_after_the_process_query() {
        let f = Fixture::new();
        let mut first = f.claim();
        let mut replacement = None;
        let attempt = Generation::claim_with(&f.dir, instance::now(), |_| {
            if let Some(first) = first.take() {
                drop(first);
                replacement = f.claim();
                Process::Gone
            } else {
                Process::Unknown
            }
        })
        .unwrap();
        assert!(attempt.is_none());
        let held = replacement.unwrap();
        assert!(Owner::read(&f.lock).unwrap().as_ref() == Some(&held.owner));
    }

    #[test]
    fn recovers_an_abandoned_lock_with_a_partial_stale_claim() {
        let f = Fixture::new();
        fs::create_dir(&f.lock).unwrap();
        fs::write(f.lock.join(".stale-claim"), "").unwrap();
        f.age();
        let _held = f.claim().expect("abandoned directory");
        assert!(f.retired().join(".stale-claim").is_file());
    }

    #[test]
    fn recovers_a_stale_non_directory_lock() {
        let f = Fixture::new();
        fs::write(&f.lock, "corrupt").unwrap();
        assert!(f.claim().is_none());
        f.age();
        let held = f.claim().expect("abandoned file");
        assert_eq!(fs::read_to_string(f.retired()).unwrap(), "corrupt");
        let owner = fs::read_to_string(f.lock.join("owner.json")).unwrap();
        assert_eq!(
            wire::parse(&owner).unwrap().string("token"),
            Some(held.owner.token.as_str())
        );
    }

    #[test]
    fn retires_fractional_starts_to_the_javascript_tombstone() {
        for (literal, expected) in [
            ("1.2500e1", "12.5"),
            ("1700000000000.03125", "1700000000000.0312"),
            ("1.000e-07", "1e-7"),
        ] {
            let f = Fixture::new();
            f.seed(literal);
            let _held = f.claim().expect("recycled fractional timestamp");
            let identity = format!("original\0{}\0{expected}", process::id());
            let hash = digest(identity.as_bytes());
            assert_eq!(
                f.retired(),
                f.dir.join(format!("voltd.lock.retired-{}", &hash[..32]))
            );
        }
    }

    #[test]
    fn only_retires_an_incomplete_lock_after_the_grace_period() {
        let f = Fixture::new();
        fs::create_dir(&f.lock).unwrap();
        assert!(f.claim().is_none());
        assert_eq!(fs::read_dir(&f.lock).unwrap().count(), 0);
        fs::write(f.lock.join("owner.json"), "{").unwrap();
        f.age();
        let _held = f.claim().expect("abandoned partial owner");
        assert!(f.retired().join(".stale-claim").is_dir());
    }
}
