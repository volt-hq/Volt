---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-protocol": patch
---

improvement(remote): A phone app that speaks another protocol version than the computer now gets a stable `protocol_mismatch` answer with the versions Volt accepts, instead of a generic error, so it can say which side to update. ([#416](https://github.com/volt-hq/Volt/issues/416))
