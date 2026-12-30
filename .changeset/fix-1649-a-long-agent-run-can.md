---
"@hansjm10/volt-agent-core": patch
"@hansjm10/volt-coding-agent": patch
---

fix: A long agent run can be stopped for as long as it goes on, and retry.maxRetries now counts only failed requests in a row. ([#1649](https://github.com/volt-hq/Volt/issues/1649))

A run also recovers from a context overflow again once a reply succeeded after the last one.
