# Streamlined Review: isolated replay beyond JavaScript

- Status: proposed implementation, not shipped. Research snapshot: 2026-12-14, Volt `d3f8cc45b`.
- Roadmap: [#1332](https://github.com/volt-hq/Volt/issues/1332) tracks the implementation slices. Start with the pure result comparator in [#1333](https://github.com/volt-hq/Volt/issues/1333).
- Audience: maintainers of the standard review engine, native runners and release tooling.
- Decision: keep the JavaScript fast path. Give the **verifier**, not the agent in general, one more way to test a precise claim: run the smallest faithful probe twice on each frozen revision in disposable, offline guests. The host chooses the runner, inputs, limits and comparison. Native results are **supporting evidence, never a proof token**.

**Test the workflow with a fake runner before enabling portable Swift.** Native execution is off until an operator installs a qualified pack. The first target is an Apple silicon Mac running a Linux guest with memory-backed scratch. The larger macOS/Xcode guest is a separate opt-in for actual library linkage, not a prerequisite for Streamlined Review.

**On a Mac with limited storage:** an 8 GiB internal installation needs at least 23 GiB free before copying to preserve the 15 GiB portable admission floor, plus any temporary installation space. Prefer an explicitly selected external drive. The Darwin profile must refuse to run without a dedicated quota. No setup or disk changes are part of this document.

| Decision for the implementer | Where to start |
| --- | --- |
| Who can run code and what crosses the boundary | [Authority and execution flow](#authority-and-execution-flow) |
| What different languages share | [Runner contract](#runner-contract) and [Swift example](#swift-fixture-end-to-end) |
| Which hosts can run a probe | [Supported backends](#supported-backends) and [Windows host design](#windows-host-design) |
| How much can be written and how to reclaim it | [Limits](#limits-and-allocation), [disk policy](#disk-policy-for-a-mac-that-fills-up) and [crash recovery](#cancellation-cleanup-and-crash-recovery) |
| Which numbers are real | [Swift experiments](#measured-feasibility-and-limits), [APFS measurements](#apfs-clone-experiment) and [Windows host experiments](#windows-host-experiments) |
| How to ship without weakening review | [Implementation sequence and release gates](#implementation-sequence-and-release-gates) |

## What changes for someone reviewing Swift

The phone still selects Standard and Streamlined. The paired computer already receives `engineParams.streamlined = true`; it owns the snapshot, compiler, work cancellation and policy. No compiler, checkout, package download or VM on iOS. No new phone permission, engine option, protocol field, public tool or extension API. A host that has not explicitly provisioned and allowed a matching runner behaves as today. On a provisioned host, a native-capable verification conversation is local-only; the phone still receives ordinary work progress and sanitized findings, not the probe transcript. A remote start needs its own local permission for native probes; pairing and project trust alone do not grant it.

For example, suppose a change stops accepting the provider `example-ci`. A verifier reads the diff, identifies the contract and selects an approved fixture with a primary input and controls. The host uses the same decoder harness against both revisions. A repeated change from accepted to rejected, with `local` still accepted, warrants inspecting the provider validation and its callers. A deliberate contract change, a missing dependency, or a platform-specific parsing difference is not a regression just because output differs. If discovery missed a credible bug, challenge it for the existing second round. Do not publish a new finding on a generated test's say-so.

Choose the cheapest **faithful** path, not the most powerful tool available:

1. Read the changed code and callers. Stop if execution would not resolve a concrete uncertainty.
2. Use existing `replay_regression` for eligible JS/erasable TS functions. No native setup cost.
3. For self-contained code, compile or interpret the actual declarations with a fixed adapter in a small Linux VM. Swift with portable Foundation is a candidate; this is not evidence about Apple frameworks.
4. When product linkage matters, use a temporary consumer of the actual library, with an exact offline dependency closure and matching OS/ABI. For a Swift library that links Apple frameworks this requires a macOS guest. Do not silently substitute Linux, stub a framework, or build the entire app.
5. If none fits, say what could not be checked and reason statically. No automatic escalation to an auxiliary shell, live workspace, network, simulator, CI or larger disk budget.

## Existing contract to preserve

[Code Mode](code-mode-design.md) uses QuickJS-NG in WebAssembly; its worker is not a general native-code boundary. [Review replay](../src/core/review-replay.ts) runs extracted, matching named functions from a modified file in fresh instances with **no tool bindings**. It limits attempts to four per verification pass and each invocation to 500 ms compute / 2 s wall time. The verifier must have paged the relevant diff, within its hunk scope.

A stable expected base, different head and stable distinct control on repeat can yield a pass-local proof ID. Only the existing host `combine` path may turn such a receipt into a distinct omitted P0–P2 candidate anchored in the replayed function. It checks trust, actual value, reuse and location. The proof concerns this invocation, not whether the new behavior was intended.

[Review engines](review-engines-design.md) describes the shared snapshot, work and record model. [Review start](../src/core/review-start.ts) already separates remote starts from auxiliary tools and checkout setup. [The round loop](../src/core/review.ts) binds a new tracker and replay to each verification pass. [Report validation](../src/core/review-report.ts), changed-line anchors, duplicate and prior-finding decisions, coverage, the context-blind PR presentation pass, review completion and publish confirmation stay authoritative.

Native execution earns **zero** file, hunk, inventory or protected-context paging credit. It never changes an incremental baseline or closes a prior finding by itself.

## Authority and execution flow

```text
Standard + streamlined, explicit host policy, eligible direct start
    -> verifier reads review_diff -> probe_regression(plan selector)
    -> host: scope + fixture + snapshot bytes + atomic budget admission
    -> signed helper -> fresh offline VM (base) -> stop, reap, reclaim
                     -> fresh offline VM (head) -> stop, reap, reclaim
    -> host: validate and compare -> bounded advisory enum to verifier
    -> ordinary candidate decisions / challenge -> normal review gates
```

### Host installation and standing consent

A separate **host-local install** is required. No on-demand setup, PATH lookup, project settings, environment override or config under the checkout. On Mac use a signed, notarized, hardened native helper at `/Library/Application Support/Volt/ReviewSandbox/bin/volt-review-vm`, plus root-owned `policy.json` and pack manifests beside `bin`.

Reject writable-by-others components, aliases, symlinks, unexpected ACLs, incorrect ownership, unknown keys, wrong helper signing identity/designated requirement, unknown build or digest mismatch. Run Volt and the per-run client as the logged-in user, **never** privileged. Linux and Windows isolate privileged VM management in separate operator-installed brokers. No VM helper bundled in Volt's default npm or standalone artifacts. Absence is normal, not a setup error in `/review`.

A local administrator installs and removes the optional component and writes the policy out of band. The installer takes a local pack, reports persistent and peak bytes **before** copying, verifies release qualification and runs a local canary, then atomically publishes a root-owned manifest. Run the canary unprivileged under the same VM limits. On Mac: no downloaded script, server, launch daemon, plugin system or privileged runtime. Only trusted local operators can update policy, helper, recipes or image pins. This is an implementation specification, not permission for a review to run an installer.

Policy is strict JSON, at most 64 KiB, default deny. Required fields:

- `version: 1` and `uid`: one runtime user per installation. On Windows the identity field is `sid` instead of `uid` throughout host policy, admission, leases and rate limits. Require the canonical Windows account SID from the authenticated local token, not a username or caller assertion.
- `projects`: bind **both** the actual `snapshot.root` and the conversation trust subject to canonical path, volume UUID and directory file ID. Each entry contains `allowLocal`, `allowRemote` (both booleans, installer defaults false) and an explicit allowlist of `(packId, recipeId, fixtureSetId)`. No globs, inherited defaults, ambiguous matches or ancestor rules.
- `packs`: unique IDs bound to manifest SHA-256, expiry (UTC), volume UUID, absolute install root and, for Darwin and Windows hosts, the dedicated writable jobs root, its volume identity and capacity limit. Expired, missing or unreadable means unavailable. Reject duplicate JSON keys and identifiers.

This is **standing consent**, not a per-review dialog. `allowRemote` covers all authorized paired review starters for that project. Disclose that breadth, the guest data set and VM cost at installation. A client can send a valid intent without showing a dialog: `confirm` metadata and `requireConfirmation` are not a server-verified approval token. Never use them as the native grant.

### Admission and revocation

Mint an internal, non-serializable origin token only at the built-in `review` intent's authenticated service boundary, using the server's profile. Follow [intent admission](../src/core/protocol/intents/review.ts) through [connection services](../src/core/protocol/server/connection.ts) and [local services](../src/core/protocol/server/local-services.ts). Carry it separately through `startConversationReview` and `prepareReviewWorkflow`, then the approved grant through `executeReviewWorkflow` → `runReview`, not through `engineParams`, `sanitizeRemoteErrors` or user JSON. Require explicit `streamlined: true`, standard engine, trusted project, matching root and the appropriate local/remote allow bit. The start's own check (`checkReviewStart` in [review-start.ts](../src/core/review-start.ts)) refuses a wrong streamlined option, or one in an untrusted project, before the origin is redeemed. Preserve remote capability checks, client confirmation UX and no-tools/no-setup rules.

No grant from `ctx.reviews.start`, extension engines, rerun, missing caller identity, direct SDK pipeline calls or recovery. Do not infer a local grant from `remote === false`.

Disable native probes when the run requests auxiliary tools or setup. Those grants retain their existing semantics; a shell in a checkout is **not** sandboxed by this feature. The phone cannot send probes, select a backend or raise a limit. After admission detached review work owns the grant; UI disconnect alone is not cancellation.

1. The intent provides an **origin**, not final approval. After snapshot resolution compare the actual root and [conversation trust mapping](../src/core/project-trust.ts) for the active review place against the policy. Re-resolve `resolveConversationProject` and `resolveConversationProjectTrust` using current host decisions, require `settingsManager.isProjectTrusted()` too, reject missing/changed mappings. A managed PR directory can map to a different project; an entered worktree must be registered separately. Implicit trust when no project resources require it is not a native grant.
2. A run-owned controller retains immutable IDs independently of the disposable snapshot. Revalidate at tool exposure, invocation, before each boot, every second during native use and after evidence delivery until terminal commit. Latch cancellation on work abort, conversation closure, authority loss, distrust or policy/pack change. Never un-revoke for this run. If not granted at admission, stay on the existing path. If a live grant is revoked, stop native work and cancel the run, even during the follow-up or final accounting.
3. `runReview` disposes its snapshot before `executeReviewWorkflow` finishes accounting. Check the retained identities and abort latch again **inside the serialized terminal write, immediately before authorizing append**. That check is the decision point; no await between check and handing the record to the writer. Revocation before it yields only a cancelled/interrupted run, never findings or prior-finding closures. Revocation afterwards is prospective, not rollback of committed records. Only a successful completed append can lead to `closeFixedFindings`; recheck authority before initiating closure. If detached, never issue late writes.
4. [Work shutdown](../src/core/work/registry.ts) can detach after 2 s. The helper must continue stopping or quarantining independently of that grace period; the work item cannot own the only cleanup handle. Cancellation wins over late successful replies.

### The only model-facing addition

`probe_regression` is an internal verifier tool. Reserve the name against auxiliary tools just as for `replay_regression`. Add it only to the verification session's definitions and active names, **not** `inspectionTools`, discovery, presentation, extension registries, `code_mode`, general tool inventory or remote command grants.

Update `verifierPrompt`, `buildVerificationPrompt` and `reviewSnapshotToolGuidelines` so an eligible verifier sees the available recipe/fixture pairs, scope constraints and advisory semantics; avoid saying only JS can run when probes are enabled. Preserve the existing static-only check (active non-inspection tools already preclude that guarantee); never count a probe as a bash command.

The schema is closed. Synthetic example, in the **simulated regression** direction, with illustrative 1-based inclusive declaration ranges:

```json
{
  "path": "Sources/ExampleKit/ProviderRecord.swift",
  "base": { "startLine": 3, "endLine": 18 },
  "head": { "startLine": 3, "endLine": 18 },
  "recipe": "swift-decode",
  "subject": "ProviderRecord",
  "fixture": "provider-id"
}
```

`path` is a canonical review reference; `subject` a single ASCII identifier matching `[A-Za-z_][A-Za-z0-9_]{0,79}` (whole-string match, reject language keywords); `recipe` and `fixture` are IDs from the host's advertised closed set. Positive safe-integer line numbers, ordered, no extra keys at any depth, ≤16 KiB request.

No code, arbitrary arguments, expected values, file lists, package locations, expressions, regex, flags, command strings, environment, URLs or stdin supplied by the model. A fixture is **data** in a reviewed pack, not a script. The verifier explains which contract makes the expected behavior correct in its ordinary analysis. Add a fixture to the catalog outside a review, not by writing into the tree being reviewed. This deliberately trades arbitrary one-off tests for predictable privacy, cost and comparability.

**Before generic validation:** `ToolDefinition.prepareArguments` charges the slot and strictly validates the parsed object without coercion. Use a bounded walk (own data fields only, depth ≤3, reject extra keys, unsafe integers, invalid encoding and oversized strings before serializing). Return a fresh exact object or throw a fixed `Invalid probe selector` error. Recheck on execution. This avoids [generic conversion and argument echo](../../ai/src/utils/validation.ts) on rejected selectors. The 16 KiB is a post-parse UTF-8 JSON limit, not a network/token limit.

### Scope, bytes and planning

1. Count even invalid selectors reaching pre-validation. Require the same modified, nonbinary regular path on both sides, a live verification tracker with that file's diff completely paged and a paired in-scope changed hunk intersecting both ranges. Check `baseChangedLines` and `headChangedLines`, not just context; one-sided additions/deletions without matching ranges, rename-only, excluded and incremental out-of-scope hunks are unsupported. Use the run's effective hunk set, never discovery's coverage. Validate again after asynchronous preparation. Disabled, stale or failed calls cannot populate the JS proof map.
2. Bind the request to the current run, round, pass, trusted root, policy digest, snapshot identity (both trees and available commits), path, hunk, side-specific blob/range, pack, image, adapter, fixture, dependency and limit digests. Freeze **one** recipe before seeing output, including expected primary and controls, compiler options, OS/architecture, Swift language mode and build environment. Reject version drift, different dependency graphs or incompatible targets. No retry with loosened flags.
   Hash a length-prefixed, ordered binary encoding of fields and files with SHA-256; no ambiguous concatenation or locale sorting. Generate independent 128-bit side nonces outside that digest. No reuse across calls, passes, revisions or runs.
3. **One Git view.** For a potentially native start, before resolving refs require a known Git binary, no replacement namespace override and no replacement refs. Otherwise use ordinary review with probes disabled. From resolution through commit/tree inventory, diff, paging and object reads, set `GIT_NO_REPLACE_OBJECTS=1` on *all* eligible Git sources including temporary ones. Mark only captures made under that invariant as probe-eligible. If equivalence cannot be established, do not probe. Disabling replacements only at export is too late.

   Use [ReviewSnapshot](../src/core/review-snapshot.ts) while live. Resolve tree entries through the canonical path index, not `cwd`, a PR checkout or `materializeHead()` (which creates a Git checkout with alternates). `readFile` already returns a buffer from `cat-file blob` by ID; add an internal abortable, no-lazy-fetch/no-replacements variant for probes. Keep only the verified object directory/index/alternates from this snapshot, including temporary worktree objects. Override the default inherited process environment: use a clean env, `GIT_NO_LAZY_FETCH=1`, `GIT_ALLOW_PROTOCOL` empty, `GIT_TERMINAL_PROMPT=0`, no global/system config, absolute trusted Git and no raw errors. No pathspec, clean/smudge, external diff, textconv, hooks, credential prompting, LFS fetch, archive or shell.

   Require Git supporting [no lazy fetch and no replace objects](https://git-scm.com/docs/git), deny transport and check raw type, exact length and Git hash of `blob <size>\0` plus bytes against each indexed OID (SHA-1 or SHA-256) before use. [Git object access](https://git-scm.com/docs/git-cat-file) differs from [archive conversion](https://git-scm.com/docs/git-archive.html). Initial review target capture may use existing credentials/network; this additional export may not.
4. Bound the **whole snapshot export** (not installed dependencies or tools) before allocating: ≤1,024 files, 32 MiB per side, ≤8 MiB per file and never above snapshot limits. Standalone declaration ≤256 lines and 64 KiB, at most eight support files. No untracked additions beyond the frozen snapshot. Read required manifests/resources as bytes, code as strictly valid UTF-8, retain exact line bytes (no normalizing CRLF). Take both side bundles in bounded host memory before boot. Abort on missing, oversized, truncated, mismatched or disposed input. No archive parser, copy of `.git`, or second checkout.
5. Keep canonical references for review identity. At export use `reviewPathToUtf8` losslessly; restrict guest-relative components to ASCII letters, digits, dash, plus, underscore, dot and space, ≤128 bytes each, depth ≤24 and total ≤1,024 bytes. Allow `+` for Swift extension filenames. Reject empty, dot/parent, leading-dash and trailing dot/space components; components that are a reserved staging name (`.git`, `.build`, `.swiftpm`, `.volt`, `.volt-probe`) or a Windows device name (`con`, `prn`, `aux`, `nul`, `com1`–`com9`, `lpt1`–`lpt9`), or start with a device name and a dot, in any case; and case-fold/file-directory aliases. Reject symlink, gitlink, LFS pointer, special mode or unapproved file. Export `100644`/`100755` blobs as non-executable data. Use dirfd-relative exclusive no-follow creation below an empty guest root, never concatenate into host paths. Preflight the entire layout including generated files. Fail the whole recipe rather than silently dropping required files.
6. **Minimize transfer.** The approved mapping binds recipe, subject, path, language and fixture set. The host sends the whole selected UTF-8 file (the guest needs it to detect conditional compilation and competing declarations), plus only enumerated support files from that same side for a slice. Disclose that sibling text in these files travels to the offline guest. No repository search from a guest, no other side, prompts, PR discussion, environment or hidden workspace files. Require identical approved support bytes.
7. Product mode instead exports the exact approved product closure. Every changed source **and resource** in it must be reviewable, fully inspected by this verifier and entirely in scope. An inventory mismatch, extra file, changed manifest or unapproved dependency disqualifies the profile. Both modes require the guest parser to match the exact subject, range and path before compiling. For a product verify a unique exported type in the chosen module and qualify the call with that module name. Neither mode proves single-line causality.

## Runner contract

### What a language pack supplies

One internal service: `probe(frozenPlan, signal) → observation`. A plan contains validated data, not executable callbacks. The service owns admission, input streaming, deadlines, teardown and comparison. A backend owns guest lifetime and a single bounded channel. A **built-in guest adapter** owns file layout, toolchain invocation and conversion to a small result alphabet. Adding a language is an adapter, qualified image and conformance fixtures, not a new host interpreter, general `exec` or proof rule. Adapters are reviewed releases of the guest agent, not arbitrary executables declared in pack JSON.

Each pack manifest pins a unique ID/version, helper ABI, guest OS/build/architecture, boot artifacts, filesystem format and size, guest agent and adapter versions, actual compiler/runtime/SDK IDs, recipe IDs, fixture sets, support-file digests, dependency lock and artifact digests, fixed environment/argv profile IDs, required limits and expiry.

Verify every byte against the approved manifest at provisioning and once per pair under the lock; use read-only, operator-owned, non-replaceable files on ownership-enforcing local storage and hold opened file identities through teardown. Use SHA-256 over logical raw bytes, including zero extents; charge verification time to the pair deadline. Do not rehash the sealed image per side. Cap the **sum of logical lengths** of attached files at 8 GiB portable or 96 GiB Darwin (including sparse holes), separately from physical installation caps. A host helper that must reopen a pathname for VZ validates the entire protected path and same file identity around attachment; no user-selected URL or symlink resolution.

Do not distribute OS images or a toolchain in Volt. Operator builds packs from verified vendor inputs on a clean machine, records sources, checksums, licenses/notices and an SBOM, removes credentials, package-manager configuration and installation archives, powers off cleanly and seals the image. No VM memory snapshot or pre-run user code. A replacement is a new pack; never update in place or automatically retain previous generations. Disable a revoked/expired pack immediately. Require requalification after host OS, image, SDK, helper or adapter changes.

| Recipe | First eligible inputs | Invocation inside guest | Explicit boundary |
| --- | --- | --- | --- |
| `swift-decode` | Named `Decodable` declaration, exact approved support declarations, JSON fixtures | `swiftc` with pinned language mode, Foundation and host-owned driver | Portable Linux semantics only; no project manifest, macros/plugins supplied by the tree, bridging headers or Apple SDK |
| `python-predicate` | Self-contained named function over a signed 32-bit integer returning a strict boolean | Isolated CPython `-I -S -B`, driver loads the exact slice as data, no pip | No environment or site packages; no imports from the workspace |
| `c-predicate` | Standalone `int f(int32_t)` returning 0 or 1 | Pinned Clang, C17, fixed driver in a separate translation unit; reject other return values | No project includes, linker options or build system; undefined behavior is not a portable result |
| `swift-product-decode` | Exact approved SwiftPM library closure exporting the type | Pinned Darwin SwiftPM consumer and Swift Testing | Apple silicon Mac only, no app build, UI, signing, device or simulator |

Ship Swift first, then the Python and C recipes as independent tests of the abstraction. For the latter two supply `zero-valid` (0 → true, 1 → true, −1 → false) and `zero-invalid` (0 → false, 1 → true, −1 → false). Do not select a fixture just because it passes on base: first establish the intended contract from callers or tests. Rust, Go, JVM, Ruby and .NET use the same path only after their own pinned compiler, dependency-closure, resource and result tests. Until then they are static-only. This makes the **executor** language-agnostic, not every project runnable.

For standalone Swift, use a pinned SwiftSyntax parser **inside the guest** to locate exactly one complete top-level declaration for `subject` at each range. Include its whole body, no siblings, synthesize only the identical `import Foundation` and driver; reject missing/ambiguous declarations, conditionals affecting the selection, unsupported imports, attributes or dependencies. Do not slice by brace counting or repair compile errors with stubs. For the synthetic pack use Swift 5 language mode (tools 5.9), pinned native Linux Swift with Foundation, and a generated `main.swift`. The fixed `swiftc` profile passes `-swift-version 5 -j 2 -gnone`, a private module cache, the exact selected source units and the driver with a fixed output path. Prebuild SwiftSyntax into the agent at pack creation, never resolve it during review.

Apply the same exact-declaration rule with Python `ast` and Clang's AST in their respective guests. Parser/source complexity never reaches a native host parser. Extract exact bytes, do not pretty-print. Syntax checks narrow applicability, not the security boundary. Outside-file semantics, extension methods, overloads and conditional compilation can differ; when relevant, require product mode or skip.

### Swift fixture, end to end

Use a synthetic package for [#1341](https://github.com/volt-hq/Volt/issues/1341). `ProviderRecord` decodes one required string, `provider`. Its contract allows lowercase ASCII letters with optional single hyphens between nonempty groups. The base implements that rule; the head accidentally rejects all hyphens. For a support-file case, move character classification into a separate unchanged declaration. Pin its path, range, full Git object ID and byte hash in the pack and export it from each frozen revision. Do not substitute a stub.

The `provider-id` primary input is:

```json
{"provider":"example-ci"}
```

Use `JSONDecoder().decode(ProviderRecord.self, from: bytes)` with identical length-bounded data, never interpolated source. Expected primary: decoded. Positive control: `local` decoded. Negative control: `bad name` rejected. Each control substitutes just `provider`. The synthetic decoder throws `DecodingError.dataCorrupted` with empty coding path and the fixed diagnostic `invalid provider` on a rejected identifier. The driver maps success to `true`, just that rejection to `false`, and anything else to invalid. Match the structured error inside the guest, never localized output or forwarded descriptions. Expect `110` → `010` twice in primary/positive/negative order. Reversing sides fails the baseline; identical good sides are unchanged. Inspect the predicate independently: the outcome alone does not establish intent.

#### Product recipe

Use when the claim is about the exported library, not a portable slice. Do not let the verifier select the more expensive profile just to retry: the host advertises one recipe per `(path, subject, fixture)`; require a different fixture ID for an approved product claim. Stage only `Sources/ExampleKit` (including declared resources), the two control files `Package.swift` and `Package.resolved`, plus a reviewed dependency pack.

For [#1347](https://github.com/volt-hq/Volt/issues/1347), pin both control files by Git object ID and content digest in the approved pack. Require the same pins on **both** sides. Other pins require another pack.

- Use a **projected manifest** in a separate private package root: Swift tools 5.9, same package name, platforms, `ExampleKit` product and target declarations verbatim (including linked frameworks, resources and dependencies); omit all other products/targets and replace only the exact remote package declaration with `.package(path: "../SupportLib")`. Use a reviewed template bound to the full original manifest digest, not a general manifest rewriter. No changes to source bytes. Preserve both original control files as read-only inputs, not the projected package's lock file. This is a product consumer **not** a test of dependency resolution, the untouched manifest or a whole-project build. The projection is a proposed optimization; test parity against the original package before enabling.
- Pre-provision inside the sealed guest image the exact dependency sources, its genuine manifest, declared local target layouts and only the selected, verified XCFramework slice. Check revision, archive checksum, bundle metadata, per-file hashes and ABI at pack build; reject traversal, duplicates, links and decompression over budget during trusted provisioning. Require the genuine dependency manifest to support local artifact selection without network access. No `.git`, live user cache, remote binary URL resolution, signing secrets or rewritten source dependencies. Materialize the sealed dependency at `W/SupportLib` as supervisor-owned read-only data, charged to scratch; the matching projected root is `W/ExampleKit`. If SwiftPM still attempts resolution, fail closed. [Apple binary targets](https://developer.apple.com/documentation/Xcode/distributing-binary-frameworks-as-swift-packages) are not Linux artifacts.
- Create the consumer as a sibling, tools 5.9, macOS 15 minimum, local `.package(path: "../ExampleKit")`, a single test target importing the public `ExampleKit` product and `Testing`. Use one [serialized suite](https://developer.apple.com/documentation/Testing/Parallelization?changes=_4&language=objc), three explicitly named cases and a fresh results directory per run. Each case records one boolean in a fixed slot; **rejection is an observation, not a test failure**. The host alone compares to expectations. Require zero exit, exactly one result per case, no missing, duplicate, skipped, errored or unexpected cases. Parse bounded xUnit only inside the guest with DTD, external entities and external resource access disabled. Run isolation canaries separately in qualification.

**Fixed argument vectors, not shell commands.** `W` below denotes the pre-mounted Darwin scratch root `/Volumes/VoltWork`. Expand `W`, `COMMON` and `RUN` in the trusted adapter; `RUN` is `one` then `two`.

```text
COMMON = --package-path W/Consumer --scratch-path W/build
         --cache-path W/cache --config-path W/config --security-path W/security
         --build-system native --jobs 2 --disable-index-store --disable-dependency-cache
         --disable-prefetching --disable-netrc --disable-keychain --skip-update
         -debug-info-format none

swift build COMMON --build-tests
verify and hash the built test bundle, resources and drivers
swift test COMMON --skip-build --no-parallel --xunit-output W/results/RUN/report.xml
```

Run the last vector twice, serially. `--jobs` is build concurrency, not test ordering. Preserve the package path and build directory for SwiftPM; isolate home, temp and results per invocation, check output identities before and after each, fail on any unexpected rebuild. All dependencies are local paths; `--skip-update` is **not** an offline boundary. Never disable the SwiftPM sandbox. Pin and check options against [SwiftPM](https://docs.swift.org/main/documentation/packagemanagerdocs/swifttest/) and that toolchain’s `swift build --help-hidden` and `swift test --help-hidden`; `native` and debug-info options are toolchain-specific. Apple Foundation, Linux [Swift Foundation](https://www.swift.org/documentation/source-code/) and iOS runtime behavior are not interchangeable.

### Results and review integrity

Build once in each of **two** clean guests, run primary and both controls twice in separate driver/test invocations per side, with a fixed private package path and fresh temp/home for each invocation, stable locale/time zone, fixed paths, deterministic input order and no host timestamp or debug input. Re-hash read-only inputs and built driver around runs. Same-side repetitions share a build and OS, so test repeatability, not independent recompilation. Never resume a failed build. On invalid baseline or failed controls, stop without spending the other side's budget.

#### Helper transport

Two separate ABIs, each identified by its magic: `VRH1` between Volt and the helper (or a broker's client), and `VRP1` between the helper and the guest. Both use unsigned big-endian integers, no compression, padding, optional fields or text formats. Every message has exactly one valid encoding, and a receiver consumes exactly the bytes it declares. A change to either ABI changes its magic. Neither ABI is part of the phone protocol.

**Process and pipes.** The host enforces the per-review slot; the helper atomically takes the per-user lock and rate slot before expensive staging. Volt spawns the verified helper by absolute path with argv `[path, "pair"]`, an empty environment, working directory `/`, no shell, descriptors 0–2 on `/dev/null` and exactly three more: fd 3 request (Volt writes), fd 4 result (Volt reads), fd 5 liveness (Volt writes). Volt writes one byte `0x2E` to fd 5 every second. The helper watchdog aborts on EOF, any other byte or 3 s without one. A side request can be tens of MiB, so heartbeats never share the request pipe. A Linux or Windows broker carries the same `VRH1` messages over its authenticated local channel and treats loss of that channel as client loss.

**Volt to helper (fd 3).** A one-byte tag starts each message.

| Tag | Message | Body |
| --- | --- | --- |
| `0x01` | open | 16-bit length (≤1,024), then the open record |
| `0x02` | side | One complete `VRP1` request, including its 32-bit size |
| `0x03` | finish | None |

The open record, in order: ASCII `VRH1`; the OS principal as `0x00` and a 32-bit UID (1–4,294,967,294), or `0x01`, an 8-bit length and the Windows account SID (≤52 ASCII bytes, the policy's pattern); the 32-byte SHA-256 of the operator policy file; the 32-byte plan digest; the 16-byte base and head nonces (distinct); then project, pack, recipe and fixture set IDs, each an 8-bit length and 1–80 bytes of ASCII letters, digits, hyphens or underscores. Use unique IDs of that form in policy and manifests, including a project ID on each binding. The declared length must equal the bytes consumed. The helper resolves everything from its own pinned policy, never paths from Volt: the principal must be its own, the policy digest its pinned policy's, and the tuple permitted for that project and pack. The Mac helper rejects a SID.

This record is binary because stock Swift JSON parsers cannot reject duplicate keys and disagree on which one wins: `JSONDecoder` keeps the first, swift-corelibs `JSONSerialization` on Linux the last ([swift-opa#212](https://github.com/open-policy-agent/swift-opa/pull/212)). Binding the plan digest and nonces at open lets the helper reject a side request from another plan before reading its body.

**Helper to Volt (fd 4).** Every message has a fixed length.

| Tag | Message | Bytes | Body |
| --- | --- | ---: | --- |
| `0x11` | ready | 1 | None |
| `0x12` | refused | 2 | `1` unavailable, `2` busy, `3` budget |
| `0x21` | result | 62 | Lifecycle byte, then the 60-byte guest reply |
| `0x31` | finished | 2 | `0` released, `1` quarantined |

| Lifecycle | Meaning | Host observation |
| --- | --- | --- |
| `0` | Guest replied; VM stopped; job storage reclaimed | Decode the reply |
| `1` | Side deadline expired; stopped and reclaimed | `timeout` |
| `2` | Guest never accepted the connection, or a host resource floor was breached; stopped and reclaimed | `unavailable` |
| `3` | Guest reply missing, malformed or followed by data; stopped and reclaimed | `protocol` |
| `4` | Stop or reclaim not confirmed; quarantined | `cleanup` |

The reply bytes are all zero unless the lifecycle is `0`. The helper validates a reply against its request before relaying it; Volt validates it again. The helper never relays guest data streams.

**Sequence.**

```text
Volt: open                  helper: ready | refused, then EOF and exit
Volt: side (base)           helper: result
Volt: side (head)           helper: result      only after Volt accepted the baseline
Volt: finish                helper: finished, then EOF and exit 0
```

- One message is outstanding at a time. Volt sends nothing else on fd 3 while it waits.
- After `ready`, the tool always calls `finish()` once. On a live channel this sends `finish` after the head, a rejected baseline or any failed result (including a well-formed `result` reporting a guest protocol failure). On abort the channels are already closing: `finish()` joins cleanup without writing again. There is no implicit release. After `refused` expect EOF and normal exit 0 without a `finish` or retry.
- Each side request must repeat the open record's plan digest, recipe and fixture set IDs, and its own side's nonce. After a quarantined `result` the helper accepts only `finish` and answers `finished` with `1`.
- Volt reports a release only after `finished` with `0`, EOF on fd 4 and exit status 0. Anything else is a cleanup failure.
- Either party treats an unknown tag, a message out of sequence, a length violation, a mismatched identity, EOF before the expected message or a byte after the last expected one as a protocol violation and aborts.

**Abort and deadlines.** Volt aborts on cancellation, revocation, a protocol violation or its own deadline. It closes fd 3 and fd 5, reads at most 64 bytes from fd 4 until EOF, ignoring all but a final `finished`, waits for exit for the cleanup reserve (10 s portable, 20 s Darwin), then sends `SIGKILL`. The helper treats liveness EOF as an abort: it stops, reclaims or quarantines, writes `finished` if it can and exits. A release after an abort needs the same evidence as any other. Volt's backstop deadlines are the profile's side and pair limits plus 2 s: a side from the first byte of its request, the pair from spawn. Its own timeout reports `timeout`; cancellation and revocation report cancellation. Measure them on a monotonic clock that counts system sleep. Node's libuv clock does on macOS ([`mach_continuous_time`](https://github.com/electron/electron/commit/cbe66f27e725070c7c0c590a2e485978a554be19)); verify that per qualified Node build. Linux `CLOCK_MONOTONIC` does not count suspend. Killing the helper bounds Volt's wait; it does not prove the VM stopped. The journal decides recovery.

The host uses the recipe scope, not the host OS, to select backstops: 52 s per side and 122 s per pair for portable, 122 s and 302 s for Darwin. Check elapsed time before continuing even when queued I/O runs before an expired timer. After abort, drain and observe exit concurrently within **one** cleanup reserve. Continue the same decoder: 64 bytes accommodates one outstanding 62-byte result plus `finished`. Never scan for a `31 00` suffix, restart decoding mid-frame, or accept a late observation. EOF and exit may arrive in either order; lost framing, trailing data, quarantine or forced termination cannot establish release.

Cancellation or revocation suppresses the outcome even if cleanup fails. Otherwise an unconfirmed release overrides the original failure with `cleanup`; retain only the bounded initiating cause internally. With confirmed release, a host deadline is `timeout` internally (`budget` in the advisory comparison), and protocol faults are `protocol`. Neither the transport's diagnostics nor partial comparison values reach the verifier.

**Helper to guest.** One successful host-initiated connection per side. Wait for guest readiness on port 4050 with one outstanding connect at a time, retry failed connects with 250 ms backoff before sending anything, stop at 20 s portable / 60 s Darwin from boot request or the side deadline, whichever comes first. A stalled connect expires with the same timer. Never reconnect after data or accept a late connection. Validate the whole side request against the open record (identity, bounds, layout and digests) before booting a guest for it.

| `VRP1` request field | Encoding |
| --- | --- |
| Size | 32-bit count of the bytes that follow, ≤36 MiB (37,748,736) |
| Identity | ASCII `VRP1`, 16-byte nonce, 32-byte plan digest, side (`0` base, `1` head): 53 bytes |
| Recipe ID, fixture set ID | 8-bit length, 1–80 ASCII letters, digits, hyphens or underscores |
| Subject | 8-bit length, 1–80 ASCII bytes matching `[A-Za-z_][A-Za-z0-9_]*` |
| Range | 32-bit start and end line of this side, 1 ≤ start ≤ end |
| Files | 16-bit count (1–1,024), then per file: 16-bit path length (1–1,024), path, 32-bit content length (≤8 MiB), 32-byte SHA-256, exact bytes |

The first file is the subject; the rest follow in strictly ascending bytewise path order. Paths follow the export layout rules ([step 5](#scope-bytes-and-planning)): approved ASCII components, no duplicate, case-fold or file/directory aliases. A decoder applies them as listed under `field` and `order` below. Content totals ≤32 MiB and the request ends exactly after the last file. Check count, aggregate size, layout, overflow, digests and remaining frame bounds before use. File roles are not on the wire: the guest looks up support ranges, controls and tool profiles by the approved ID pair in the same sealed catalog. Never send the other side's source.

One fixed 60-byte reply: the 53-byte identity of the request, one status byte (`0` success, `1` unsupported, `2` build, `3` runtime, `4` limit) and six bytes (two rows of primary, positive, negative, each `0` or `1`; all zero unless success). No inbound lengths, paths, files, logs or instructions. Reject all other encodings, missing or trailing data, wrong nonce, side, stage or plan and deadline races. Nonces prevent mix-ups, not fabrication.

**End of exchange.** The guest reads exactly the declared request size and never waits for EOF. It writes the reply and closes the connection. The helper reads exactly 60 bytes. EOF, a reset or VM stop after the 60th byte ends the exchange; any further byte before teardown is a protocol violation. Neither side half-closes. Firecracker's vsock muxer treats a host `shutdown(SHUT_WR)` as a full close and drops later guest data ([example](https://github.com/addiscorp/securecore/pull/91)). Hyper-V sockets have surfaced a peer's FIN as `-EIO` on some kernels ([patch](https://ratatoskr.run/linux-hyperv/2026/04/3521774/t)). The pipes between Volt and the helper do deliver EOF reliably, so `VRH1` requires it.

**Decoding order.** Every decoder (Volt, the helper, a broker, the guest) assigns the same class to the same bytes. Read fields in the order of the tables above. An fd 3 tag is the first field: an unknown tag is `field`; check a known one against the stream's open record (`sequence`) before reading any body byte. Before reading a field, check that it fits in what remains of its declared frame (the open record's length, a `VRP1` size); if it does not, the error is `length`. Check each field as soon as it is complete; the first failure wins. Check a length or count when it is read against its own cap, the running 32 MiB content total and the bytes remaining for that item alone: a content length needs room for its 32-byte digest plus the content. Never look ahead to later fields. Declared bytes left after the last field or file are `length`. Input that ends before any failure is `truncated`. A whole-input decode accepts exactly one message and reports any further byte as `trailing` without interpreting it. Check the 53-byte identity in this order: magic (`magic`), side byte (`field`), then plan digest and nonce against the context (`identity`). Compare recipe and fixture set IDs with the open record as each completes (`identity`). A file path is one field: check all of it against the export layout rules (`field`) before comparing it with earlier paths (`order`), so a path that is malformed and also out of order or an alias is `field`.

**Error classes.**

- `field`: an invalid value or a forbidden combination inside one message: unknown tag, principal kind, UID 0 or 4,294,967,295, SID syntax or a subauthority above 4,294,967,295, ID or subject characters, a path outside the export layout rules (more than 24 components; a component that is empty, above 128 bytes, outside `[A-Za-z0-9+_. -]`, starts with `-`, ends with `.` or a space, is `.git`, `.build`, `.swiftpm`, `.volt` or `.volt-probe`, or is a device name (`con`, `prn`, `aux`, `nul`, `com1`–`com9`, `lpt1`–`lpt9`) or starts with one and a dot; names match in any case), start line 0 or end before start, any out-of-range enum or row byte, equal open nonces, nonzero rows on a non-success reply, nonzero bytes in a result whose lifecycle is not `0`, a liveness byte other than `0x2E`.
- `order`: a relation between paths: not strictly ascending after the subject, a duplicate (including of the subject), a case-fold alias or a file/directory alias.
- `length`: a declared length, count or size outside its bound (open record above 1,024, SID 0 or above 52, ID or subject 0 or above 80, request above 36 MiB, count 0 or above 1,024, path 0 or above 1,024, file above 8 MiB, content total above 32 MiB), longer than the bytes remaining, or leaving declared bytes unused. Path depth and component length are layout rules (`field`), not lengths.
- `magic`: `VRH1` or `VRP1` mismatch.
- `digest`: a file's SHA-256 does not match its content.
- `identity`: a well-formed frame that disagrees with its context.
- `truncated` and `trailing`: as above.
- `sequence`: a message not allowed at this point of a transcript. On fd 3 the tag decides it: a side or `finish` before the open record, or a second open record, is `sequence` whatever follows the tag, including end of input. The codec checks only these; the runner and helper enforce the rest of the transcript, such as a second `ready` or a side after a quarantined `result`, on decoded messages.

Contexts: a decoder checks a side request on fd 3 against the open record earlier on the same stream, and a `result` on fd 4 against the open record (plan digest, and the nonce of the reply's own side). Volt then checks a replied `result` against the side it requested; a reply for the other side is `identity`. The helper checks a guest reply against the exact request it sent. The guest decodes a request without context; the catalog lookup follows.

No valid message reaches the 36 MiB request or 1,024-byte open record caps: the largest valid request body is 34,642,226 bytes (1,024 files with 1,024-byte paths and 32 MiB content) and the largest open record 478 bytes. The caps bound reads before a body arrives; vectors test them with headers alone.

**Shared vectors.** `packages/coding-agent/test/fixtures/review-probe/` holds the ABI vectors as JSON, one file per channel: `vrh1-request.json` (fd 3), `vrh1-result.json` (fd 4), `vrh1-liveness.json` (fd 5), `vrp1-request.json` and `vrp1-reply.json`. Each vector has a `name`, lowercase `hex` and either `decoded` fields or one `error` class from the closed set above. An fd 3 vector may carry its own `prefix`: an encoded open message decoded earlier on the same stream, so the reader holds it as the open record when it decodes `hex` as one message. An fd 4 or guest reply file sets one top-level `context` for all its vectors (the open record or the request identity). Decoded fields use names, not wire numbers: side `base`/`head`; guest status `success`, `unsupported`, `build`, `runtime`, `limit`; lifecycle `replied`, `timeout`, `unavailable`, `protocol`, `cleanup`; refusal `unavailable`, `busy`, `budget`; finished `released`, `quarantined`. Digests, nonces and file contents are lowercase hex, rows booleans. Every invalid vector differs from a valid one by a single fault, except vectors that pin which check decides: `sequence` vectors that pair an out-of-sequence tag with a missing or malformed body, and `VRP1` path vectors whose path breaks a layout rule and also an order or alias relation; every `truncated` vector except a header-only cap vector is a prefix of a valid one. A decoder reaches the same outcome however its input is split.

`vrh1-transcript.json` tests ordering across both directions. Its `frames` map assigns each name a numeric `fd` (3 request, 4 reply) and lowercase `hex` for one frame. Each vector has a `name`, ordered frame names in `steps` and either `terminal` (`released`, `quarantined`, `refused`) or an `error` at the last step. Use a fresh decoder per direction per vector and the UID open record for reply identity. The expected baseline is `110` twice. Decode before applying transcript order: a wrong-side reply is `identity`, an unknown tag is `field`, and a valid but disallowed message is `sequence`. Replay whole, fragmented and with adjacent same-direction frames coalesced. `terminal` describes the message only; runner tests supply EOF and exit independently.

The 8 MiB file, 32 MiB total and 1,024-file boundaries are `generators` in `vrp1-request.json`, not stored bytes: a `header` with the request's identity, IDs, subject and range, plus file groups `[{count, size}]`. File *i*, counted from 0 across groups, has the path `f`, *i* as four zero-padded decimal digits and `.swift`, and `size` bytes of `0x61`; file 0 is the subject. A generator records the SHA-256 of the whole encoded request including its size field, and either `{files, contentBytes}` or an `error`. Volt's codec and fake peer, the native helper, the brokers and the guest supervisor must all pass the same vectors.

#### Host comparison, in order

| First applicable condition | Result |
| --- | --- |
| Any input, frame, execution, budget, cleanup or authority failure | `inconclusive` or cancellation; no values |
| The two rows on a side disagree | `unstable` |
| Either control differs from its precommitted expectation | `control_failed` |
| Base primary differs from expectation | `baseline_failed`; **do not boot head** |
| Head primary equals the expected base | `unchanged` |
| Both valid, stable, only the primary changes | `difference` |

Apply gates after each side; proceed to head only for a valid baseline. A failed harness, signal, OOM or exception outside the declared classifier never maps to `false`. The guest can still fabricate an entire vector or recognize fixtures. This is why isolation does not confer proof authority.

The only tool response is a small host-created record, e.g. `{"kind":"difference","scope":"linux-slice","primary":[true,false],"controls":"stable","repeats":2,"advisory":true}` prefixed as untrusted evidence. No proof ID. Omit values for inconclusive comparisons; use bounded reason classes `unavailable`, `unsupported`, `busy`, `budget`, `build`, `runtime`, `protocol`, `cleanup` or the comparison enum. No streaming guest output into tools, prompts, trace logs, checkpoints, session entries, confirmation dialogs or errors. Bound and discard diagnostics **inside** the guest. Enums are low bandwidth, not a guarantee against covert channels; never give secrets to either side.

**Verifier guidance, not extra host enforcement.** Compare changed code and caller contract independently before deciding a supplied candidate. `unchanged` does not disprove it. For a credible omitted P0–P2 issue instruct the verifier to submit `assessment=incomplete`, a challenge and short in-scope changed-line locations. Follow-up discovery can propose it; verification must decide any supplied candidate. Ask the verifier to resolve or restate the concern. The existing schema requires challenge text when incomplete, not locations; bad locations are withheld from presentation, not proof that the concern was resolved. The host cannot verify reasoning from prose. Lack of runtime evidence alone is a limitation, not automatically incomplete. A native ID in `reproduced` must fail the unchanged JS proof path.

#### Visibility and retention

- [Agent events](../../agent/src/agent-loop.ts) can carry streamed model arguments **before** validation. Treat them like private review input, not sanitized selectors. Mark every native-capable verification pass `localOnly` from creation, in addition to existing protected PR passes. The local host and chosen review model already see the private conversation. Do not promise to censor arbitrary model text or stop a model including it in other tool calls. No raw guest text crosses the channel.
- Only tool names may appear in work progress. Skip `summarizeToolArgs` and suppress raw probe call deltas, arguments, error details and partial outputs in public event projections; do not rely on redacting after execution. Never forward an internal helper error; create a fixed host reason. [Private diagnostics](../src/core/review-private-diagnostics.ts) retain transcripts by default. For a pass exposed to this tool retain only phase, status and usage there, not the transcript, reports, repair messages or failure payloads. Other passes retain ordinary policy. This is not a claim that existing review records, model usage or the initial snapshot cost no disk.
- Preserve context-blind PR presentation, sanitized remote failures and existing publishing rules. No persisted proof, raw result or new schema. Add at most one host-generated line to `coverage.residualRisk` after `buildParsedReview`, e.g. `Isolated Swift consumer: repeated difference; advisory, not an app test.` or `Native probe unavailable; no runtime conclusion.` Use only generic counts for protected reviews. A discarded round contributes no successful probe summary. Do not turn a model-supplied method string into a host claim.

## Isolation and operating envelope

### Supported backends

| Host | Decision | What it can establish |
| --- | --- | --- |
| Apple silicon, macOS 15+ with qualified host build and VZ support | First release: signed helper, Virtualization.framework (VZ), disposable arm64 **Linux** VM, read-only pack | Portable native declarations. No Xcode installation required on the host for replay. |
| Same Mac with separately provisioned Darwin pack and quota | Second release: disposable **macOS** VM using the same helper; enable only after Darwin gates below | SwiftPM library consumer for that macOS SDK and architecture, not iOS. |
| Linux x86-64/arm64 | P2: [KVM + Firecracker](https://github.com/volt-hq/Volt/issues/1351), separately qualified per architecture. | Portable Linux declarations only. No cross-architecture emulation. |
| Windows 11 Pro/Enterprise x64 with Hyper-V | P2: [Hyper-V](https://github.com/volt-hq/Volt/issues/1352) on a separately qualified host build and pack. | Portable Linux declarations only. Not evidence about Windows APIs, paths or .NET runtime behavior on Windows. |
| Windows Home, other unqualified Windows configurations, Intel Mac, nested/unsupported systems, missing packs | Static review and existing JS replay only. | No claim about native execution. No auto-delegation to a server. |

This is a release order, not runtime fallback between different semantics. A missing backend costs no download. A [WASI runtime](https://wasi.dev/security) may be useful for precompiled portable modules but does not safely compile an arbitrary hostile project or provide Apple's SDK. Ordinary [Docker](https://docs.docker.com/engine/security/) involves a daemon, filesystem and image-cache policy outside the review; `--network none` and a disposable checkout alone do not meet this contract. [Windows Sandbox](https://learn.microsoft.com/en-us/windows/security/threat-protection/windows-sandbox/windows-sandbox-configure-using-wsb-file) enables networking and clipboard by default. Do not use defaults, WSL, user containers, `sandbox-exec`, a Node worker, a process group or a tool timeout as the native boundary.

### Trust boundary and lifecycle

Trust the installed host, trusted extensions in its process, Git/snapshot machinery, the signed helper, hypervisor, operator and verified pristine images. Assume either revision, test input, compiler input, dependency, build script, guest process **and eventually guest kernel** can be hostile.

This is not protection against a compromised host/admin, co-resident code with the host's own privileges, a hypervisor vulnerability, hardware side channels, or the existing review model's access to snapshot tools. Update host and guest security patches before requalification. Do not promise forensic erasure: the goal is no retained job artifacts reachable through Volt, not removal of swap, OS logs or storage snapshots.

- On Mac one native helper process owns the pair. On broker-backed hosts the broker retains lifecycle ownership even after client exit. Spawn the per-run client directly with an allowlisted empty-of-secrets environment, no inherited descriptors except bounded request, result and liveness pipes, fixed working directory, no shell, no root, no debugger/core dump ([Helper transport](#helper-transport)). Pin helper protocol and refuse version skew. Use an independent elapsed deadline in the host and `ContinuousClock` in the helper, including suspension time; check on wake before any continuation. A helper watchdog independent of VM callbacks starts shutdown on pipe EOF, missed heartbeat (3 s), parent death, cancellation or deadline. Host never relies on a prompt, guest timer or a signal to the compiler to stop the job.
- Mac: sign only the optional helper with Apple's [virtualization entitlement](https://developer.apple.com/documentation/virtualization/adding-the-virtualization-entitlement-to-your-project). Require `VZVirtualMachine.isSupported`, `validate()` and requested memory/CPU limits. Respect the restore image’s `minimumSupportedCPUCount` and `minimumSupportedMemorySize`; refuse rather than undersize or silently raise caps. Boot [Linux](https://developer.apple.com/documentation/virtualization/running-linux-in-a-virtual-machine) via `VZLinuxBootLoader` with pinned kernel/initramfs, [read-only raw block](https://developer.apple.com/documentation/virtualization/vzdiskimagestoragedeviceattachment/isreadonly) for tools/root. Boot [macOS](https://developer.apple.com/documentation/virtualization/running-macos-in-a-virtual-machine-on-apple-silicon) via `VZMacOSBootLoader`, using only disposable copies of mutable state.
- No saved RAM. Use only the required platform devices, entropy, storage, one [virtio socket](https://developer.apple.com/documentation/virtualization/vzvirtiosocketdevice) and, for Darwin if required, a minimal display without a host view. No NIC, host listener, host filesystem share, device passthrough, clipboard, shared graphics surface with user input, Rosetta sharing, host agent forwarding or nested virtualization. Connect from helper to one fixed guest port; no general proxy. Reject a backend that requires more access.
- Boot into an offline guest supervisor. Verify expected ABI/toolchain and read-only inputs; staging runs under a separate identity from unprivileged compiler/test processes. Close transport and privileged handles in every child. Inputs, generated driver and tools are not writable by the build user. Use a distinct test user with read/execute access to verified build outputs where the adapter permits; otherwise same guest UID with a new process and private temp directory. No untrusted host config, credentials, signing identity, login session, secrets, shared cache, project hooks or host mounts. Set `HOME`, temp, SwiftPM, Clang/Swift module and XDG paths under the guest scratch root, fixed `PATH`, `TZ=UTC` and pinned locale. No SSH agent, keychain, proxy or injected loader variables. Guest loopback is guest-local; the guarantee is no network path out, not that every socket call fails.
- Portable guest: Linux kernel ≥6.4, sealed filesystem, no swap or other writable block device. `/work` is one [tmpfs](https://man7.org/linux/man-pages/man5/tmpfs.5.html) with `size=512M,nr_inodes=32768,noswap,nosuid,nodev`; redirect writable user areas there, no world-writable side mounts. Run descendants in a guest [cgroup v2](https://docs.kernel.org/admin-guide/cgroup-v2.html) with `pids.max=128`, `memory.max=3 GiB` converted to bytes, swap zero; drop all capabilities, disable privilege gains, restrict device access, prohibit mounting and new network namespaces. Kill the job cgroup on failure. These are defense in depth; guest compromise still cannot add a host disk or CPUs.

**Linux host only, separate operational model.** An administrator supplies a patched [Firecracker environment](https://github.com/firecracker-microvm/firecracker/blob/main/docs/prod-host-setup.md). A fixed privileged broker authenticates the local UID, performs jailer setup, creates private namespaces and a per-job host cgroup (two CPUs, 5 GiB hard memory including VMM, zero swap, 256 tasks). Verify membership, seccomp, unique dropped VMM identity and read-only storage before starting the guest. No TAP/MMDS, root Volt process or caller-supplied Firecracker API/config.

Keep Firecracker’s [vsock Unix listener](https://github.com/firecracker-microvm/firecracker/blob/main/docs/vsock.md) private in the job namespace. Only the broker connects; perform the bounded `CONNECT 4050` handshake before the common frames and never half-close the Unix socket. No service for guest-originated connections. Kill the host cgroup, wait for `populated 0`, close sockets, unmount private bind mounts and remove the verified jail before releasing the lease. Quarantine on ambiguity. Do not ship Linux as a command override in the Mac helper.

### Windows host design

**Hyper-V remains unqualified.** The [Windows host experiments](#windows-host-experiments) exercised NTFS and a trusted .NET fixture, not a guest. Share the Linux guest supervisor, recipe semantics, bounded frames and conformance fixtures with the other hosts. Build a separate signed boot artifact per architecture and hypervisor. A Linux guest on a Windows computer is not a Windows test environment.

#### Hyper-V adapter

1. **Check without changing the machine.** Initially qualify only Windows 11 Pro/Enterprise x64 with [Hyper-V prerequisites](https://learn.microsoft.com/en-us/windows-server/virtualization/hyper-v/get-started/Install-Hyper-V), the role already enabled and the management service available. Check the actual host build, pack, service, storage and policy, not just the edition or presence of a hypervisor. Unavailable or indeterminate means no native tool. Never enable features, change firmware, restart a service, install a pack or elevate during review.
2. **Separate privileges.** A signed Windows service owns the lease and calls the [Hyper-V management provider](https://learn.microsoft.com/en-us/windows/win32/hyperv_v2/msvm-virtualsystemmanagementservice). A short-lived unprivileged client connects over a local-only, ACL-restricted named pipe. Verify server identity and client token, enforce the approved SID, project, origin and pack, and reject arbitrary management operations, paths and command strings. Keep binaries and policy administrator-controlled. Do not put Volt or its user in Hyper-V Administrators. Require separate approval and security review for the broker before distribution.
3. **Start from immutable media.** Create a new [Generation 2 VM](https://learn.microsoft.com/en-us/windows-server/virtualization/hyper-v/plan/Should-I-create-a-generation-1-or-2-virtual-machine-in-Hyper-V) per side with the qualified Linux UEFI CA Secure Boot chain, verified bootable ISO on a virtual DVD and read-only root. No writable VHDX, NIC, shares, enhanced session, clipboard, guest file copy or nonessential integration services. Use two virtual CPUs, 4 GiB fixed memory and the common 512 MiB guest tmpfs. No dynamic memory, autostart, checkpoints or saved state. Validate effective settings before start.
4. **Use the existing frames.** Only the broker initiates an [AF_HYPERV connection](https://learn.microsoft.com/en-us/windows-server/virtualization/hyper-v/make-integration-service) to the leased VM GUID and Linux `AF_VSOCK` port 4050 (service GUID `00000fd2-facb-11e6-bd58-64006a7986d3`). Require guest Hyper-V socket support. Reserve the service ID at provisioning, not during a review. No wildcard listener, port forwarding or TCP fallback. Qualify isolation from other host services independently of the missing NIC. Keep the same nonce, readiness and deadline rules. Loss of the client triggers broker-owned teardown, not a successful release.

#### Windows storage and recovery

[Storage slice](https://github.com/volt-hq/Volt/issues/1353). The guest tmpfs does **not** bound host-side runtime state. Keep the sealed portable pack (≤8 GiB) separate from an existing dedicated, fixed-capacity local NTFS job volume (6–8 GiB **total**, at least 6 GiB available before boot). These are proposed caps, not a promise about Hyper-V overhead. No sparse or thin-provisioned backing for the hard cap. Never partition, format, mount or expand storage during a review.

- Pin volume GUID, directory and file IDs. Reject junctions, reparse points, aliases and unexpected ACLs. Check [available and total free bytes](https://learn.microsoft.com/windows/win32/api/fileapi/nf-fileapi-getdiskfreespaceexw) for the actual writers. Keep at least 15 GiB available on the system volume for portable admission. Set VM configuration, [paging and checkpoint locations](https://learn.microsoft.com/en-us/powershell/module/hyper-v/set-vm) under the private job root. Reject a profile whose VM runtime or paging files escape this volume. Measure system-volume deltas as well; host paging and OS logs are not contained by the guest budget.
- Hold a service-owned exclusive lock on a stable file, one active pair per SID. Persist checksummed, flushed intent **before** VM creation; bind the resulting GUID, job root and media identities before boot. On Windows use handle-based file checks and durable journal replacement instead of POSIX dirfds and Darwin flush calls. An interrupted create with uncertain ownership requires quarantine. Never identify a VM by display name alone.
- On completion, timeout or cancellation, turn off the exact VM, wait for `Off`, release attachments and [remove its registration](https://learn.microsoft.com/en-us/powershell/module/hyper-v/remove-vm). Removal alone does not delete virtual hard disks. Verify no registered VM, unexpected disk or owned job file remains and two one-second samples settle within 16 MiB of the fixed clean usage baseline. Count that wait inside the portable deadline. Do not rebase on leaks. Reconcile the journal against Hyper-V on service restart, including after reboot. A dead client or broker is **not** proof of VM death. Quarantine unmatched identities or storage, deny another boot and surface a bounded local reason.

#### Windows qualification and exclusions

[Windows qualification](https://github.com/volt-hq/Volt/issues/1354) depends on both providers and the first portable Swift release. On an approved test host, run the shared 20-cold-pair matrix, including sign-in identity mismatches, untrusted frames, resource exhaustion, sleep/wake, broker restart, low disk and missing volumes. Record edition/build, CPU architecture, toolchain and pack versions, p50/p95, stop time, system and dedicated volume peaks and post-cleanup deltas. Require the portable gates below. Paired use remains disabled until the [remote review checks](https://github.com/volt-hq/Volt/issues/1344) also pass here.

- **P3 — [Windows-native .NET](https://github.com/volt-hq/Volt/issues/1355):** evaluate one licensed, operator-provided Windows guest with a pinned offline SDK and a Windows-specific fixture. Measure the base image, bounded disposable differencing disks, parity and teardown separately. No redistribution, developer NuGet cache or inherited portable qualification. Keep disabled pending explicit approval of the measured envelope.
- **P3 — [Windows Home](https://github.com/volt-hq/Volt/issues/1356):** the full Hyper-V role is unavailable. [WSL 2 on Home](https://learn.microsoft.com/en-us/windows/wsl/faq) uses a subset of Hyper-V; availability alone establishes neither independent isolation nor teardown. Research supported alternatives independently. Require the same controls and evidence or record a no-go. Never borrow the user's WSL distribution.

### Limits and allocation

These are starting **policy ceilings**, not measurements. Enabling a pack requires demonstrating it fits with cold boot and cleanup, not just a warm compiler. No model-controlled knobs. Charge all helpers for the same OS user across daemons, repositories and agent directories to one fixed, installer-created local lock and tiny state file; one active pair, no queue. Existing review-work concurrency stays unchanged. A busy host returns `busy` rather than blocking review. Keep JS's existing four attempts per pass separate.

| Limit | Portable | Darwin product |
| --- | ---: | ---: |
| Native tool calls | 2/pass including repair; max 1 admitted pair per entire review | same, shared |
| vCPUs / guest RAM | 2 / 4 GiB | 2 / 6 GiB |
| Whole pair elapsed / per side including boot | 120 s / 50 s | 300 s / 120 s |
| Driver wall per invocation after build | 5 s | 10 s |
| Job filesystem, including source, caches and temp | 512 MiB tmpfs | fixed-size 512 MiB scratch disk; separate whole-VM quota below |
| Guest diagnostic stream / report | 1 MiB aggregate per side / 64 KiB per report | same |
| Persistent host pack, maximum provisioned baseline | 8 GiB total portable | 60 GiB including guest OS and Xcode |

Take the pair slot atomically before expensive staging or boot. No automatic retry after admission, including a repair pass, concurrent tool calls or follow-up round. Limit all starts to four admitted pairs per rolling hour per UID using the same locked state (reject clock rollback or corrupt state); this bounds repeated remote spend. The pair clock starts at admission, includes validation, transfer and teardown, and reserves the final 10 s portable / 20 s Darwin for stop and reclamation. A hung cleanup marks the backend dirty rather than extending verification indefinitely.

**Enforcement:** the helper bounds pair/side clocks, connection readiness, frame count/bytes, attached storage and configured VM resources. The guest alone sees compilation vs invocation time, internal logs and reports. Driver, report, diagnostic and guest task limits are defense in depth, not host-attested measurements. Bound child file descriptors (256), core size (0), and output while reading, not after capture. On Darwin use guest resource limits for the unprivileged build account where supported; treat its guest task count as best effort. Hard host boundaries are fixed VM CPU/RAM, no writable host access except bounded disk attachments, bounded transport, quota and VM destruction. VM RAM is **not** an upper bound on all hypervisor overhead or host swap.

### Disk policy for a Mac that fills up

1. **Default cost: zero native pack bytes and zero retained build cache.** The optional installer is the only pack writer. Prefer an external local volume, explicitly chosen and pinned by UUID, for every large byte; Darwin requires a dedicated, encrypted external APFS volume with ownership enabled and an OS-enforced quota. Portable packs can use internal disk only by explicit selection. Provision offline from local inputs; include temporary copies and any existing image in installation preflight. Never stage large files under the system temp directory. Do not create, resize or mount a volume, change backup settings, or delete third-party files from a review.
2. **Linux guest on Mac:** boot the immutable toolchain in place. No writable VM image, user build cache or host source tree. The only persistent runtime state is a fixed, non-growing control directory (≤1 MiB of records excluding filesystem metadata), not session data. An optional pack is a real up-front cost, not part of the 512 MiB. This is the recommended first installation, not Xcode-in-a-VM by default.
3. **Darwin guest:** operator installs [macOS](https://developer.apple.com/documentation/virtualization/installing-macos-on-a-virtual-machine) and Xcode locally on eligible Apple hardware under the applicable [OS](https://www.apple.com/legal/sla/) and [Xcode/SDK](https://www.apple.com/legal/sla/docs/xcode.pdf) terms. Never distribute Apple bits or assume hosted use is licensed. Require operator acknowledgement and release legal review; absent either, disable. Use **one** powered-off VM identity restored serially: matching hardware model and machine ID, fresh private clones of its clean raw boot disk, auxiliary storage and preformatted 512 MiB scratch disk per side.

   Validate disk identity in the guest before use: pin the scratch filesystem UUID from provisioning, wait for it at `/Volumes/VoltWork`, require a separate writable device of exactly the configured raw size and at least 448 MiB usable at start, and reject aliases or a mount on the boot device. Do not create a writable `/work` on the sealed macOS root. No other volumes auto-mounted. Never run two copies of that identity or attach originals writable. Reject if VZ cannot restore this configuration without external services. No OS updates, installation or first-run setup during review.
4. **Whole writable envelope:** the external APFS volume holds both the sealed base and private job directory, with no other writers, snapshots or backup enrollment for the job area. Require a volume [quota, not a reserve](https://support.apple.com/guide/disk-utility/add-delete-or-erase-apfs-volumes-dskua9e6a110/mac). At qualification record clean `CapacityInUse = B` and `CapacityQuota = Q`; require `B ≤ 60 GiB`, `Q ≤ 68 GiB`, `4 GiB ≤ Q − B ≤ 8 GiB`. This is **not** a 512 MiB total Mac VM. System logs, temp outside `/Volumes/VoltWork`, metadata, clone divergence and guest swap can use the whole remaining quota. Keep the sealed baseline immutable and present. Before each side, under the lock require no outstanding side, verified base, same volume and quota, and current `4 GiB ≤ Q − CapacityInUse ≤ 8 GiB`; otherwise disable, never fall back to a larger disk. Additionally require the clean-baseline test below. The hard bound is the entire volume `Q`, not a prediction derived from `du`.
5. **Free space:** read non-purgeable available space (`statfs` available blocks × block size, checked integer arithmetic) on the system and install volumes, and actual APFS *container* headroom. On this host `/usr/sbin/diskutil apfs list -plist` exposed `APFSContainerUUID`, `CapacityFree`, `APFSVolumeUUID`, `CapacityInUse` and `CapacityQuota`; qualify the exact schema per supported build. Use the smallest applicable figure, never count siblings twice. For a capped volume check its own free space against its required writable allowance, not the host floor.

   Require backing container free ≥10 GiB + remaining possible job allocation there; on the system disk also reserve guest RAM + 1 GiB for pressure. Sum when colocated. Check memory pressure before admission and poll at 1 s, including free space; cancel on pressure, loss, read failure or floor breach. The floor is an admission and abort policy, **not** a reservation against other writers. Missing identity/quota, unplug, unexpected mount, ENOSPC, EDQUOT or unexpected retained growth → no observation. Never switch to internal disk.
6. **Cloning is only an optimization.** Use Darwin `fclonefileat` on verified ordinary files and a private directory FD, exclusive fresh names, `CLONE_NOOWNERCOPY | CLONE_NOFOLLOW_ANY | CLONE_RESOLVE_BENEATH` and a no-follow source FD. Require a new regular user-owned, single-link file in the pinned private directory with no unexpected ACLs/xattrs; set only the clone to `0600` by descriptor before attaching. Check new inode, size, clone identity when supported, permissions and immutable source. No `cp`, mutable hard link, clone of a directory, `.build`, DerivedData or Node fallback. No whole-image copy if unsupported. Clones are same-volume; source blobs go over the bounded channel instead.

   [Darwin clonefile](https://keith.github.io/xcode-man-pages/clonefile.2.html) explicitly permits later overwrites to fail for lack of space. Use [getattrlist](https://keith.github.io/xcode-man-pages/getattrlist.2.html) for diagnostics only. Per-file private size excludes shared extents; summing it undercounts. `st_blocks` can count them twice. Neither enforces a budget.

### Cancellation, cleanup and crash recovery

`idle → admitted → staging → base → reclaim → check baseline → head → reclaim → compare → released`. From every state, failure goes to `stopping → reclaim → released | quarantined`. A cancellation is cancellation of review work, not a negative result. Normally await teardown or quarantine before snapshot disposal. On forced detachment abort export immediately; the helper already owns bounded bytes, never a live snapshot, and its durable lease outlives review work. The lifecycle owner (Mac helper or installed broker) alone controls the journal and VM job area. The POSIX and VZ details below apply to the Mac implementation; the [Windows equivalent](#windows-storage-and-recovery) must satisfy the same admission, abort and reclamation invariants.

#### Durable ownership

Use a pre-created fixed per-UID control area outside project and agent roots. Hold an exclusive kernel lock on a **separate, never-replaced inode** in an installer-controlled parent until teardown. No PID or TTL ownership. The local journal is authoritative for admission. It records the boot-session UUID, sequence/checksum, pinned volume and directory IDs, pack ID, random 128-bit job ID, side, phase, reserved flat names and file IDs. No source, raw results or journal-supplied deletion paths. Keep one outstanding job.

- Write an exclusive temporary record, full-sync it, atomically rename, sync the parent and issue an ordered volume flush before dependent actions. On Darwin use `F_FULLFSYNC` on the file and a file on that volume after directory sync; plain `fsync` does not guarantee drive ordering. Even [full sync is best effort](https://developer.apple.com/documentation/xcode/reducing-disk-writes). Require demonstrated support; failed flush, torn record, missing initialized journal or ambiguous state → quarantine, never synthesize `idle`.
- Persist `preboot` locally before any job files, then create a matching external owner marker for Darwin. Sync the external directory after creating each leaf; record identities and persist `booting` locally **before** issuing start. Persist `stopped` only after positive termination and handle release. Flush removals and remove the external marker last; only then record local release. There is no cross-volume atomic rename. Reconcile both stores on every entry, including `idle`; conflicting identities, lost volume or unaccounted leaves block admission.

#### Stop and reclaim

1. Latch abort or deadline and invalidate pending callbacks by generation. Close input; only the VM’s [serial queue](https://developer.apple.com/documentation/virtualization/vzvirtualmachine/queue?changes=_2_7&language=objc) may examine state or call VZ. Before start, skip it. During startup latch stop-on-start; as soon as [canStop](https://developer.apple.com/documentation/virtualization/vzvirtualmachine/canstop) allows, force `stop` rather than requesting cooperative shutdown. While stopping, wait. Reconcile guest shutdown, stop errors and callbacks against actual terminal state; only a confirmed stopped VM (or proven never-started one) permits reclamation. Perform the same stop after a valid reply, without cancelling its candidate data.
2. Independent watchdog: after at most 10 s waiting for stop, or on the reserved final deadline, exit the helper even if the VZ queue is stalled or the parent died. A surviving host kills an unresponsive helper. Reject results immediately on expiry. **This bounds waiting, not physical VM death.** The pre-boot journal remains non-idle. Do not assume process exit stopped a VM.
3. Close devices, then unlink only verified owned leaves via pinned dirfds. Recheck root, owner, type, mode, link count and identities, no links or mount crossings. Never mount guest-written media on the host. No wildcard or generic recursive removal. Confirm absence before another boot.
4. For Darwin allow up to 10 s within the pair budget for accounting to settle. Require no job leaves, no unexpected snapshot or open attachment and two consecutive one-second samples with `abs(CapacityInUse − B) ≤ 16 MiB`. This fixed tolerance allows small filesystem metadata fluctuations; qualify it on the dedicated volume. **Never rebase `B`** after a job. Require the separate headroom check too. Surplus charge beyond tolerance, continued growth or missing samples quarantine the backend, even if several GiB of quota remain. A 3 GiB leak cannot pass this check.

#### Recovery

Inspect at helper entry. Sweep before new admissions and on explicit local `volt-review-vm reap`; `status` only reports. No automatic cleanup of user directories. Lock held → leave active. Lock free with matching stores (or a local preboot/stopped record and proven empty job root) and durable `preboot` (no start issued) or `stopped` → remove matching owned leaves and verify; a creation crash before file ID recording requires exact reserved name in a verified private job directory and matching type/owner/link count. `booting` or running without positive termination evidence on the same host boot → **quarantine** even after SIGKILL. Allow recovery after a verified host reboot and matching reattached volume, not a PID timeout. Unrecognized journal, swapped root, ambiguous ownership, link or unexpected content → refuse deletion, require explicit operator repair and clean qualification. Never auto-restart a VM or review. Keep evidence invalid while cleanup is unconfirmed.

Local status reports pack sizes, current quota usage, last bounded reason, active/dirty status and which resource blocks reuse. Local uninstall refuses active/dirty state, removes only manifest-owned inactive pack files and helper state after verification; never removes a user volume. No remote maintenance intent. Disk snapshots and OS accounting can delay reclamation; if charged bytes exceed tolerance, stop admitting work rather than accumulating more.

## Measured feasibility and limits

These are local, known-input experiments, not production security claims, VM timings or cross-machine benchmarks. Mac experiments: Apple M2 arm64, 24 GiB RAM, macOS 27.2.1, Xcode 27.2, Swift 6.4.2, Node 26.4.0. No existing build directory was cleaned. All generated inputs, downloads, test products and lab scripts were disposable.

### A real historical change

A separate lab exercised a real Swift decoder before and after a fix. The code and revision identifiers stay private. These are redacted results, not measurements of the synthetic package above. Hold all other valid fields constant and vary only the provider:

| Case | Old | Fixed |
| --- | --- | --- |
| valid hyphenated provider | rejected | accepted |
| known valid provider | accepted | accepted |
| invalid provider name | rejected | rejected |

This is a **fix** in historical order. Reversing the comparison simulates the regression. Bad baselines, unrelated changes, failed controls, timeouts and malformed reports must not be called reproductions. **Expected production outcomes:** old → fixed stops at `baseline_failed` without booting head. Fixed → old returns `difference`. The lab exercised both revisions independently to establish the truth table. Do the same during qualification; do not confuse that with production short-circuiting.

- A small Swift decoder harness took 3.63 s per fresh pair and 1.38 s with a warm same-path cache (plus 1.45 s preparation). Small C and Python boundary fixtures took 0.79 s and 0.58 s per pair. The small harness runs included 12 invocations per pair. These are not full package tests.
- Full offline SwiftPM with a test filter still built unrelated test targets. Old: 190.56 s. Fixed: timed out at 240 s, then another 103.06 s on incremental resume. About 1.1 GiB **per side**. A build timeout is not a failing test.
- An independent SwiftPM consumer instead used a local path dependency and one test target importing the library product. Same four Swift Testing cases on both sides: the three provider cases plus isolation canaries. With the original pinned dependency, 21.71 / 21.82 s; repeated `--skip-build` runs about 0.9 s. Checked exact xUnit identities/counts, no skips/errors, the expected failure reason twice and unchanged source bytes. A test report is useful for this experiment, not trusted attestation.
- Local lab only: an outer deny-by-default `sandbox-exec` profile, private paths and SwiftPM `--build-system native`. External canary read/write, writes to source, loopback and inheritance of a sentinel environment value were refused; scratch worked. Explicit framework, compiler plugin and test helper access was needed. `sandbox-exec(1)` on this Mac says **deprecated**. Neither it nor SwiftPM's manifest sandbox is the shipping boundary. No Docker/Colima or production guest test was performed.

### Where the bytes went

Peak approximations from sampling the job tree about every 150 ms, unique `(device, inode)`, `st_blocks × 512`, including staged source, excluding the separate roughly 42 MiB dependency archive. These are individual runs, not upper bounds or unique physical APFS usage. Builds used fresh scratch, not the developer's `.build`.

| Consumer variant | Fixed build | Sampled peak |
| --- | ---: | ---: |
| Original package and artifact | 22.34 s | 432.05 MiB |
| Suppress Swift debug info (`-debug-info-format none`) | 19.71 s | 401.08 MiB |
| Also use only the verified local macOS arm64 artifact slice | 17.49 s | 248.85 MiB |

Last variant: old build 17.21 s; staging 0.34 / 0.33 s and repeats 0.95 / 0.97 s. About **42% less sampled space** than the first consumer. Breakdown in MiB: SDK caches 121, local dependency 31.68, static library 26.86, test bundle 26.41, objects 15.48, sources 13.55, other 13.78. This saving came from doing less work, not from cloning a working directory.

The lab pinned the dependency revision and archive SHA-256 and verified five local slice files against the archive. The manifest supported local artifacts. A different version, platform or manifest needs its own verification. Never scan DerivedData for an artifact at review time.

Two negative results matter. Moving a precompiled Swift module cache to another absolute path failed path validation. Combining two module cache directories saved approximately zero because their keys differed. Also, `git archive` applied attributes to `kotlin/gradlew.bat` and changed line endings. Use verified raw objects, not checkout or archive bytes. A separate 3 MiB cleanup fixture recovered abandoned work after SIGKILL/SIGTERM using a file lock and spared an active job, unrelated data and a symlink target; this did **not** show that killing a parent stops a VM.

### APFS clone experiment

On the internal APFS scratch volume: write and sync 32 MiB of random bytes, compare explicit buffered read/write (1 MiB chunks), Node `copyFileSync` with `COPYFILE_EXCL` and each reflink mode, and Darwin `clonefile(2)`. Verify SHA-256 and distinct inodes, capture `getattrlist` with `FSOPT_ATTR_CMN_EXTENDED` and returned `PRIVATESIZE`, `CLONEID`, `CLONE_REFCNT`; overwrite prefixes, sync, verify the original hash after every write and unlink the copy. Repeat creation seven times for one large file and five times for 512 × 4 KiB files. Measure median call time, **not** durable throughput (no destination sync in timings), tree traversal, hashing or VM launch. All destinations were in disposable scratch.

| Method / state | Large-file median | Destination private bytes | Interpretation |
| --- | ---: | ---: | --- |
| Explicit byte copy | 9.81 ms | 32 MiB | Different stream ID |
| Node 26.4.0 `COPYFILE_FICLONE_FORCE` | — | no destination | `ENOSYS` here, despite the [API flag](https://nodejs.org/api/fs.html) |
| Node `COPYFILE_FICLONE` | — | 32 MiB | Succeeded by copying; not a clone |
| Darwin `clonefile` | 0.096 ms | 0 | Same stream ID, two full refs, each file reported 32 MiB allocated |
| Clone after 4 KiB overwrite | — | 16 KiB | Distinct clone IDs; write amplification on this machine |
| After 1 MiB / 32 MiB overwrite | — | 1 MiB / 32 MiB | Entire saving can disappear |

The small-file medians were 71.64 ms for explicit copy and 55.44 ms for clones (2 MiB vs zero private destination data, excluding metadata). Native cross-volume clone of an external regular file into internal scratch returned `EXDEV`, leaving no destination; Node preferred mode copied it. Both volumes were APFS.

A second check used `fclonefileat` with the three flags specified above on a read-only **64 MiB logical sparse fixture** (three 4 KiB writes, 48 KiB allocated). The clone inherited mode `0400`, had a distinct inode, shared clone ID and zero private bytes. Changing only the clone to `0600` and writing 4 KiB into a hole added 16 KiB of private data. The original hash and mode stayed unchanged. Existing destination, intermediate symlink and parent traversal all failed. No VM or volume was created.

These observations do **not** establish VZ image startup cost, behavior of large sparse images, or quota enforcement. No production backend should infer them from filesystem type. The scratch fixture and scripts were removed and both repositories were clean of experiment products.

### Windows host experiments

Windows 11 Pro 25H2 x64, NTFS. The host reported an active hypervisor with Virtual Machine Platform and WSL enabled, but the full Hyper-V role was disabled, `vmms` was absent and no dedicated job volume met the capacity contract. This is a **negative admission case** for the portable backend. No VM, mount, quota change, package installation or untrusted source was involved. The following tests used disposable directories directly on the host; they do not establish a sandbox.

#### Storage and interrupted cleanup

- **A bounded buffer is not a bounded filesystem.** An 8 MiB writable mapping rejected a write past its end. A separate 64 KiB file still succeeded in the same directory. Use limits on frames and staging **in addition to** the dedicated job volume, not instead of it.
- **Measure allocation, not just content.** The same 512 KiB payload occupied 512 KiB in one file versus 2 MiB in 512 files of 1 KiB each, summing [`FILE_STANDARD_INFO.AllocationSize`](https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-file_standard_info) for regular files, excluding directory and volume metadata. Stream one bounded frame; avoid a second, expanded host-side source tree.
- **Killing a worker did not clean up ordinary files.** A second process could not take the active byte-range lock or unlink a held file (sharing violation 32). Forced termination released the lock and removed one 1 MiB [delete-on-close](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilea) file. A separate 1 MiB file survived. A test reaper refused an uncertain `booting` state, a truncated journal and a hard-linked payload. Only a separate, matching `preboot` case allowed reclamation. This tests the decision rules, not power-loss durability, hostile path races or VM termination.
- **Separate ownership from volume accounting.** Both Windows experiment roots were removed and independently checked absent. After the storage run, the shared system volume nevertheless showed 224.4 and 224.6 MiB more used than at entry, one second apart. A later four-second no-write control varied by 24 KiB. The larger change remains unattributed. Do not claim full byte recovery or use shared-volume samples to identify files for deletion. Require the dedicated-volume baseline test and monitor system headroom separately.

#### Windows-specific .NET fixture

For the [native .NET feasibility track](https://github.com/volt-hq/Volt/issues/1355), require a path independent of the current directory. The synthetic base calls [`Path.IsPathFullyQualified`](https://learn.microsoft.com/en-us/dotnet/api/system.io.path.ispathfullyqualified?view=net-10.0); the head substitutes [`Path.IsPathRooted`](https://learn.microsoft.com/dotnet/api/system.io.path.ispathrooted). The driver classifies strings only; it does not open the paths.

| Input in driver order | Base | Head |
| --- | --- | --- |
| `C:folder\file.txt` (drive-relative) | false | true |
| `C:\folder\file.txt` (positive) | true | true |
| `folder\file.txt` (negative) | false | false |

Use the installed .NET SDK 10.0.303 Roslyn `csc.dll` directly with C# 14, deterministic optimized output, no debug info, `-noconfig -nostdlib+`, and only `System.Runtime`, `System.Console` and `System.IO.FileSystem` from the .NET 10.0.11 reference pack. Pin runtime 10.0.11 without roll-forward. No MSBuild project, package restore or compiler server. Build one side at a time, run the same driver twice in new processes with private temp and home directories, check input and output hashes, then delete the side before staging the next.

Three fresh comparisons returned `010` → `110` twice per side, in 1.531, 1.238 and 1.253 s per pair (median **1.253 s**, including side cleanup, excluding VM costs). Each successful build produced a 4 KiB DLL; the four files at build completion reported at most 4,720 allocated bytes combined. This is not peak scratch usage or the size of the SDK. Identical sides returned `unchanged`; reversed order stopped at `baseline_failed` without a second build; an always-false head yielded `control_failed`; invalid C# yielded `inconclusive`. Across seven comparisons: 13 compilation attempts, 24 driver invocations, zero retained job entries. These are host measurements for a trusted synthetic fixture, not evidence to run PR code on the host or to qualify a Linux guest for Windows semantics.

## Implementation sequence and release gates

No product change is authorized by this design. Keep each stage independently testable and default-off. Obtain repository approvals for native packaging, dependencies and release infrastructure before implementation; no schema changes are needed for the design below.

1. **Host policy and comparison, fake backend only.** New internal `src/core/review-probe/` modules for plan, grant, budget, comparison and tool; integrate `review.ts`, `review-start.ts`, `review-tools.ts` and authenticated intent services. Use a fake helper and the suite faux provider. Cover tool visibility, shadowing, repairs, both rounds, no-grant/rerun/extension, remote versus local policy, setup exclusion, work cancellation, revocation and prior decisions. Assert no proof, hunk credit or automatic finding; a credible omission gets the one follow-up. Test direct remote intent without a confirmation UI, unregistered worktree, PR trust remapping, revocation after evidence and at terminal append, and detach past the 2 s grace. No late writes or prior-finding closures. Keep existing JS replay and protected presentation tests green.
2. **Verified input and bounded transport.** Add the narrow internal export in `review-snapshot.ts`, the helper client, its process spawn and the shared ABI vectors. Test SHA-1/256, worktree capture, external base, stale/disposed snapshot, invalid encodings, path collisions, source mutation, attributes, commit/tree/same-length blob replacements, unrelated sibling files, mismatched declaration vs product, `+` filenames, submodules, missing objects without lazy fetch and every size limit. Fuzz frame lengths, truncation, duplicate replies, stale nonces and output floods. Verify no raw logs or pack paths in pass events, remote errors, session records, public results or publish bodies. Inject canaries into malformed, oversized and coerced selectors during streaming, rejection, repair and cancellation. Check public projections and private diagnostics with retention on. Use existing review harness tests plus new focused tests, never a live model.
3. **Portable Mac qualification.** Implement the separate signed helper, offline pack builder and guest supervisor. Prove no writable host attachment, outbound network, host services, credential or canary access. Fault-inject cancellation during each state, worker/host/helper death, start/cancel races, stalled VZ queue, sleep/wake, a malicious guest that never cooperates, output/memory exhaustion, simultaneous daemons, expired policy, low space, quota denial and corrupt journals. Verify bounded wall time, no concurrent VM, baseline unchanged, inactive storage reclaimed after normal stop, quarantine on uncertain death, no unrelated deletion. Run the synthetic provider-ID matrix, including early exit and unchanged controls, plus missing/off-scope challenge anchors and a follow-up with no new finding. Ship only the portable Swift recipe after these pass. Add independently qualified Python and C fixtures next.
4. **Darwin qualification.** Verify Apple requirements, template restoration, virtio transport, fixed scratch, immutable base and hard quota on a separately provisioned test volume. Test rapid writes inside and outside `/Volumes/VoltWork`, full clone divergence, unplug/remount under a different UUID, read-only errors, cleanup failure, a 3 GiB residual charge with nominal headroom, power interruption at each journal transition and reboot recovery. Compare projected vs original-package outputs on both revisions of a real authorized change, including the invalid input. Report only redacted outcomes. No `--skip-build` across sides. If the image does not fit the cap or a control fails, **leave this recipe disabled**. Never automatically create a volume on a developer Mac.
5. **Enable by explicit installation only.** Before enabling remote use, check local-only child visibility and progress in the iOS app; follow the iOS compatibility process for the phone-visible change. Publish setup, sizing, trust, privacy, supported profile matrix, status and removal instructions with user-facing implementation, changeset, release signing and supply-chain tests. Provide a local kill switch by removing the project policy entry. Re-run the conformance suite on every new pack. The first Mac release does not wait for other hosts, a new iOS UI or additional languages.
6. **Portable host parity (P2).** Track Linux KVM and Windows Hyper-V independently under [#1332](https://github.com/volt-hq/Volt/issues/1332). Both reuse the portable contract and require their own platform qualification. Windows VM and storage work can proceed in parallel; neither Windows-native .NET nor Windows Home research blocks portable release.

For each real backend require 20 consecutive cold pairs on a reference machine of this class, including negative and reversed controls. Record p50/p95 elapsed including pack verification and cleanup, maximum writable allocation, time to stop and post-cleanup baseline. Target p95 ≤90 s portable and ≤240 s Darwin, max within the hard deadlines; require zero residual job files, zero wrong comparisons, zero leaked canaries and no increasing retained storage across the series.

Measure on an isolated qualification host with a test-only budget clock, not by silently exceeding the production hourly allowance. Failed gates disable that profile; do not relax a safety boundary to hit a latency target. Rolling back consists of revoking policy, stopping active jobs, verifying reclamation and removing inactive packs. Existing reviews, direct JS replay and the app remain usable throughout.

### Review record

Two independent read-only reviews covered (1) authorization, evidence and privacy and (2) VM lifecycle, storage and Swift feasibility. The resulting requirements include explicit trust-root mapping, pre-coercion checks, cancellation through commit, Git-view consistency, timer ownership, clean-baseline accounting, crash reconciliation and build/test separation. They are design requirements, not a security sign-off on a running backend. The Windows plan was added after those reviews; it requires a separate review and real-host qualification.
