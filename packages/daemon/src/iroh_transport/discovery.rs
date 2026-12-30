//! Protocol 1 on a workspace stream. Only the declared purpose's operations
//! may reach the host. Start requests in order and serialize response writes.
use crate::{
    control::{Event, Sender},
    devices::pairing::Authority,
    instance::digest,
    proof,
    sessions::{FRAME_BYTES, Request, query_error, query_id},
    wire::{self, Value, object},
};
use iroh::endpoint::{RecvStream, SendStream};
use std::{
    collections::{HashSet, VecDeque},
    time::Duration,
};
use tokio::{
    sync::oneshot,
    task::JoinSet,
    time::{Instant, timeout},
};

pub enum Route {
    Query(&'static str),
    Review,
    Worktrees,
    Intent(&'static str),
}

impl Route {
    fn allows_intent(&self, name: &str) -> bool {
        match self {
            Self::Worktrees => matches!(
                name,
                "prepare_pr_review" | "create_worktree" | "remove_worktree"
            ),
            Self::Intent(intent) => name == *intent,
            _ => false,
        }
    }
}

// One host-less protocol connection per workspace stream. Intent dispatch is
// serial, so even pipelined retries see a settled outcome, not another execution.
const OUTCOME_WINDOW: usize = 256;
const MAX_PENDING_FRAMES: usize = 256;

#[derive(Default)]
struct Outcomes(VecDeque<(String, Value)>);

impl Outcomes {
    fn replay(&self, id: &str, fingerprint: &str) -> Option<Value> {
        let (prior, outcome) = self
            .0
            .iter()
            .find(|(_, value)| value.string("intentId") == Some(id))?;
        Some(if prior == fingerprint {
            outcome.clone()
        } else {
            object! {"type":"rejected","intentId":id,"reason":object!{"code":"conflict","message":format!("Intent id {id} was used for another intent")}}
        })
    }

    fn remember(&mut self, fingerprint: String, outcome: &Value) {
        if self.0.len() == OUTCOME_WINDOW {
            self.0.pop_front();
        }
        self.0.push_back((fingerprint, outcome.clone()));
    }
}

fn fingerprint(frame: &Value) -> String {
    let field = |key| frame.get(key).unwrap_or(&Value::Null);
    digest(
        format!(
            "[{},{},{}]",
            field("type"),
            field("input"),
            field("expectedOrdinal")
        )
        .as_bytes(),
    )
}

const READ_BURST: u128 = 16;
const REFILL_MS: u128 = 2_000;

struct ReadBudget {
    tokens: u128,
    refilled_at: Instant,
}

impl ReadBudget {
    fn take(&mut self, now: Instant) -> Result<(), i64> {
        let elapsed = now.duration_since(self.refilled_at).as_millis();
        let refill = elapsed / REFILL_MS;
        self.tokens = (self.tokens + refill).min(READ_BURST);
        self.refilled_at += Duration::from_millis((refill * REFILL_MS) as u64);
        if self.tokens == 0 {
            return Err((REFILL_MS - elapsed % REFILL_MS) as i64);
        }
        self.tokens -= 1;
        Ok(())
    }
}

pub struct Stream {
    pub auth: Authority,
    pub route: Route,
    pub stream_id: String,
    pub input: Vec<u8>,
    pub stopped: oneshot::Receiver<&'static str>,
    pub host_changed: tokio::sync::watch::Receiver<()>,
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

async fn write_response(send: &mut SendStream, response: &Value) -> bool {
    matches!(
        timeout(
            Duration::from_secs(15),
            send.write_all(format!("{response}\n").as_bytes())
        )
        .await,
        Ok(Ok(()))
    ) && response.string("type") != Some("fatal")
}

impl Stream {
    pub async fn run(self, mut send: SendStream, mut recv: RecvStream, events: Sender) {
        let Self {
            auth,
            route,
            stream_id,
            mut input,
            mut host_changed,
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
            let mut reads = ReadBudget {
                tokens: READ_BURST,
                refilled_at: Instant::now(),
            };
            let mut outcomes = Outcomes::default();
            // Only the three code-host reads in OUTSIDE_QUERIES release the
            // lane early. Dropping this set cancels their control-loop replies.
            let mut reviews = JoinSet::<(bool, Result<Value, oneshot::error::RecvError>)>::new();
            let mut waiting_for_catalog = false;
            loop {
                // Invalidation is coalesced per stream, never interleaved with a
                // response write and never sent before the protocol welcome.
                let frame = tokio::select! {
                    _ = send.stopped(), if !reviews.is_empty() => return Ok(()),
                    Some(done) = reviews.join_next(), if !reviews.is_empty() => {
                        let (catalog, response) = done.map_err(|_| "host_shutdown")?;
                        if catalog {
                            waiting_for_catalog = false;
                        }
                        if !write_response(&mut send, &response.map_err(|_| "host_shutdown")?).await {
                            return Ok(());
                        }
                        continue;
                    }
                    result = read(&mut input, &mut recv), if !waiting_for_catalog => result?,
                    changed = host_changed.changed() => {
                        if changed.is_err() || !matches!(timeout(Duration::from_secs(15), send.write_all(b"{\"type\":\"changed\",\"catalog\":\"host\"}\n")).await, Ok(Ok(()))) {
                            return Ok(());
                        }
                        continue;
                    }
                };
                let Some(frame) = frame else {
                    return Ok(());
                };
                if reviews.len() >= MAX_PENDING_FRAMES {
                    return Err("invalid_frame");
                }
                let mut dispatched = None;
                let (id, immediate) = if let Some(id) = query_id(&frame) {
                    let name = frame.string("query").unwrap();
                    let allowed = match route {
                        Route::Query(query) => name == query,
                        Route::Review => crate::state::review::Operation::query(name).is_some(),
                        Route::Worktrees => name == "worktrees",
                        Route::Intent(_) => false,
                    };
                    let refusal = if !allowed || frame.get("conversation").is_some() {
                        Some(query_error(
                            id,
                            "unavailable",
                            "Query not available on this stream",
                        ))
                    } else if let Err(retry) = reads.take(Instant::now()) {
                        Some(object! {"type":"query_error","queryId":id,"reason":object!{
                        "code":"unavailable","message":format!("Too many {name} reads; retry later"),"retryAfterMs":retry}})
                    } else {
                        None
                    };
                    (id, refusal)
                } else if let Some(id) = frame
                    .string("intentId")
                    .filter(|s| !s.is_empty() && s.len() <= 256 && s.trim() == *s)
                {
                    let refusal = if !route.allows_intent(frame.string("type").unwrap_or_default())
                    {
                        Some(
                            object! {"type":"rejected","intentId":id,"reason":object!{"code":"unavailable","message":"Intent not available on this stream"}},
                        )
                    } else if !frame.only(&["type", "intentId", "input", "expectedOrdinal"])
                        || !matches!(
                            frame.get("expectedOrdinal"),
                            None | Some(Value::Number(0..=9007199254740991))
                        )
                    {
                        Some(
                            object! {"type":"rejected","intentId":id,"reason":object!{"code":"invalid_input","message":"Expected a workspace intent"}},
                        )
                    } else {
                        let key = fingerprint(&frame);
                        let replay = outcomes.replay(id, &key);
                        dispatched = Some(key);
                        replay
                    };
                    (id, refusal)
                } else {
                    return Err("invalid_frame");
                };
                let response = if let Some(response) = immediate {
                    response
                } else {
                    // The workspace name is checked against the selected workspace
                    // during execution, after the protocol has admitted a valid name.
                    let unregister = matches!(route, Route::Intent("unregister_workspace"))
                        && frame.get("input").is_some_and(|input| {
                            input.only(&["workspaceName"])
                                && input
                                    .string("workspaceName")
                                    .is_some_and(crate::state::valid_name)
                        });
                    let outside = matches!(
                        frame.string("query"),
                        Some("pull_requests" | "issues" | "pr_review")
                    );
                    let (reply, answer) = oneshot::channel();
                    let request = Request::discovery(auth.clone(), id, stream_id.clone(), reply);
                    events
                        .try_send(Event::Browse(Box::new(request), frame))
                        .map_err(|_| "host_shutdown")?;
                    if matches!(route, Route::Review) {
                        waiting_for_catalog = !outside;
                        reviews.spawn(async move { (!outside, answer.await) });
                        continue;
                    }
                    let response = tokio::select! {
                        _ = send.stopped() => return Ok(()),
                        result = answer => result.map_err(|_| "host_shutdown")?,
                    };
                    // Refusals before execution (schema, grant, capacity) are retryable.
                    if let Some(key) = dispatched {
                        let code = response.get("reason").and_then(|r| r.string("code"));
                        if response.string("type") == Some("accepted")
                            || (response.string("type") == Some("rejected")
                                && (code == Some("failed")
                                    || (unregister && code == Some("invalid_input"))))
                        {
                            outcomes.remember(key, &response);
                        }
                    }
                    response
                };
                if !write_response(&mut send, &response).await {
                    return Ok(());
                }
                if matches!(route, Route::Intent("unregister_workspace"))
                    && response.string("type") == Some("accepted")
                {
                    return Err("workspace_unregistered");
                }
            }
        };
        let result: Result<(), &str> = tokio::select! {
            biased;
            reason = stopped => Err(reason.unwrap_or("host_shutdown")),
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_reads_refill_on_whole_intervals_without_charging_denials() {
        let start = Instant::now();
        let mut reads = ReadBudget {
            tokens: READ_BURST,
            refilled_at: start,
        };
        for _ in 0..16 {
            assert_eq!(reads.take(start), Ok(()));
        }
        assert_eq!(reads.take(start), Err(2000));
        assert_eq!(reads.take(start + Duration::from_millis(1999)), Err(1));
        let later = start + Duration::from_millis(2500);
        assert_eq!(reads.take(later), Ok(()));
        assert_eq!(reads.take(later), Err(1500));
    }

    #[test]
    fn intent_replay_is_fifo_even_after_a_retry() {
        let mut outcomes = Outcomes::default();
        for i in 0..256 {
            outcomes.remember(
                "key".into(),
                &object! {"type":"accepted","intentId":i.to_string()},
            );
        }
        assert!(outcomes.replay("0", "key").is_some());
        outcomes.remember("key".into(), &object! {"type":"accepted","intentId":"next"});
        assert!(outcomes.replay("0", "key").is_none());
        assert!(outcomes.replay("1", "key").is_some());
    }
}
