# Windows Setup

Volt requires a bash shell on Windows. Checked locations (in order):

1. Custom path from `~/.volt/agent/settings.json`
2. Git Bash (`C:\Program Files\Git\bin\bash.exe`)
3. `bash.exe` on PATH (Cygwin, MSYS2, WSL)

For most users, [Git for Windows](https://git-scm.com/download/win) is sufficient.

## Custom Shell Path

```json
{
  "shellPath": "C:\\cygwin64\\bin\\bash.exe"
}
```

## POSIX Paths in File Tools

With Git Bash, MSYS2, or Cygwin as the shell, the file tools (`read`, `write`, `edit`, `ls`, `find`, `grep`, `lsp`, `image_gen`) resolve POSIX absolute paths through that shell's mounts, so they name the same file as `bash`. `/tmp/x` is the shell's `/tmp` (your `TEMP` directory under Git Bash), and `/c/Users/x` (or `/cygdrive/c/Users/x` under Cygwin) is `C:\Users\x`. Volt reads the mount table from the shell the first time a tool sees such a path. Windows paths (`C:\...`, `C:/...`), relative paths, and `~/` paths are unchanged, and paths are not translated for WSL bash.

The `bash` tool points `TMPDIR`, `TMP`, and `TEMP` at the session's [scratch directory](settings.md#scratch-directories). The shell starts with your own `TEMP` and `TMP` and sets them to the scratch directory itself, so the shell's `/tmp` mount stays at your `TEMP`, and so does the `/tmp` of other Git Bash windows you open meanwhile.
