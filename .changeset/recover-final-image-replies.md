---
"@hansjm10/volt-agent-core": patch
"@hansjm10/volt-coding-agent": patch
---

fix(agent): Retrying a final reply after reopening and compacting a session keeps tools disabled until the next prompt.

A failed `present` call no longer leaves a gallery in the folded reply when an extension changes the result to look successful.
