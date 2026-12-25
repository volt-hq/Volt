# Shared terminal UI

Start `volt` from an interactive shell. Set `VOLT_SHARED_UI=0` to disable
sharing. The standalone launcher runs the adjacent `volt-runtime` for direct
commands, service startup and the short-lived interactive bootstrap. The npm
bin uses an adapter from its own installation. Unix replaces the Node process
when execve is available. The Windows installer configures the global npm
shims to wait directly on the adapter after a short-lived Node probe verifies it.
Unmanaged Windows bins keep a waiting Node parent. See [Windows setup](../../docs/windows.md)
for activation and restoration. Elevated Windows terminals, Node
preloads, pipes, explicit API keys and startup benchmarks run directly.

## Building

Use the normal package build with Rust 1.97.1 and a native C toolchain.
The local npm build includes only the current target and can run without a
launcher when development tools are unavailable. Standalone requires the
toolchain. Release builds use static musl for both Linux CPUs. Publication
takes all six launchers from the checked standalone candidate archives and
checks their source commit, target, file mode and digests. No installation
scripts or separate adapter downloads are needed.

## Lifetime and isolation

Each invocation starts a short-lived bootstrap process. It locates or starts a dedicated UI host using an owner-private directory under the agent directory. Keep that directory private to your OS account. The adapter and host exchange single-use proofs over loopback before passing input or output. The adapter owns raw mode, resize notifications and external editor execution. The host chooses the editor's program and arguments. The adapter runs exactly those and reports one of three answers: the editor ended with an error, ended well, or could not start. The UI host continues running for ten seconds after its last terminal closes.

The user, installation, working directory and launch environment must match. Volt removes the terminal identifiers and program resume token before starting a host. Each view privately restores its own identifiers for the daemon connection. The resume token stays out of the daemon, workers and editor. Project trust still runs through the normal worker path. Different views own their own protocol clients, render state, bindings and themes. Extension code continues running in conversation workers.

The adapter bounds its output queue. A slow terminal can be disconnected if its queue fills. All views in one UI host share the JavaScript event loop and a crash boundary. A UI host failure closes its adapters and restores terminal modes. The daemon retains persisted sessions. Open a new terminal and use `/resume` to return to a saved session. Unsaved editor contents can be lost.
