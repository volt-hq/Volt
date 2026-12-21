# Experimental shared terminal UI

The optional `volt-ui` launcher opens a new interactive session. Use the regular Volt command for flags, session selection, print mode, administration and automation. This prototype is built separately. It does not change the default launcher or the release file set.

## Local build

Build Volt and the matching TUI from the same revision. The adapter uses the Rust standard library and the platform terminal APIs. It has no Cargo dependencies. From the repository root on Windows, run

```powershell
rustc --edition=2024 -C opt-level=s -C strip=symbols packages/coding-agent/native/terminal-adapter/main.rs -o "$env:TEMP\volt-ui.exe"
```

Open a terminal in the project directory. For the npm build, pass the Node executable and the full path to the built CLI. For the standalone build, pass the full path to Volt. Use a trusted installation with its original sidecars. For example, with the checkout in `C:\src\Volt` and the standalone archive unpacked in `C:\apps\Volt`, choose one of

```powershell
& "$env:TEMP\volt-ui.exe" (Get-Command node.exe).Source C:\src\Volt\packages\coding-agent\dist\core\npm\cli.js
& "$env:TEMP\volt-ui.exe" C:\apps\Volt\volt.exe
```

Open the same command in other terminals to share a renderer. Set `VOLT_PROFILE` in the launching environment to choose a profile. Use one installation per agent directory while testing. Windows x64 is the tested target. Linux and macOS support is experimental and needs native validation.

## Lifetime and isolation

Each invocation starts a short-lived bootstrap process. It locates or starts a dedicated UI host using an owner-private directory under the agent directory. Keep that directory private to your OS account. The adapter and host exchange single-use proofs over loopback before passing input or output. The adapter owns raw mode, resize notifications and external editor execution. The UI host continues running for ten seconds after its last terminal closes.

The user, installation, working directory and launch environment must match. Volt removes the terminal identifiers and program resume token before starting a host. Each view privately restores its own identifiers for the daemon connection. The resume token stays out of the daemon, workers and editor. Project trust still runs through the normal worker path. Different views own their own protocol clients, render state, bindings and themes. Extension code continues running in conversation workers.

The adapter bounds its output queue. A slow terminal can be disconnected if its queue fills. All views in one UI host share the JavaScript event loop and a crash boundary. A UI host failure closes its adapters and restores terminal modes. The daemon retains persisted sessions. Open a new terminal and use `/resume` to return to a saved session. Unsaved editor contents can be lost.
