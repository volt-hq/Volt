---
"@hansjm10/volt-coding-agent": patch
---

fix(security): Project `sessionDir` now applies only after project trust, so an untrusted project's session store is no longer read or written at startup. In-process `--resume`, `--continue`, `--session`, `--fork`, and `--session-id` use a trusted project's store; interactive sessions still use the CLI/env/user store. ([#1080](https://github.com/volt-hq/Volt/issues/1080))