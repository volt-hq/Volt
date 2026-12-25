---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-tui": patch
---

improvement(tui): Prompts, `!` commands, thinking blocks, tool calls, folded turns, plans, `/work` and progress bars now use Braille marks: a ring waits, an orbiting arc runs, and the filled ring is done.

The orbit holds still under `REDUCE_MOTION`. Only the first line of a prompt or command carries a mark, which text selected by the terminal itself includes.
