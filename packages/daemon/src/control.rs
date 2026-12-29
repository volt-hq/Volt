//! Only the event loop changes daemon state. Socket I/O must never hold it
//! up; a peer that exhausts its bounded write queue loses its connection.
use crate::{
    proof,
    transport::{Listener, Stream},
    wire::{self, Value, object},
};
use std::{
    io::{self, BufReader},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, SyncSender},
    },
    thread,
    time::Duration,
};

pub type Id = u64;
pub type Input = BufReader<Stream>;
pub type Sender = SyncSender<Event>;
pub enum Event {
    Incoming(Stream),
    Failure(io::Error),
    Hello(Id, Input, Value),
    Request(Id, Value),
    InvalidFrame(Id),
    Closed(Id),
    RelayEnded(String),
    IrohBound(crate::iroh_transport::Binding),
    Phone(crate::iroh_transport::Admission),
    Browse(Box<crate::sessions::Request>, Value),
}

pub fn listen(listener: Listener, events: Sender, done: Arc<AtomicBool>) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        loop {
            match listener.accept() {
                Ok(socket) => {
                    if done.load(Ordering::Acquire) || events.send(Event::Incoming(socket)).is_err()
                    {
                        break;
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) => {
                    let _ = events.send(Event::Failure(e));
                    break;
                }
            }
        }
    })
}

pub struct Peer {
    pub challenge: String,
    pub role: Option<String>,
    pub checkouts: std::collections::HashMap<String, std::fs::File>,
    socket: Stream,
    out: SyncSender<Value>,
    flushed: mpsc::Receiver<()>,
}

impl Peer {
    pub fn greet(id: Id, socket: Stream, events: Sender) -> io::Result<Self> {
        let challenge = proof::token()?;
        let mut writer = socket.try_clone()?;
        let mut reader = BufReader::new(socket.try_clone()?);
        let (out, queue) = mpsc::sync_channel(16);
        let (drained, flushed) = mpsc::channel();
        thread::Builder::new().spawn(move || {
            for message in queue {
                if wire::send(&mut writer, &message).is_err() {
                    writer.shutdown();
                    break;
                }
            }
            let _ = drained.send(());
        })?;
        let peer = Self {
            challenge,
            role: None,
            checkouts: Default::default(),
            socket,
            out,
            flushed,
        };
        peer.send(object! {"type":"hello_challenge", "nonce":peer.challenge.as_str()});
        thread::Builder::new().spawn(move || match wire::frame(&mut reader, 16 * 1024) {
            Ok(Some(hello)) => {
                let _ = events.send(Event::Hello(id, reader, hello));
            }
            _ => {
                let _ = events.send(Event::Closed(id));
            }
        })?;
        Ok(peer)
    }
    pub fn send(&self, message: Value) {
        if self.out.try_send(message).is_err() {
            self.socket.shutdown();
        }
    }
    pub fn finish(self) {
        drop(self.out);
        if self
            .flushed
            .recv_timeout(Duration::from_millis(250))
            .is_err()
        {
            self.socket.shutdown();
        }
    }
}

pub fn requests(id: Id, mut input: Input, events: Sender) {
    thread::spawn(move || {
        loop {
            match wire::frame(&mut input, wire::MAX_LINE) {
                Ok(Some(value)) => {
                    if events.send(Event::Request(id, value)).is_err() {
                        return;
                    }
                }
                Ok(None) => break,
                Err(e) => {
                    if e.kind() == io::ErrorKind::InvalidData {
                        let _ = events.send(Event::InvalidFrame(id));
                    }
                    break;
                }
            }
        }
        let _ = events.send(Event::Closed(id));
    });
}

pub fn error(id: &str, code: &str, message: &str) -> Value {
    object! {"type":"error", "id":id, "code":code, "message":message}
}
