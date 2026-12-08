---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-tui": patch
---

improvement(tui): Regular mode writes finished transcript rows to terminal scrollback once and redraws only the rows that can still change, so long conversations stay responsive. ([#1165](https://github.com/volt-hq/Volt/issues/1165))

Expanding tool output (Ctrl+O) and toggling thinking blocks (Ctrl+T) now apply in place only to the rows that can still change and to rows written after; once rows are in scrollback, the key also opens the `/transcript` viewer, where the change shows on the whole transcript. Showing a conversation, a resize, a theme change, another conversation, or the new `/redraw` command writes the newest messages to scrollback, up to `terminal.scrollbackReplayLines` lines (3000 by default), under a line that points to `/transcript` for older ones. Opening and closing selectors no longer redraws scrollback.
