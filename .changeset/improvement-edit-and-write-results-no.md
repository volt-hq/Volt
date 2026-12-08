---
"@hansjm10/volt-coding-agent": patch
---

improvement(lsp): Edit and write results no longer wait for slow LSP diagnostics: checks still running after lsp.inlineDiagnosticsMs (500 ms by default) report their findings later in a separate message that wakes the agent. ([#1192](https://github.com/volt-hq/Volt/issues/1192))
