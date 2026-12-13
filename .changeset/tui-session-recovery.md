---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-tui": patch
---

fix(tui): Volt finishes shutdown after failed input drains and restores terminal modes across interrupted editor and suspend handoffs.

A failed renderer restart no longer blocks later handoffs. Profiling keeps status replies out of custom terminal input and pauses probes if a query cannot be written.
