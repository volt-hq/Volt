---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-protocol": patch
---

fix: A mistake in `models.json` no longer makes custom models disappear from an open conversation: Volt keeps the last version it could read, and `/model` says why the file cannot be read. ([#1625](https://github.com/volt-hq/Volt/issues/1625))
