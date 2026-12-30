---
"@hansjm10/volt-coding-agent": patch
---

fix(daemon): Fixed the source-only Rust daemon dropping approved phone relays, attaching sessions from the wrong store and closing sibling conversations after failed opens.

Checkout and retention jobs now run in the background, and repeated checks of dirty worktrees no longer accumulate lock files. Native LAN discovery replaces the persistent Node helper and retries lost announcements.
