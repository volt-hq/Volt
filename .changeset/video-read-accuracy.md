---
"@hansjm10/volt-coding-agent": patch
---

fix(tools): Fixed `video_read` skipping opening frames, selecting neighboring frames from reused timestamps, and scanning whole recordings for short reads through the end.

Right-angle rotations with origin correction and local POSIX recording names such as `12:34:56.mp4` now work. Conflicting frame transforms are rejected instead of returning misleading crops. Replacement tools named `video_read` keep their image previews.
