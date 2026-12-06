---
"@hansjm10/volt-coding-agent": patch
---

fix(sessions): Interactive sessions in a trusted project now use the project's `sessionDir` for new sessions and for `--resume`, `--continue`, and `--session-id`, and an untrusted project's store is never read or written. ([#1127](https://github.com/volt-hq/Volt/issues/1127))
