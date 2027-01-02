---
name: vitest
description: Write and diagnose Volt's Vitest 5 tests using typed mocks, hoisting, fake timers, fixtures, concurrency isolation, and type assertions. Use for unit or harness testing and targeted test execution; not live-provider e2e testing or dependency upgrades.
license: MIT
metadata:
  upstream: antfu/skills
  upstream-commit: d02c48452d782231e4c32d7069cde731a4c7db42
  baseline: Vitest 5.0.2
---

# Vitest for Volt

Adapted from Anthony Fu's Vitest 5.x skill revision; see [provenance and license](SOURCES.md). Treat the installed types and owning test configuration as authoritative over any example.

## Start with the owning suite

1. Read the package manifest, Vitest configuration, nearby tests, and the observable contract under test.
2. Reuse existing Volt harnesses and helpers below; do not create a competing harness or use real provider APIs, keys, or paid tokens.
3. Put issue regressions under `packages/coding-agent/test/suite/regressions/<issue-number>-<short-slug>.test.ts` when applicable.
4. Test public behavior, not private layout or source text. Text-content assertions are appropriate only when the output itself is a textual artifact.

## Volt harnesses and helpers

Reuse these harnesses and helpers before hand-rolling fakes:

| Scope | Reuse | Avoid |
|---|---|---|
| Session-level + faux provider | `createHarness` (`packages/coding-agent/test/suite/harness.ts`) | Hand-rolled session or provider fakes |
| Host / print / JSON mode | `createHostHarness` (`packages/coding-agent/test/suite/host-harness.ts`) | Ad-hoc `ConversationHost` stubs |
| Interactive TUI (`InteractiveMode` + `VirtualTerminal`) | `createTuiHarness` (`packages/coding-agent/test/suite/tui-harness.ts`) | Prototype-hacked `InteractiveMode` fakes |
| Daemon and conversation workers | `createDaemonHarness` (`packages/coding-agent/test/suite/daemon-harness.ts`) | Custom daemon socket/worker harnesses |
| Scripted assistant streams | `createAssistantMessageEventStream()` (`@hansjm10/volt-ai`) | Custom `MockAssistantStream` / `EventStream` subclasses |
| Inline test extensions | `createTestExtensionsResult()` (`packages/coding-agent/test/utilities.ts`) | Temp-file codegen + `globalThis` mutation |
| OpenAI completions mock | `createFakeOpenAIState()` / `createFakeOpenAICompletionsClient()` (`packages/ai/test/fake-openai.ts`) | Inline `FakeOpenAI` classes |
| Codex WebSocket mock | `stubScriptedWebSockets()` (`packages/ai/test/scripted-websocket.ts`) | Inline `MockWebSocket` classes |
| CLI process-boundary checks | `runCli` (`packages/coding-agent/test/cli-process.ts`, pre-built bundle) or `scripts/source-launchers.test.mjs` | Cold `spawnSync` of `--conditions=volt-source`, `volt-test.ps1`/`.sh`, or `powershell.exe` |

## Choose the mechanism

| Need | Prefer | Avoid |
|---|---|---|
| Dependency behavior | Existing injection seam, typed `vi.fn`, targeted spy on external boundary | Mocking the logic under test or asserting mock-hardcoded side effects |
| Imported module replacement | Top-level string-path `vi.mock` with `vi.hoisted` state | Dynamic imports and import-expression type arguments |
| Async completion | Existing event/promise, then bounded assertion waiting | Arbitrary sleeps |
| Debounce/deadline behavior | Fake timers with deliberate advancement | Running every recurring timer blindly |
| Resource lifecycle | Per-test fixture with awaited cleanup | Shared global resources and leaked handles |
| Type contract | Compiler-checked positive and negative assertions | Treating transpiled test execution as a type check |
| Large input domain | The `property-based-testing` skill | Huge lists of redundant examples |

## Anti-patterns to avoid

- **Source-text matching**: never read raw source, CSS, or doc files with `readFileSync` to assert regex or substring matches; execute the behavior instead.
- **Prototype and private-access hacks**: never bypass constructors with `Object.create(*.prototype)` or invoke private methods/fields via `as any` casts; test through public APIs or extract a pure helper.
- **Circular mocks**: mock only external boundaries (network, subprocesses, OS signals, clock); never assert side effects hardcoded inside your own mock.
- **Conditional assertion guards**: never write `if (...) { expect(...) }` guards that silently pass when unmet; use `describe.skipIf(...)` or unconditional assertions.
- **Generated-constant echoes**: do not add static spot-check tests mirroring `models.generated.ts` constants.
- **Cold CLI / shell subprocesses**: prefer in-process harnesses or `main()` over spawning `--conditions=volt-source`, `volt-test.ps1`/`.sh`, or `powershell.exe` inside Vitest (enforced by `biome-plugins/no-heavy-cli-spawn-in-tests.grit`). Reserve subprocess spawns for process-boundary contracts, budget for slower Windows CI runners, and include `stdout` and `stderr` alongside `error.message` on failure.

Read [mocking and time](references/mocking-and-time.md) or [fixtures, concurrency, and types](references/fixtures-and-types.md) as needed.

## Execution rules

All command paths below are relative to the repository root unless a `cd` is shown. From the owning package, use its installed CLI and an explicit file filter, for example:

```bash
cd packages/coding-agent
node ../../node_modules/vitest/dist/cli.js --run test/skills.test.ts
```

Replace the example file with the actual changed test. Vitest is hoisted to the root `node_modules`; run it from the owning package root so that package's `vitest.config.ts` applies. If the CLI is missing, the checkout's `node_modules` predates the lockfile; hydrate with `npm ci --ignore-scripts` instead of changing dependency metadata.

- Run every created or modified test and iterate until it passes.
- Never run an unfiltered Vitest command: the full suite can activate live-provider e2e tests when credentials or endpoints are present.
- Use root `./test.sh` for broader non-e2e validation when justified. Do not run `npm test` or `npm run build` unless requested.
- Run root `npm run check` with full output after code changes. It does not run tests; an ordinary Vitest run does not establish type correctness.
- Do not upgrade Vitest, install coverage providers, replace configuration, or update snapshots merely to make an example work. Inspect the mismatch and stay in scope.

## Handoff

Give the focused command, actual result, behavior covered, and material gaps. Distinguish a test failure caused by the change from an environmental or pre-existing failure. Do not claim a full-suite pass from a filtered run.
