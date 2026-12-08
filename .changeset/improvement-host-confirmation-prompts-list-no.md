---
"@hansjm10/volt-coding-agent": patch
---

improvement(tui): Extension and project trust prompts now answer the same at startup, while a conversation opens, and in a live conversation: confirmations list No before Yes, and cancelling or a timeout answers as cancelled. ([#1184](https://github.com/volt-hq/Volt/issues/1184))

Project trust hook dialogs in CLI commands such as `volt install` now honor their signal and timeout.
