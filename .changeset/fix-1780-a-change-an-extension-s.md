---
"@hansjm10/volt-coding-agent": patch
---

fix(extensions): A change an extension's tool_call hook makes to a tool call's input now takes effect: the tool runs with the changed input, where it used to run the original. ([#1780](https://github.com/volt-hq/Volt/issues/1780))
