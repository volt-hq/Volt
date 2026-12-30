---
"@hansjm10/volt-coding-agent": patch
---

improvement(review): A review appears in the job list as soon as you start it, shows each step while it captures what it reviews, and can be cancelled then, also from a phone; you can go on typing meanwhile. ([#1667](https://github.com/volt-hq/Volt/issues/1667))

An extension now learns from `ended`, and no longer from `ctx.reviews.start` rejecting, that a target could not be reviewed: `ended` resolves with `failed` and the reason. A review whose capture fails or is cancelled leaves no run record.
