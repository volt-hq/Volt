---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-protocol": patch
---

improvement(daemon): Volt uses less memory at startup, in each connected terminal, and when a paired phone lists or opens sessions.

Compatible conversations can [share a worker](https://volt-cli.dev/docs/daemon/#shared-workers) across terminals when extensions are disabled, none are found, or all can run in [worker threads](https://volt-cli.dev/docs/extensions/#worker-threads). Compatible TypeScript extensions need no changes.
