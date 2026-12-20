# Should Volt type-check `run_code` before execution?

**No. Keep strict checks on authored examples and fixtures.** In one local history, rejecting scripts with any TypeScript diagnostic would have blocked 2,409 successful calls for at most 93 failed calls. Even if every flagged failure were preventable, that is about 26 successful calls blocked per failure. A syntax-only check found no failures beyond ones the runtime already rejected before running the script body.

## Observed results

The sample contains 3,897 matched calls from 175 sessions before 2026-12-20 20:14 UTC. Seven more calls lacked a usable final result. Calls, including retries, count individually.

| Recorded outcome | Calls | Any diagnostic | Syntactic diagnostic |
| --- | ---: | ---: | ---: |
| Completed | 3,774 | 2,409 (63.8%) | 0 |
| Failed | 123 | 93 (75.6%) | 15 |
| Of failures: script failed to parse | 18 | 18 | 15 |
| Of failures: script threw `SyntaxError` while running | 30 | 28 | 0 |

The most common diagnostics on completed calls were missing properties (TS2339, 1,087), implicit `any` parameters (TS7006, 976) and incompatible arguments (TS2345, 934). Counts overlap. These can be valid type errors without predicting a failed run. For example, a script can use a read result as text and work for that file, even though `read` can also return an image. Completion does not guarantee a correct answer or that every nested call succeeded.

**Overlap is not prevention.** Of 18 parse failures, 16 had a usable stack location and 12 had a syntactic diagnostic on that line. But even for the 30 runtime `SyntaxError` cases, 27 had a diagnostic on the failing line. A type mismatch there need not explain why a value failed to parse. Of 49 uncaught tool errors, only one had the recognizable argument-validation message; none had a usable script frame. The benchmark cannot establish that a diagnostic would have fixed a call or avoided a retry.

Two local passes (macOS arm64, Node 26.4.0, TypeScript 7.1.2) gave these costs for **full** checking:

| Pass | Compiler startup | Warm p50 | Warm p95 | Compiler RSS at startup / sampled max |
| --- | ---: | ---: | ---: | ---: |
| 1 | 974 ms | 5.58 ms | 20.86 ms | 379 / 612 MiB |
| 2 | 1,645 ms | 5.06 ms | 8.37 ms | 376 / 620 MiB |

This measures a compiler loading the current source contract, not a minimum possible implementation or a syntax-only benchmark. Even warm, carrying that compiler to reject mostly working scripts is a poor trade. The existing [type stripping](../packages/coding-agent/src/core/tools/run-code.ts) and [VM evaluation](../packages/coding-agent/src/core/code-mode/vm.ts) already report unsupported syntax and parse failures before invoking the script.

## Reproduce locally

From a trusted checkout after `npm run setup`:

```sh
node scripts/run-code-eval.mjs --before 2026-12-20T20:14:00Z
node --test scripts/run-code-eval.test.mjs
```

`--db <sessions.sqlite>` overrides the usual local session store. `--before` is exclusive for calls and results and defaults to now. The [evaluator](../scripts/run-code-eval.mjs) reads a SQLite snapshot read-only, pairs assistant calls with final results by session and tool call ID, and skips missing code, missing results and ambiguous matches. It never runs recorded scripts, connects to providers or writes a corpus. The JSON report contains only aggregates. CI uses synthetic data, not local history.

Each script gets a temporary in-memory update to the same empty [wrapper](../scripts/docs-content-mapper/contexts.mjs) with the [shared script types](../packages/coding-agent/src/core/code-mode/script-api.ts). External code is disabled and compiler filesystem lookups are restricted to paths used to load the trusted baseline. The workspace types are not a simulation of sandbox globals, historical versions, grants, extensions, MCP schemas or stored data. This sample is not a population estimate.

- `flagged` counts calls with syntactic or semantic diagnostics; `syntax` is the syntactic subset. `codes` counts each diagnostic number once per call.
- `failures` breaks down failed calls using the recorded failure kind and rendered status. `withFrame` counts available script frames, `sameLine` and `syntaxSameLine` compare diagnostic starts with the first script frame after adjusting for the wrapper. Missing or changed renderings limit matching.
- `startupMs` runs from compiler creation through checking the empty wrapper. Warm times cover the temporary update, both diagnostic requests and disposal, excluding SQLite, scoring and memory sampling. RSS samples the native child, not Node, at startup, every 100 calls and at the end. This can miss peaks; RSS is `null` when unavailable.
