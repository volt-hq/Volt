---
"@hansjm10/volt-coding-agent": patch
---

improvement(mcp): MCP tool calls in one response now run at the same time as each other and as other tool calls, at most 4 per server or its `maxConcurrentCalls`. ([#1632](https://github.com/volt-hq/Volt/issues/1632))
