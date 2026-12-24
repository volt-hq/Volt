---
"@hansjm10/volt-coding-agent": patch
---

fix(remote): `volt remote pair` now gives a second folder of the same name its own name, such as `api-2`, and pairs with it. ([#1670](https://github.com/volt-hq/Volt/issues/1670))

In a managed worktree that no registered workspace contains it is refused: pair with the parent workspace.
