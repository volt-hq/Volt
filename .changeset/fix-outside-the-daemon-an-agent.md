---
"@hansjm10/volt-coding-agent": patch
---

fix(daemon): Outside the daemon, an agent that enters a worktree another conversation is using is now told to create its own with git worktree add, instead of an action that fails there. ([#1482](https://github.com/volt-hq/Volt/issues/1482))
