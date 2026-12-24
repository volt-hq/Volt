---
"@hansjm10/volt-coding-agent": patch
---

fix: Project trust and extension permissions are read at once, instead of stalling or failing, while another process holds the lock on them. ([#1277](https://github.com/volt-hq/Volt/issues/1277))
