---
"@hansjm10/volt-coding-agent": patch
---

fix(daemon): A phone connection that closes before it is used is now recorded in the daemon audit log as its own event, so it no longer looks like a handshake timeout or keeps a real one from being recorded in full. ([#1646](https://github.com/volt-hq/Volt/issues/1646))
