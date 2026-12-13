---
"@hansjm10/volt-tui": patch
---

fix(tui): Fixed profiling probes interfering with bracketed pastes or triggering Escape on delayed replies.

Fullscreen scroll latency now includes prompt lookup and selection scrolling. Volt also waits for late key releases after resetting keyboard modes before returning to the shell.
