---
"@hansjm10/volt-coding-agent": minor
---

breaking(sdk): Custom `AgentSessionConfig.mcpManagerFactory` functions now return MCP diagnostics alongside the manager. ([#1884](https://github.com/volt-hq/Volt/issues/1884))

Return `{ manager, diagnostics }` instead of a manager alone. If there is no manager, return `{ diagnostics }` with any load errors, or `{ diagnostics: [] }` instead of `undefined`.
