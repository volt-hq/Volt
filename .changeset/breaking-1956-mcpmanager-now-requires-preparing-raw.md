---
"@hansjm10/volt-coding-agent": minor
---

breaking(sdk): McpManager now requires preparing raw tool calls before scheduling them and rejects concurrency lookups for unknown servers. ([#1956](https://github.com/volt-hq/Volt/issues/1956))

Replace `manager.callToolRaw(server, tool, args, context, signal)` with `manager.prepareToolCallRaw(server, tool, args, () => context, signal)`. The callback supplies the current execution context when the call starts. Queue the returned operation using its `server`, `limit` and `signal`, then await `operation.run()` exactly once after admission. Handle the error from `getMaxConcurrentCalls` for an unknown server instead of relying on the default limit.
