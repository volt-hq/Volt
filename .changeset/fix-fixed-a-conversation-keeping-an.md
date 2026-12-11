---
"@hansjm10/volt-coding-agent": patch
---

fix(sessions): Fixed a conversation keeping an in-memory copy of every entry it appended for as long as it stayed open, so memory no longer grows with a long session's tool output and images. ([#1266](https://github.com/volt-hq/Volt/issues/1266))
