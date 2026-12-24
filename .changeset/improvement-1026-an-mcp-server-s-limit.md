---
"@hansjm10/volt-coding-agent": patch
---

improvement(mcp): An MCP server's limit of 4 calls at once, or its `maxConcurrentCalls`, now covers the agent's own tool calls and resource and prompt reads as well as calls from scripts. ([#1026](https://github.com/volt-hq/Volt/issues/1026))
