---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-protocol": patch
"@hansjm10/volt-tui": patch
---

improvement(plan): Expanded planning cards show each unfinished item's detail under it, so the transcript and HTML exports record the plan as submitted and approved, not only its item names.

The `submit plan`, `execute plan`, `update plan`, `plan progress`, and `request replan` cards all draw their checklist this way. A checklist the details would cut short leaves them out and says so. Step lists in `UiNode` data gain an optional `description` on the list and on each step, which clients wrap under the title or the step; `StepProgress` in the TUI package renders both.
