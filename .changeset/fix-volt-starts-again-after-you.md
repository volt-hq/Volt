---
"@hansjm10/volt-coding-agent": patch
---

fix(daemon): Volt starts again after you stop or restart the daemon while a conversation is stuck; before, the stuck conversation could keep it from starting until you ended its process by hand. ([#1616](https://github.com/volt-hq/Volt/issues/1616))
