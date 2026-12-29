//! Keep blocking local sockets off Iroh's single runtime thread. Each queue
//! holds at most four chunks; a slow reader backpressures the other end.
use super::{Input, Traffic};
use iroh::endpoint::{RecvStream, SendStream};
use std::{
    io::{Read, Write},
    sync::{Arc, atomic::Ordering},
    thread,
};
use tokio::sync::{mpsc, oneshot};

const CHUNK: usize = 16 * 1024;

pub struct Bridge {
    input: Input,
    traffic: Arc<Traffic>,
    stopped: oneshot::Receiver<()>,
}

impl Bridge {
    pub(super) fn new(input: Input, traffic: Arc<Traffic>, stopped: oneshot::Receiver<()>) -> Self {
        Self {
            input,
            traffic,
            stopped,
        }
    }

    pub async fn run(self, mut send: SendStream, mut recv: RecvStream) {
        let Self {
            mut input,
            traffic,
            stopped,
        } = self;
        let Ok(mut output) = input.get_ref().try_clone() else {
            return;
        };
        let (up, mut incoming) = mpsc::channel::<Vec<u8>>(4);
        let (outgoing, mut down) = mpsc::channel::<Vec<u8>>(4);
        let written = traffic.clone();
        thread::spawn(move || {
            while let Some(bytes) = incoming.blocking_recv() {
                if output.write_all(&bytes).is_err() {
                    break;
                }
                written.up.fetch_add(bytes.len() as u64, Ordering::Relaxed);
            }
        });
        thread::spawn(move || {
            let mut buffer = [0; CHUNK];
            while let Ok(n) = input.read(&mut buffer) {
                if n == 0 || outgoing.blocking_send(buffer[..n].to_vec()).is_err() {
                    break;
                }
            }
        });
        // Dropping either endpoint wakes its peer. The control loop observes
        // this receiver closing and shuts down both clones of the local socket.
        let reason = tokio::select! {
            _ = stopped => return,
            _ = send.stopped() => "phone_disconnected",
            _ = up.closed() => "worker_disconnected",
            _ = async {
                while let Ok(Some(chunk)) = recv.read_chunk(CHUNK).await {
                    if up.send(chunk.to_vec()).await.is_err() { break; }
                }
            } => "phone_disconnected",
            _ = async {
                while let Some(bytes) = down.recv().await {
                    if send.write_all(&bytes).await.is_err() { break; }
                    traffic.down.fetch_add(bytes.len() as u64, Ordering::Relaxed);
                }
            } => "worker_disconnected",
        };
        let _ = traffic.reason.set(reason);
        let _ = send.finish();
    }
}
