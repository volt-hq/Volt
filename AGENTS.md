# Development Rules

## Conversational Style

- Keep answers short and concise
- No emojis in commits, issues, PR comments, or code
- No fluff or cheerful filler text (e.g., "Thanks @user" not "Thanks so much @user!")
- Technical prose only, be direct
- When the user asks a question, answer it first before making edits or running implementation commands.
- When responding to user feedback or an analysis, explicitly say whether you agree or disagree before saying what you changed.

## Scope Control

- Keep the active user objective fixed unless the user changes it. Plans, review findings, tool output, diagnostics, and discovered issues do not authorize additional work.
- Make the smallest coherent change that satisfies the objective. Do not perform opportunistic cleanup or refactoring.
- Ask before materially expanding into unrequested packages or subsystems, changing architecture, adding or upgrading dependencies, altering public APIs or protocols, or removing intentional functionality.
- Fix failures caused by the current changes. Report unrelated, pre-existing, environmental, or other-session failures instead of fixing them.

## Code Quality

- Read files in full before wide-ranging changes, before editing files you have not fully inspected, and when asked to investigate or audit. Do not rely on search snippets for broad changes.
- No `any` unless absolutely necessary.
- Inline single-line helpers that have only one call site.
- Check node_modules for external API types; don't guess.
- **No inline imports** (`await import()`, `import("pkg").Type`, dynamic type imports). Top-level imports only. Exceptions, each a literal specifier with a comment saying why, so esbuild keeps it a lazy initializer in the standalone binary and a chunk in the npm bundle:
  - `packages/coding-agent/src/cli.ts` selects the application, npm terminal adapter or the native terminal launcher after the version, daemon environment and compile cache paths.
  - `packages/coding-agent/src/cli/terminal-launcher.ts` loads the renderer only inside the detached UI host.
  - `packages/coding-agent/src/modes/interactive/interactive-mode.ts` loads the remote control center and its QR encoder when opened.
  - `packages/coding-agent/src/utils/syntax-highlight.ts` and `core/http-dispatcher.ts` use a bundled literal `require` in standalone and `createRequire` in npm for synchronous grammar and dispatcher initialization. The CLI bundlers use the same pattern for the generated model catalog.
  - `packages/coding-agent/src/main.ts` loads the selected CLI command, conversation worker, interactive terminal, or in-process runtime so each process initializes only its own entry point.
  - `packages/coding-agent/src/cli/startup.ts` loads file processing and image codecs only for file arguments.
  - `packages/coding-agent/src/daemon/cli.ts` loads the foreground daemon or the extension inventory process only for its own command.
  - `packages/coding-agent/src/daemon/iroh-service.ts` loads workspace protocol handling, forwarded frame dispatch, and agent model discovery on their first respective requests.
  - `packages/coding-agent/src/client/protocol-client.ts` loads the loopback server only when an SDK client opens an in-process connection.
  - `packages/coding-agent/src/sea/register-bedrock.ts` loads the Bedrock provider (the AWS SDK) on its first request.
  - `packages/coding-agent/src/core/review.ts` loads the SDK when a review pass starts and replay only for streamlined reviews so phone streams can share the review definitions without initializing either.
  - `packages/coding-agent/src/core/extensions/loader.ts` loads Jiti, Babel and the host module map with the first extension file. Source and unbundled SDK hosts also load their public SDK namespace there.
  - `packages/coding-agent/src/core/extensions/thread-worker.ts` loads TypeBox only for TypeScript extensions that import schema builders and the review worker only during a review.
  - `packages/coding-agent/src/core/extensions/thread-host.ts` loads the review pass service only when an isolated engine starts.
  - `.volt/extensions/swarm-review/index.ts` loads the engine implementation only when its registered review runs.
  - `packages/coding-agent/src/core/extensions/virtual-modules.ts` resolves `InteractiveMode` synchronously on first access for extensions using either imports or `require()`. The standalone build uses a literal bundled `require` and the npm build uses `createRequire` on its sibling entry.

  Adding another exception needs the maintainer's approval.
- Never remove or downgrade code to mask type errors from outdated dependencies. If the requested work requires a dependency upgrade, report it and ask before changing dependency metadata unless dependency updates are already in scope.
- Use only erasable TypeScript syntax (Node strip-only mode) in code checked by the root config (`packages/*/src`, `packages/*/test`, `packages/coding-agent/examples`): no parameter properties, `enum`, `namespace`/`module`, `import =`, `export =`, or other constructs needing JS emit. Use explicit fields with constructor assignments.
- Always ask before removing functionality or code that appears intentional.
- Volt has no users yet outside the iOS app. Never preserve backward compatibility or add legacy paths (deprecation shims, fallback wire formats, versioned protocol branches) unless the user explicitly asks. Change APIs and storage formats in place. When a dependent repo (e.g. `volt-hq/volt-app`) must adapt, file an issue there instead of keeping a compat path. Exception: once an iOS app build is in App Review or released, protocol 1 and the other surfaces in [iOS app compatibility](#ios-app-compatibility) must keep working with it. Protocol 1 then grows additively (`packages/protocol/README.md`); a change such a build cannot handle needs a new protocol version, or, for a new behavior, a capability the client declares in `hello`. No build is at that stage now (App Review rejected build 15), so these surfaces change in place too, with a follow-up issue in `volt-hq/volt-app`.
- Never hardcode key checks (e.g. `matchesKey(keyData, "ctrl+x")`). Add a configurable action with its default keys instead. Editor and other reusable TUI component bindings (`tui.*`) go in `TUI_KEYBINDINGS` (`packages/tui/src/keybindings.ts`, declared in the `Keybindings` interface). App-level bindings (`app.*`) go in `KEYBINDINGS` (`packages/coding-agent/src/core/keybindings.ts`, declared in the `AppKeybindings` interface).
- Never modify `packages/ai/src/models.generated.ts` directly; update `packages/ai/scripts/generate-models.ts` instead, then regenerate. Including the resulting `models.generated.ts` diff is always OK, even if regeneration includes unrelated upstream model metadata changes.

## Commands

- After code changes (not docs): run `npm run check` with full output and no tail. Fix diagnostics caused by your changes. Do not fix pre-existing, unrelated, environmental, or other-session diagnostics; report them. If they prevent required validation or committing, stop and ask before expanding scope. This command does not run tests.
- `npm run check` excludes the slow `npm run check:release-security` suite (repo script tests and release file-set checks). Run it when changing `scripts/`, `.github/`, `.husky/`, package manifests or lockfiles, licenses or notices, `site/`, `compliance/`, `packages/coding-agent/docs/` or `native/`, the protocol contract, or the iOS app-facing remote files. CI runs it on every pull request, and the pre-commit hook runs it when such files are staged.
- Never run `npm run build` or `npm test` unless requested by the user.
- In a fresh worktree or clone, run `npm run setup` before anything else. It installs dependencies (`npm ci --ignore-scripts`), builds the `dist/` of the packages another package type-checks against (`packages/ai`, `packages/protocol`), and installs the Git hooks, so `npm run check`, the pre-commit hook, tests, and language servers work there. Run it again when `npm run check` reports unresolved or outdated `@hansjm10/*` types: a `dist/` is missing or older than its source. This is the one exception to the build rule above. `dist/` is git-ignored; never commit build output.
- Local validation requires only tests affected by the change, including any created or modified tests. Do not run the full test suite unless the user explicitly requests it; a full-suite run is not required before opening a PR. For docs-only changes, validate relevant links, examples, and metadata instead of running unrelated runtime tests.
- Never run the full Vitest suite directly: it includes e2e tests that activate when endpoint/auth env vars are present. Run affected tests from the package root using an installed Vitest CLI, or use `./test.sh` from the repo root with workspace and test-file filters. If the user requests the full non-e2e suite, use `./test.sh` without filters.
- Vitest is hoisted to the root `node_modules`. From the affected package root, use `node ../../node_modules/vitest/dist/cli.js --run test/specific.test.ts`. If that file is missing, the checkout's `node_modules` predates the lockfile; run `npm ci --ignore-scripts` rather than changing dependency metadata.
- If you create or modify a test file, run it and iterate on test or implementation until it passes.
- Wait for PR checks with `volt-agent gh pr checks <number> --watch --fail-fast --interval 15`. It returns at the first failing check instead of after the slowest job. Right after a push it can report no checks yet; retry until the run appears.
- For `packages/coding-agent/test/suite/`, use `test/suite/harness.ts` + the faux provider. No real provider APIs, keys, or paid tokens.
- Put issue-specific regressions under `packages/coding-agent/test/suite/regressions/` named `<issue-number>-<short-slug>.test.ts`. Regressions ported from upstream Pi live in `regressions/upstream/` as `<short-slug>.test.ts`, with a first-line header comment linking the upstream issue (`// Upstream Pi regression: https://github.com/earendil-works/pi/issues/<n>`).
- For ad-hoc scripts, `write` them to a temp file (e.g. `/tmp`), run, edit if needed, remove when done. Don't embed multi-line scripts in `bash` commands.
- You may commit your own completed work without asking when a commit is a useful checkpoint or natural outcome of the task. Do not commit unrelated work or unfinished changes unless the user asks.

## Testing

- Never read raw source, CSS, or doc files with `readFileSync` to assert regex or substring matches; execute the behavior under test instead.
- Never bypass constructors with `Object.create(*.prototype)` or call private methods/fields via `as any` casts; test through public APIs or extract a pure helper.
- Reuse existing harnesses and helpers before hand-rolling fakes (no real provider APIs, keys, or paid tokens):
  - `packages/coding-agent/test/suite/harness.ts` (`createHarness`, session-level tests with the faux provider)
  - `packages/coding-agent/test/suite/host-harness.ts` (`createHostHarness`, host / print / JSON mode)
  - `packages/coding-agent/test/suite/tui-harness.ts` (`createTuiHarness`, `InteractiveMode` + `VirtualTerminal`)
  - `packages/coding-agent/test/suite/daemon-harness.ts` (`createDaemonHarness`, daemon and conversation workers)
  - `createAssistantMessageEventStream()` from `@hansjm10/volt-ai` instead of custom `MockAssistantStream` classes
  - `createTestExtensionsResult()` from `packages/coding-agent/test/utilities.ts` instead of temp-file codegen + `globalThis` mutation
  - `createFakeOpenAIState()` / `createFakeOpenAICompletionsClient()` (`packages/ai/test/fake-openai.ts`) and `stubScriptedWebSockets()` (`packages/ai/test/scripted-websocket.ts`) instead of inline `FakeOpenAI` / `MockWebSocket` classes
- Mock only external boundaries (network, subprocesses, OS signals, clock); never assert side effects hardcoded inside your own mock.
- Do not add static spot-check tests mirroring `models.generated.ts` constants.
- Do not wrap assertions in conditional `if (...) { expect(...) }` guards that silently pass when unmet; use `describe.skipIf(...)` or unconditional assertions.
- Keep tests CI-efficient: prefer in-process harnesses (`createHarness`, `createHostHarness`, `createTuiHarness`, `main()`) over spawning cold CLI subprocesses (`--conditions=volt-source`, `volt-test.ps1`/`.sh`, or `powershell.exe`). Reserve subprocess spawns for process-boundary contracts (via `runCli` in `packages/coding-agent/test/cli-process.ts` using the pre-built bundle, or `scripts/source-launchers.test.mjs` for wrapper scripts), allow for slower Windows CI runners, and include both `stdout` and `stderr` alongside `error.message` on failure.
- When a test compares temp paths against canonicalized paths, normalize with `realpathSync.native` so Windows 8.3 short paths do not cause false mismatches.

## Dependency and Install Security

- Treat npm dep and lockfile changes as reviewed code. Direct external deps stay pinned to exact versions.
- Hydrate/update locally with `npm install --ignore-scripts`; clean/CI-style with `npm ci --ignore-scripts`. Don't run lifecycle scripts unless the user asks.
- If dep metadata changes, refresh `package-lock.json` with `npm install --package-lock-only --ignore-scripts`.
- If `packages/coding-agent/npm-shrinkwrap.json` needs regen, run `node scripts/generate-coding-agent-shrinkwrap.mjs` (verify with `--check` or `npm run check`). New deps with lifecycle scripts require review and an explicit allowlist entry in that script; never add one silently.
- Pre-commit blocks lockfile commits unless `VOLT_ALLOW_LOCKFILE_CHANGE=1`, or a merge brings the lockfile exactly as `main` has it. Don't bypass unless the user wants the lockfile change committed.

## Git

Multiple volt sessions may be running in this cwd at the same time, each modifying different files. Git operations that touch unstaged, staged, or untracked files outside your own changes will stomp on other sessions' work. Follow these rules:

GitHub identity:

- Where the `volt-agent` wrapper is installed, agents act on GitHub as `volt-agent[bot]`, a GitHub App installed on every `volt-hq` repository. Run every command that commits or talks to GitHub through it, for example `volt-agent git commit ...`, `volt-agent git push ...`, and `volt-agent gh pr create ...`. It supplies a short-lived token and the bot's commit identity.
- Do not use the maintainer's personal `gh` or git credentials for agent work while the wrapper is available.
- The bot cannot change repository settings, rulesets, secrets, environments, or releases. If a task needs one of those, ask the maintainer.
- GitHub lets no pull request that touches a path in `.github/CODEOWNERS` merge without the maintainer's approval, and a later push that changes the diff withdraws it. Say what needs approving and why, and wait. Do not split or move a change to avoid it.

Committing and pushing:

- You may commit your own completed work without explicit user consent when a commit is a useful checkpoint or natural outcome of the task.
- You may push without an extra confirmation when pushing is the expected next step for the requested workflow and the remote/branch are unambiguous.
- Ask before committing or pushing if the scope, target branch, remote, ownership of changes, or safety implications are unclear.
- Only commit files YOU changed in THIS session.
- Stage explicit paths (`git add <path1> <path2>`); never `git add -A` / `git add .`.
- Before committing, run `git status` and verify you are only staging your files.
- `packages/ai/src/models.generated.ts` may always be included alongside your files.
- Message format: `{feat,fix,docs}[(ai,tui,agent,coding-agent)]: <commit message> (optionally multiple lines)`. Message is informative and concise.

Never run (destroys other agents' work or bypasses checks):

- `git reset --hard`, `git checkout .`, `git clean -fd`, `git stash`, `git add -A`, `git add .`, `git commit --no-verify`.

If rebase conflicts occur:

- Resolve conflicts only in files you modified.
- If a conflict is in a file you did not modify, abort and ask the user.
- Never force push.

History:

- `main` starts at a new root commit. History before the architecture rewrite, including Pi's, is at the protected tag `legacy/main`. Never delete or move `legacy/*` or `v*` tags.
- Before pushing a branch, confirm it descends from the current root: `git merge-base --is-ancestor "$(git rev-list --max-parents=0 origin/main)" HEAD`. A branch from a pre-rewrite clone cannot merge; start from a fresh clone instead.
- For `git log` or `git blame` across the boundary, use a separate clone: `git fetch origin 'refs/tags/legacy/*:refs/tags/legacy/*'`, then `git replace --graft "$(git rev-list --max-parents=0 origin/main)" legacy/main`, and disable pushing with `git remote set-url --push origin no-push`. Never push `refs/replace/*`.

## iOS app compatibility

The Volt iOS app ships through App Review, so an app fix takes weeks to reach users. `.github/ios-app-baseline.json` records every build Volt still supports: build, version, app commit, the protocol contract it pins, the Iroh binding version, and its `tolerance` (`strict` rejects anything outside its contract; `additive` follows the receiver rules in `packages/protocol/README.md`). Volt must keep working with every listed build. App-facing surfaces:

- the protocol contract (`packages/protocol/contract/protocol-schema.json`): changes a listed build cannot handle, by `scripts/protocol-contract-compat.mjs` against the contract each build pinned, that the pull request's base did not already have;
- the pairing ticket, remote features, and push payloads in `packages/coding-agent/src/core/remote/iroh/` (`protocol.ts`, `ticket.ts`, `push.ts`, `completion-notifications.ts`);
- the remote handshake, authorization outcomes, host metadata, and stream serving in the same directory (`handshake.ts`, `handshake-reader.ts`, `authorization.ts`, `metadata.ts`, `connection.ts`);
- the managed relay and credential service origins (`packages/coding-agent/src/daemon/relay-deployments.ts`; the app accepts only these pairs, so keep them there) and the endpoint ticket embedded in pairing tickets (`daemon/iroh-endpoint-ticket.ts`);
- the push relay function (`packages/coding-agent/examples/remote/firebase-push-relay/functions/`);
- the relay credential broker and relay (`services/relay-credential-broker/`);
- the `@hansjm10/volt-iroh` binding version.

The app currently rejects unknown fields and variants in host frames (volt-hq/volt-app#506), so additive protocol changes break it too (`tolerance: "strict"`).

**No build is in App Review or released.** App Review rejected build 15, the only listed build, and the next submission will be a new build. Until that build is submitted, an app-facing change does not wait for the app and gets no compatibility path (no new protocol version, `hello` capability, or remote-only variant):

- File a follow-up issue in `volt-hq/volt-app` saying what the app must adopt, and link it from the pull request.
- Remove `breaks-ios-app` and add `ios-compat-checked`, giving the issue as the reason.

`.github/ios-app-baseline.json` still lists build 15, as the contract the app last pinned, so the workflow keeps reporting what the next build must absorb. Leave the file alone until that build is recorded: a pull request that changes it is checked against every difference since build 15.

The `iOS app compatibility` workflow (`scripts/ios-app-compat.mjs`) labels pull requests that change these surfaces `breaks-ios-app` and fails until a compatibility decision covers their current app-facing changes:

- If every listed build keeps working (for example, a server change that still accepts its requests), remove `breaks-ios-app` and add `ios-compat-checked`, in either order or together. Say in the PR why the build is unaffected.
- Adding `ios-compat-checked` records the decision in a workflow comment: the exact app-facing changes it covers and the baseline it was checked against. A later commit that changes those surfaces, or a new baseline, clears `ios-compat-checked` and restores `breaks-ios-app`; review the new changes and decide again. A label added before the app-facing change existed covers nothing.
- Add `breaks-ios-app` by hand to any other change a listed build cannot handle, such as phone-visible behavior in `daemon/iroh-service.ts` or `core/remote/iroh/engine.ts` (too broad to watch).
- Once a build is in App Review or released, a breaking change waits: land support in `volt-hq/volt-app`, ship that build, update the baseline in the same pull request, remove `breaks-ios-app`, then merge.
- When a new app build is submitted or released, add it to `.github/ios-app-baseline.json` from that build's commit, `strict` until it follows the receiver rules; `Packages/VoltClient/Tests/VoltClientTests/Contract/UPSTREAM.md` gives its contract commit and SHA-256. Remove a build only when the maintainer drops support for it. The first build recorded after build 15 replaces it and ends the exception above; delete that paragraph and the matching sentence in [Code Quality](#code-quality) in the same pull request.

## Issues and PRs

See `CONTRIBUTING.md` for the issue quality bar and PR requirements.

When reviewing PRs:

- Do not run `gh pr checkout`, `git switch`, or otherwise move the worktree to the PR branch unless the user explicitly asks.
- Use `gh pr view`, `gh pr diff`, `gh api`, and local `git show`/`git diff` against fetched refs to inspect PR metadata, commits, and patches without changing branches.
- If you need PR file contents, fetch/read them into temporary files or use `git show <ref>:<path>` without switching branches.

When creating issues:

- Add `pkg:*` labels for affected packages (`pkg:agent`, `pkg:ai`, `pkg:coding-agent`, `pkg:tui`); use all that apply.
- Label `roadmap` every issue the maintainer files or tells an agent to file; the [Volt Roadmap](https://github.com/orgs/volt-hq/projects/1) project board auto-adds `roadmap`-labeled issues. Label other issues `roadmap` only after a maintainer accepts them.
- Give every issue you put on the board a Priority (a board field; set it with `gh project item-edit` once the item appears). Use the priority the maintainer named, otherwise pick one and report it:
  - P0: blocks a release or launch, or breaks Volt for most users.
  - P1: breaks a core workflow without a reasonable workaround.
  - P2: a bug with limited reach or a workaround, or a planned improvement.
  - P3: nice to have, exploratory, or deferred.

When starting work on an issue:

- Add the `inprogress` label; remove it when the PR merges or work stops.
- If the issue is on the [Volt Roadmap](https://github.com/orgs/volt-hq/projects/1) project board, set its board Status to In Progress. Closed issues move to Done automatically.

When posting issue/PR comments:

- Write the comment to a temp file and post with `gh issue/pr comment --body-file` (never multi-line markdown via `--body`).
- Keep comments concise, technical, in the user's tone.
- End every AI-posted comment with the AI-generated disclaimer line specified by the originating prompt (e.g. `This comment is AI-generated by `/wr``).

When closing issues via commit:

- Include `fixes #<number>` or `closes #<number>` in the message so merging auto-closes the issue. For multiple issues, repeat the keyword per issue (`closes #1, closes #2`); a shared keyword (`closes #1, #2`) only closes the first.

## Testing volt Interactive Mode with tmux

Run the TUI in a controlled terminal (from the repo root):

```bash
tmux new-session -d -s volt-test -x 80 -y 24
tmux send-keys -t volt-test "./volt-test.sh" Enter
sleep 3 && tmux capture-pane -t volt-test -p     # capture after startup
tmux send-keys -t volt-test "your prompt here" Enter
tmux send-keys -t volt-test Escape               # special keys (also C-o for ctrl+o, etc.)
tmux kill-session -t volt-test
```

## Changelog

One changelog for the whole product: `packages/coding-agent/CHANGELOG.md`. Never edit it directly — release tooling generates each version section from changeset fragments, and released sections (e.g. `## [0.1.0]`) are immutable.

The changelog/changeset/release workflow is Volt-development tooling and stays repo-only: `scripts/`, `.changeset/`, `.volt/`, `.husky/`, and `.github/` must never enter a package `files` list, the standalone archive, or the built-in command set. A release-security test pins the shipped file sets; `CHANGELOG.md` is the only workflow artifact users receive.

Docs under `packages/coding-agent/docs/` must pick an audience: user-facing docs go in `docs.json` navigation (published to volt-cli.dev and shipped in the npm package); development-facing docs are named `*-design.md` (or are `development.md`/`tla/`) and stay repo-only — link to them with absolute GitHub URLs from user docs. A release-security test enforces the split.

Every user-visible change adds one fragment file in `.changeset/` (unique kebab-case name, `.md`):

```md
---
"@hansjm10/volt-coding-agent": patch
---

fix(daemon): Fixed workspace unregister leaving orphaned worktree records. ([#123](https://github.com/volt-hq/Volt/issues/123))
```

Rules:

- The first summary line is `kind(area): One user-facing sentence.` Kind is one of `feature` (rendered under Highlights), `improvement`, `fix`, `breaking`, or `internal` (never rendered); `area` is an optional lowercase slug (`daemon`, `remote`, `tui`, `lsp`, `subagents`, `mcp`, ...).
- Describe observable behavior, not implementation. Paragraphs below the first line become indented detail; `breaking` fragments must include migration guidance there.
- Front matter lists the touched package(s) with bump `patch`; `breaking` uses `minor` and `major` is never used. When in doubt, list `@hansjm10/volt-coding-agent`.
- Easiest path: `npm run changeset:add -- <kind> [area] "One user-facing sentence."` writes a validated fragment; `npm run changeset:draft` has Volt draft one from the current diff (review before committing), and `/changeset` does the same inside a Volt session. Preview the pending release section with `npm run changelog:preview`.
- CI fails pull requests that change `packages/*/src` without adding a fragment (pure refactors use kind `internal`), so add the fragment in the same change.

Attribution stays inline in the sentence:

- Internal (from issues): `Fixed foo bar ([#123](https://github.com/volt-hq/Volt/issues/123))`
- External contributions: `Added feature X ([#456](https://github.com/volt-hq/Volt/pull/456) by [@username](https://github.com/username))`

## Releasing

Releases run through GitHub. The full configuration, operator runbook, and
recovery rules are in `docs/github-release-automation.md`.

**Lockstep versioning**: all packages share one version and release together.
`patch` is for fixes and additions, `minor` is for breaking changes, and major
releases are not used.

Before GitHub preparation, build an unpublished release and smoke-test it from
outside the repository so it cannot resolve workspace files:

```bash
npm run release:local -- --out /tmp/volt-local-release --force
cd /tmp
/tmp/volt-local-release/node/volt --help
/tmp/volt-local-release/node/volt --version
/tmp/volt-local-release/node/volt --list-models
/tmp/volt-local-release/node/volt -p "Say exactly: ok"
/tmp/volt-local-release/node/volt
/tmp/volt-local-release/standalone/volt --help
/tmp/volt-local-release/standalone/volt --version
/tmp/volt-local-release/standalone/volt --list-models
/tmp/volt-local-release/standalone/volt -p "Say exactly: ok"
/tmp/volt-local-release/standalone/volt
```

Run both bare interactive commands in tmux, submit a prompt, and wait for the
model reply. Interactive Volt starts a daemon from the installation it runs, so
stop the installed daemon first (`volt daemon stop`) or isolate the agent dir
(for example `VOLT_CODING_AGENT_DIR=$(mktemp -d)`); otherwise the release build
meets the installed daemon of another version. Verify startup, account/model
listing, and one real prompt with the intended default provider for both install
forms.

1. Ask whether `/cl` was run against the latest `main`, then complete the local
   unpublished smoke test from `BETA-READINESS.md`. Do not continue past a
   failed hard gate without an explicit user risk acceptance.
2. Run **Actions → Prepare Release** on `main`, select `patch` or `minor`, review
   the generated release pull request, wait for CI, and merge it. Never treat
   the pre-merge branch SHA as the candidate; copy the resulting exact `main`
   SHA.
3. Run **Build Standalone Candidate** on `main` with that exact SHA. Download
   the combined artifact, verify its GitHub attestation, `source-commit.txt`,
   `release-record.json`, `SHA256SUMS`, all six archives and their manifests,
   binary-license compliance, native smoke tests, and the unsigned-Windows
   disclosure. Record the run ID and the exact `sha256:` artifact digest from
   the workflow summary.
4. Run **Approve Release** on `main`. Enter the version, candidate SHA, run ID,
   artifact digest, exact authorization phrase, and every acknowledgement. The
   owner-only workflow creates the annotated tag through the repository-scoped
   Release Tagger App, creates a stable draft release, and explicitly dispatches
   **Publish Release** at that tag.
5. Confirm npm trusted publishing succeeds before the draft GitHub Release is
   published. Confirm the published release contains only the approved assets,
   and verify all five npm versions and provenance, `latest` on the new stable
   version, `beta` on the historical `0.1.0` (`@hansjm10/volt-protocol`, added
   after the beta, has no `beta`), and `bootstrap` on the inert placeholder.
   For the first stable release, only then update public installers and
   installation docs from `@beta` to unqualified stable installs.

Normal release automation never pushes directly to `main`, creates a tag from
an ordinary `GITHUB_TOKEN`, publishes npm locally, stores an npm token, rebuilds
approved standalone bytes, moves a release tag, or replaces a release asset.

If publication fails after the tag exists, rerun **Publish Release** at the
same immutable tag. The publisher is idempotent and may resume only after
verifying any existing npm packages, draft assets, and candidate bytes. Do not
rerun preparation or approval, recreate the tag, or reuse the version.

## User Override

If the user's instructions conflict with any rule in this document, ask for explicit confirmation before overriding. Only then execute their instructions.
