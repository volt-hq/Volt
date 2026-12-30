---
"@hansjm10/volt-coding-agent": patch
---

improvement(daemon): The opt-in Rust daemon now supports phone session switching, workspace and code-host management, model and extension discovery, managed relay access, and completion notifications.

Phone opens now queue when four preparations are running. Connection diagnostics distinguish early disconnects, handshake failures and admission limits without recording peer messages. Device revocation blocks local access immediately and waits for push cleanup and a first attempt to remove each eligible relay endpoint before replying.

Phone PR reviews use the registered workspace's trust decision for project resources in nested source repositories.

Local worktree cleanup can reclaim explicitly configured disposable checkouts and purge eligible recovery copies. TypeScript remains the shipped daemon.
