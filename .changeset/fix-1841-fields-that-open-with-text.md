---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-tui": patch
---

fix(tui): Fields that open with text in them now have the cursor at its end, so Backspace and typing change the end of the text: rename in `/resume`, labels in `/tree`, the search that `/model <text>` opens with, and text and number fields in forms. ([#1841](https://github.com/volt-hq/Volt/issues/1841))

An extension that calls `setValue` on an `Input` gets the cursor at the end too, as with `Editor.setText`.
