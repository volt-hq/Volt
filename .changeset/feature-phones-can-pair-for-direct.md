---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-protocol": patch
---

feature(remote): Phones can pair for direct connections without approving managed relay access, and a paired phone can turn on relay access later without pairing again ([#1220](https://github.com/volt-hq/Volt/issues/1220)).

Paired devices request relay access with the new `request_relay_access` intent. `volt remote pair` and **Pair a phone** now issue a direct-only ticket, and say why relay access is not included, when the credential service is unavailable, the relay credential was revoked, a reset is pending, or another relay setup is waiting. A daemon without relay access no longer keeps trying to connect to the Volt relay. Relay access status now says that phones still connect directly while relay access is not set up, paused, expired, or revoked, and `volt daemon status` and `volt remote status` no longer exit nonzero only because the Volt Pro subscription is inactive.
