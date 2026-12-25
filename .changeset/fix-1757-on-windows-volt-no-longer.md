---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-tui": patch
---

fix(windows): On Windows, Volt no longer runs a file such as `git.cmd` from the folder it works in when it starts a program by name: it looks on `PATH` only, so an MCP server or an extension's program in the project folder is now written `.\tool`. ([#1757](https://github.com/volt-hq/Volt/issues/1757))
