# Coding agent suite tests

Use `test/suite/` for the new harness-based test suite around `AgentSession` and `ConversationHost` (`test/suite/host-harness.ts`). For the TUI's connector (`InProcessConnector`: the TUI's client connected through it and following its moves, InteractiveMode on a virtual terminal, phones relayed into its host as a worker serves them), use `test/suite/tui-harness.ts`. For the daemon and its conversation workers, use `test/suite/daemon-harness.ts`.

Rules:
- Use `test/suite/harness.ts`
- Use the faux provider from `packages/ai/src/providers/faux.ts`
- Do not use real provider APIs, real API keys, network calls, or paid tokens
- Keep these tests CI-safe and deterministic
- Always `await harness.cleanup()` in teardown: it waits for the session to close before removing the temp directory

Organization:
- Put broad lifecycle and characterization tests directly under `test/suite/`
- Put issue-specific regression tests under `test/suite/regressions/`
- Name regression tests as `<issue-number>-<short-slug>.test.ts`
- Example: `test/suite/regressions/474-started-input-terminalization.test.ts`
- Put regressions ported from upstream Pi under `test/suite/regressions/upstream/` as `<short-slug>.test.ts`, with a first-line header comment linking the upstream issue: `// Upstream Pi regression: https://github.com/earendil-works/pi/issues/<n>`
- Example: `test/suite/regressions/upstream/queued-slash-command-followup.test.ts`
