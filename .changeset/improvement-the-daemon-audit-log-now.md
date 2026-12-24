---
"@hansjm10/volt-coding-agent": patch
---

improvement(daemon): The daemon audit log now records why an incoming phone connection failed before it was set up: a timeout, a close, a protocol mismatch, a TLS failure or another cause. ([#1007](https://github.com/volt-hq/Volt/issues/1007))
