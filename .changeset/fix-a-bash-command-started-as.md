---
"@hansjm10/volt-coding-agent": patch
---

fix(jobs): A bash command started as a background job is no longer killed and marked failed after 300 seconds without output, so watchers and test runs that send their output to a file or through tail keep running.

Silence never ends a background job now; its wall-clock `timeout`, a cancellation, or the end of the session does, and `stallTimeout` has no effect on it. Foreground commands are unchanged: they still move to a background job at their silence timeout.
