---
"@hansjm10/volt-coding-agent": patch
---

fix(tui): Late LSP diagnostics fold with the edit or write that produced them, even when another tool call reuses the same ID.

This also applies to edits and writes inside `run_code`. Expanding finished turns restores diagnostics in the order they arrived.
