---
"@hansjm10/volt-coding-agent": minor
"@hansjm10/volt-protocol": minor
---

breaking(remote): Removed tool lists stored with a workspace; a workspace that still has one gives phones no tools until you remove it and add it again. ([#1536](https://github.com/volt-hq/Volt/issues/1536))

Restart a daemon that is still running with `volt daemon restart`. The daemon log, `volt daemon status`, and `/remote` then name each workspace whose stored record still had a tool list. Conversations phones open there have no tools except Volt's own planning tools, also after you register the workspace again under the same name. To move over:

1. List the tools phones must not have, in any workspace, in the global `remote.denyTools`, and run `volt daemon restart`.
2. Run `volt remote workspace remove <name>`, which asks you to remove the workspace's managed worktrees first if it has any, then `volt remote workspace add <path> --name <name>`.

In `volt daemon status --json` and `volt remote status --json`, a workspace no longer has `allowedTools`; a blocked one has `toolsBlocked: true`. For SDK callers, `upsertIrohRemoteWorkspace`, `selectIrohRemoteWorkspace`, and `IrohRemoteHostStateManager.upsertWorkspace` no longer take `allowTools`, `resolveIrohRemoteRuntimeToolPolicy` no longer takes `workspaceAllowTools`, and `IrohRemoteWorkspace` has `toolsBlocked` in place of `allowedTools`.
