---
"@hansjm10/volt-coding-agent": patch
---

feature: Added goal mode: `/goal <objective>` works without further input until the objective is done, checks the result in a separate read-only session, and reports what it finished, what it could not, and what it assumed.

Escape stops a goal and `/goal` resumes it. A goal waits out provider outages and usage limits, goes on after a restart, and keeps the computer awake while it runs. Extensions that register a `/goal` command or an `update_goal` tool no longer load, because goal mode reserves both names.
