---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-tui": patch
---

improvement(tui): Compatible interactive terminals now share a renderer by default to reduce memory use when several terminals are open. Set `VOLT_SHARED_UI=0` to run each UI separately.
