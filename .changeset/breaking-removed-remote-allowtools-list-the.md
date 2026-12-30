---
"@hansjm10/volt-coding-agent": minor
"@hansjm10/volt-protocol": minor
---

breaking(remote): Removed `remote.allowTools`: list the tools phones must not have in `remote.denyTools`, which `volt daemon status` and `/remote` now show. ([#1535](https://github.com/volt-hq/Volt/issues/1535))

While a `remote.allowTools` is left anywhere in the global settings, a profile included, conversations a phone opens have no tools except Volt's own planning tools. The daemon log, `volt daemon status`, and `/remote` name each one. To move over:

1. Delete `remote.allowTools` from `settings.json`, also under `profiles`.
2. List the tools phones must not have in the global `remote.denyTools`.
3. Run `volt daemon restart`.

In `volt daemon status --json` and `volt remote status --json`, `remotePolicy` now holds `denyTools` and `toolsBlockedBy`, the paths of leftover settings, in place of `allowTools`. SDK callers of `resolveIrohRemoteRuntimeToolPolicy` pass `denyAll: true` for no tools, and `denyTools` for named ones, in place of `daemonAllowTools`.
