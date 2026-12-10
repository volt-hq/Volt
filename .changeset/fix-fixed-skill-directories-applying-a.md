---
"@hansjm10/volt-coding-agent": patch
---

fix(skills): Fixed skill directories applying a nested ignore file's un-anchored patterns only one level deep and reading an escaped leading `!` as a negation, so skill loading now follows the same ignore rules as package discovery. ([#1265](https://github.com/volt-hq/Volt/issues/1265))
