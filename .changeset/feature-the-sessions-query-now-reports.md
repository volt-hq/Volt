---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-protocol": patch
---

feature(remote): The `sessions` and `session_contexts` queries now report whether a daemon worker hosts each session and whether it is running or idle, so a paired phone can tell a conversation that is still working from one that is only kept warm, and check its open conversations without listing every session. ([#466](https://github.com/volt-hq/Volt/issues/466))
