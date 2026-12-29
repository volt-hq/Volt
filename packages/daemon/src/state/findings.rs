//! A findings chat belongs to one pairing and one canonical run. V1 stores
//! its reserved id first; only the worker that wrote the log can link it.
use super::{State, Value, Workspace, directory, now, object, pairing::Authority};
use crate::{proof, store};
use std::ffi::OsString;

const MAX_CHATS: usize = 256;

#[derive(Clone)]
pub struct Run {
    pub auth: Authority,
    pub id: String,
    pub source: Value,
    pub cwd: String,
    pub store_id: String,
}

impl Run {
    pub fn same_chat(&self, other: &Self) -> bool {
        self.auth.node == other.auth.node
            && self.auth.paired_at == other.auth.paired_at
            && self.auth.workspace == other.auth.workspace
            && self.auth.generation == other.auth.generation
            && self.id == other.id
            && self.source == other.source
    }

    fn matches(&self, chat: &Value) -> bool {
        chat.string("workspace") == Some(&self.auth.workspace)
            && chat.get("workspaceGeneration") == Some(&Value::Number(self.auth.generation))
            && chat.string("runId") == Some(&self.id)
            && chat.get("sourceSessionId") == self.source.get("sessionId")
            && chat.get("sourceSessionGeneration") == self.source.get("sessionGeneration")
    }

    pub fn workspace<'a>(&self, state: &'a State) -> Option<&'a Workspace> {
        let ws = state.phone_workspace(&self.auth)?;
        (matches!(self.auth.rpc.get("capabilities"), Some(Value::Array(caps))
            if caps.iter().any(|c| c.text() == Some("conversation.control.v1")))
            && directory(&ws.path).as_deref() == Some(&ws.path))
        .then_some(ws)
    }

    // Read the relay's log on open and the reserved log on commit. Both
    // must still lead to the same anchor, in the same store and checkout.
    pub fn verify_log(
        &self,
        state: &State,
        ws: &Workspace,
        command: &[OsString],
        sid: &str,
        generation: &str,
    ) -> Option<Value> {
        let store = state.path.parent()?.parent()?.join("sessions");
        let (loc, row) = store::review_log(command, &store, sid, &self.id)?;
        let member = row.get("member")?;
        let Value::Number(created) = row.get("createdAt")? else {
            return None;
        };
        if loc.cwd != self.cwd
            || loc.reference.string("storeId")? != self.store_id
            || loc.reference.string("sessionGeneration")? != generation
            || !matches!(member.string("kind"), Some("source" | "alias"))
            || member.get("source")? != &self.source
            || member.string("runId")? != self.id
        {
            return None;
        }
        let placement = state.stored_phone_placement(
            ws,
            &loc.cwd,
            &loc.reference,
            Some(*created),
            Some(member),
        )?;
        if let Some(tree) = placement.tree.filter(|t| super::review::recorded(t))
            && member.string("kind") == Some("source")
            && state.bound_review(ws, tree, &loc.cwd, &loc.reference)? != member.get("placement")?
        {
            return None;
        }
        Some(loc.reference)
    }
}

impl State {
    pub fn reserve_chat(
        &mut self,
        run: &Run,
        replaces: Option<&str>,
    ) -> Result<Value, &'static str> {
        run.workspace(self).ok_or("revoked")?;
        let node = &run.auth.node;
        let chats = self.devices.chats(node);
        if let Some(chat) = chats.iter().find(|chat| run.matches(chat))
            && (chat.get("sessionGeneration").is_none() || chat.string("sessionId") != replaces)
        {
            return Ok(chat.clone());
        }
        let saved = object! {"workspace":run.auth.workspace.as_str(), "workspaceGeneration":run.auth.generation,
        "runId":run.id.as_str(), "sourceSessionId":run.source.string("sessionId").ok_or("invalid_request")?,
        "sourceSessionGeneration":run.source.string("sessionGeneration").ok_or("invalid_request")?,
        "sessionId":proof::uuid().map_err(|_| "failed")?, "createdAt":now()};
        let mut kept: Vec<_> = chats
            .iter()
            .filter(|chat| {
                !run.matches(chat)
                    && self.workspaces.iter().any(|ws| {
                        chat.string("workspace") == Some(&ws.name)
                            && chat.get("workspaceGeneration")
                                == Some(&Value::Number(ws.generation))
                    })
            })
            .cloned()
            .collect();
        kept.push(saved.clone());
        kept.drain(..kept.len().saturating_sub(MAX_CHATS));
        let mut next = self.clone();
        next.devices.set_chats(node, kept)?;
        self.commit(next).map_err(|_| "failed")?;
        Ok(saved)
    }

    pub fn link_chat(
        &mut self,
        run: &Run,
        sid: &str,
        generation: &str,
    ) -> Result<(), &'static str> {
        run.workspace(self).ok_or("revoked")?;
        let node = &run.auth.node;
        let mut chats = self.devices.chats(node).to_vec();
        let chat = chats
            .iter_mut()
            .find(|c| run.matches(c))
            .ok_or("conflict")?;
        if chat.string("sessionId") != Some(sid) || chat.get("sessionGeneration").is_some() {
            return Err("conflict");
        }
        chat.set("sessionGeneration", generation);
        let mut next = self.clone();
        next.devices.set_chats(node, chats)?;
        self.commit(next).map_err(|_| "failed")
    }
}
