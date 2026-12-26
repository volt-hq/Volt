# Compaction & Branch Summarization

LLMs have limited context windows. When conversations grow too long, volt uses compaction to summarize older content while preserving recent work. This page covers both auto-compaction and branch summarization.

For a worked example of `/compact` and when to use it, see [Manage context in a long coding session](manage-context.md).

**Source files**:
- [`packages/coding-agent/src/core/compaction/context-compaction.ts`](../src/core/compaction/context-compaction.ts) - Cache-preserving session compaction
- [`packages/coding-agent/src/core/compaction/compaction.ts`](../src/core/compaction/compaction.ts) - Cut-point preparation and chunked fallback
- [`packages/coding-agent/src/core/compaction/budget.ts`](../src/core/compaction/budget.ts) - Checkpoint limits, the native request allowance, and the trigger
- [`packages/coding-agent/src/core/compaction/checkpoint.ts`](../src/core/compaction/checkpoint.ts) - Checkpoint rules, bounded generation and corrections, and host-owned blocks
- [`packages/coding-agent/src/core/compaction/branch-summarization.ts`](../src/core/compaction/branch-summarization.ts) - Branch summarization
- [`packages/coding-agent/src/core/compaction/utils.ts`](../src/core/compaction/utils.ts) - Shared utilities (file tracking, serialization)
- [`packages/coding-agent/src/core/session-manager.ts`](../src/core/session-manager.ts) - Entry types (`CompactionEntry`, `BranchSummaryEntry`)
- [`packages/coding-agent/src/core/extensions/types.ts`](../src/core/extensions/types.ts) - Extension event types

For TypeScript definitions in your project, inspect `node_modules/@hansjm10/volt-coding-agent/dist/`.

## Overview

Volt has two summarization mechanisms:

| Mechanism | Trigger | Purpose |
|-----------|---------|---------|
| Compaction | Context exceeds threshold, or `/compact` | Summarize old messages to free up context |
| Branch summarization | `/tree` navigation | Preserve context when switching branches |

Both write a structured summary and track file operations cumulatively. Compaction checkpoints are bounded rewrites that also carry the user's earlier messages verbatim.

## Compaction

### When It Triggers

By default, auto-compaction triggers when:

```
contextTokens > contextWindow - (reserveTokens + nativeAllowance)
```

`reserveTokens` (default 16384, configurable in `~/.volt/agent/settings.json` or `<project-dir>/.volt/settings.json`) is the room a compacted context leaves for the next response. `nativeAllowance` is the room the native compaction request itself needs: its 4,096 output tokens, the reasoning budget of the current thinking level (levels above `high` budget as `high`; `thinkingBudgets` apply), its instruction, and a margin. Compacting this early lets the one-request native summary run instead of the slower chunked fallback. For example, a 272,000-token model at `high` thinking compacts above about 232,500 tokens. The allowance never moves the trigger below half the context window; small windows use the chunked fallback more often instead.

Set `compaction.modelThresholds["provider/model-id"]` to add an earlier absolute trigger for a specific model. For example, `"openai/gpt-6-astra": 350000` triggers when context usage reaches 350,000 tokens, without changing the model's context window. Configure the current model under **Compact at** in `/settings`, or use JSON for arbitrary counts. Omitted entries and `0` retain the default; invalid counts are ignored. Auto-compaction must be enabled, and the normal context-limit and overflow recovery triggers still apply.

Checks run at safe boundaries after responses and tool batches, and before the next prompt when prior assistant usage is available. Usage includes estimates for trailing tool results, so a single batch can overshoot the configured count. Warning thresholds remain independent. Earlier compaction reduces ongoing context size but adds summarization requests and can lose detail; keep the threshold comfortably above the retained context size. See [Settings](settings.md#compaction) for configuration and scope.

You can also trigger manually with `/compact [instructions]`, where optional instructions focus the summary.

### How It Works

1. **Find cut point**: Walk backwards from the newest message, accumulating token estimates up to `keepRecentTokens` (default 20k). The kept messages must leave room below the trigger for the system prompt, tool definitions, plan checkpoint, and the largest checkpoint compaction can install; small context windows therefore keep less.
2. **Identify summary scope**: Collect the older messages from the previous kept boundary (or session start) up to the cut point, and identify the recent suffix that will remain verbatim.
3. **Check it can fit**: If the messages that must stay verbatim, the system prompt, tools, plan checkpoint, the checkpoint and the response reserve cannot fit the context window, compaction fails before any request.
4. **Generate summary**: Make one request with the current system prompt, tool definitions, reasoning setting, and full native conversation, including the previous checkpoint and recent suffix. Append a checkpoint instruction defining the older summary scope using the saved suffix's message count and, when the context pipeline preserves message counts, a bounded, quoted excerpt of its transformed beginning. Do not insert boundary markers into, shorten, or rewrite the existing conversation. The recent suffix is available for corrections and continuity, not to duplicate its narrative in the summary.
5. **Compose the checkpoint**: Append the user's earlier messages verbatim and the file lists after the generated text, or after an extension's custom summary (see [Summary Format](#summary-format)).
6. **Admit it**: Estimate the rebuilt context and refuse a checkpoint that does not fit (see [Admission](#admission)).
7. **Append entry**: Save `CompactionEntry` with summary and `firstKeptEntryId`
8. **Reload**: Session reloads, using summary + messages from `firstKeptEntryId` onwards; the completion result reports a fresh token estimate for the rebuilt messages and active tool definitions

```
Before compaction:

  entry:  0     1     2     3      4     5     6      7      8     9
        ┌─────┬─────┬─────┬─────┬──────┬─────┬─────┬──────┬──────┬─────┐
        │ hdr │ usr │ ass │ tool │ usr │ ass │ tool │ tool │ ass │ tool│
        └─────┴─────┴─────┴──────┴─────┴─────┴──────┴──────┴─────┴─────┘
                └────────┬───────┘ └──────────────┬──────────────┘
               messagesToSummarize            kept messages
                                   ↑
                          firstKeptEntryId (entry 4)

After compaction (new entry appended):

  entry:  0     1     2     3      4     5     6      7      8     9     10
        ┌─────┬─────┬─────┬─────┬──────┬─────┬─────┬──────┬──────┬─────┬─────┐
        │ hdr │ usr │ ass │ tool │ usr │ ass │ tool │ tool │ ass │ tool│ cmp │
        └─────┴─────┴─────┴──────┴─────┴─────┴──────┴──────┴─────┴─────┴─────┘
               └──────────┬──────┘ └──────────────────────┬───────────────────┘
                 not sent to LLM                    sent to LLM
                                                         ↑
                                              starts from firstKeptEntryId

What the LLM sees:

  ┌────────┬─────────┬─────┬─────┬──────┬──────┬─────┬──────┐
  │ system │ summary │ usr │ ass │ tool │ tool │ ass │ tool │
  └────────┴─────────┴─────┴─────┴──────┴──────┴─────┴──────┘
       ↑         ↑      └─────────────────┬────────────────┘
    prompt   from cmp          messages from firstKeptEntryId
```

On repeated compactions, the summarized span starts at the previous compaction's kept boundary (`firstKeptEntryId`), not at the compaction entry itself, falling back to the entry after the previous compaction if that kept entry cannot be found in the path. This preserves messages that survived the earlier compaction by including them in the next summarization pass as well. Volt also recalculates `tokensBefore` from the rebuilt session context and active tool definitions before writing the new `CompactionEntry`, so the token count reflects the actual pre-compaction context being replaced.

### Summary Budget and Failure Handling

Every built-in checkpoint request has a numeric length target and a hard character limit, at four characters per output token. The native request asks for at most 4,096 output tokens, so its limit is 16,384 characters and its first target 60% of that. The chunked fallback shares the same 4,096-token budget, but its requests aim for 45% of their limit: models writing a fallback checkpoint have run well past their target, and each oversized one costs another sequential request; a split turn gives 75% of it to the history summary and 25% to the turn-prefix summary, so the two together stay within it. Context windows below about 41,000 tokens scale these limits down to a tenth of the window, but never below 512 tokens, the shortest useful checkpoint. A window that cannot fit the system prompt, tools, plan checkpoint, that checkpoint and the response reserve cannot compact (see [Admission](#admission)).

The checkpoint is a bounded rewrite, not an accumulation: each request carries the previous checkpoint's durable sections forward and rewrites the current state, within its target (see [Summary Format](#summary-format)).

Volt holds every request to its limit while it streams, so a provider that ignores the requested token limit is stopped as soon as it runs past it. An oversized checkpoint, whether stopped while streaming, longer than the limit when it completes, or cut off at the output limit, is discarded, never truncated or reused, and the same request is sent again with a tighter target: 40%, then 25% of the limit for the native request, or 30%, then 20% for a fallback request. A native correction keeps the identical conversation and changes only the final instruction. A fallback correction regenerates the same chunk from the same source and the last accepted checkpoint; chunks already summarized are not sent again. After two corrections the compaction fails with the original context kept. Corrections are counted separately from the retries of transient provider failures.

The normal single-pass request preserves the session's reasoning level, Fast mode, transport, routing identity and cache policy. Keeping the full conversation avoids relying on a shorter intermediate prefix having been cached, and can preserve append-only WebSocket continuation. Cache hits are not guaranteed, particularly after provider/extension transformations or cache expiry. Context hooks receive the full history once. Boundary excerpts use only content already present after context hooks and conversion, never saved raw content that they may have removed or redacted. If message counts change, the excerpt is omitted rather than guessed. Arbitrary reordering can still make the boundary reference less precise. Compaction never executes returned tool calls.

If the full native request (including the recent suffix, checkpoint instruction, and output/thinking allowance) is estimated not to fit, or the provider reports a context overflow, Volt uses the existing chronological chunked summarizer with a small fixed output allowance and minimal supported reasoning. This fallback still summarizes only the older source; it does not add the retained suffix to its chunks. It sends one request at a time, so it also works with providers that permit only one active request. Other errors do not select the fallback. Each summarization request, including each retry and each fallback chunk, has a 10-minute deadline, so slow high-reasoning responses are not cut short by earlier attempts. A request that reaches its deadline ends the compaction instead of retrying. Built-in summary generation also has a 30-minute overall deadline covering context conversion, all requests, retry delays and any fallback. Stalled connections are still detected separately by the HTTP idle timeout (`httpIdleTimeoutMs`). Transient failures have at most two compaction-level retries per request; provider-level retries are disabled for session compaction.

The native preflight compares the session's estimate of the conversation's next request with the context window: the latest provider usage newer than the latest compaction plus later messages (retained responses carry usage of the larger pre-compaction context, so they are ignored), plus the checkpoint instruction, the output and reasoning allowance, and a margin.

Cancellation, timeout, empty responses, oversized output after its corrections, and tool-calling responses do not install a checkpoint. The original conversation remains intact. Timeout errors name the step that was running, such as `native request 2 in progress`.

### Admission

Before a checkpoint commits, built-in or extension-provided, Volt estimates the context it would rebuild: the wrapped checkpoint, the retained messages, the plan checkpoint, the system prompt and the tool definitions.

- **Before any request**, the retained messages, system prompt, tools, plan checkpoint and response reserve must fit the context window, and for a built-in summary the checkpoint too: the longest generated text plus the host-owned blocks, which are rebuilt from the branch and so are counted at their actual size. Otherwise compaction fails without a request. `Compaction cannot fit the context window: ...` means the newest exchange that must stay verbatim, such as one huge tool result, is itself too large. `The N-token context window is too small to compact: ...` means the rest does not fit even without any retained message; use a model with a larger context window.
- **After the summary exists**, the rebuilt context plus the response reserve must fit the window. A built-in checkpoint must also stay within its composed size limit.
- **An automatic compaction** must land below the trigger it fired at, and below the model's `compaction.modelThresholds` entry when one is set; otherwise it would compact again at once. This applies when compaction chose what to keep. When it keeps only the newest indivisible exchange, which alone exceeds what may be kept, the next compaction summarizes it instead. An extension checkpoint that keeps more than that exchange chose what to keep, and must land below the trigger.

The response reserve counts at most half the context window. A refused checkpoint commits nothing; its error ends with `original context was kept`.

When built-in summary generation fails or is cancelled, or a compaction is refused before a request or at admission, Volt writes a failure record to `~/.volt/agent/debug/compaction-latest.json` (or the configured agent directory), replacing the previous record. It contains the session ID, error, active step (`preflight` and `admission` for refusals), elapsed time, deadlines, thinking level, every dispatched request's record as described below (including Codex request diagnostics), the token counts the strategy or admission decision used (`budget`), and why the native or chunked strategy ran (`strategyReason`: `native`, `preflight_overflow`, or `provider_overflow`). It contains no prompts or summary text. Writing it never changes the compaction outcome.

### Compaction Outcome and Request Records

In interactive mode, a built-in compaction's transcript entry says how large the context was before and after and how long summarizing took. When the conversation was too long to summarize at once, a second line says how many parts it was summarized in, for example:

```text
Compacted from 265,707 to ~41,230 tokens in 5m 15s (ctrl+o to expand)
The conversation was too long to summarize at once, so it was summarized in 6 parts.
```

The size after is the estimate admission checked: the checkpoint, retained messages, system prompt, tools, and plan checkpoint. Built-in session compaction saves it as `CompactionEntry.details.tokensAfter`. Extension summaries show only the size before.

Built-in session compaction also saves a record of every summarization request in `CompactionEntry.details.requests` and returns them in the completion result. Each record contains the strategy (`native` or `chunked`), its `purpose` (`native`, a `history` chunk, or a split turn's `turn_prefix`), a one-based `attempt` in dispatch order across all chunks, retries and corrections, the requested provider/model, the length it asked for (`targetChars`) and its hard limit (`maxChars`), the visible text it produced or streamed before it was stopped (`textChars`), `rejected: "oversized"` when that text was discarded for a correction, timing (`startedAt` epoch milliseconds, then `timeToFirstEventMs`, `timeToFirstTextMs` and `durationMs` from dispatch; reasoning usually occurs between the first event and the first text), the terminal `stopReason`, and the provider-reported `input`, `output`, `cacheRead`, `cacheWrite`, and `totalTokens` under `usage`. A request that fails before a terminal response has neither `stopReason` nor `usage`; invalid token counts are omitted. Retries and fallback requests remain separate even when they finish out of order. `CompactionEntry.details.strategyReason` records why the strategy ran, with the values the failure record uses. See [session storage](session-format.md) for inspecting entries through `SessionManager` or a JSONL snapshot.

Records cover only that compaction, including earlier failed attempts if it eventually succeeds. A failed or cancelled compaction still installs no entry. Custom extension summaries and the standalone chunked helper do not automatically collect these records. The metadata is not inserted into the summary or provider context, and does not change provider requests or footer totals.

To check prefix-cache reuse, run `/compact` shortly after a normal reply without changing the model, reasoning, system prompt, or tools, then read the **native** request's `usage` in the new entry's `details.requests`: its hit rate is `cacheRead / (input + cacheRead + cacheWrite)`, with output tokens excluded. Each fallback chunk sends new source text, so a miss there is expected; a correction resends its request's prefix. Cache expiry and provider routing can still affect the result. The first conversation request after compaction uses a new summary prefix, so its cache-hit rate measures something different.

#### Codex Request Diagnostics

OpenAI Codex responses record the `transport`, `continuationReason` and, for WebSocket, `connectionReused` of each request by default. For a cache investigation, add the configured transport, `requestMode`, `attempt`, item counts, and redacted hashes to these records by setting `VOLT_CODEX_REQUEST_DIAGNOSTICS` **before starting Volt**:

```bash
VOLT_CODEX_REQUEST_DIAGNOSTICS=1 volt --session <session-id>
```

PowerShell:

```powershell
$env:VOLT_CODEX_REQUEST_DIAGNOSTICS = "1"
volt --session <session-id>
```

Use the updated runtime. Interactive sessions run in the daemon's conversation workers, which read the variable from their own environment: a worker the TUI starts gets the TUI's environment, but a session already open in a worker keeps that worker's, and sessions phones open use the daemon's environment, so run `volt daemon restart` with the variable set to cover them. Setting the variable in a bash tool invocation does not enable it in the already-running parent process. Only the exact value `1` enables capture of these additional fields; a provider-scoped environment override takes precedence. Unset it or set it to `0` when finished.

Normal responses save `codex_request` records in `message.diagnostics`. Successful built-in compactions copy them into `details.requests[].diagnostics`, alongside each summarization request's usage. WebSocket send failures, subsequent SSE fallback, and SSE retries retain separate records. Connection failures before a send do not create a request record. Every record contains:

- Actual `transport` (`websocket` or `sse`).
- `continuationReason`: `eligible`, `no_previous_response`, `non_input_changed`, `input_shorter`, `input_prefix_changed`, or `missing_response_id`; disabled/unavailable continuation reports `cache_disabled`, `transport_not_cached`, or `connection_not_cached`. SSE reports `sse_requested` or `websocket_fallback`.
- `connectionReused` for WebSocket dispatches only. This does not assert a provider cache hit.

With the variable set, records also contain:

- Configured transport and `requestMode` (`full` or `delta`).
- A one-based dispatch `attempt` within that provider invocation, independent of the outer compaction request's `attempt`.
- Full and wire input-item counts, plus SHA-256 `hashes` for the cache key, instructions, tools, non-input `configuration`, ordered full-context `inputItems`, actual `wireInput`, and `previousResponseId`. Missing scalar fields hash JSON `null`. The configuration fingerprint excludes the WebSocket envelope's `type`, `input`, and `previous_response_id`.

Fingerprints use serialized post-hook payload snapshots, preserving property order without re-evaluating hook-owned getters or `toJSON`. Full requests use the actual wire snapshot. For delta requests, `inputItems` describes the already-serialized full context before transport selection, while `wireInput` describes the actual transmitted suffix. WebSocket dispatch decisions are captured after full/delta selection, unlike `onPayload`, which sees the full request before that selection. Per-item hashes cover the first 2,048 items, with `inputItemsTruncated` indicating a longer input; the full wire-input hash is not truncated. If hashing fails or does not finish within 250 ms, `hashesAvailable` is false and the request continues with transport metadata only. Hashing is not awaited before request dispatch; terminal diagnostics may wait for that bounded hashing interval.

Capture a normal reply and promptly run `/compact` without changing settings. Compare the records' configuration fingerprints and ordered input hashes, then their full/delta decisions and cache-hit usage. The native request keeps the full conversation and appends a checkpoint instruction, so an eligible cached WebSocket can send just that appended instruction. If continuation is unavailable, a full replay may still hit the provider's prompt cache; these records do not identify server-side routing, eviction, or cache-breakpoint decisions.

The additional fields are off by default. No record contains raw prompts, tool definitions, credentials, cache keys, or response IDs. Hashes are comparison fingerprints, not anonymization. All records, including the default ones, are session metadata and travel with session snapshots and metadata-bearing events/results; review them before sharing. Built-in provider conversion does not send them to the model, and they do not enter compaction summaries, footer totals, or request payloads. No extra diagnostic transcript lines are displayed. Failed overall compactions still install no entry.

### Split Turns

A "turn" starts with a user message and includes all assistant responses and tool calls until the next user message. Normally, compaction cuts at turn boundaries.

When a single turn exceeds `keepRecentTokens`, the cut point lands mid-turn at an assistant message. This is a "split turn":

```
Split turn (one huge turn exceeds budget):

  entry:  0     1     2      3     4      5      6     7      8
        ┌─────┬─────┬─────┬──────┬─────┬──────┬──────┬─────┬──────┐
        │ hdr │ usr │ ass │ tool │ ass │ tool │ tool │ ass │ tool │
        └─────┴─────┴─────┴──────┴─────┴──────┴──────┴─────┴──────┘
                ↑                                     ↑
         turnStartIndex = 1                  firstKeptEntryId = 7
                │                                     │
                └──── turnPrefixMessages (1-6) ───────┘
                                                      └── kept (7-8)

  isSplitTurn = true
  messagesToSummarize = []  (no complete turns before)
  turnPrefixMessages = [usr, ass, tool, ass, tool, tool]
```

The normal single-pass request summarizes older history and the turn prefix together, with the retained suffix visible for continuity and newer corrections. The cut point and verbatim retained messages are unchanged. The oversized-input fallback generates the history summary first and then the turn-prefix summary, and merges them; each processes its chunks chronologically, within its 75% or 25% share of one budget. If the history summary fails or is cancelled, the turn-prefix request is never sent. The turn's original request is also in the user-message record, verbatim.

### Cut Point Rules

Valid cut points are:
- User messages
- Assistant messages
- BashExecution messages
- Custom messages (custom_message, branch_summary)

Volt excludes a candidate context entry when retaining it would exceed the effective message allowance. It always retains the newest indivisible context suffix when no later retained anchor exists, even if that suffix alone exceeds the allowance. In particular, Volt never cuts at tool results: an assistant tool call and its trailing results stay together so compaction advances with a valid continuation.

### CompactionEntry Structure

Defined in [`session-manager.ts`](../src/core/session-manager.ts):

```typescript
interface CompactionEntry {
  type: "compaction";
  id: string;
  parentId: string | null;
  timestamp: string;   // ISO-8601 UTC, e.g. "2026-10-06T12:00:04.000Z"
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  fromHook?: boolean;  // true if provided by extension (legacy field name)
  details?: JsonValue; // implementation-specific JSON data
}

// Default compaction uses this for details (from compaction.ts):
interface CompactionDetails {
  readFiles: string[];     // Complete, cumulative; the summary lists a bounded subset
  modifiedFiles: string[]; // Complete, cumulative; the summary lists a bounded subset
  // Volt rebuilds both from the branch and never reads them back
  requests?: CompactionRequestUsage[]; // Per-request usage from built-in session compaction
  strategyReason?: "native" | "preflight_overflow" | "provider_overflow"; // Why built-in session compaction used its strategy
  tokensAfter?: number;    // Estimated rebuilt context of a built-in compaction
}
```

Extensions can store data from Volt's lossless JSON grammar in `details`. Optional fields must be omitted rather than set to `undefined`; cycles, non-finite numbers, rich objects such as `Map`/`Date`/typed arrays, and shared memory are rejected. The default compaction tracks file operations, but custom extension implementations can use their own plain JSON structure.

See [`prepareCompaction()`](../src/core/compaction/compaction.ts) and [`compact()`](../src/core/compaction/compaction.ts) for the implementation.

## Branch Summarization

### When It Triggers

When you use `/tree` to navigate to a different branch, volt offers to summarize the work you're leaving. This injects context from the left branch into the new branch.

### How It Works

1. **Find common ancestor**: Deepest node shared by old and new positions
2. **Collect entries**: Walk from old leaf back to common ancestor
3. **Prepare with budget**: Include messages up to token budget (newest first)
4. **Generate summary**: Call LLM with structured format
5. **Append entry**: Save `BranchSummaryEntry` at navigation point

```
Tree before navigation:

         ┌─ B ─ C ─ D (old leaf, being abandoned)
    A ───┤
         └─ E ─ F (target)

Common ancestor: A
Entries to summarize: B, C, D

After navigation with summary:

         ┌─ B ─ C ─ D
    A ───┤
         └─ E ─ F ─ [summary of B,C,D] (new leaf)
```

### Cumulative File Tracking

Both compaction and branch summarization track files cumulatively, whether Volt or an extension wrote the earlier summaries. Volt counts the files of a run of entries from:
- The files the `read`, `write`, and `edit` tool calls in its messages touched, including the calls a [`run_code`](settings.md#code-mode) script made
- The `readFiles` and `modifiedFiles` of each branch summary in it

A call counts with the path it ran with, which an extension's [`tool_call`](extensions.md#tool_call) hook may have changed, and not with the path the model gave. Volt records that path as `details.path` on the results of these three tools, after the `tool_result` hooks, and a `run_code` result records it for each call of its script. So:

- A call that was blocked, or rejected before its tool started, is not listed.
- A call that failed once its tool had started is listed: it may have touched its file.
- A call without a result, for example because Volt stopped while it ran, is listed with the path the model gave.
- A result without a recorded path, as in sessions from before Volt recorded it, lists the path the model gave if the call succeeded. If it failed, nothing is listed: it may have been blocked. A result also has no recorded path when a hook replaced its `details` with a string, number, or array.

A compaction counts the whole branch before its boundary, including the history earlier compactions summarized: that history stays on the branch, so no compaction needs to record it. A branch summary counts every entry of the branch it leaves, including entries too old to fit the summary request, and records the result on its entry: the branch it leaves is not part of the new branch, and forks and imports do not copy it.

### BranchSummaryEntry Structure

Defined in [`session-manager.ts`](../src/core/session-manager.ts):

```typescript
interface BranchSummaryEntry {
  type: "branch_summary";
  id: string;
  parentId: string | null;
  timestamp: string;   // ISO-8601 UTC
  summary: string;
  fromId: string;      // The entry the summary attaches to (its parentId), or "root"
  readFiles: string[];     // Files the branch left behind only read, sorted
  modifiedFiles: string[]; // Files the branch left behind wrote or edited, sorted
  fromHook?: boolean;  // true if provided by extension (legacy field name)
  details?: JsonValue; // implementation-specific JSON data
}
```

Volt records `readFiles` and `modifiedFiles` on every branch summary, including an extension's. As with compaction, extensions can store custom lossless JSON data in `details`; built-in branch summarization stores none.

See [`collectEntriesForBranchSummary()`](../src/core/compaction/branch-summarization.ts), [`prepareBranchEntries()`](../src/core/compaction/branch-summarization.ts), and [`generateBranchSummary()`](../src/core/compaction/branch-summarization.ts) for the implementation.

## Summary Format

A compaction checkpoint is the generated text followed by blocks the host composes from the branch itself:

```markdown
## Goal
[What the user is trying to accomplish]

## Constraints, Preferences & Authorization
- [Requirements, preferences, and limits on what is authorized]

## Key Decisions
- **[Decision]**: [Rationale]. Replaced decisions are marked superseded

## Failed Approaches
- [What was tried, how it failed, and why not to repeat it]

## History
- [One line per completed phase of work, oldest first]

## Progress
### Done
- [x] [Verified completed work and its evidence]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues, if any]

## Next Steps
1. [What should happen next]

## Critical Context
- [Exact data needed to continue]

<user-messages>
The user's earlier messages, verbatim and oldest first. ...
(1) The first request, as the user wrote it
[... 4 earlier messages omitted ...]
(6) A later correction
</user-messages>

<modified-files>
path/to/changed.ts
</modified-files>

<read-files>
path/to/file1.ts
</read-files>
```

The generated text is rewritten on every compaction, not appended to. The durable sections (goal, constraints and authorization, key decisions, failed approaches) carry forward with their wording intact unless superseded, `## History` keeps one line per completed phase, and the current-state sections are rewritten from scratch. When space is short, the model shortens Critical Context, then Progress details, then older History lines, and never drops the goal, authorization limits, current constraints or latest decisions.

The host-owned blocks never pass through a model, so repeated compactions cannot erode them:

- **`<user-messages>`**: the user's messages from the whole branch before the retained suffix, including history earlier compactions already summarized. The first message is always kept; then the newest ones, within at most 4,096 tokens or 2% of the context window, and at least 1,024 characters. Each keeps up to 2,000 characters, and images appear as `[image]`. Newer messages, the retained conversation, and recorded decisions take precedence over older ones.
- **`<modified-files>`, then `<read-files>`**: within 8,192 characters or 5% of the context window, counting the paths that do not fit. `details` keeps the complete lists.

The two blocks share one budget, filled in that order, so on small windows, where the user-message record's 1,024-character minimum exceeds its share, the file lists get only what the record leaves. Every installed checkpoint gets these blocks for its own boundary, including an extension's custom summary; blocks a summary already ends with are replaced, not repeated.

A fallback request reuses the previous checkpoint without these blocks; the host rebuilds them. These blocks and the chunked fallback are built from the saved session, not from what [`context`](extensions.md#context) hooks return: a hook shapes each request's view of the conversation and is not a redaction boundary. Branch summaries keep their own structure: Goal, Constraints & Preferences, Progress, Key Decisions, Next Steps, Critical Context, then `<read-files>` and `<modified-files>`.

### Message Serialization

The normal compaction path keeps the full native message history and signatures unchanged through the configured context/conversion pipeline. Its appended scope instruction includes only a bounded text reference to the start of the retained suffix, not a serialized replacement for the history. The chunked fallback and branch summarization serialize their source messages to text via [`serializeConversation()`](../src/core/compaction/utils.ts):

```
[User]: What they said
[Assistant thinking]: Internal reasoning
[Assistant]: Response text
[Assistant tool calls]: read(path="foo.ts"); edit(path="bar.ts", ...)
[Tool result]: Output from tool
```

This prevents the model from treating it as a conversation to continue.

Tool results are truncated to 2000 characters during serialization. Content beyond that limit is replaced with a marker indicating how many characters were truncated. This keeps summarization requests within reasonable token budgets, since tool results (especially from `read` and `bash`) are typically the largest contributors to context size.

## Custom Summarization via Extensions

Extensions can intercept and customize both compaction and branch summarization. See [`extensions/types.ts`](../src/core/extensions/types.ts) for event type definitions. Volt validates and owns custom summaries before appending an entry or moving the branch leaf. Invalid details fail the operation without committing a compaction or tree-navigation mutation. Each `session_before_compact` and `session_before_tree` handler receives its own copy of the event's `preparation` (and of `branchEntries` for compaction): changing it affects neither the summary Volt generates nor later handlers. To change the summary, return one.

### session_before_compact

Fired before auto-compaction or `/compact`. Can cancel or provide custom summary. See `SessionBeforeCompactEvent` and `CompactionPreparation` in the types file. Volt appends its user-message record and file lists for the custom summary's boundary, replacing any such blocks the summary already ends with, as it does for a built-in checkpoint (see [Summary Format](#summary-format)). The result passes the same [admission](#admission) as a built-in one: if its rebuilt context would not fit, nothing is committed. Its `firstKeptEntryId` must be a valid boundary: an entry on the branch, no earlier than the messages the previous compaction kept, whose first kept context message is not a tool result (entries that add no context, such as model changes, may precede that message). `preparation.firstKeptEntryId` always qualifies. Any other boundary fails the compaction without committing: `Extension compaction boundary "<id>" ...; original context was kept`. The `compact()` and `generateSummary()` helpers return only the generated text, leaving the host-owned blocks to Volt; they bound it to about 80% of the `reserveTokens` you pass, at four characters per token, and regenerate an oversized summary shorter.

```typescript check extension
volt.on("session_before_compact", async (event, ctx) => {
  const { preparation, branchEntries, customInstructions, reason, willRetry, signal } = event;

  // preparation.messagesToSummarize - messages to summarize
  // preparation.turnPrefixMessages - split turn prefix (if isSplitTurn)
  // preparation.previousSummary - previous compaction summary
  // preparation.fileOps - extracted file operations
  // preparation.tokensBefore - context tokens before compaction
  // preparation.firstKeptEntryId - where kept messages start
  // preparation.settings - compaction settings

  // branchEntries - all entries on current branch (for custom state)
  // reason - "manual" (/compact), "threshold", or "overflow"
  // willRetry - whether the interrupted turn resumes after compaction
  // signal - AbortSignal (pass to LLM calls)

  // Cancel if the request was aborted:
  if (signal.aborted) return { cancel: true };

  // Custom summary:
  return {
    compaction: {
      summary: "Your summary...",
      firstKeptEntryId: preparation.firstKeptEntryId,
      tokensBefore: preparation.tokensBefore,
      details: { /* custom data */ },
    }
  };
});
```

Both `session_before_compact` and `session_compact` carry `reason` and `willRetry`, so extensions can distinguish manual compaction, proactive threshold compaction, and overflow recovery. `willRetry` is true when the interrupted turn resumes after compaction: overflow recovery retries it, and threshold compaction continues a turn that was stopped mid-run or produced an empty length-limited response.

#### Converting Messages to Text

To generate a summary with your own model, convert messages to text using `serializeConversation`:

```typescript check extension
import { convertToLlm, serializeConversation } from "@hansjm10/volt-coding-agent";

volt.on("session_before_compact", async (event, ctx) => {
  const { preparation } = event;
  
  // Convert AgentMessage[] to Message[], then serialize to text
  const conversationText = serializeConversation(
    convertToLlm(preparation.messagesToSummarize)
  );
  // Returns:
  // [User]: message text
  // [Assistant thinking]: thinking content
  // [Assistant]: response text
  // [Assistant tool calls]: read(path="..."); bash(command="...")
  // [Tool result]: output text

  // Use the configured model, falling back to built-in compaction if unavailable.
  if (!ctx.model) return;
  const response = await ctx.modelRegistry.client.complete(ctx.model, {
    systemPrompt: "Summarize the conversation, preserving decisions and outstanding work.",
    messages: [{ role: "user", content: conversationText, timestamp: Date.now() }],
  }, { signal: event.signal });
  if (response.stopReason !== "stop") return;
  const summary = response.content.filter(part => part.type === "text").map(part => part.text).join("\n");
  if (!summary.trim()) return;

  return {
    compaction: {
      summary,
      firstKeptEntryId: preparation.firstKeptEntryId,
      tokensBefore: preparation.tokensBefore,
    }
  };
});
```

See [custom-compaction.ts](../examples/extensions/custom-compaction.ts) for a complete example using a different model.

### session_before_tree

Fired before `/tree` navigation. Always fires regardless of whether user chose to summarize. Can cancel navigation or provide custom summary. Volt records the files of the branch left behind on a custom summary's entry, as it does for its own (see [Cumulative File Tracking](#cumulative-file-tracking)); it does not change the summary text.

```typescript check extension
volt.on("session_before_tree", async (event, ctx) => {
  const { preparation, signal } = event;

  // preparation.targetId - where we're navigating to
  // preparation.oldLeafId - current position (being abandoned)
  // preparation.commonAncestorId - shared ancestor
  // preparation.entriesToSummarize - entries that would be summarized
  // preparation.userWantsSummary - whether user chose to summarize

  // Cancel navigation entirely:
  if (signal.aborted) return { cancel: true };

  // Provide custom summary (only used if userWantsSummary is true):
  if (preparation.userWantsSummary) {
    return {
      summary: {
        summary: "Your summary...",
        details: { /* custom data */ },
      }
    };
  }
});
```

See `SessionBeforeTreeEvent` and `TreePreparation` in the types file.

## Settings

Configure compaction in `~/.volt/agent/settings.json` or `<project-dir>/.volt/settings.json`:

```json
{
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384,
    "keepRecentTokens": 20000
  }
}
```

| Setting | Default | Description |
|---------|---------|-------------|
| `enabled` | `true` | Enable auto-compaction |
| `reserveTokens` | `16384` | Tokens a compacted context leaves for the next response; the trigger also reserves room for the native compaction request |
| `keepRecentTokens` | `20000` | Maximum recent message tokens to keep; active tool definitions can lower the effective budget |
| `modelThresholds` | `{}` | Absolute token thresholds keyed by exact `provider/model-id`; `0` or omitted uses the context-limit default |

Disable auto-compaction with `"enabled": false`. You can still compact manually with `/compact`.
