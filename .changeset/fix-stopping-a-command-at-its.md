---
"@hansjm10/volt-coding-agent": patch
---

fix: Stopping a command, at its timeout or with Esc, now ends the call even when something it started keeps printing, and volt.exec also ends what the command started. ([#1564](https://github.com/volt-hq/Volt/issues/1564))
