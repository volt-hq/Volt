---
"@hansjm10/volt-coding-agent": patch
---

fix: An unquoted `argument-hint: [file]` in a prompt template no longer hides all extension commands, skills and templates from completion, and a template that cannot be loaded is now named under `[Prompt conflicts]` with its path and the reason. ([#1878](https://github.com/volt-hq/Volt/issues/1878))
