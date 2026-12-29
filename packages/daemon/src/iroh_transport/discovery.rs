//! Protocol 1 on a workspace stream. Only the declared purpose's operations
//! may reach the host; process one frame at a time for QUIC backpressure.
use crate::{
    control::{Event, Sender},
    devices::pairing::Authority,
    proof,
    sessions::{FRAME_BYTES, Request, query_error, query_id},
    wire::{self, Value, object},
};
use iroh::endpoint::{RecvStream, SendStream};
use std::{collections::HashSet, time::Duration};
use tokio::{
    sync::oneshot,
    time::{Instant, timeout},
};

pub enum Route {
    Query(&'static str),
    Review,
    Prepare,
}

pub struct Stream {
    pub auth: Authority,
    pub route: Route,
    pub input: Vec<u8>,
    pub stopped: oneshot::Receiver<()>,
}

fn hello(frame: &Value) -> Result<Value, &'static str> {
    let invalid = "invalid_frame";
    if frame.string("type") != Some("hello") {
        return Err(invalid);
    }
    if frame.get("protocol") != Some(&Value::Number(1)) {
        return Err("protocol_mismatch");
    }
    let client = frame.get("client").ok_or(invalid)?;
    let accepts = frame.get("accepts").ok_or(invalid)?;
    if !frame.only(&["type", "protocol", "client", "accepts"])
        || !client.only(&["name", "version"])
        || client.string("name").is_none_or(str::is_empty)
        || client.string("version").is_none()
        || !accepts.only(&["hostRequests", "liveValues"])
        || accepts.get("hostRequests").is_none()
    {
        return Err(invalid);
    }
    for kinds in [accepts.get("hostRequests"), accepts.get("liveValues")]
        .into_iter()
        .flatten()
    {
        let Value::Array(kinds) = kinds else {
            return Err(invalid);
        };
        let mut seen = HashSet::new();
        if kinds.len() > 64
            || !kinds.iter().all(|v| {
                v.text()
                    .is_some_and(|s| (1..=64).contains(&s.chars().count()) && seen.insert(s))
            })
        {
            return Err(invalid);
        }
    }
    Ok(
        object! {"type":"welcome","protocol":1,"profile":"remote","connectionId":proof::uuid().map_err(|_|invalid)?,
        "server":object!{"name":"volt","version":env!("CARGO_PKG_VERSION")}},
    )
}

async fn read(input: &mut Vec<u8>, recv: &mut RecvStream) -> Result<Option<Value>, &'static str> {
    let mut start = 0;
    loop {
        if let Some(n) = input[start..].iter().position(|b| *b == b'\n') {
            let end = n + start;
            let line = input[..end].strip_suffix(b"\r").unwrap_or(&input[..end]);
            if line.len() > FRAME_BYTES {
                return Err("frame_too_large");
            }
            let frame = std::str::from_utf8(line)
                .ok()
                .and_then(wire::parse)
                .ok_or("invalid_frame")?;
            input.drain(..=end);
            return Ok(Some(frame));
        }
        start = input.len();
        if start > FRAME_BYTES + 1 {
            return Err("frame_too_large");
        }
        let Ok(Some(chunk)) = recv.read_chunk(16384).await else {
            return Ok(None);
        };
        input.extend_from_slice(&chunk);
    }
}

impl Stream {
    pub async fn run(self, mut send: SendStream, mut recv: RecvStream, events: Sender) {
        let Self {
            auth,
            route,
            mut input,
            stopped,
        } = self;
        let exchange = async {
            // A peer that only pairs may finish here without sending a protocol hello.
            let Some(first) = timeout(super::HANDSHAKE_TIMEOUT, read(&mut input, &mut recv))
                .await
                .map_err(|_| "invalid_frame")??
            else {
                return Ok(());
            };
            let welcome = hello(&first)?;
            if send
                .write_all(format!("{welcome}\n").as_bytes())
                .await
                .is_err()
            {
                return Ok(());
            }
            // Remote profile read budget. Bound review preparation separately.
            let mut next = Instant::now();
            loop {
                let Some(frame) = read(&mut input, &mut recv).await? else {
                    return Ok(());
                };
                let now = Instant::now();
                let prepare = matches!(route, Route::Prepare);
                let (id, refusal) = if let Some(id) = query_id(&frame) {
                    let name = frame.string("query").unwrap();
                    let allowed = match route {
                        Route::Query(query) => name == query,
                        Route::Review => crate::state::review::Operation::query(name).is_some(),
                        Route::Prepare => false,
                    };
                    let refusal = if !allowed || frame.get("conversation").is_some() {
                        Some(query_error(
                            id,
                            "unavailable",
                            "Query not available on this stream",
                        ))
                    } else if next.saturating_duration_since(now) > Duration::from_secs(30) {
                        Some(query_error(
                            id,
                            "unavailable",
                            "Too many reads; retry later",
                        ))
                    } else {
                        None
                    };
                    (id, refusal)
                } else if let Some(id) = frame
                    .string("intentId")
                    .filter(|s| !s.is_empty() && s.len() <= 256 && s.trim() == *s)
                {
                    let refusal = if !prepare || frame.string("type") != Some("prepare_pr_review") {
                        Some(
                            object! {"type":"rejected","intentId":id,"reason":object!{"code":"unavailable","message":"Intent not available on this stream"}},
                        )
                    } else if !frame.only(&["type", "intentId", "input"]) {
                        Some(
                            object! {"type":"rejected","intentId":id,"reason":object!{"code":"invalid_input","message":"Expected a workspace intent"}},
                        )
                    } else if next.saturating_duration_since(now) > Duration::from_secs(15) {
                        Some(
                            object! {"type":"rejected","intentId":id,"reason":object!{"code":"unavailable","message":"Too many requests; retry later"}},
                        )
                    } else {
                        None
                    };
                    (id, refusal)
                } else {
                    return Err("invalid_frame");
                };
                let response = if let Some(refusal) = refusal {
                    refusal
                } else {
                    next = next.max(now) + Duration::from_secs(if prepare { 5 } else { 2 });
                    let (reply, answer) = oneshot::channel();
                    let request = Request::discovery(auth.clone(), id, reply);
                    events
                        .try_send(Event::Browse(Box::new(request), frame))
                        .map_err(|_| "host_shutdown")?;
                    tokio::select! {
                        _ = send.stopped() => return Ok(()),
                        result = answer => result.map_err(|_| "host_shutdown")?,
                    }
                };
                let fatal = response.string("type") == Some("fatal");
                if !matches!(
                    timeout(
                        Duration::from_secs(15),
                        send.write_all(format!("{response}\n").as_bytes())
                    )
                    .await,
                    Ok(Ok(()))
                ) || fatal
                {
                    return Ok(());
                }
            }
        };
        let result: Result<(), &str> = tokio::select! {
            biased;
            _ = stopped => Err("workspace_unregistered"),
            result = exchange => result,
        };
        if let Err(code) = result {
            let frame = object! {"type":"fatal","code":code};
            let _ = timeout(
                Duration::from_secs(1),
                send.write_all(format!("{frame}\n").as_bytes()),
            )
            .await;
        }
        let _ = send.finish();
    }
}
