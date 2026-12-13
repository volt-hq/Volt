---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-tui": patch
---

fix(tui): Volt accepts input again after a failed terminal handoff and no longer launches an external editor for a dismissed dialog.

Profiling keeps terminal replies out of drafts after interrupted SS3 keys and measures input through resize delays. Custom terminal callbacks survive restarts, and signal shutdown defers terminal writes until it can restore the conversation.
