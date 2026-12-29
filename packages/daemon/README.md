# voltd

Development-only Rust implementation of Volt's local daemon. A source checkout can start it on demand. **TypeScript is still the default** and the only daemon shipped with Volt. Rust runs local conversations and accepts simulated phones on loopback only. See [what is not ported](#not-ready-for-production) before using an existing profile.

## Automatic startup from source

From the **repository root**, run `npm run setup` for a fresh checkout. With Rust 1.97.1 or newer, build the daemon from the same checkout as the client:

```sh
cargo build --locked --manifest-path packages/daemon/Cargo.toml
```

Use a fresh shell and a separate `VOLT_CODING_AGENT_DIR` so the test cannot stop your normal daemon or modify its state. `--profile` alone does not isolate daemon state. Set `VOLT_VOLTD_PATH` only to an absolute path to a binary you trust: it runs as you and manages the profile and its workers. Adjust the path if you use a custom Cargo target directory or a release build.

**PowerShell (Windows)**

```powershell
$env:VOLT_CODING_AGENT_DIR = Join-Path $env:TEMP ("voltd-" + [guid]::NewGuid())
$env:VOLT_VOLTD_PATH = (Resolve-Path .\packages\daemon\target\debug\voltd.exe).Path
.\volt-test.ps1 --offline --no-approve --no-extensions -e packages/coding-agent/test/fixtures/faux-provider-extension.ts --model faux/faux-1
```

**Bash (including Git Bash)**

```bash
export VOLT_CODING_AGENT_DIR="$(node -p 'require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "voltd-"))')"
export VOLT_VOLTD_PATH="$(node -p 'require("node:path").resolve("packages/daemon/target/debug", process.platform === "win32" ? "voltd.exe" : "voltd")')"
./volt-test.sh --offline --no-approve --no-extensions -e packages/coding-agent/test/fixtures/faux-provider-extension.ts --model faux/faux-1
```

No separate daemon terminal is needed. The TUI starts Rust in the background if no daemon is running. Send a message to get `Faux reply to: …` from a real TypeScript conversation worker without a provider account. The flags select the test provider, not the daemon. You can also use `daemon start` instead of opening the TUI.

### Verify, rebuild and switch back

After quitting the TUI, run these commands **in the same shell**. In PowerShell use `.\volt-test.ps1` in place of `./volt-test.sh`.

```bash
./volt-test.sh daemon start
./volt-test.sh daemon status --json
./volt-test.sh daemon logs -n 20
```

- `daemon start` reuses a healthy daemon for that directory and prints its PID. Changing or unsetting `VOLT_VOLTD_PATH` does **not** replace it. To confirm the executable, use `Get-Process -Id <pid> | Select-Object Path` on Windows or `ps -p <pid> -o args=` on Unix.
- With Rust, `daemon status --json` shows `running: true` and `remoteTransport.reasonCode` of `extension_missing`. **Exit code 1 is expected** for this status: phone access is unavailable, not a failure of local startup. Startup waits for local control only.
- If a new daemon is needed, an empty, relative, missing or unusable path fails startup. Volt does not build Rust, search `PATH` or retry with TypeScript. Check the error and `<agentDir>/daemon/voltd.log`. To pick up Rust changes, stop the daemon, repeat the Cargo build and start again.

To switch back to TypeScript, finish any work first: stopping the daemon also stops its workers. Keep the test directory selected while switching.

```powershell
.\volt-test.ps1 daemon stop
Remove-Item Env:VOLT_VOLTD_PATH
```

```bash
./volt-test.sh daemon stop
unset VOLT_VOLTD_PATH
```

The next interactive source run or `daemon start` uses TypeScript. Close the test shell to restore your usual environment. The override affects only detached starts from source, not npm or standalone installations, `daemon run --foreground`, login services or the [integration test selectors](#shared-daemon-integration-tests).

## Manual foreground startup

For debugging the daemon directly, use the same prerequisites. From `packages/daemon`, in Bash:

```sh
node_exe=$(node -p 'process.execPath')
launcher=$(node -p 'require("node:path").resolve("../../scripts/run-coding-agent-source.mjs")')
profile=$(node -p 'require("node:path").join(require("node:os").tmpdir(), "voltd-" + require("node:crypto").randomUUID())')
printf 'Development profile: %s\n' "$profile"
cargo run --locked -- --agent-dir "$profile" -- "$node_exe" "$launcher"
```

The source launcher passes `--agent-dir` and the worker command after `--` for you. For either launch method, use a new or existing private profile. For manual startup the path must be absolute and its parent must exist. On Unix, the profile and its `daemon` directory must belong to the current user and allow no group or other access (0700). Stop the current daemon before switching. Startup runs the configured worktree and scratch cleanup described below, even on the first launch with an existing profile.

Long Unix socket paths fall back to a private runtime directory. The daemon runs in the foreground. Add `--service` after the profile to keep it running while idle and use the inherited login service environment as the Unix shell base. Otherwise it exits after five minutes without clients, paired devices or workers. A second shutdown signal forces exit. The command after `--` must be a trusted absolute executable followed by its fixed arguments. The daemon appends `daemon worker`. Without that command the control plane can run but cannot start conversations.

Use the matching Volt source version with `VOLT_CODING_AGENT_DIR` set **only for the client process**. For example, from a second shell with the same variable values, while the daemon is running:

```sh
VOLT_CODING_AGENT_DIR="$profile" "$node_exe" "$launcher" daemon status
VOLT_CODING_AGENT_DIR="$profile" "$node_exe" "$launcher" daemon stop
```

Expect the [same status and exit code](#verify-rebuild-and-switch-back) as for automatic startup. `daemon stop` should exit 0.

Both implementations use `daemon/voltd.lock` and the worker lifetime gate. A second starter probes the published endpoint for up to 500 ms. It exits 3 for an authenticated, healthy daemon, 5 for a proven protocol mismatch, or 6 when startup is still contended (#395). The Cargo version is the version reported in the pidfile and on the wire. The process tests check it against the source client.

## Loopback Iroh transport

To try native Iroh, set `VOLT_IROH_RELAY_MODE=disabled` **before starting** the Rust daemon with a separate test profile. In Bash, prefix the foreground `cargo run` command above with that assignment. In PowerShell, use `$env:VOLT_IROH_RELAY_MODE = "disabled"`. Unset or other modes leave the endpoint off.

The endpoint listens on `127.0.0.1` only, without relays or discovery. It saves the 32-byte `irohSecretKey` and `settings.irohBindPort` together in `daemon/state.json` before accepting `volt/1` connections. It reuses the identity and retries a busy port before saving a replacement. Do not share the state file. A bind or save failure leaves local control running; check `daemon/voltd.log` for warnings.

This tests **pairing and conversations on the same machine only**. Status counts authenticated devices but still reports phone transport as unavailable, so the CLI and TUI do not offer network pairing. A physical phone cannot reach the loopback address.

After the bind, an authenticated control client can send `pair_request` for an available shared workspace. Omit access for `coding`, choose a preset, or provide both `allowedTools` and `rpcCapabilities`. Only that connection receives `pair_started` and the `pairing_progress` events. The `ticket` event contains a single-use `volt+iroh://v1/` URL with a ten-minute lifetime. Treat it as a secret. The daemon saves the grant and secret hash, not the URL. Keep the connection open while waiting for `completed` or `failed`. `pair_cancel`, control disconnect, clean shutdown and workspace removal invalidate outstanding requests.

A loopback peer can redeem a direct V1 ticket or reconnect with its paired Iroh identity. The daemon checks the transport identity, current workspace access and stream capability on each hello. It saves the client and spent ticket together before replying. Revoking the device or changing its grant closes its connections and retires conversations it used, even if it already disconnected. Broker-backed pairing and general workspace management commands are not available.

With the source launcher, a paired device can browse a workspace and its managed worktrees without starting a conversation worker or restoring an archive. Open `workspaceDiscovery` with purpose `list_sessions` for the `sessions` query or `session_contexts` for `session_contexts`, then send the protocol 1 hello. The [PR review streams](#pull-request-reviews) also use protocol 1. Other workspace streams still end after the handshake. `sessions` also works inside a conversation, where `current` identifies that relay's log. Results are newest first, with optional `limit` and `cursor`; search and broader scopes are local-only. Nested registrations, custom stores and unbound review logs are excluded. A worktree session includes `worktreeId` and, below the workspace root, a workspace-relative `workingDirectory`. No checkout path is needed from the client. The context query takes up to 64 distinct IDs and returns entries in order, with null fields for unknown or foreign IDs.

A hosted log reports attachment separately from activity: a detached conversation can still be running. Its current Git checkout comes from the worker, not the historical change association. Unhosted logs have no runtime or live checkout.

For a shared workspace, `conversation` targets `new`, `session` and `last` select a log in the profile's default session store. A new conversation needs a caller-chosen session ID. The daemon checks the canonical working directory and exact stored reference, then attaches to the existing worker or opens the log in a TypeScript worker. The worker writes the handshake response and serves protocol 1. A TUI can resume that session ID while the phone is connected or after it leaves. The phone can also attach to an existing TUI conversation. A TUI-opened worker keeps its tools; a phone-opened worker cannot serve another phone whose grant excludes its tools. In-memory sessions and custom stores are outside this path.

To start in an existing managed checkout, send `conversation: { target: "new", sessionId, worktreeId }` with an optional `workingDirectory` relative to the registered workspace. For a worktree of a nested repository `app`, `app/src` selects `src` inside its checkout. Omit `worktreeId` on `session` and `last`: the stored working directory selects the checkout, not an ID-only binding. Resume can restore a parked checkout. Rust checks the repository and pins the checkout while the log is hosted. A missing, replaced or conflicting checkout cannot redirect the conversation to the workspace root.

### Pull request reviews

The source launcher uses the host's configured code-host provider and Git credentials. Loopback limits where the **phone** connects, not where Git fetches. To test without contacting a code host, use the offline tests below.

Open `workspaceDiscovery` with purpose `review`, then send the protocol 1 hello. These three queries require `conversation.observe.v1`. They do not create sessions, start workers or restore archived checkouts.

1. Query `repositories` with `{}`. Volt reads local Git configuration at the workspace root and up to 64 visible first-level folders. It skips links, separate workspace registrations and managed checkouts. Each recognized repository appears once, preferring the workspace root, then a main checkout, then folder order. The answer contains at most 32 repositories.
2. Query `pull_requests` with the chosen entry's `workingDirectory` (omit it for the root). Alternatively, pass an existing `sourceWorktreeId`, never both. The provider lists up to 50 open PRs, newest first, with draft status and, when known, checks and review decisions. Both lists report `truncated` when limited. The Rust daemon does not offer merge actions.
3. Query `pr_review` with the same source and the selected `number` as a decimal string. A list item is for display only: use the freshly resolved URL and head for preparation. If you already know the number, skip the lists. Omit `number` to resolve the tracked branch's PR.

To start the review:

1. Open `workspaceManagement` with purpose `manage_worktrees`. Send `prepare_pr_review` with the same selector, a fresh `sessionId` and `expectedPullRequest: { url, headRefOid }` from `pr_review`. Both `conversation.control.v1` and `worktrees.manage.v1` are required. The daemon checks the provider and fetched commit, then creates a review checkout or reuses a clean, idle review checkout for that PR. This does not start a worker. Retry with the same session ID and inputs to recover the same result.
2. Open a `new` conversation using the returned `sessionId`, `worktreeId` and `workingDirectory` (when present). Before first admission the daemon rechecks the PR and checkout and records the immutable review binding in the log. The worker runs in the checkout but loads project resources from the source repository. A changed PR or dirty checkout blocks the pending launch; Volt does not reset it.
3. Send the protocol hello, subscribe to the session and confirm the model. In a trusted project, send the `review` intent with the current `expectedOrdinal` and input such as `{"target":"pr","number":"414"}`. A normal prompt does not start a review. `accepted.result.workId` identifies the work, not its outcome. Wait for the matching `work_finished` entry. Use that ID as `runId` for `review.result`, or list finished reviews with `review.runs` after reconnecting. If the head moved before capture, the worker fails before inference and saves no new review result. Resolve and prepare again with a new session ID.

Resume the bound log by session ID on the phone or in the TUI. An interrupted launch with an existing log can finish binding on an authorized phone resume. After binding, resume preserves intentional edits and never switches to a newer PR head. Review checkouts are excluded from general removal and automated cleanup.

### Following up on findings

Use the `runId` and finding IDs from `review.result` on the subscribed conversation. These intents serve different purposes:

- `review_open_session` with `{ runId }` creates a **fresh** fix conversation each time. Pass `findingIds` to select a subset.
- `review_start_discussions` with `{ runId, findingIds, requestId }` starts a separate discussion for each finding without moving the caller. Retry with the same request ID to recover the discussion without another kickoff. Open its returned session ID and query `review.discussion_source` to see the link back to the finding.
- `review_open_findings_chat` with `{ runId }` opens **one chat per pairing and review run** in this workspace registration. The worker seeds and acknowledges the review without starting a model turn. Retry from the source, a fix conversation or the chat itself to get the same chat, even after a restart. If `accepted.result` is `{ unavailable: true, conversation }`, the caller stays put. To replace a deleted chat, send `{ runId, replaces: conversation }`. A stale retry cannot replace a newer chat.

On a move, `accepted.conversation` names the destination and `ended` reports `reason: "moved"`. Reconnect with `target: "session"` and that ID, or `target: "last"` before selecting another session. The TUI can resume the same ID and continue the phone's history. The daemon verifies the stored review alias and PR binding, or the discussion link and its matching source record, against the completed launch. A shared directory alone never admits a log. Follow-ups use the original PR checkout and source project settings, not another PR launch.

Rust saves the reserved chat ID in the paired client's V1 `reviewFindingsChats` before the worker writes the log. The worker connection holds the lease until commit, release or disconnect. A retry can finish an interrupted reservation under the same ID: the worker rebuilds an unprompted log and keeps one that has received input. The daemon retains the newest 256 records per client. Revoking a pairing drops its links, not the conversations.

### Loopback verification

To verify with temporary profiles and real loopback peers, run from `packages/daemon`:

```sh
cargo test --locked --bin voltd iroh_transport::
cargo test --locked --bin voltd state::tests::phone
cargo test --locked --bin voltd workers::tests::findings
node --test tests/review-membership.test.mjs
cargo test --locked --test daemon -- loopback_iroh pairs_a_phone
```

For the session discovery, review and phone-to-TUI handoff tests, use the native Iroh binding and a source build. These start an isolated Rust daemon, a loopback peer and real TypeScript workers with a faux provider. Review tests use a local bare Git remote and fixture PR metadata. They drive discovery, review, verification and presentation, then follow a verified finding into a discussion and a chat. Restart tests reuse the same native phone identity, cancel the ticket used to refresh the host address and verify a TUI reply from the phone. From `packages/daemon` in Bash:

```bash
cargo build --locked
cd ../coding-agent
VOLT_TEST_DAEMON_IMPL=rust node ../../node_modules/vitest/dist/cli.js --run test/daemon-rust-{phones,reviews}.test.ts
```

## Boundary

Rust owns the local endpoint, control protocol 11, one-use worker admission, worker processes, assignment and retention, trust-question routing, local relay tickets, workspace registration and generation tracking. A relay forwards conversation protocol 1 bytes without decoding them. The existing TypeScript worker still owns project trust decisions, extensions, the session writer and providers.

Rust and TypeScript use the same `VoltdStateFileV1` contract for `daemon/state.json`, without a migration. For supported records, unrelated writes preserve workspace generations, checkout bindings, identity, grants, pairings and relay data. Missing settings or a missing detached runtime TTL use the 30-minute default. When `allowedTools` is absent or lists exactly the current defaults, the grant tracks future defaults. An empty string denies all tools, and a saved list of previous defaults stays pinned. Rust rejects unsupported records without rewriting the file.

Local clients can create, adopt, list, resolve, bind and prune Git worktrees. Non-purging prune removes confirmed missing records and renames untracked checkout directories for recovery, without deleting their contents. It protects active leases, registered roots, review receipts and archived paths. Worker requests are scoped to the registered workspace and the Git repository containing the conversation directory. A worker can create a worktree for a hosted session, reuse a branch, and release its own pins. A pin checks the exact store, generation and directory or creator reference. Disconnect releases pins. Open conversations hold a shared checkout lock.

The daemon reconciles workspaces with checkout records or directories on startup unless `settings.worktreeCleanup.pruneOnStart` is `false`. At startup and once per minute, the daemon checks disposable checkouts against `settings.worktreeCleanup.retention` in `daemon/state.json` (default enabled, one hour). It parks eligible clean checkouts next to their original paths, keeping the Git branch and recording the recovery location before the move. Resume and explicit restore recheck repository identity, the branch, the session index and placement. A parked checkout still counts toward capacity. Explicit removal moves a clean, idle checkout into `worktrees/recovery` and retains its branch. Removal refuses adopted checkouts, ignored files and submodules, even with `force`. Recovery is capped at 32 entries; nothing is automatically purged.

Local device administration supports grant changes, revocation and repair approval. The daemon validates and preserves offline relay credentials, push targets, review records and pairing state. It refuses revocations that need a push or broker call, and refuses to open a saved review checkout without review admission. Unregistration cancels pending tickets only for the exact workspace and retains pairing tombstones. The binary also serves theme and keep-awake requests, rotates `voltd.log` at 10 MiB, keeps two 8 MiB `audit.jsonl` backups and prunes old worker logs.

Seven Node adapters are embedded in the executable:

- With the absolute Node executable shown above, `src/index.mjs` uses the built-in read-only SQLite driver to check the exact v6 session schema and retrieve a log reference and indexed cwd. Rust validates placement and sends the reference to the worker. The worker must acquire the log. A non-Node worker command has only the current daemon's bounded cache of 4096 creation references, not cold lookup.
- `src/fork.mjs` uses the source launcher's `SessionManager.forkFrom` to create the active branch and its lineage. Rust verifies the returned reference against the new index and binds it before the worker opens it. A `cwdOverride` on resume does not change the stored directory.
- `src/phone.mjs` uses the source trust manager and session store for phone opens. It runs off the control loop and releases the writer before the conversation worker takes the log. Rust rechecks workspace and device authority before routing.
- `src/review.mjs` discovers repositories, lists open PRs, resolves PR metadata, fetches a provider-selected ref and checks checkout identity and cleanliness with the source review Git policy. Rust owns checkout leases, capacity, retry receipts and worker admission. `src/phone.mjs` persists the binding before Rust completes the V1 receipt.
- `src/sessions.mjs` reads the default store's summary and discussion indexes off the control loop, using the source remote sanitizer. Rust checks device, registration and relay authority again before joining the page to live workers by exact log reference.
- `src/retention.mjs` queries the default session index by checkout and checks recorded custom references and creator locations. Unknown bindings or stores outside the profile block archival.
- With the source launcher above, `src/provider.mjs` calls Volt's code-host providers and project trust manager. Rust stores associations in `changes.json`, fences asynchronous discovery and status updates, and batches status polls by provider and host. A checkout can discover another PR without replacing the historical link. Malformed data is backed up before recovery; size limits protect the new association. Set `remote.pullRequestDiscovery` to `false` in `settings.json` or its selected `defaultProfile` to disable provider calls. The package does not bundle the provider runtime.

Workers use `<profile>/tmp` as their system temp root. Startup and six-hour sweeps re-read `scratch.retentionDays` (default 30; zero disables cleanup) and take each session's exclusive lease before removal. For a dedicated absolute `scratch.root` outside the profile, the development daemon also requires a regular file named `.rust-voltd-scratch` directly in that root containing the absolute profile path. Never opt a shared or production temporary directory into cleanup. On Unix, `VOLT_DAEMON_INHERIT_ENV=1` skips login-shell resolution.

## Not ready for production

Live Iroh pairing and phone connections, relay credential exchange, notifications, general remote worktree administration, disk reclamation, destructive removal and service installation are not ported. Unsupported state fails startup instead of being silently migrated. The parser accepts finite fractional settings and lock timestamps; integer control fields stay strict. SQLite checks, fork creation and Git operations are synchronous on the control loop. On Windows and Linux with pidfds and procfs, a normal `worker_exit` sweeps current descendants rather than killing all processes in the group. Other Unix targets retain group fallback. Unix process groups cannot recover every detached descendant after a crash. The release scripts and production launcher still select the TypeScript daemon.

## Verification

```sh
cargo fmt --check
cargo clippy --locked --all-targets --no-deps -- -D warnings
cargo test --locked -- --include-ignored --test-threads=3
cargo package --locked --allow-dirty --target-dir target/package-check
```

Native tests cover stuck closes and retention races (#1490), authority escalation (#1495), orphan survival (#1616), extension process fallback and handoff, and offline authority records. The process regressions in `tests/daemon.rs` run the actual Cargo binary with temporary profiles. They include the stranded checkout binding (#83), stored fork lineage (#585), trusted and untrusted project stores (#1127), a real terminal reconnecting after the daemon stops during a held move (#1814), renaming a detached sibling (#1844) and restart recovery of an archived checkout. `--include-ignored` also runs source-only session-store tests in `src/checkout/tests/recovery.rs` and `src/workers/tests.rs`, including an exclusive worker claiming a stored session and creating a worktree with its exact reference. Use `cargo test --locked --bin voltd` without that flag for native tests outside the monorepo. `tests/client.mjs` drives the existing Volt clients; `tests/probe.mjs` uses Volt's control proofs to test concurrent startup. Both require the surrounding checkout. No provider requests are made. The archive contains the Rust sources and native unit tests, not the checkout-dependent peer or benchmark drivers.

Use the locked checkout build for Iroh tests. The transport and `iroh-tickets` 1.0.0 share `iroh-base` from Volt's Iroh 1.7.0 fork at the same revision as `@hansjm10/volt-iroh` 1.1.1-volt.8. `cargo package` replaces Git dependencies with registry versions, so the archive is a packaging check only. Keep its verification target separate.

### Shared daemon integration tests

From `packages/daemon` in Bash, build `voltd` once. Run the five files in default mode, then just the 24 shared cases per daemon (48 total):

```bash
cargo build --locked
cd ../coding-agent
files=(test/daemon-{harness,connector,tui-workers,workspace-control,worker-process}.test.ts)
node ../../node_modules/vitest/dist/cli.js --run "${files[@]}"
VOLT_TEST_DAEMON_IMPL=both node ../../node_modules/vitest/dist/cli.js --run "${files[@]}" -t '\[(typescript|rust)\]'
```

`VOLT_TEST_DAEMON_IMPL` selects `typescript` (default), `rust`, or `both` for parameterized cases only. The name filter excludes TypeScript-only tests. Set `VOLT_TEST_RUST_VOLTD` to an absolute executable path to use a different build.

The shared cases cover the control connection, connector and TUI sessions, workspace registration, Git worktrees, worker crashes, clean and abrupt daemon restarts, and V1 state exchange with the TypeScript store between clean restarts. Each case has a private profile. Rust starts TypeScript source workers. The TypeScript daemon also uses separate worker processes for crash and restart tests. All turns use the harness's faux provider.

To share another scenario, use `it.each(daemonImplementations())` with a `[%s]` label and `createDaemonHarness({ implementation })` from `test/suite/daemon-harness.ts`. For direct TUI opens, use `connectHeadlessTui(harness)` to dismiss startup questions and `harness.workerEnv` for `conversation_open`'s `spawn.env`. Dispose the harness after the test.

For restart tests, use `createDaemonHarness({ implementation, restartable: true })`. Both daemons run as child processes without remote services. `await harness.restart("clean")` requests shutdown; `await harness.restart("crash")` kills only the harness's daemon child. Both start the same implementation on the same profile without seeding state or registering the workspace again. Use `harness.control` and open fresh TUI connections after each restart; previous connections are closed.

## Performance checks (from `packages/daemon` in a Volt checkout)

CI uses Rust 1.98.0 on Linux and Windows. It checks rustfmt and Clippy (including the allocation and stack lints in `Cargo.toml`), runs native tests, and smoke-tests both benchmark drivers. Tests bound the number of writes for fixed inputs and verify exact JSON and error propagation. Timing and memory are diagnostic, not pass/fail thresholds on shared runners.

For a before/after comparison, run on the same machine, toolchain and Node version, without competing builds. Keep the baseline executable and Criterion data under `target/`:

```sh
# Before editing
cargo build --locked --release --target-dir target/before
cargo bench --locked --bench workspace -- --save-baseline before

# After editing
cargo bench --locked --bench workspace -- --baseline before
cargo build --locked --release
node --conditions=volt-source benchmarks/process.mjs --binary target/before/release/voltd --runs 5
node --conditions=volt-source benchmarks/process.mjs --runs 5
```

Append `.exe` to the explicit binary path on Windows. Criterion measures parsing and writing JSON snapshots for 1 and 1,024 workspaces. The writer targets the OS null device to include write calls but exclude disk sync, atomic rename and storage variability. Criterion is a dev dependency, not linked into `voltd`.

The process driver emits JSON samples and medians. Each run starts a new temporary profile, times spawn through the first authenticated status response, samples the daemon's resident set with no workers, then times creation through connection to a real, offline TypeScript worker. Worker RSS is reported separately. RSS (Windows working set) includes shared pages; it is not private RAM. No prompts or real provider requests are made. To smoke-test locally, run `cargo build --locked` and `node --test benchmarks/process.test.mjs`.

### Optional profiling

On x86-64 Linux with `cargo-bloat` 0.12.1, Valgrind's DHAT, `perf` and `flamegraph` 0.6.15 on PATH, run these separately from timing comparisons. Use a kernel that permits user-space perf sampling. Profiles include benchmark setup, not a running user's daemon.

```sh
cargo bloat --locked --release --bin voltd --crates
export CARGO_PROFILE_BENCH_DEBUG=line-tables-only
CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER='valgrind --tool=dhat --dhat-out-file=target/dhat-%p.json' \
  cargo bench --locked --bench workspace -- --test
CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER='perf record -F 199 -e cpu-clock:u --call-graph dwarf -o target/workspace.perf' \
  cargo bench --locked --bench workspace -- workspace/write/1024 --profile-time 5
flamegraph --perfdata target/workspace.perf -o target/workspace.svg
unset CARGO_PROFILE_BENCH_DEBUG
```

Inspect the benchmark process's `dhat-<pid>.json` in Valgrind's DHAT viewer. Compare the code-size report, allocation sites and flamegraph separately: a smaller binary does not imply lower resident memory.
