---
"@hansjm10/volt-coding-agent": patch
---

fix(security): Volt no longer passes a terminal's Program Resume token (`OSC7577_TOKEN`) to the programs it starts, including tools, package installs, store lookups, language servers, and the git, gh, and az runs the daemon starts. ([#1131](https://github.com/volt-hq/Volt/issues/1131), [#1137](https://github.com/volt-hq/Volt/issues/1137), [#1154](https://github.com/volt-hq/Volt/issues/1154))
