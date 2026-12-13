---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-tui": patch
---

fix(tui): Timed startup prompts now return answers without waiting for terminal cleanup, and signal shutdown restores the conversation instead of leaving the loading screen visible.

CLI screens save profiles in the configured agent directory even with `~/` paths and `file://` URLs. Profiling replies no longer insert `0n` or `3n` into drafts after an incomplete escape sequence. Custom terminal callbacks retain access to their adapter across screen changes.
