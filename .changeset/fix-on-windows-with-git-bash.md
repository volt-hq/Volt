---
"@hansjm10/volt-coding-agent": patch
---

fix(tools): On Windows with Git Bash, MSYS2, or Cygwin, file tools now resolve POSIX paths such as /tmp/x and /c/Users/x through the shell's mounts, so they name the same file as bash. ([#1194](https://github.com/volt-hq/Volt/issues/1194))
