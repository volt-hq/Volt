---
"@hansjm10/volt-coding-agent": patch
---

fix(remote): `volt remote workspace add` without `--name` now gives a second folder of the same name its own name, such as `api-2`. ([#1669](https://github.com/volt-hq/Volt/issues/1669))

It refuses a managed worktree, as **Register current directory** in `/remote` does: use the parent workspace. **Register current directory** now shares a workspace that was registered for this computer only.
