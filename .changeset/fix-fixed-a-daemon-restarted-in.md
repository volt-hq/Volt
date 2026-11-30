---
"@hansjm10/volt-coding-agent": patch
---

fix(daemon): Fixed a daemon restarted in `disabled` (direct) or `development` relay mode still sending phone alerts, and repeatedly retrying a managed relay credential refresh, with a credential kept from an earlier managed-relay pairing. ([#1106](https://github.com/volt-hq/Volt/issues/1106))
