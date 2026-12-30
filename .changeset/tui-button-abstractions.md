---
"@hansjm10/volt-tui": patch
"@hansjm10/volt-coding-agent": patch
---

improvement(tui): Added dedicated button surface theme tokens (`buttonBg`, `buttonHoverBg`) and shared inline row and list-window primitives.

- Built-in dark and light themes now define dedicated `buttonBg` and `buttonHoverBg` tokens (optional for custom themes, falling back to `userMessageBg` and `selectedBg`) and distinct light-theme `borderAccent` contrast.
- `@hansjm10/volt-tui` exposes `buildInlineRow`, `wrapInlineRows`, `buildSplitInlineRow`, and `ListWindow` to unify inline button layout and sticky list scrolling across TUI and coding-agent components.
