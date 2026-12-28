# Plan-mode lifecycle proof of concept

This proof of concept separates plan authoring from approved execution so an executing agent cannot repeatedly rewrite the scope it is meant to finish.

## Lifecycle

The persisted plan wire shape remains unchanged. Legal transitions are enforced when state is committed:

```text
no plan -> draft -> ready -> active -> completed
                  |        |
                  |        +-> draft (explicit replan; approval removed)
                  +-> draft (user requests changes)

ready -> completed (explicit approval with no unfinished leaves)
ready -> handed_off (clear-context source)
```

- `draft` and `ready` have no execution metadata.
- `active`, `completed`, and `handed_off` require execution metadata.
- Approval and progress use the same rule: a nonempty checklist is `completed` if every executable leaf is complete, otherwise `active`. Even when replanning leaves only completed work, submission still waits at `ready` for explicit approval. Approval commits the Build snapshot in one revision, preserving statuses and evidence. Clear Context still selects a new linked conversation and records `handed_off` in the source.
- Entering Plan mode during active execution is treated as an explicit replan transition, not a mode-only mutation.
- Entering Plan mode after completion or handoff starts a new plan.
- Every transition is revision-fenced and every committed state passes the same structural parser used for restored state. Current execution also passes sequential-cursor validation at progress, activation, and handoff boundaries, before a new execution session is created.
- Asynchronous mode, activation, and handoff requests commit in invocation order. Toggle targets are derived only when their queued transition starts, after earlier transitions have settled.

## Tool split

Planning exposes operations authorized by a host-owned research capability profile:

- workspace and network reads
- vetted process inspection through the structured `inspect` tool
- explicitly trusted MCP discovery and reads
- `update_plan`, which creates or completely replaces a working draft as research changes the current understanding; outcomes may contain one level of executable substeps, with no product-level item-count target; each outcome and substep has a one-line `text` of at most 64 characters, which the tool enforces so no checklist has to cut it, and an optional `detail` holding what must change and how it is verified
- `submit_plan`, which moves a researched draft to `ready`

Unrestricted Bash, workspace/network writes, delegation, extension/custom operations, and unresolved mixed-tool actions are not granted. Before a Plan-to-Build transition commits, Volt awaits unrestricted eager/keep-alive MCP startup, rebuilds direct MCP definitions from fresh tool metadata, and resynchronizes requested Build tools under the session's allow/exclude policy. MCP tools, resources, and prompts carry independent freshness timestamps, so a restricted resource-only refresh cannot promote stale tool metadata. Concurrent partial refresh commits merge against the latest cached categories. Build is not exposed while restoration is still running.

Approved execution exposes:

- normal Build tools
- `update_plan_progress`, which can change only status and notes for existing executable leaf IDs; group status is derived from its substeps
- `request_replan`, which pauses implementation, removes execution metadata, returns the plan to `draft`, and continues the current run with read-only Plan tools

Approved title, summary, outcome/substep IDs, text, detail, order, hierarchy, and cardinality are therefore structurally inaccessible to the execution progress tool. Completing every executable leaf moves the plan to `completed` and removes both execution-only plan tools from the active tool set.

A successful `request_replan` uses ordinary tool continuation, not a new host-scheduled turn. The committed draft immediately refreshes the tools and trusted policy to read-only Plan mode and clears research evidence. The agent gathers fresh research, revises with `update_plan`, explains the reason and proposed changes in the canonical summary, and calls `submit_plan` without waiting for a user continuation message. `submit_plan` still stops the planning run at `ready`, where the existing chooser offers explicit approval actions. Neither the replan nor its submission approves implementation. Cancelling prevents continuation; there is no idle-restart loop. Direct SDK `requestReplan` remains a state transition without launching a run, and manual Change Plan still waits for user feedback.

Exact no-op draft and progress updates are rejected so repeated calls cannot consume revisions without making progress.

## Sequential approved execution

The trusted active-plan policy and activation message direct the agent to execute all remaining approved items without per-item confirmation. Routine implementation choices and debugging needed by the current unfinished outcome remain within its existing scope; structural changes or revisiting completed work require replanning and reapproval. This guidance does not override user pauses, genuine blockers, unresolved decisions requiring input, or project/host approval gates, and does not force continuation after arbitrary text-only endings.

Executable leaves follow outcome/substep order. Only the earliest unfinished leaf may enter `in_progress`, and only that leaf with a start committed in a previous snapshot may newly complete. A progress call may atomically complete the current leaf and start the next in either argument order. Skipped starts, parallel active leaves, pending-to-completed transitions, bulk completion, and completed-status reversals are rejected before any planning state, revision, entry, or event changes. Ordinary error tool results remain observable.

Same-status notes may be edited or cleared on any leaf, including completed and future work; the updates array is not limited to two items. Returning the current active leaf to `pending` pauses it without advancing. Group statuses remain derived from their substeps, so a partly completed group can be `in_progress` even while no leaf is active. These rules validate reported checklist progress, not general Build-tool scheduling.

Every active/ready-to-draft path—`request_replan`, manual Plan re-entry during execution, Change Plan, and ready-plan feedback—resets active leaves to `pending`, preserves completed leaves and notes, and rederives groups. Revisiting completed work requires an explicitly revised/new leaf and fresh approval. A replan may insert unfinished work before preserved completed work, so completed leaves need not form a prefix; the current item is always the earliest unfinished leaf.

Historical deserialization remains structural rather than applying execution rules to every old snapshot. Nonserial historical entries stay readable, but inconsistent current active plans cannot advance until `request_replan` and reapproval; inconsistent ready plans require Change Plan or feedback, then reapproval. Valid compaction and resume preserve the committed current item without silent status repair, alternate wire formats, or legacy execution exceptions.

## Exploration and working drafts

The trusted Plan-mode prompt directs the model to treat the canonical title, summary, and checklist as the complete handoff artifact because either execution strategy may need to act without the planning transcript, review output, tool results, or prior discussion. After one targeted orientation pass through relevant code, configuration, tests, documentation, or history, it creates a compact but self-contained working draft instead of waiting for research to finish. The draft names its objective or review target, concrete findings and current state, constraints, decisions, assumptions, unresolved questions, and verification intent; it replaces context-dependent references with the named subject and relevant details. Checklist entries describe independently verifiable outcomes and include useful subsystems, files, or symbols. Outcomes may contain one level of executable substeps when they encompass multiple distinct actions. The model uses the fewest items that preserve clear scope and execution detail, but large tasks may use as many outcomes and substeps as required; unrelated work is never compressed to meet an arbitrary count. The model revises the artifact whenever evidence materially changes its context, scope, approach, ordering, or verification, but not mechanically after every read. Before submission, it resolves discoverable repository facts, distinguishes evidence from assumptions, compares meaningful alternatives, removes investigation-only steps and resolved questions, records the chosen approach and remaining assumptions, and includes explicit acceptance and verification criteria. The submitted artifact must explain why the work is needed, what must change, and how completion will be verified to an executor that receives only the plan.

`submit_plan` is blocked at the model tool boundary until the current runtime has observed a successful operation that resolved to a research-evidence capability (`workspace.read`, `network.read`, or `integration.read`). That evidence remains valid when ordinary user feedback, including feedback queued during submission, returns the researched ready plan to draft in the same conversation generation, so a focused revision can be resubmitted without an unrelated read. Fresh Plan-mode entry, execution replanning, tree navigation, and a resumed draft must perform a new exploration call before submission. Direct SDK state-transition methods remain deterministic and do not synthesize tool evidence.

The research surface includes non-mutating LSP actions. LSP uses argument-sensitive resolution, so `rename`, `fix`, and unknown future actions fail closed. Repository inspection similarly resolves only validated Git/GitHub operations after building direct argv; each Git operation uses a positive option grammar, branch/tag listing cannot be negated, and repository-configured helpers are disabled. MCP calls require explicit per-server `trustedReads` evidence that remains effective under normal include/exclude filters. Restricted eager startup, connect, list, describe, and pre-call refreshes request only configured tool/resource metadata categories and never list prompts; tool list/describe requires configured trusted tools rather than resource trust alone. Restricted calls refresh and revalidate the exact tool's configured trust, `readOnlyHint`, and separator-aware risk immediately before invocation. Protocol-level failed MCP results remain structured but become failed top-level tool results, so they cannot satisfy the research gate.

## Operation authorization

Capability resolvers are registered only by trusted host code and remain separate from public `ToolDefinition`, so extensions and SDK callers cannot self-attest. Plan selects the reusable research grant profile; another future Review/Explore mode can reuse that profile or a subset without adding mode flags to tools.

Discovery advertises a mixed tool when at least one operation is compatible with the profile. Every concrete call is resolved again from its final arguments after extension `tool_call` hooks, preventing an allowed read from being transformed into a write at the last boundary. Unknown tools and operations fail closed under restricted profiles. Successful resolved capabilities—not tool names—drive the exploration gate.

## Cache-safe model context

Volt separates the tools a turn can execute from the schemas a provider can cache. From the first eligible cache-enabled turn, the provider gets a stable base (including project and skill context) and an ordered catalog of eligible built-in schemas. Mode-dependent guidance, including scratch restrictions and `run_code` bindings, follows the conversation instead of rewriting that base. Draft edits and progress updates do not change the policy unless the effective mode or authority changes.

Volt derives these privileged instructions from committed planning state on the selected branch, never by parsing user text, plan text, summaries, extension messages or tool results. It reconstructs the initial policy and changes at retained assistant boundaries and the current tail, after complete tool results. Compaction starts from the retained suffix; a new-context handoff starts its own history. Only a request with final-response authority disables every tool for that reply. The next ordinary request restores Build guidance. No extra privileged transcript entries are persisted.

Canonical state reaches the model through append-only context:

- planning tool results return plan ID, revision, phase, and steps
- when work remains, both approval strategies persist one execution checkpoint with the active plan's statuses and notes; direct completion returns `started: false` and neither sends nor queues an execution message, even for redirect recovery
- host-driven transitions such as Change Plan and manual Plan-mode re-entry persist a checkpoint
- compaction appends a fresh checkpoint after the new context boundary
- restoration adds a checkpoint only when the current revision is absent from retained tool results or prior checkpoints

### Provider behavior and limits

- OpenAI Responses and ChatGPT Codex send privileged input updates plus `tool_choice` with [allowed tools](https://developers.openai.com/api/docs/guides/keep-prefix-unchanged?site_locale=en) or `none`. Codex still verifies exact WebSocket continuation eligibility. A selector change can require a full send without changing the cacheable prefix. Neither a full send nor a delta tells us how many tokens the provider read from cache.
- Claude Messages uses [mid-conversation system messages and tool changes](https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages) on the documented families, including dated models but not Sonnet 5. `inline-tools-2026-09-15` enables references to initially deferred or withdrawn tools. The initial definitions stay fixed, with at least one non-deferred tool. OAuth name mapping, thinking and effort controls also apply to cache refreshes.
- These defaults do not require a successful benchmark. Volt uses the active prompt and tools together when caching is off, the adapter or model lacks support, tool choice is forced, placement is ambiguous, or the projection could disclose non-built-in definitions or misrepresent policy. Examples include direct MCP or overridden tools, subagent restrictions, changes to skill visibility, prompt overrides and transforming hooks. Resource, model or configuration changes can change the prefix. Host grants, post-hook argument checks and nested operation authorization remain authoritative even if a provider ignores its selector.
- The catalog and retained updates cost input tokens even on Build-only turns. Admission and compaction budget for them without adding them again to reported usage. The default Build fixture limits estimated extra input to 4,096 tokens; this is a regression bound, not a provider token count. If headroom is insufficient, the turn uses the active view.
- Only a definitive validation rejection naming an unsupported control before acceptance can trigger one full active-only rebuild. Volt remembers it in memory for that session, provider route and model, discards stale replay state, and checks cancellation, retry limits and current authority before resending. Explicit zero retries or single-use optional input preclude a resend. A miss, timeout, generic error or accepted stream never triggers this downgrade.

### Measuring cache reuse

Offline tests compare serialized prefixes and grants, not live hit rates. With separate authorization and a budget, `test/sdk-plan-cache-probe.ts` in `packages/coding-agent` compares active-only and default synthetic histories (~30k tokens) on separate stable keys for Build-only and transition runs. It requires `--live`, a provider, a positive USD budget and `VOLT_PROBE_API_KEY`. It sends at most 22 SSE requests with a 64-token output limit, no retries and no tool execution. A route rejecting the cap stops the probe. The budget uses modeled prices, not an invoice guarantee.

Compare transition reads with same-mode warm controls, and compare total modeled costs including cache writes. The probe reports incomplete usage as unmeasured and a missing or weak warm control (under 24k reads) as inconclusive. It emits hashes and metrics, not payloads. Actual cache reuse depends on provider support, scheduling and eviction; measurements are not a rollout gate.

Working-draft revisions compact the model's current understanding into canonical plan state, but they do not remove earlier research or prior revisions from the append-only model context. Normal context compaction remains responsible for reclaiming context tokens and appends the latest complete plan checkpoint after its new boundary.

## Deliberately deferred

This POC does not yet add:

- a persisted research-evidence/provenance record; the submission gate is runtime-local
- a configurable Plan-mode turn, tool-call, or structural-revision budget
- semantic no-progress detection beyond exact duplicate updates
- extension/custom or delegated research operations; public tool schemas are intentionally not accepted as authorization evidence
- a user-facing allow/ask/deny policy language layered over the capability substrate

Additional research surfaces should be expanded through trusted host operation resolvers rather than tool names, self-attested metadata, or prompt instructions. A later hardening pass can add persisted evidence and configurable budgets without weakening the frozen-plan boundary.
