---
"@hansjm10/volt-tui": patch
---

fix(tui): Fixed fullscreen search and clicks targeting the wrong text, links or scrollbars, and kept selection highlights and copied text consistent as content grows, shrinks or folds. ([#2122](https://github.com/volt-hq/Volt/issues/2122))

If a caller catches a failed first-frame write, the next render retries fullscreen entry and enables keyboard and mouse input.
