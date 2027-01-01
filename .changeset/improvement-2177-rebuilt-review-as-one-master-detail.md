---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-tui": patch
---

improvement(review): Rebuilt `/review` as one master-detail Review screen: start a review from a target list with a searchable base and commit picker and one options form, follow its stages, usage, and files, browse its findings to fix or dismiss chosen ones, and edit every review setting in the new Review category of `/settings`. ([#2177](https://github.com/volt-hq/Volt/issues/2177))

A completed review no longer moves you to a findings conversation: open its findings on the screen and choose which to fix. `/review tools` opens the Auxiliary tools checklist in `/settings`, the review and verifier models are set there instead of in the options form, `/review commit` needs its commit, and the `app.reviewTools.toggle` keybinding is gone: the checklist takes `tui.select.toggle`, and the screen's own keys are `app.review.*`.
