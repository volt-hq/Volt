---
"@hansjm10/volt-agent-core": patch
"@hansjm10/volt-coding-agent": patch
---

fix(tui): Late LSP diagnostics fold with the edit or write that produced them, even when calls reuse IDs or an extension changes a tool result.

This also applies to edits and writes inside `run_code` and to SDK tools registered directly by extensions. Expanding finished turns restores diagnostics in the order they arrived.
