# Windows Setup

Volt requires a bash shell on Windows. Checked locations (in order):

1. Custom path from `~/.volt/agent/settings.json`
2. Git Bash (`C:\Program Files\Git\bin\bash.exe`)
3. `bash.exe` on PATH (Cygwin, MSYS2, WSL)

For most users, [Git for Windows](https://git-scm.com/download/win) is sufficient.

## Global npm launchers

On Windows x64 and ARM64, the PowerShell installer configures npm's cmd, PowerShell and Git Bash launchers to save memory in interactive terminals. A short-lived Node process checks the installed adapter before the shell runs it. Each terminal keeps its own input and output. Set `VOLT_SHARED_UI=0` to disable UI sharing.

For an existing global npm installation, run this in PowerShell with the Node version that owns the installation.

```powershell
$prefix = npm prefix -g
$setup = Join-Path $prefix 'node_modules/@hansjm10/volt-coding-agent/dist/cli/windows-npm-setup.js'
node $setup enable $prefix
```

Run `node $setup disable $prefix` to restore the original npm launchers. `volt update --self` preserves activation. A direct `npm install -g` can replace the launchers, so repeat the activation command after reinstalling. Linked, customized and unrecognized launchers stay unchanged. Ordinary npm bins, npx and local installs can still share the UI with a waiting Node process per terminal.

## Optional FFmpeg for Recordings

To [inspect screen recordings](usage.md#inspecting-screen-recordings), make native `ffmpeg.exe` and `ffprobe.exe` available on the Windows host's `PATH`. Volt does not install or bundle them. If you don't already have both, run this from a non-administrator PowerShell window:

```powershell
winget install --id Gyan.FFmpeg --exact --source winget --scope user --no-upgrade
```

Open a new terminal and verify both commands:

```powershell
ffmpeg -version
ffprobe -version
```

Shell aliases and programs installed only inside WSL do not count. If a running Volt worker still reports a missing program, finish active work first, then run `volt daemon restart` from the new terminal and reopen the conversation.

## Custom Shell Path

```json
{
  "shellPath": "C:\\cygwin64\\bin\\bash.exe"
}
```

## POSIX Paths in File Tools

With Git Bash, MSYS2, or Cygwin as the shell, the file tools (`read`, `write`, `edit`, `ls`, `find`, `grep`, `lsp`, `image_gen`, `display_image`, `present`, `video_read`) resolve POSIX absolute paths through that shell's mounts, so they name the same file as `bash`. `/tmp/x` is the shell's `/tmp` (your `TEMP` directory under Git Bash), and `/c/Users/x` (or `/cygdrive/c/Users/x` under Cygwin) is `C:\Users\x`. Volt reads the mount table from the shell the first time a tool sees such a path. Windows paths (`C:\...`, `C:/...`), relative paths, and `~/` paths are unchanged, and paths are not translated for WSL bash.

The `bash` tool points `TMPDIR`, `TMP`, and `TEMP` at the session's [scratch directory](settings.md#scratch-directories). The shell starts with your own `TEMP` and `TMP` and sets them to the scratch directory itself, so the shell's `/tmp` mount stays at your `TEMP`, and so does the `/tmp` of other Git Bash windows you open meanwhile.
