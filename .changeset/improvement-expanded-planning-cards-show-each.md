---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-protocol": patch
"@hansjm10/volt-tui": patch
---

improvement(plan): Plan checklists use short titles with optional details, so you can read the full instructions in the plan pane, expanded cards, transcripts, and HTML exports.

`update_plan` accepts a `detail` alongside each item’s `text`, which is limited to 64 characters. Expanded cards show details for unfinished items and say when there isn’t room to include them.
