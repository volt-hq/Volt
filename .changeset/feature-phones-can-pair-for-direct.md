---
"@hansjm10/volt-coding-agent": patch
"@hansjm10/volt-protocol": patch
---

feature(remote): [Pair a phone](https://volt-cli.dev/docs/daemon/#manage-remote-access-from-the-tui) for direct connections without approving managed relay access, then enable the relay later without pairing again. ([#1220](https://github.com/volt-hq/Volt/issues/1220))

If relay setup is unavailable, `volt remote pair` and **Pair a phone** explain why the ticket is direct-only. The daemon stops retrying the relay without access, and `volt daemon status` and `volt remote status` no longer return an error just because Volt Pro is inactive.
