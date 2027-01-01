---
"@hansjm10/volt-coding-agent": patch
---

feature(tui): Choose `sound` under **Turn done alert** in `/settings` to hear a kalimba chime when Volt finishes a response while the terminal is unfocused.

Set `terminal.turnDoneAlert` to `"sound"` to enable it in settings.json. Playback runs on the machine hosting the TUI using Windows PowerShell, macOS `afplay`, or Linux `pw-play`, `paplay`, or `aplay`. If playback fails, Volt rings the terminal bell. Cache expiry does not play the chime.
