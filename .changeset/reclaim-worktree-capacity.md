---
"@hansjm10/volt-coding-agent": patch
---

fix(daemon): Fixed `worktree_limit_reached` when deleted or idle checkouts still occupied worktree slots ([#1404](https://github.com/volt-hq/Volt/issues/1404)).

Volt can archive idle checkouts in older folders and on unmerged or squash-merged branches, keeping their commits for resume. Cleanup can discard regenerable ignored output such as `node_modules` and `dist`.
