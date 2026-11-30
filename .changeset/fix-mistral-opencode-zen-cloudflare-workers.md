---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-ai": patch
---

fix(models): Mistral, OpenCode Zen, Cloudflare Workers AI, and Xiaomi MiMo now default to current models after their previous default models were retired.

The new defaults are `mistral-large-latest`, `kimi-k2.7-code`, `@cf/deepseek-ai/deepseek-v4.1-flash-1017`, and `mimo-v2.6-pro`. The built-in model catalog is refreshed to match what each provider currently lists.
