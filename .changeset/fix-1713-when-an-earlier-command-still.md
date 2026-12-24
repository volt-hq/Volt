---
"@hansjm10/volt-agent-core": patch
"@hansjm10/volt-coding-agent": patch
---

fix: When an earlier command still waits, such as /build for MCP servers, and you move to another branch with /tree, a /plan, a /build or a plain message without a file name or path that you typed after that command and before the move is refused with an error instead of running on that branch. ([#1713](https://github.com/volt-hq/Volt/issues/1713))
