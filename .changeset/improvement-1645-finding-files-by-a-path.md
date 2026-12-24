---
"@hansjm10/volt-coding-agent": patch
---

improvement(tools): Finding files by a path pattern such as src/**/index.ts stops once it has the results asked for, instead of going through every match. ([#1645](https://github.com/volt-hq/Volt/issues/1645))

Edits of large files also take less work, since what changed is worked out once instead of twice.
