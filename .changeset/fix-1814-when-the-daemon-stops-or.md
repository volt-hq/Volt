---
"@hansjm10/volt-coding-agent": patch
---

fix(daemon): When the daemon stops or restarts while a terminal opens a conversation, the terminal now stays open and goes back to the conversation it was in, and the daemon stops within seconds instead of 90. ([#1814](https://github.com/volt-hq/Volt/issues/1814))
