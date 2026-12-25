---
"@hansjm10/volt-agent-core": patch
"@hansjm10/volt-coding-agent": patch
---

fix: A follow-up queued while /compact or a /tree summary runs is now in the model's next request, also when a plan is open or a ! command ran last. ([#1695](https://github.com/volt-hq/Volt/issues/1695))

The same holds for a message queued before a paired phone stops a run in which a ! command ran, and a saved context overflow is now compacted before the next request also when such output, a plan or an extension message follows it.
