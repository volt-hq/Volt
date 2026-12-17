---
"@hansjm10/volt-coding-agent": patch
---

fix(daemon): Fixed worktree creation failing with worktree_limit_reached because idle checkouts were never reclaimed: dependency and build output no longer blocks cleanup, squash-merged and unmerged branches can be archived, older checkout folders are reclaimable, and deleted checkouts stop counting toward the limit ([#1404](https://github.com/volt-hq/Volt/issues/1404)).
