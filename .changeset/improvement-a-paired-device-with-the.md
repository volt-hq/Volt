---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-protocol": patch
---

improvement(remote): A paired device with the default coding access can create and remove worktrees and have a pull request checked out for review, as full access already could. ([#1398](https://github.com/volt-hq/Volt/issues/1398))

Starting an agent in a new worktree, or a pull request review, from the phone no longer needs the device's access raised to full. The review and chat presets are unchanged. A phone paired earlier gains the permission when it is paired again or its access is set again with `volt remote access <node-id> set coding`.
