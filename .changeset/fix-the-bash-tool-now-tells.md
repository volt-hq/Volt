---
"@hansjm10/volt-coding-agent": patch
---

fix(jobs): The bash tool now tells the model that a command moved to a background job after going silent keeps running until its timeout or a cancel, and the move notice says whether a timeout applies. ([#1376](https://github.com/volt-hq/Volt/issues/1376))

The run_code tool also tells the model that a bash command a script runs is killed when it goes silent instead of moving to a background job, and that a script cannot start one.
