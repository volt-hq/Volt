---
"@hansjm10/volt-coding-agent": patch
---

improvement(remote): Conversations opened from a paired phone now get `run_code` under the default remote tool grant while `codeMode.enabled` is on. ([#1110](https://github.com/volt-hq/Volt/issues/1110))

A custom grant that names `run_code` no longer activates it while `codeMode.enabled` is off; a custom grant, workspace ceiling, or `remote.allowTools` list still has to name it.
