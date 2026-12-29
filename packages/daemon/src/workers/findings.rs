//! The control loop serializes the V1 reservation and its in-memory lease.
//! The worker owns seeding, retrying partial logs and checking availability.
use super::{Id, Registry, State, Value, object, proof, valid_session};
use crate::state::findings::Run;

pub(super) struct Lease {
    pub owner: Id,
    id: String,
    run: Run,
    session: String,
}

fn valid_generation(s: &str) -> bool {
    !s.is_empty() && !s.contains('\0') && s.chars().count() <= 512
}

impl Registry {
    pub(super) fn reserve_findings(
        &mut self,
        state: &mut State,
        owner: Id,
        run: Run,
        replaces: Option<&str>,
    ) -> Result<Value, &'static str> {
        if self
            .chat_leases
            .iter()
            .any(|lease| lease.run.same_chat(&run))
        {
            return Err("busy");
        }
        let chat = state.reserve_chat(&run, replaces)?;
        let sid = chat
            .string("sessionId")
            .filter(|sid| valid_session(sid))
            .ok_or("conflict")?;
        if let Some(generation) = chat.string("sessionGeneration") {
            if !valid_generation(generation) {
                return Err("conflict");
            }
            return Ok(object! {"state":"linked", "sessionId":sid, "sessionGeneration":generation});
        }
        let id = proof::uuid().map_err(|_| "failed")?;
        let slot = object! {"state":"reserved", "sessionId":sid, "leaseId":id.as_str()};
        self.chat_leases.push(Lease {
            owner,
            id,
            run,
            session: sid.to_owned(),
        });
        Ok(slot)
    }

    pub(super) fn findings_chat(
        &mut self,
        state: &mut State,
        from: Id,
        request: &Value,
    ) -> Result<Value, &'static str> {
        let invalid = "invalid_request";
        let id = request.string("id").ok_or(invalid)?;
        if request.string("type") == Some("worker_findings_chat_open") {
            let run_id = request.string("runId").ok_or(invalid)?;
            let source = request.get("source").ok_or(invalid)?;
            let relay = request.string("relayId").ok_or(invalid)?;
            if !request.only(&["id", "type", "relayId", "runId", "source", "replaces"])
                || !(1..=256).contains(&run_id.chars().count())
                || run_id.contains('\0')
                || !source.only(&["sessionId", "sessionGeneration"])
                || !source.string("sessionId").is_some_and(valid_session)
                || !source
                    .string("sessionGeneration")
                    .is_some_and(valid_generation)
                || request
                    .get("replaces")
                    .is_some_and(|v| !v.text().is_some_and(valid_session))
            {
                return Err(invalid);
            }
            let (auth, sid) = self.relays.authority(from, relay).ok_or("not_found")?;
            let worker = self
                .workers
                .iter()
                .find(|w| {
                    w.connection == Some(from)
                        && w.live()
                        && w.workspace.generation == auth.generation
                })
                .ok_or("revoked")?;
            let group = worker
                .sessions
                .iter()
                .find(|s| s.owns(sid) && s.closing.is_none() && !s.opening())
                .ok_or("not_found")?;
            let reference = group.reference(sid).ok_or("invalid_session")?;
            let run = Run {
                auth: auth.clone(),
                id: run_id.to_owned(),
                source: source.clone(),
                cwd: group
                    .spec
                    .string("cwd")
                    .ok_or("invalid_session")?
                    .to_owned(),
                store_id: reference
                    .string("storeId")
                    .ok_or("invalid_session")?
                    .to_owned(),
            };
            let ws = run.workspace(state).ok_or("revoked")?;
            let generation = reference
                .string("sessionGeneration")
                .ok_or("invalid_session")?;
            if run
                .verify_log(state, ws, &self.command, sid, generation)
                .as_ref()
                != Some(reference)
            {
                return Err("invalid_session");
            }
            let chat = self.reserve_findings(state, from, run, request.string("replaces"))?;
            return Ok(object! {"type":"worker_findings_chat", "id":id, "chat":chat});
        }
        let generation = if request.string("type") == Some("worker_findings_chat_commit") {
            if !request.only(&["id", "type", "leaseId", "sessionGeneration"]) {
                return Err(invalid);
            }
            Some(
                request
                    .string("sessionGeneration")
                    .filter(|s| valid_generation(s))
                    .ok_or(invalid)?,
            )
        } else if request.only(&["id", "type", "leaseId"]) {
            None
        } else {
            return Err(invalid);
        };
        let key = request
            .string("leaseId")
            .filter(|s| s.len() <= 64)
            .ok_or(invalid)?;
        let index = self
            .chat_leases
            .iter()
            .position(|l| l.owner == from && l.id == key)
            .ok_or("not_found")?;
        // A failed commit ends the lease too, but leaves the reservation for a retry.
        let lease = self.chat_leases.swap_remove(index);
        if let Some(generation) = generation {
            let ws = lease.run.workspace(state).ok_or("revoked")?;
            lease
                .run
                .verify_log(state, ws, &self.command, &lease.session, generation)
                .ok_or("conflict")?;
            state.link_chat(&lease.run, &lease.session, generation)?;
        }
        Ok(object! {"type":"ok", "id":id})
    }
}
