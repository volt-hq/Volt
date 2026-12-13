---
"@hansjm10/volt-tui": patch
"@hansjm10/volt-coding-agent": patch
---

fix(tui): Volt keeps profiling replies out of drafts during renderer switches and restores input after a failed terminal handoff.

Fullscreen profiles include selection auto-scroll, and custom terminals can use instance methods that access private fields.
