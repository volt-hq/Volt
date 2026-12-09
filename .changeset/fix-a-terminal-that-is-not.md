---
"@hansjm10/volt-coding-agent": patch
---

fix(daemon): A terminal that is not allowed to connect to the running daemon (for example, a normal Windows terminal when the daemon was started from an Administrator one) now fails at once with the cause instead of waiting about 150 s on "Starting the Volt daemon", and `volt daemon status` reports it instead of "voltd is not running". ([#1216](https://github.com/volt-hq/Volt/issues/1216))
