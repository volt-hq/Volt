---
"@hansjm10/volt-coding-agent": patch
---

fix(daemon): A conversation can be opened again when an extension's `session_shutdown` handler kept it from closing; before, opening it hung until the daemon was restarted. ([#1490](https://github.com/volt-hq/Volt/issues/1490))
