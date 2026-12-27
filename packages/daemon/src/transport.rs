//! Blocking, full-duplex connections on a private local endpoint.

#[cfg(unix)]
#[path = "transport/unix.rs"]
mod platform;
#[cfg(windows)]
#[path = "transport/windows.rs"]
mod platform;

pub use platform::{Listener, Stream};

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;

    struct Endpoint(String);

    impl Endpoint {
        fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let id = NEXT.fetch_add(1, Ordering::Relaxed);
            let name = format!("voltd-{}-{id}", std::process::id());
            #[cfg(windows)]
            return Self(format!(r"\\.\pipe\{name}"));
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                let dir = std::env::temp_dir().join(name);
                std::fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
                Self(dir.join("s").to_str().unwrap().to_owned())
            }
        }

        fn connect(&self) -> impl Read + Write {
            #[cfg(windows)]
            return std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&self.0)
                .unwrap();
            #[cfg(unix)]
            std::os::unix::net::UnixStream::connect(&self.0).unwrap()
        }
    }

    #[cfg(unix)]
    impl Drop for Endpoint {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir(std::path::Path::new(&self.0).parent().unwrap());
        }
    }

    #[test]
    fn exclusive_listener_serves_independent_connections_and_peer_close() {
        let endpoint = Endpoint::new();
        let listener = Listener::bind(&endpoint.0).unwrap();
        assert!(Listener::bind(&endpoint.0).is_err());
        let mut first = endpoint.connect();
        let mut a = listener.accept().unwrap();
        let mut second = endpoint.connect();
        let mut b = listener.accept().unwrap();
        second.write_all(b"b").unwrap();
        let mut byte = [0];
        b.read_exact(&mut byte).unwrap();
        assert_eq!(byte, *b"b");
        a.try_clone().unwrap().write_all(b"a").unwrap();
        first.read_exact(&mut byte).unwrap();
        assert_eq!(byte, *b"a");
        drop(first);
        assert_eq!(a.read(&mut byte).unwrap(), 0);
    }

    #[test]
    fn shutdown_wakes_blocked_reader_and_writer_on_clones() {
        let endpoint = Endpoint::new();
        let listener = Listener::bind(&endpoint.0).unwrap();
        let _idle_peer = endpoint.connect();
        let stream = listener.accept().unwrap();
        let mut reader = stream.try_clone().unwrap();
        let mut writer = stream.try_clone().unwrap();
        let (started, ready) = mpsc::channel();
        let (done, finished) = mpsc::channel();
        let reading = started.clone();
        let read_done = done.clone();
        thread::spawn(move || {
            reading.send(()).unwrap();
            read_done
                .send(matches!(reader.read(&mut [0]), Ok(0) | Err(_)))
                .unwrap();
        });
        thread::spawn(move || {
            started.send(()).unwrap();
            let block = vec![0; 65536];
            while writer.write_all(&block).is_ok() {}
            done.send(true).unwrap();
        });
        let timeout = Duration::from_secs(5);
        ready.recv_timeout(timeout).unwrap();
        ready.recv_timeout(timeout).unwrap();
        assert_eq!(
            finished.recv_timeout(Duration::from_millis(50)),
            Err(mpsc::RecvTimeoutError::Timeout)
        );
        stream.shutdown();
        assert!(finished.recv_timeout(timeout).unwrap());
        assert!(finished.recv_timeout(timeout).unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn private_socket_cleanup_leaves_a_replacement_alone() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        let endpoint = Endpoint::new();
        let path = &endpoint.0;
        let original = Listener::bind(path).unwrap();
        assert_eq!(
            fs::metadata(path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        fs::remove_file(path).unwrap();
        let replacement = Listener::bind(path).unwrap();
        drop(original);
        assert!(fs::exists(path).unwrap());
        drop(replacement);
        assert!(!fs::exists(path).unwrap());
    }
}
