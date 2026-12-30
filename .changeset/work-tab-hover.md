---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-tui": patch
---

fix(tui): Fullscreen work tab hover underlines now stay inside the brackets and match the surrounding colors across gaps between the spinner, title and timer.

TUI components can set `InlineButton.hoverInset` to shorten the hover decoration on either side without shrinking the clickable area.
