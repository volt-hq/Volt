---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-protocol": patch
---

feature(remote): From a [paired phone](https://volt-cli.dev/docs/daemon/#manage-remote-access-from-the-tui), browse workspace repositories, see GitHub checks and review decisions, and merge a pull request when it’s ready. ([#1392](https://github.com/volt-hq/Volt/issues/1392), [#1394](https://github.com/volt-hq/Volt/issues/1394))

With coding or full access, choose a merge method the repository allows. Volt uses the computer's signed-in account and merges only the commit shown on the phone, when GitHub reports it ready. For a previously paired phone, pair it again or reapply its access level (for example, `volt remote access <node-id> set coding`).
