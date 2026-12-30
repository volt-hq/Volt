---
"@hansjm10/volt-coding-agent": patch
---

fix(daemon): Revoking a phone now stops its running turn at once, as does unregistering its workspace, when the worker that runs it is already shutting down for another reason; before, the turn could go on for up to 60 seconds. ([#1495](https://github.com/volt-hq/Volt/issues/1495))
