---
"@hansjm10/volt-agent-core": patch
"@hansjm10/volt-protocol": patch
"@hansjm10/volt-coding-agent": patch
---

improvement(protocol): Conversation logs mark the message that started each run with `startsRun`, so a finished turn folds apart from the next run even when a tool such as `submit_plan` stopped it and a plan approval started the next one ([#1235](https://github.com/volt-hq/Volt/issues/1235)).

Local projections send the mark in message and custom message payloads; remote projections, which send those entries as transcript views only, do not.
