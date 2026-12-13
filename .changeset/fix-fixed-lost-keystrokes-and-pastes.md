---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-tui": patch
---

fix(tui): Terminal profiling now preserves typing and pasted text and includes regular-screen cursor writes in its timings.

Terminal handoffs respect the shell drain deadline and recover from failed input setup. If shutdown interrupts a lost session, Volt reports the failure and returns the unsent draft.
