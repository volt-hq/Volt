---
"@hansjm10/volt-coding-agent": patch
---

fix(jobs): The bash tool now tells the model that a command moved to a background job after going silent keeps running until its timeout or a cancel, and the move notice says whether a timeout applies. ([#1376](https://github.com/volt-hq/Volt/issues/1376))
