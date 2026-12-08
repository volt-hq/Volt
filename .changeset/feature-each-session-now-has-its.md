---
"@hansjm10/volt-coding-agent": patch
---

feature(tools): Each session now has its own [scratch directory](https://volt-cli.dev/docs/settings/#scratch-directories): bash points TMPDIR, TMP, TEMP, and VOLT_SCRATCH_DIR at it, overflow output from bash and run_code goes there, and it is removed when the session is deleted or unused for scratch.retentionDays (30 by default). ([#1199](https://github.com/volt-hq/Volt/issues/1199))
