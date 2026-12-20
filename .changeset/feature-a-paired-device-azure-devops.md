---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-protocol": patch
---

feature(remote): From a paired phone, list active Azure DevOps pull requests, [review a PR](https://volt-cli.dev/docs/usage/#code-review) in its own worktree, and complete it once required policies pass. ([#1399](https://github.com/volt-hq/Volt/issues/1399))

Check branch policies and reviewer votes before choosing an allowed merge method. Completion requires merge access and an Azure CLI sign-in or a personal access token with Code (Read & write). Volt keeps the source branch and leaves linked work items unchanged. The list excludes PRs from forks and work items.
