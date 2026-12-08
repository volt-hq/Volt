---
"@hansjm10/volt-coding-agent": patch
---

fix(lsp): Fixed `volt lsp audit` undercounting recent windows on large session stores: it now reads only the requested window, newest first, reports how far back a limited scan reached, and allows 256 MiB per scan. ([#1193](https://github.com/volt-hq/Volt/issues/1193))
