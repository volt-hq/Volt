---
"@hansjm10/volt-coding-agent": minor
"@hansjm10/volt-protocol": minor
---

breaking(remote): The open issues list now includes each GitHub label's current repository color when available. ([#1445](https://github.com/volt-hq/Volt/issues/1445))

Clients of the `issues` query must read each label as `{name, color?}` instead of a string. Use `name` for filtering. `color` is six hex digits without `#`; keep showing the label when the color is absent.
