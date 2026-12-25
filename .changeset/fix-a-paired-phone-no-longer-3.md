---
"@hansjm10/volt-coding-agent": patch
---

fix(remote): A paired phone no longer sees the workspace's host path when a command quotes or escapes it, when one field holds two paths, or when Git Bash on Windows spells it. ([#1579](https://github.com/volt-hq/Volt/issues/1579))

On Windows, a workspace that is a whole drive no longer puts `/workspace` into code comments, HTML tags and other text with a slash.
