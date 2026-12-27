---
"@hansjm10/volt-coding-agent": patch
---

fix(sessions): Continuing a conversation of another folder without a terminal (`volt --session <id>` with `-p`, `--mode json` or `--mode rpc` in a script) now ends with exit code 1 and an error that says how to continue or copy it, instead of asking a question nobody can answer, and `volt -r` there says that it needs a terminal. ([#1851](https://github.com/volt-hq/Volt/issues/1851))
