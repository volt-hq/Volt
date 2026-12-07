---
"@hansjm10/volt-coding-agent": patch
---

improvement(lsp): Automatic diagnostics after edit and write now report only findings the change introduced, compared with the file's diagnostics before the edit, instead of listing pre-existing problems on a file's first check or again after lines shift. ([#1191](https://github.com/volt-hq/Volt/issues/1191))
