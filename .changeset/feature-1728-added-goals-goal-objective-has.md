---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-protocol": patch
---

feature: Added [goals](https://volt-cli.dev/docs/usage/#goals): `/goal <objective>` has Volt work on an objective turn after turn until it is met, and `/goal` resumes the last one. ([#1728](https://github.com/volt-hq/Volt/issues/1728))

Escape stops a goal, and messages you send steer it. A goal ends once its outcomes hold, or after 5 turns in a row without progress; it has no time or spending limit. An extension that registers a `/goal` command or an `update_goal` tool no longer loads.
