# LSP Diagnostics & Navigation

Volt runs language servers for semantic navigation, refactoring, and best-effort diagnostics after `edit` and `write`. Diagnostics supplement a build or test run; they do not prove that a project is clean.

The `lsp` tool exposes go-to-definition, references, hover, symbol outlines, diagnostics, rename, quick fixes, and a read-only `status` action. Status remains available when LSP is disabled, subject to normal tool grants, and never starts or installs servers.

## Default and Disabling

LSP and automatic diagnostics are on by default. To disable only automatic checks after `edit`/`write`, while retaining explicit diagnostics, navigation, rename, and fixes, set `lsp.autoDiagnostics` to `false` in `~/.volt/agent/settings.json` (or per project in `.volt/settings.json`):

```json
{
  "lsp": {
    "autoDiagnostics": false,
    "servers": {
      "typescript": { "autoDiagnostics": true }
    }
  }
}
```

Each server inherits the global automatic-check setting unless it supplies its own boolean override. The example keeps automatic TypeScript checks enabled. A disabled automatic check is silent, does not start/install a server or synchronize documents, and records `skipped` / `auto-diagnostics-disabled` with freshness `unknown` and source `none`. A later explicit operation synchronizes current disk content.

To disable **all semantic LSP operations**, set the master `lsp.enabled` switch to `false`:

```json
{
  "lsp": {
    "enabled": false
  }
}
```

Use `volt --lsp` to force-enable only the master switch for a run. It does not override `autoDiagnostics` or re-enable servers with `servers.<name>.enabled: false`. Status remains available without startup.

## How It Works

- Servers are spawned lazily: the first enabled automatic check or explicit semantic operation on a file with a matching extension starts the server for that file's server root.
- LSP can access files outside the current workspace, just like Volt's file tools. Absolute paths, relative paths such as `../shared/src/index.ts`, and symlink aliases work for diagnostics, navigation, refactoring, and server-initiated edits. Existing paths (or the nearest existing ancestor for new files) are canonicalized so aliases share document and server state; dangling symlinks still fail resolution. Normal tool grants and Plan mode's read-only action restrictions still apply.
- The session's canonical project workspace remains the base for configured commands and traces. It is normally the startup directory; remote and managed-worktree runtimes may retain the registered workspace or checkout while tools run from a nested directory. Accessing another repository does not load that repository's Volt settings, extensions, or other project resources: external servers use the current session's LSP configuration.
- For files inside the project workspace, server-root discovery searches upward only to that workspace and falls back to it. Markers are priority-ordered entry names: for TypeScript, a `tsconfig.json` inside the workspace wins over a closer `package.json`. For external files, the search stops at the nearest `.git` entry (including worktree `.git` files), or before climbing into the home directory or filesystem root. Without a matching marker, it uses that repository root or, for loose files, the file's directory. External projects get separate lazily started clients rather than broadening the current server to index their common parent.
- After each successful `edit`/`write`, volt syncs the new file content to the server and collects diagnostics, using pull diagnostics (`textDocument/diagnostic`) when the server supports them, otherwise waiting up to `settleMs` for the server to publish. The first collection on a freshly started server waits up to `firstSettleMs` instead, because some servers publish nothing until the project has loaded.
- The `edit`/`write` result waits at most `inlineDiagnosticsMs` (500 ms by default) for that check, including its pre-edit baseline. Pull-diagnostics servers usually finish within it. A check still running then (push-only servers, cold starts) is recorded as `pending` in the result, and the result says findings will follow. The check continues in the background. Its findings arrive later as a separate `lsp_diagnostics` message naming the file and tool call. While a turn runs, the message joins its next model request; on an idle conversation it starts a turn so the agent can react. A subagent receives late findings only during a turn, and they never extend that turn or start another: they join its next model request, if it makes one. Clean late results send no message. A newer edit or write of the same file withdraws a late report that no turn has taken yet; the newer check then compares against the content before the withdrawn edit, so its findings are reported again. A stopped turn (Esc, or a stop on a final response, policy, or tool) delivers no late reports from its checks. Late messages are not shown in remote clients.
- Before every diagnostics collection or navigation query, volt re-syncs any previously opened file whose on-disk content changed outside the `edit`/`write` tools (e.g. via `bash`: `git checkout`, codegen). Deleted files are closed on the server, and servers are notified via `workspace/didChangeWatchedFiles`.
- Automatic diagnostics at or above the configured `severity` report only **findings the edit introduced**, under a `New diagnostics` label. Volt compares the file's findings after the mutation with its findings for the pre-edit content: it reuses the server's publication when the server already holds that content, and otherwise synchronizes the pre-edit content and collects once before the new content (a created file has an empty baseline). That pre-edit collection, pull requests included, waits at most half the settle window (half of `firstSettleMs` on a freshly started server), so the new content keeps its full window. Findings match on message, code, source, and severity, with ranges mapped through the edit's line changes, so lines shifted by an edit do not make existing findings new. Matching is one to one: a second copy of an existing finding is new.
- The first check of a file summarizes pre-existing findings in one line. Its advice depends on the file's entire current count after severity filtering, including new findings. If the file fits within `maxDiagnostics`, use `lsp diagnostics` to see the pre-existing findings. If it exceeds the limit, run the project's build or type check. Baseline findings the edit removed produce a `no longer reported` notice on fresh evidence.
- When no baseline can be established (its collection timed out or failed, or custom write operations cannot read the old file), the report falls back to changes since the last delivered snapshot, labeled `pre-edit baseline unavailable`; such findings may be pre-existing. That comparison includes message, full range, severity, code, and source, before truncation.
- Other open files are eligible after a known-clean-to-failing transition, reported in a `Newly failing in other open files` section (capped at 5 files). Only files this session itself synced (or moved with an LSP edit) are eligible, so a server shared with subagents never attributes another session's open files to this session's edit. Each file carries its own freshness label; an unversioned dependent never inherits the edited file's `fresh` confidence. Current cross-file findings can still appear when the target file times out.
- The automatic report shares one `maxDiagnostics` budget across all files and has an 8 KiB text limit. Its truncation notice counts omitted entries and identifies which limits applied, including the five-other-file limit. Without a baseline, only emitted findings count as delivered, so omitted findings remain eligible on a later check. With a baseline, omitted findings become part of the next baseline. Delivery history is bounded to 256 files and 4096 fixed-size fingerprints; eviction, document closure, client replacement, restart, or reload may cause findings to be reported again.
- Usable snapshots, including empty publications, remove disappeared findings from automatic history so recurrence is reported. Only fresh evidence can produce a concise `no longer reported` notice; this is not proof of a clean build. Unverified disappearance has no recovery claim. Timeouts, cancellation, stale, and unknown results do not clear baselines or imply clean checks.
- Explicit `lsp` with `action: "diagnostics"` shows current findings for **one file** without consuming automatic delivery history. It applies the same `maxDiagnostics` limit (default 20) to that file after severity filtering. If the automatic report was truncated but individual files fit, query each of those files separately. A lookup does not replay cross-file reports or recovery notices. If a file exceeds the limit, the explicit result counts the omitted findings; repeating the lookup does not advance through them. Run the project's build or type check instead.
- One client runs per canonical `(server, server root)` pair. A failure in one nested root does not disable that server in another root.
- A session shares its language servers with its subagents, as long as they use the same project workspace and the same server settings (commands, file extensions, root markers, initialization options, server settings, `enabled`, `idleShutdownMs`, `traceFile`). Reporting settings such as `settleMs`, `severity`, `maxDiagnostics`, and `autoDiagnostics` stay per session and do not split servers. In a daemon conversation worker, each top-level conversation has its own set, shared with its subagents and the sessions its extensions move it to, even when other conversations share that worker; unrelated sessions never share. Delivery history, failure messages, and install prompts stay per session, while server health, activity, and the failed-start breaker are shared.
- Servers shut down when the last session using them closes, and after `idleShutdownMs` without use (they respawn lazily on the next operation). A conversation you leave in the TUI with `/clear`, `/resume`, or `/fork` stays open in its worker until [retention](daemon.md#retention-and-background) closes it. `/reload` keeps healthy servers running when their server settings are unchanged, and clears failed-start state; changed server settings start a separate set.
- `/lsp` shows an on-demand health snapshot: configured unused/disabled servers and per-root starting, ready, degraded, failed, blocked, or idle records. Details include resolved executable, launch source, observed version, advertised capabilities, activity/latency counters, recent successes/failures, startup stderr, and request errors. `ready` means the transport initialized, not that build settings or indexing are verified. An alive process is not necessarily ready; an idle shutdown is not a failure. Unknown capabilities differ from an initialized server advertising none. There is no background status polling. `/lsp restart` stops the session's servers, including those shared with its subagents, and clears failed-start breakers so servers resolve and spawn fresh on next use.
- `/lsp trace [path]` enables protocol tracing at runtime (`/lsp trace off` disables): JSON-RPC traffic in both directions, server stderr, workspace/server roots, resolved launch context, attempts, and lifecycle events are appended with timestamps. Relative runtime paths and persistent `lsp.traceFile` paths resolve from the canonical project workspace, not the process invocation directory or nested runtime cwd.
- Reviewed install prompts apply only to missing unchanged built-in bare commands, plus the built-in TypeScript command with a confirmed incompatible pre-7 compiler. Install prompts and concurrent attempts coalesce by reviewed recipe; cancelling one caller stops only its wait, while the shared install continues without affecting that root's startup breaker. After the installer exits successfully, Volt searches PATH again and verifies the normal LSP initialize handshake for each requesting server root before reporting readiness. A successful installer with an unresolved launcher or failed initialization is reported separately from installation failure. Explicit paths, custom commands, manual-install-only servers, and present-but-broken or unrecognized executables are never auto-installed. Offline and Plan-mode sessions never offer or run installs. Prompts and progress go to the session that started the install; a session that cannot show prompts (such as a subagent) does not use up the offer. After three failed starts, counted across every session sharing the server, only that `(server, root)` record is blocked until `/lsp restart` or `/reload`. If the last failure was an installable missing executable and the reviewed install was never offered, a session that can prompt still gets one offer while the record is blocked.

Diagnostics are best-effort: server failures or timeouts never fail a successful edit or write. Automatic results retain structured evidence even when repeated failure text is suppressed. Fix only regressions caused by the current change; unrelated diagnostics do not expand the task.

## The lsp Tool

The `lsp` tool is active by default (it still respects `--tools` and `--exclude-tools`). When disabled, only status is useful; semantic operations report unavailability without starting a server. Status and other non-mutating actions are authorized reads in Plan mode; `rename` and `fix` remain restricted writes. Actions:

| Action | Parameters | Description |
|--------|------------|-------------|
| `status` | `path?` | Inspect cached health/capabilities for all configured servers, or route by a file path; no spawn, probe, or install |
| `definition` | `path`, `symbol`, `line?` | Where a symbol is defined, with a source snippet |
| `references` | `path`, `symbol`, `line?` | All usages of a symbol across the project (capped at 50) |
| `implementations` | `path`, `symbol`, `line?` | Implementations of an interface or abstract symbol |
| `type-definition` | `path`, `symbol`, `line?` | Where a symbol's type is defined |
| `callers` | `path`, `symbol`, `line?` | Functions that call the symbol (call hierarchy, one level) |
| `callees` | `path`, `symbol`, `line?` | Functions the symbol calls (call hierarchy, one level) |
| `hover` | `path`, `symbol`, `line?` | Type signature and documentation for a symbol |
| `symbols` | `path`, `symbol?` | Hierarchical symbol outline of a file; with `symbol`, a project-wide symbol search (the `path` routes the query to the right server) |
| `diagnostics` | `path` | Current diagnostics for a file, on demand |
| `rename` | `path`, `symbol`, `newName`, `line?` | Rename a symbol across the project (applies the server's WorkspaceEdit to disk) |
| `fix` | `path`, `symbol?` or `line?`, `title?`, `kind?` | Apply a quick fix (e.g. add a missing import). A single available action applies automatically; multiple actions are listed and chosen via `title`. `kind` filters by code-action kind, e.g. `source.organizeImports` or `source.fixAll` over the whole file |

Every action except `status` requires `path`. The symbol is located by name: Volt finds its position in the file (preferring a word-boundary match on the hinted `line`) and issues the positional LSP request. Failures such as unavailable servers, unsupported methods, invalid inputs, request errors, timeouts, and rejected edits set the normal tool-result `isError` flag. A legitimate empty result or a code-action selection list is not a transport failure.

`rename` and `fix` write the server's `WorkspaceEdit` to disk (including create/rename/delete file operations), re-sync changed open documents, and report a per-file summary. Edits may span projects: filesystem handles expand to cover the explicit edit targets without changing language-server roots. Every operation is preflighted before mutation, retaining document-version, stale-content, and rooted file-operation checks. Non-file URIs and filesystem roots are not valid mutation targets; resource renames between different filesystem volumes are unsupported. Command-based code actions use `workspace/executeCommand`, and server-initiated `workspace/applyEdit` requests use the same edit handling. While a read-only background lookup (such as extension work) is using a server, that server rejects `workspace/applyEdit`; on a server shared with subagents this also applies to another session's command-based fix, which fails without writing and can be retried.

## Built-in Servers

The matching server must be installed on the exact inherited `PATH`, or be reported by its own toolchain as described below. Volt does not implicitly execute `node_modules/.bin`. Bare commands are searched in PATH order; relative PATH entries are based at the canonical project workspace, and an empty one is skipped on Windows. On Windows, commands with an explicit filename extension are probed as named before any `PATHEXT`-derived fallback, while extensionless commands use `PATHEXT` order for PATH, project-relative, and absolute launch forms. Commands containing `/` or `\\` resolve from the project workspace. All remaining command entries are passed as literal argv through Volt's cross-platform spawn wrapper, without shell joining.

For unchanged built-in bare commands only, Volt asks the language's toolchain where its server lives. PATH stays the first lookup, and custom commands and explicit paths are never located. `/lsp` shows the launch source `toolchain` for these servers.

- **Go:** when `gopls` is not on PATH, Volt runs `go env GOBIN GOPATH GOEXE` from a neutral directory with `GOTOOLCHAIN=local`, then launches `GOBIN/gopls`, or `gopls` in the first GOPATH entry's `bin` directory. This is where `go install` writes, and Go never adds it to PATH.
- **Rust:** when `rust-analyzer` is not on PATH, Volt uses the rust-analyzer rustup proxy next to the real `rustup` executable (for Homebrew rustup, the keg `bin` directory) and prepends that directory to the server's PATH only, so it also finds `cargo` and `rustc`. Rustup proxies exist even without the component, so Volt first runs `rustup which rust-analyzer` in the server root with `RUSTUP_AUTO_INSTALL=0`, which honors that root's `rust-toolchain.toml` and directory overrides. If the component is missing, including for a rustup proxy already on PATH, the reviewed install is offered for the toolchain selected at that root, by name: `rustup component add rust-analyzer --toolchain <name>`. If that toolchain is not installed or is a custom `path` toolchain, Volt reports it and offers no install.
- **Swift:** see below.

Volt does not search other directories, change settings, or modify shell profiles. Located executables are reused until `/lsp restart`, `/reload`, or an install.

Interactive and capable RPC hosts can request explicit consent for a reviewed built-in repair, then search PATH and the toolchain again and retry. Non-interactive hosts, clients without host-action support, overridden command argv, custom commands, explicit paths, and manual-install-only servers receive repair context instead. No arbitrary package or custom install command is executed.

### TypeScript

The built-in `tsc --lsp --stdio` command requires TypeScript >=7 and does not use the `typescript-language-server` bridge. Before starting it, Volt probes the **exact resolved executable** with a bounded, cached version check. Status reads do not run this probe. A confirmed older compiler is incompatible; a failed, timed-out, or unrecognized probe is not proof that installation will repair it.

For a missing built-in compiler or a confirmed pre-7 compiler, an eligible host may ask permission for exactly:

```bash
npm install -g typescript@7.1.2 --ignore-scripts --include=optional
```

This replaces the global TypeScript compiler. Lifecycle scripts are disabled; optional native dependencies are required. To avoid a global replacement, install a compatible native compiler yourself and set `lsp.servers.typescript.command` to its explicit executable path plus `--lsp`, `--stdio`. Custom and explicit commands are not automatically repaired.

#### Content-mapped files

TypeScript 7.1 [content mappers](https://www.typescriptlang.org/docs/handbook/content-mappers/introduction.html) let the compiler check files that embed TypeScript, such as `.vue`, `.astro`, `.svelte`, `.mdx`, or Markdown examples. The built-in server does not receive those files by default. For diagnostics and navigation in them, route their extensions to the server and allow it to start the mappers:

```json
{
  "lsp": {
    "servers": {
      "typescript": {
        "fileExtensions": [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue"],
        "initializationOptions": { "runExternalCode": true }
      }
    }
  }
}
```

- `fileExtensions` replaces the default list: repeat the defaults and add each mapped extension.
- `runExternalCode` is the language server's counterpart of `tsc --runExternalCode`, as accepted by TypeScript 7.1.2. A content mapper is an executable that the project's `tsconfig.json` names, and the server runs it with your permissions. Set it in global settings, or in the `.volt/settings.json` of a project you trust.
- The mapper must be registered in the `tsconfig.json` or `jsconfig.json` the server loads for the file. A mapper registered only in another config, such as a `tsconfig.docs.json` that a separate `tsc -p` run uses, is not applied.

TypeScript can return an empty report even when it skipped a file. For non-native extensions, Volt reports `unavailable` with freshness `unknown` unless the server returns findings or, with `runExternalCode` enabled, returns a document symbol confirming the mapping. A valid file with no symbols can therefore remain unverified. Use the project's check to confirm it.

Volt never enables mapper execution automatically. If the server publishes a recognized mapper error on the root config (such as TS18068 for disabled execution), Volt can include it as context, not as a finding on the edited file. An unavailable check does not fail a successful `edit` or `write`.

### Swift

The built-in Swift server resolves `sourcekit-lsp` from inherited PATH first. On macOS only, if that unchanged built-in bare command is missing, Volt may use `xcrun --find sourcekit-lsp` to find SourceKit-LSP in the selected developer toolchain. There is no `xcrun` fallback for custom commands or explicit paths, and no automatic Swift/Xcode installation.

SwiftPM (`Package.swift`) and an existing BSP configuration (`buildServer.json`) provide project context. Module/reference coverage may require a recent build. A loose Swift file or an Xcode project without an already configured build server has limited semantics; a running server does not establish full workspace indexing. Volt defaults Swift initialization options to `backgroundIndexing: false`, does not create build-server configuration, select Xcode, run builds, or automatically set up an index. Explicit initialization options and SourceKit's own project configuration remain user-controlled; see [SourceKit configuration](https://github.com/swiftlang/sourcekit-lsp/blob/main/Documentation/Configuration%20File.md).

Volt reports read-only marker evidence at the actual canonical server root, independently of server health:

- `build-server-detected`: `buildServer.json` exists (takes precedence).
- `swiftpm-detected`: `Package.swift` exists without a detected build-server marker.
- `not-detected`: neither marker was detected.
- `unknown`: inspection was unsupported or failed.

These labels do **not** prove that SourceKit loaded the settings, that the marker is valid, or that indexing is complete. Path-routed status inspects its own root, including nested and external projects; it does not borrow evidence from the session root. Missing context produces one actionable automatic warning per server/root/context transition, and diagnostics remain visible with a best-effort label. Volt never hides an error by matching text such as `No such module`. Explicit diagnostics retains the context caveat. Marker changes refresh evidence on the next operation, but do not automatically reconfigure an existing server.

For an Xcode project, manually configure your chosen SourceKit-compatible build server for the intended workspace/project, scheme, and destination, and place its `buildServer.json` at the server root shown by `/lsp`. Follow that build server's setup instructions and run any required build yourself. Then use `/lsp restart` (or `/reload` after changing Volt settings) so the server can load the new configuration. Recheck status and use a real build/test to verify project correctness. Volt does not generate compiler arguments, create BSP files, invoke Xcode, or automatically repair project context.

SourceKit may finish `initialize` before loading the SwiftPM manifest. Early navigation can be empty while project context loads; an on-demand diagnostics collection can wait for publication evidence before navigation. Even a clean unversioned publication remains best-effort. Use a recent build and search fallback when references are incomplete, rather than repeatedly calling an unavailable server.

### Default definitions

| Name | Command | Extensions | Root markers | Install |
|------|---------|------------|--------------|---------|
| `typescript` | `tsc --lsp --stdio` | `.ts` `.tsx` `.mts` `.cts` `.js` `.jsx` `.mjs` `.cjs` | `tsconfig.json`, `jsconfig.json`, `package.json` | `npm install -g typescript@7.1.2 --ignore-scripts --include=optional` |
| `swift` | `sourcekit-lsp` | `.swift` | `buildServer.json`, `Package.swift` | Install Swift/Xcode manually |
| `python` | `pyright-langserver --stdio` | `.py` `.pyi` | `pyrightconfig.json`, `pyproject.toml`, `setup.py`, `requirements.txt` | `npm install -g pyright` |
| `go` | `gopls` | `.go` | `go.mod`, `go.work` | `go install golang.org/x/tools/gopls@latest` |
| `rust` | `rust-analyzer` | `.rs` | `Cargo.toml` | `rustup component add rust-analyzer` |
| `cpp` | `clangd` | `.c` `.h` `.cpp` `.cc` `.cxx` `.hpp` `.hh` | `compile_commands.json`, `compile_flags.txt`, `.clangd` | [clangd.llvm.org/installation](https://clangd.llvm.org/installation) |
| `zig` | `zls` | `.zig` | `build.zig` | [github.com/zigtools/zls](https://github.com/zigtools/zls) |
| `lua` | `lua-language-server` | `.lua` | `.luarc.json`, `.luarc.jsonc` | [luals.github.io/#install](https://luals.github.io/#install) |
| `bash` | `bash-language-server start` | `.sh` `.bash` | (project workspace fallback) | `npm install -g bash-language-server` |

## Configuration

All settings live under `lsp` in `settings.json`:

```json
{
  "lsp": {
    "settleMs": 1500,
    "maxDiagnostics": 20,
    "severity": "error",
    "servers": {
      "typescript": {
        "command": ["tsc", "--lsp", "--stdio"]
      },
      "rust": {
        "enabled": false
      },
      "zig": {
        "command": ["zls"],
        "fileExtensions": [".zig"],
        "rootMarkers": ["build.zig"]
      }
    }
  }
}
```

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `enabled` | boolean | `true` | Master switch; set `false` to disable (`--lsp` force-enables only this setting per run) |
| `autoDiagnostics` | boolean | `true` | Automatic edit/write checks only; explicit operations remain available |
| `settleMs` | number | `1500` | How long to wait for published diagnostics after a change (servers without pull diagnostics) |
| `firstSettleMs` | number | `10000` | Wait window for the first diagnostics from a freshly started server (project load time) |
| `inlineDiagnosticsMs` | number | `500` | How long an `edit`/`write` result waits for automatic diagnostics; a check still running reports its findings later in a separate message |
| `idleShutdownMs` | number | `600000` | Shut down servers idle for this long (10 minutes); `0` disables idle shutdown |
| `traceFile` | string | | Append protocol traffic, server stderr, resolved launch context, and lifecycle events to this file; relative paths resolve from the canonical project workspace (also `/lsp trace` at runtime) |
| `maxDiagnostics` | number | `20` | Maximum severity-filtered findings across an automatic report or per explicit file query. For files over this limit, run the project's build or type check. |
| `severity` | string | `"error"` | Minimum severity to report: `error`, `warning`, `information`, or `hint` |
| `servers.<name>` | object | | Server definition, merged over the built-in default with the same name |

Per-server fields:

| Field | Type | Description |
|-------|------|-------------|
| `command` | string[] | Launch argv. Absolute executables are preserved, explicit relative executables resolve from the project workspace, and bare names use only inherited PATH/PATHEXT; no shell or implicit `node_modules/.bin` lookup |
| `fileExtensions` | string[] | File extensions routed to this server |
| `rootMarkers` | string[] | Priority-ordered file/directory entry names marking a server root; searched within the current workspace or the external project discovery range described above |
| `initializationOptions` | any | Passed to the server in the `initialize` request |
| `settings` | object | Server configuration: sent via `workspace/didChangeConfiguration` after startup and used to answer `workspace/configuration` section requests (dot-separated section paths look up into this object) |
| `enabled` | boolean | Set `false` to disable a built-in or configured server; authoritative over automatic-check settings |
| `autoDiagnostics` | boolean | Override global automatic edit/write checks for this server; otherwise inherits global |

Example: tuning pyright through `settings`:

```json
{
  "lsp": {
    "servers": {
      "python": {
        "settings": {
          "python": { "analysis": { "typeCheckingMode": "strict" } }
        }
      }
    }
  }
}
```

User entries merge field-wise over built-in defaults: overriding only `command` for `typescript` keeps the default extensions and root markers.

### Installed but not ready

An installer can succeed without exposing the launcher on Volt's inherited PATH. Go and Rust installs are located through their toolchains, as described above. When a server is still unresolved, find the installed executable yourself, then set an explicit command. For Rust, point it at the rustup proxy rather than the toolchain binary from `rustup which`, and keep `cargo` and `rustc` on the PATH that starts Volt:

```json
{
  "lsp": {
    "servers": {
      "rust": { "command": ["/absolute/path/to/rust-analyzer"] }
    }
  }
}
```

Run `/reload` to load the changed settings and clear failed-start state without losing the conversation; healthy servers with unchanged settings keep running. If the existing configured command becomes usable without changing settings, `/lsp restart` clears failures and retries on next use. Neither command imports PATH changes from another shell. Volt does not search unconfigured installation directories or modify shell profiles. An initialization failure after resolution is a separate server/project problem; inspect `/lsp` and startup stderr rather than repeatedly reinstalling.

## Structured outcomes and freshness

Explicit LSP calls and automatic diagnostics attach bounded machine-readable `details.lsp` metadata: `operationId`, `trigger` (`explicit`, `edit`, or `write`), `action`, `completedAt`, `outcome`, `reason`, `language`, `server`, `durationMs`, `coldStartMs`, `diagnosticCount`, `resultCount`, `freshness`, `source`, and (for Swift) the bounded `projectContext` enum above. Automatic checks that reached the server also record `baseline`: its `source` (`publication`, `collection`, `new-file`, `carried`, or `unavailable`; `carried` reuses the baseline of an earlier check whose late report was withdrawn before the model saw it), the `durationMs` spent collecting it (included in the check's `durationMs`; a collection that timed out or failed records `unavailable` with its elapsed time), and its `diagnosticCount`. Metadata contains no diagnostic prose, source snippets, or compiler arguments. Collection counts and outcomes remain present when automatic display text is suppressed; silence is not a clean result. Consumers should use these fields and normal `isError`, not parse display text. RPC/mobile consumers use the existing tool-result error projection; there is no separate LSP wire protocol.

Outcomes distinguish `success`, `empty`, `needs-selection`, `skipped`, `unavailable`, `unsupported`, `invalid-input`, `timeout`, `cancelled`, `request-failed`, `edit-failed`, and `pending`. For automatic diagnostics, these describe diagnostics collection, not whether the file mutation succeeded. `pending` means the check outlived `inlineDiagnosticsMs`; its completion is recorded separately with `deferredFrom` set to the pending operation's `operationId`.

Freshness is separate from severity and result count:

- `fresh`: evidence matches the current synchronized document.
- `unverified`: diagnostics arrived without sufficient version evidence.
- `stale`: retained diagnostics belong to an older document version.
- `unknown`: no usable freshness evidence.

`source` is `pull`, `push`, `cache`, or `none`. Waiting out a publication window without diagnostics is a timeout, **not a clean result**. Likewise an unsupported request is not an empty semantic answer. Use a build/check when freshness or project coverage is uncertain.

## Offline audit

`volt lsp audit` reads persisted operation evidence without starting a session, provider, language server, or daemon:

```bash
volt lsp audit
volt lsp audit --json
volt lsp audit --since 2026-09-01 --until 2026-09-14
volt lsp audit --session-dir /path/to/session-store
volt lsp audit --all-workspaces
```

Text is the default; `--json` provides a machine-readable report. The default window is the last 14 days (`since` inclusive, `until` exclusive), scoped to the current canonical workspace. `--all-workspaces` explicitly broadens scope; `--session-dir` confines scanning to a custom store. No session-store creation, migration, repair, transcript export, authentication, or network request is performed. Only entries recorded inside the window are read, newest first, so scan limits are spent on the requested window; an operation counts when it both completed and was recorded in the window, so one still unrecorded at `until` is excluded. When a limit cuts the scan, `coverage.coveredSince` (text: `Window read`) gives the earliest time from which the window was fully read, and `sessionsScanned` counts sessions with at least one entry read. Unsupported, corrupt, busy, missing, and unreadable stores produce coverage warnings. Exit codes are `0` for complete coverage, `2` for partial coverage or invalid arguments, and `130` for cancellation.

The utilization denominator is distinct tool-active sessions in the window, excluding empty sessions and copied history predating session creation. Root and subagent cohorts are separate. All stored branches participate; operation IDs deduplicate cloned/forked histories, preferring original execution context when available and reporting uncertainty otherwise. Explicit calls and automatic checks are counted separately; disabled/no-server skips remain distinguishable. An automatic check that outlived the inline wait counts twice: as a `pending` inline operation in its tool result, and as its own deferred completion (recorded in a host-only session entry); the delivery groups report the two separately. Historical LSP calls without metadata are uninstrumented/unknown, and historical edits have unknown automatic-check coverage. Grep/bash counts are context only, not missed LSP opportunities.

Duration p50/p95 use recorded monotonic operation durations and report sample counts, cold/warm separation, startup contribution, and the time automatic checks spent collecting a pre-edit baseline, including failed attempts; baseline sources are counted per group; timestamp differences are never used as duration estimates. Default scan bounds are 128 stores, 10,000 sessions, 100,000 entries, 256 MiB payloads, 256 KiB per entry, 5 seconds per store and 30 seconds overall. Group output is capped at 128 groups per dimension. Each report includes its denominator, limits and partial-coverage evidence. Audit output is not a benchmark or a claim about project correctness.

## Limitations

- Disk changes are only detected for files the server has already seen (opened by an earlier edit, write, or `lsp` query). Files created or changed via `bash` that were never touched by a tool are unknown to the server until first opened.
- Diagnostics focus on the requested/edited file. Newly failing previously open files may be included best-effort; this is not whole-project verification.
- On very large projects the first collection can still miss diagnostics if project loading exceeds `firstSettleMs`; raise it in settings if needed.
