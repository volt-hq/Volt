---
"@hansjm10/volt-coding-agent": patch
---

fix(daemon): Worktree cleanup now protects nested Git checkouts, tracked content, excluded files, and session working directories, and no longer deletes output through links outside the recovery copy ([#1404](https://github.com/volt-hq/Volt/issues/1404)).
