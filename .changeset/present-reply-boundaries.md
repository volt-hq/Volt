---
"@hansjm10/volt-agent-core": patch
"@hansjm10/volt-coding-agent": patch
---

fix(agent): Background jobs started by a new prompt after a final image reply now notify the conversation, even when that reply needed recovery.

Provider history keeps tools disabled for final replies retried after truncation. SDK tools named `present` keep their own result details.
