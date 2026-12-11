---
"@hansjm10/volt-coding-agent": patch
---

fix(daemon): Relay access now shows as revoked as soon as the credential service refuses a claim, and a phone that asks for it is told to pair again from /remote instead of seeing a raw error. ([#1292](https://github.com/volt-hq/Volt/issues/1292))
