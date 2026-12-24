---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-protocol": patch
---

fix(daemon): Opening a new conversation with an id its store already has is refused as an existing conversation, not as a failed open. ([#1187](https://github.com/volt-hq/Volt/issues/1187))
