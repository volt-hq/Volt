---
"@hansjm10/volt-coding-agent": patch
---

fix(subagents): Subagents an SDK program starts through a conversation factory that does not pass `subagentContext` on now have the limits of Volt's own: `web_fetch` no longer reads a URL from the subagent's task, the built-in `display_image` is not offered, and late LSP diagnostics start no further turn. ([#1723](https://github.com/volt-hq/Volt/issues/1723))
