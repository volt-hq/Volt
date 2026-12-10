---
"@hansjm10/volt-coding-agent": patch
---

improvement(tools): A tool call refused for the agent to correct is no longer shown as a failed call: the agent reads why and retries, and the call appears only once the tool has rejected three in a row.

The planning tools use this for calls the plan refuses as written, such as item text over 64 characters, a stale revision, an update that changes nothing, and progress out of order. Extensions can do the same by throwing `ToolRejectionError` from a tool's `execute`; the call ends as an error result whose details are `{ rejection: { consecutive } }`. Failures the agent cannot fix by rewriting the call still show at once.
