---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-protocol": patch
---

feature(remote): The `sessions` query now reports whether each session a daemon worker hosts is running or idle (`runtimeActivity`), so a paired phone can tell a detached conversation that is still working from one that is only kept warm. ([#466](https://github.com/volt-hq/Volt/issues/466))
