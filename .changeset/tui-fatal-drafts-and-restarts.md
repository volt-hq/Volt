---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-tui": patch
---

fix(tui): Volt prints the session error and unsent draft even if terminal cleanup fails.

Custom terminals accept input after an inactive handoff and no longer send profiling queries after a startup selection stops the UI.
