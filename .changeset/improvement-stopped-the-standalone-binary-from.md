---
"@hansjm10/volt-coding-agent": patch
---

improvement(standalone): Stopped the standalone binary from bundling a second copy of Volt's AI and protocol libraries, so it is smaller and each process uses less memory.

On macOS arm64, the TUI, daemon, and each conversation worker use about 6 MiB less memory, and the binary is 1.5 MB smaller.
