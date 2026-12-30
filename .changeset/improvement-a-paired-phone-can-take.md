---
"@hansjm10/volt-agent-core": patch
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-protocol": patch
---

improvement(remote): A paired phone can take back one message it or another client queued; the others stay queued and the run goes on. ([#2135](https://github.com/volt-hq/Volt/issues/2135))

Protocol clients: `withdraw_queued` takes an optional `clientMessageId` and is available to paired devices with one.
