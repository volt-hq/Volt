---
"@hansjm10/volt-coding-agent": patch
---

improvement(extensions): The extension exec API now keeps at most 10 MiB of each of stdout and stderr instead of collecting output without limit; a result past the limit is marked stdoutTruncated or stderrTruncated, and maxOutputBytes changes the limit. ([#1268](https://github.com/volt-hq/Volt/issues/1268))
