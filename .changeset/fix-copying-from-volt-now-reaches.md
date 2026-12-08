---
"@hansjm10/volt-coding-agent": patch
---

fix(clipboard): Copying from Volt now reaches the clipboard of the machine displaying it when Volt runs on another machine without SSH, such as in a remotely attached terminal multiplexer pane; copies also send OSC 52 alongside the native clipboard tools.
