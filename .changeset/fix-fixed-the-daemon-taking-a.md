---
"@hansjm10/volt-coding-agent": patch
---

fix(daemon): Fixed the daemon taking a terminal's resume token back from the login session environment, so git, gh, and az runs started by the daemon no longer inherit it. ([#1154](https://github.com/volt-hq/Volt/issues/1154))
