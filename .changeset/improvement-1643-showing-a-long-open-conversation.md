---
"@hansjm10/volt-coding-agent": patch
---

improvement: Showing a long open conversation again and loading a page of a phone's sessions are now faster. ([#1643](https://github.com/volt-hq/Volt/issues/1643))

For SDK hosts, `HostedConversation.listSessions` now takes a page (`{ start, limit? }`) before its options and returns `{ sessions, hasMore }`.
