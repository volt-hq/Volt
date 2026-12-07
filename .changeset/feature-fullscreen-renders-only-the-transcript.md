---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-tui": patch
---

feature(tui): Fullscreen renders only the transcript rows in view, search scans the transcript in the background, and /transcript opens the same scrollable, searchable transcript from regular mode. ([#1164](https://github.com/volt-hq/Volt/issues/1164))

Fullscreen prompt navigation stops at each user message, and selection and copy read the transcript a row at a time. With `fullscreenExitOutput: "transcript"`, Volt now prints the transcript row by row on exit, without the editor and footer, and tool calls show in it.
