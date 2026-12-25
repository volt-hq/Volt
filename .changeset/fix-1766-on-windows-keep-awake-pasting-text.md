---
"@hansjm10/volt-coding-agent": patch
---

fix(windows): On Windows, keep-awake and pasting text or images from the clipboard no longer depend on PowerShell 7's modules when Volt was started from it, and keep-awake no longer keeps showing as active after its script has failed. ([#1766](https://github.com/volt-hq/Volt/issues/1766))
