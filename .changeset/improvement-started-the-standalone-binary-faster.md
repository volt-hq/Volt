---
"@hansjm10/volt-coding-agent": patch
---

improvement(standalone): Started the standalone binary faster and with less memory by shipping a precompiled code cache for its bundle. ([#1223](https://github.com/volt-hq/Volt/issues/1223))

On macOS arm64, `volt` reaches its prompt about 20% sooner, each new conversation starts about 150 ms faster, and the TUI, daemon, and conversation worker each use about 20 MiB less memory.
