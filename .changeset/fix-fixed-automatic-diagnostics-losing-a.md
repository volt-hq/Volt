---
"@hansjm10/volt-coding-agent": patch
---

fix(lsp): Fixed automatic diagnostics losing a file's pre-edit baseline, and reporting its existing findings as new, when other files are edited in parallel. ([#1247](https://github.com/volt-hq/Volt/issues/1247))

Checks of other files no longer run while a baseline is collected, so a file that depends on one being edited is checked against the dependency's edited content, not its pre-edit content.
