---
"@hansjm10/volt-coding-agent": patch
---

fix: On a Mac under heavy load, stopping a command or closing a conversation now also ends programs that run in a process group of their own, such as test runners and browsers, and Volt no longer freezes meanwhile. ([#1603](https://github.com/volt-hq/Volt/issues/1603))
