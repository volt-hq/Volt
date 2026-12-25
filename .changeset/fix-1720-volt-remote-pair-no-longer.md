---
"@hansjm10/volt-coding-agent": patch
---

fix(remote): `volt remote pair` no longer prints a ticket for the old relay when `remote.relay` names another relay environment and only a daemon restart is missing: it asks for `volt daemon restart` first. ([#1720](https://github.com/volt-hq/Volt/issues/1720))
