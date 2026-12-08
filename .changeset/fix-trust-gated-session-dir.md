---
"@hansjm10/volt-coding-agent": patch
---

fix(security): Project `sessionDir` now applies only after project trust, so an untrusted project's session store is never read or written; in a trusted project, new sessions and `--resume`, `--continue`, and `--session-id` use the project's store. ([#1080](https://github.com/volt-hq/Volt/issues/1080), [#1127](https://github.com/volt-hq/Volt/issues/1127))
