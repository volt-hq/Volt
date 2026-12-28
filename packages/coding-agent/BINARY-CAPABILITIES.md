# Standalone Binary Capabilities

Keep the native `volt` launcher and `volt-runtime` together, including their
`.exe` extensions on Windows. The runtime is a Node.js 22.23.1 Single Executable
Application. It starts the daemon and conversation workers directly.

Ordinary interactive terminals share a renderer when the installation, user,
directory, profile and environment match. Each keeps its own input, display,
session and trust prompts. Closing a terminal leaves its siblings running.
If the renderer crashes, all its views close and unsent drafts can be lost.
Use `volt --resume` for persisted conversations. Set `VOLT_SHARED_UI=0` before
launching Volt for a separate UI process. This also works for npm installations.
Pipes, print mode and administrative commands run directly.

It does **not** include the required `@hansjm10/volt-iroh` wrapper or any native
Iroh binding and cannot provide remote/iOS access: `volt daemon` runs for local
clients and conversation workers only. Install `@hansjm10/volt-coding-agent`
through npm for remote support. The npm
package requires the exact wrapper while npm selects an optional platform
binding; `--omit=optional` disables phone transport, and Darwin x64 is unsupported.

Release binaries are built natively for macOS arm64/x64, Linux arm64/x64, and
Windows arm64/x64. Each archive includes its matching capability-rooted
workspace filesystem addon, its native `@hansjm10/volt-image` image processing
and terminal-graphics addon, and the Rust dependency license inventories for
both addons. The official Node.js Linux binaries require glibc 2.28 or newer and
do not support Alpine/musl, even though the npm package also carries musl
prebuilds. Windows beta executables are not
Authenticode-signed; verify the release archive against the published
`SHA256SUMS` before running it. macOS binaries are ad-hoc signed after SEA
injection, not Developer ID notarized.

Image resizing, PNG conversion, and inline Kitty, iTerm2, and Sixel terminal
previews in `volt` decode PNG, JPEG, GIF, WebP, and BMP via the staged
`@hansjm10/volt-image` addon (animated GIF/WebP pass through unchanged when
already within inline limits, or fall back to a resized still frame when
oversized).

See `THIRD-PARTY-NOTICES.md` and the archive's generated
`binary-license-manifest.json` for the exact embedded runtime and JavaScript
license inventory. Rust notices are under `LICENSES/workspace-fs-rust/` and
`LICENSES/volt-image-rust/` (plus `LICENSES/volt-image-LICENSE-{MIT,APACHE}.txt`).
`standalone-file-manifest.json` records the checksum, size, and mode of every
other staged archive file, including the matching native addons and notices.
