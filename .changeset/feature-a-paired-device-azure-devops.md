---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-protocol": patch
---

feature(remote): A paired device can list an Azure DevOps repository's active pull requests, start a review of one in its own worktree, and complete one. ([#1399](https://github.com/volt-hq/Volt/issues/1399))

Each pull request shows its branch policies, where its reviewers' votes stand, and whether Azure DevOps would complete it. Completing uses a merge type the branch's policy allows, only when every required policy is met, and never bypasses a policy; the source branch is kept and linked work items are left as they are. It needs a personal access token with the Code (Read & write) scope, or an Azure CLI sign-in. Pull requests from forks and work items are not listed.
