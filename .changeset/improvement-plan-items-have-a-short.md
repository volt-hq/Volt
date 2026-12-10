---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-protocol": patch
---

improvement(plan): Plan checklist items have a one-line text of at most 64 characters and an optional detail, so checklists and status lines name each item without cutting it.

`update_plan` takes a `detail` beside each outcome's and substep's `text` and rejects text longer than 64 characters. The plan pane and Plan Details show each unfinished item's detail under its text, the agent's plan checkpoint includes it, and plan state in the protocol carries it as an optional `detail` field on outcomes and substeps.
