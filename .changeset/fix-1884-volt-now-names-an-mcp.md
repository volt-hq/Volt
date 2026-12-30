---
"@hansjm10/volt-coding-agent": patch
---

fix: Volt now names an mcp.json, settings.json or subagent file it cannot use, with the reason and its path, at the start and after /reload, and /mcp shows the reason instead of "MCP is not configured". ([#1884](https://github.com/volt-hq/Volt/issues/1884))
