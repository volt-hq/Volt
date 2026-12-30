---
"@hansjm10/volt-coding-agent": patch
---

fix(sessions): A partial ID given to `--session` or `--fork` that fits several sessions now ends with a list of them and exit code 1, instead of opening the one used last. ([#1853](https://github.com/volt-hq/Volt/issues/1853))
