---
"@hansjm10/volt-tui": patch
"@hansjm10/volt-coding-agent": patch
---

feature(tui): Added clickable controls, wheel scrolling, and pane focus across [fullscreen terminals](https://volt-cli.dev/docs/usage/#interactive-mode).

- Plan Mode supports clicking either pane to focus it and clicking actions and hints directly.
- Shared TUI controls (`ActionBar`, `Tabs`, `SelectList`, `SettingsList`, `MultiSelectList`, `TreeView`, and editor autocomplete), transcript summaries, tool cards, image attachment chips, footer model/fast/thinking items (with a popup thinking-level picker), work tabs, and the transcript viewer bar respond to clicks, and vertical lists support hover selection and mouse wheel scrolling.
- Fullscreen search supports clickable previous, next, and close controls; the image lightbox supports clickable navigation/close, wheel stepping, and click-outside dismissal; the work inspector supports clickable rows, actions, and wheel scrolling; and the model selector, extension selector, and user input dialog support clickable choices, hover selection, and wheel scrolling.
