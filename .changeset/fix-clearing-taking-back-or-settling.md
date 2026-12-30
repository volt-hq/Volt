---
"@hansjm10/volt-agent-core": patch
"@hansjm10/volt-coding-agent": patch
---

fix(agent): Clearing, taking back, or settling queued messages that the host cannot record now leaves them queued, instead of returning them while the host still delivers them later.

A paired device that repeats a `withdraw_queued` with an intent id another device used no longer gets that device's message. SDK: `clearQueue()` and `withdrawQueue()` reject without changing the queue when the clearing cannot be recorded, and `QueueClearPersistenceError` is removed.
