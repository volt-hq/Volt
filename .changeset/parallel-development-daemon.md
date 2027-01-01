---
"@hansjm10/volt-coding-agent": patch
---

improvement(daemon): The PowerShell and Bash source launchers start faster and share a development daemon that runs alongside installed Volt with separate conversations and phone pairings. ([#2168](https://github.com/volt-hq/Volt/issues/2168))

Settings and provider logins are shared. Run `./volt-test.ps1 daemon restart` or `./volt-test.sh daemon restart` from the checkout you want to use after switching copies.
