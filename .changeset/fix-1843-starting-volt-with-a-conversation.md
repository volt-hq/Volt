---
"@hansjm10/volt-coding-agent": patch
---

fix(sessions): Starting Volt with a conversation that cannot be opened (`--session` or `--fork` with a missing, empty or foreign file, or `-c` with a damaged session store) now ends with one line that says why, instead of a stack trace. ([#1843](https://github.com/volt-hq/Volt/issues/1843))
