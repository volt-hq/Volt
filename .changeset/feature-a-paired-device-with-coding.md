---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-protocol": patch
---

feature(remote): A paired device with coding or full access can merge a ready pull request from the phone, choosing among the merge methods the repository allows. ([#1394](https://github.com/volt-hq/Volt/issues/1394))

The merge runs on the code host as the account the computer is signed in as, and only for a pull request GitHub itself reports ready, on the commit the phone showed. A phone paired earlier gains the permission when it is paired again or its access is set again with `volt remote access <node-id> set coding`.
