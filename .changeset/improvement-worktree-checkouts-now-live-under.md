---
"@hansjm10/volt-coding-agent": patch
---

improvement(daemon): Worktree checkouts now live under a readable `<workspace-folder>-<hash>` directory instead of the dash-encoded workspace path, so workspaces with similar paths can no longer share a directory.

Existing worktrees stay usable and removable at their old paths, but idle-worktree reclamation skips them because their path no longer matches the expected layout. Remove and recreate them to move them to the new layout.
