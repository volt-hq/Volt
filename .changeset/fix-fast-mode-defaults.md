---
"@hansjm10/volt-coding-agent": patch
---

fix(settings): New CLI sessions with `--name` now honor the Fast default, and unrelated settings changes no longer retry failed `/fast` saves.

If `/fast on` enables priority processing but cannot save the default, Volt still warns that it may cost more.
