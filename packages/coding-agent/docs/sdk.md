> volt can help you use the SDK. Ask it to build an integration for your use case.

# SDK

The SDK provides programmatic access to volt's agent capabilities. Use it to embed volt in other applications, build custom interfaces, or integrate with automated workflows.

**Example use cases:**
- Build a custom UI (web, desktop, mobile)
- Integrate agent capabilities into existing applications
- Create automated pipelines with agent reasoning
- Build custom tools that spawn sub-agents
- Test agent behavior programmatically

See [examples/sdk/](../examples/sdk/) for working examples from minimal to full control.

## Quick Start

```typescript check
import { AuthStorage, createAgentSession, ModelRegistry, SessionManager } from "@hansjm10/volt-coding-agent";

// Set up credential storage and model registry
const authStorage = AuthStorage.create();
const modelRegistry = ModelRegistry.create(authStorage);

const { session } = await createAgentSession({
  sessionManager: SessionManager.inMemory(),
  authStorage,
  modelRegistry,
});

try {
  session.subscribe((event) => {
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      process.stdout.write(event.assistantMessageEvent.delta);
    }
  });

  await session.prompt("What files are in the current directory?");
} finally {
  session.dispose();
  await session.waitForClosed();
}
```

## Installation

```bash
npm install @hansjm10/volt-coding-agent
```

The SDK is included in the main package. No separate installation needed.

## Core Concepts

### createAgentSession()

The main factory function for a single `AgentSession`.

`createAgentSession()` uses a `ResourceLoader` to supply extensions, skills, prompt templates, themes, and context files. If you do not provide one, it uses `DefaultResourceLoader` with standard discovery.

```typescript check
import { createAgentSession } from "@hansjm10/volt-coding-agent";

const { session } = await createAgentSession();
```

Or supply options to start a Plan-mode session without persisting its log:

```typescript check
import { createAgentSession, SessionManager } from "@hansjm10/volt-coding-agent";

const { session } = await createAgentSession({
  tools: ["read", "bash"],
  agentMode: "plan",
  sessionManager: SessionManager.inMemory(),
});
```

`agentMode` defaults to `"build"`. A new Plan-mode session exposes only read-only exploration and native checklist tools; persisted branches restore their own planning state.

Passing `sessionManager` transfers its ownership to `createAgentSession()` immediately. On success, dispose the returned session and await `session.waitForClosed()`. If setup fails, the factory closes the consumed manager but retains any committed session row; do not reuse the manager object. Open its `SessionReference` again when another live manager is needed.

`createAgentSession()` opens the session with `await AgentSession.create(config)`; the `AgentSession` constructor is private. The session runs on the conversation kernel from `@hansjm10/volt-agent-core`, which serves the session's log for the session's whole life and is its only writer until the session is disposed.

### AgentSession

The session manages agent lifecycle, message history, model state, compaction, and event streaming. Its state is the fold of its session log: the model, thinking level, Fast mode, plan, and queued input are read from committed entries, and every change commits an entry before the session reports it.

```typescript
interface AgentSession {
  // Send a prompt and wait for completion
  prompt(text: string, options?: PromptOptions): Promise<void>;

  // Queue input; resolves once the input is saved to the queue
  steer(text: string, images?: ImageContent[], clientMessageId?: string): Promise<void>;
  followUp(text: string, images?: ImageContent[], clientMessageId?: string): Promise<void>;
  clearQueue(): Promise<{ steering: string[]; followUp: string[] }>;
  pendingMessageCount: number; // queued steering and follow-up input

  // Run a user shell command (`!`); extensions' user_bash hooks see it first
  runUserBash(command: string, options?: { excludeFromContext?: boolean; operations?: BashOperations }): Promise<BashResult>;

  // Send lossless JSON custom data
  sendCustomMessage<T>(message: CustomMessageInput<T>, options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" }): Promise<void>;

  // Subscribe to events (returns unsubscribe function)
  subscribe(listener: (event: AgentSessionEvent) => void): () => void;

  // Session identity and log
  sessionRef: SessionReference | undefined; // undefined for in-memory sessions
  sessionId: string;
  sessionManager: SessionManager; // read view of the session's log
  sessionWriter: SessionWriter;   // writes to the log while the session is open
  lost: Promise<Error>;           // resolves if the session loses its log

  // Model control; each change commits an entry to the log
  // source: "cycle" when a model-cycle control stepped to it (extensions' model_select carries it)
  setModel(model: Model, options?: { persistDefault?: boolean; source?: "set" | "cycle" }): Promise<void>;
  setThinkingLevel(level: ThinkingLevel, options?: { persistDefault?: boolean }): Promise<void>;
  setFastModeEnabled(enabled: boolean): Promise<void>;
  getAvailableThinkingLevels(): ThinkingLevel[];

  // Planning
  planningState: PlanningState;
  setAgentMode(mode: "build" | "plan"): Promise<PlanningState>;
  changePlan(planId: string, expectedRevision: number): Promise<PlanningState>;
  discardPlan(planId: string, expectedRevision: number): Promise<PlanningState>;

  // State access
  state: AgentSessionState;
  model: Model | undefined;
  thinkingLevel: ThinkingLevel;
  fastModeEnabled: boolean;
  messages: AgentMessage[];
  isStreaming: boolean; // provider run or session continuation
  isBusy: boolean;      // also includes prompt preflight and standalone session operations

  // Turn policies
  registerTurnPolicy(policy: AgentSessionTurnPolicy): PolicyRegistration<AgentSessionTurnPolicy>;

  // In-place tree navigation within the current session
  navigateTree(targetId: string, options?: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string }): Promise<{ editorText?: string; cancelled: boolean; aborted?: boolean; summaryEntry?: BranchSummaryEntry }>;

  // Compaction
  compact(customInstructions?: string): Promise<CompactionResult>;
  abortCompaction(): void;

  // Abort current operation; queued input is retained unless deliverQueuedMessages is set
  abort(source?: AgentAbortSource, options?: { deliverQueuedMessages?: boolean }): Promise<void>;

  // Cleanup
  dispose(): void;
  waitForClosed(): Promise<void>;
}
```

Always await `setAgentMode()` before reading `planningState`, `agentMode`, or active tools. In particular, a Plan-to-Build transition waits for unrestricted MCP startup and direct-tool restoration before the returned Build state is exposed. Mode and plan-execution transitions are serialized in invocation order: a later `setAgentMode()` applies only after earlier transitions commit. A mode or plan change is refused with an error, and changes nothing, when the conversation moved to another branch before it applied. Selecting a mode drops the session's goal, also when it is the mode the session is already in.

An `AgentSession` serves one log for its whole life. New-session, resume, fork, clone, and import open another conversation in a `ConversationHost` and move the client that asked there (see below). Approving a ready plan also goes through the host, since a `new_session` execution moves the client:

```typescript check
import { type ConversationHost, executePlan, type HostClient } from "@hansjm10/volt-coding-agent";
import type { PlanState } from "@hansjm10/volt-protocol";

// Pass the plan revision the user approved, not a newer one from the host.
function runApprovedPlan(host: ConversationHost, client: HostClient, plan: PlanState, newSession: boolean) {
  return executePlan(host, client, plan.id, plan.revision, newSession ? "new_session" : "retain_context");
}
```

All user plan actions are fenced by the exact plan ID and revision. Repeating an already-approved execution request is idempotent.

Persisted review finding discussions use normal Build tools and Plan-mode research/authoring under the session's grants. Fix requests can be implemented in the discussion, including approved `retain_context` plan execution. Their source-linked identity cannot be replaced, forked/cloned or handed off with `new_session`; reset through the source review instead. Canonical finding outcomes also belong to the source review. These lifecycle boundaries do not restrict code fixes. Trusted host policy supersedes obsolete read-only guidance in resumed discussion context without rewriting history.

### ConversationHost

A `ConversationHost` holds the conversations one process hosts and the clients attached to them. Every mode is built on it: print, JSON, and RPC runs host their conversation in the `volt` process; an interactive `volt` runs its conversations in the [daemon's conversation workers](daemon.md#conversation-workers), processes the daemon supervises that host them in `ConversationHost`s and serve the TUI and paired phones as clients; subagents run in a host of their own. A persisted session is open in one host at a time: a host that opens a session a worker hosts gets `ConversationLockedError` (see [Session Management](#session-management)). A conversation (`HostedConversation`) serves one log for its whole life: its `session`, the cwd-bound `services` the session was created with, its `diagnostics`, its projection feed, and its detached reviews are fixed until it closes.

The host opens every conversation through a `ConversationFactory`. The factory closes over process-global fixed inputs, creates cwd-bound services for the conversation's cwd, resolves session options against those services, and returns the session, the services, and their diagnostics. It borrows cleanup ownership of the session manager from the host until it returns an `AgentSession`; construct and return the session as its final ownership-transferring step.

```typescript check
import {
  type ConversationFactory,
  ConversationHost,
  createAgentSessionFromServices,
  createAgentSessionServices,
  getAgentDir,
  type HostClient,
  openFork,
  openImport,
  openNewSession,
  openStoredSession,
  SessionManager,
} from "@hansjm10/volt-coding-agent";

const factory: ConversationFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
  const services = await createAgentSessionServices({ cwd });
  return {
    ...(await createAgentSessionFromServices({
      services,
      sessionManager,
      sessionStartEvent,
    })),
    services,
    diagnostics: services.diagnostics,
  };
};

const host = new ConversationHost({ factory, agentDir: getAgentDir(), extensionMode: "print" });
const opened = await host.open({
  kind: "adopt",
  sessionManager: await SessionManager.create(process.cwd()),
  cwd: process.cwd(),
});
if (opened.cancelled) throw new Error("cancelled");
const conversation = opened.conversation;

let unsubscribe = conversation.session.subscribe(() => {});
const client: HostClient = {
  id: "sdk",
  anchor: true,
  surface: { onError: (error) => console.error(error.error) },
  move: {
    kind: "in_place",
    onMoved: (to) => {
      unsubscribe();
      unsubscribe = to.session.subscribe(() => {});
    },
  },
};
await host.attach(client, conversation);

await openNewSession(host, client);
const [previous] = await SessionManager.list(process.cwd());
if (previous) await openStoredSession(host, client, previous.ref);
await openFork(host, client, "entry-id"); // before a user message; returns its text as selectedText
await openFork(host, client, "entry-id", { position: "at" }); // clone through this entry
await openImport(host, client, "/path/to/session-snapshot.jsonl");

await host.dispose();
```

`host.open(target, options)` opens a conversation without attaching a client. Targets are `{ kind: "new" }`, `{ kind: "session", ref }`, `{ kind: "fork", source, entryId, position }`, `{ kind: "import", path }`, and `{ kind: "adopt", sessionManager }` for a log the caller already opened, such as the one selected at startup; the host owns an adopted manager from the call.

A client (`HostClient`) has:

- `id`: the client scope its requests run in (`ClientScope.run(id, ...)`), so extension session actions reach the client whose command asked for them
- `anchor`: the conversation closes when its anchor leaves it, whatever other clients remain; otherwise it closes when its last client leaves, or, with the host option `whenUnattached: "keep"` or `{ retainMs }`, stays open until the host closes it
- `remote`: a paired remote device: the conversation's live `presence` counts it, it is never asked the project trust question of a conversation it opens, and the commands it invokes see `ctx.invokedBy` as `"remote"` (every other client's see `"local"`)
- `surface`: the client's session actions (`commandContextActions`) and error listener on the extensions of each conversation it joins. The host attaches it on every join. The first join of a client with a surface binds the conversation's extensions in the host's `extensionMode` (`ctx.mode`) and fires `session_start` once; later clients only add their surface. Errors go to every client. Everything else extensions show is data in the conversation's live state (`live`), themes (`set_theme` directives) and the `request_user_input` tool's questions (`user_input` host requests) included.
- `live`: the client's view of each conversation's live state (`conversation.liveState`), attached on every join before the surface: the extensions' status items, panels, title, notifications, editor text, and themes, running tools' presentations, work, and the host requests (`select`, `confirm`, `input`, `editor`, `form`, and `dialog` dialogs, `editor_text`, `user_input`, `approval`s, MCP authorization, provider sign-ins) of the kinds its `acceptsHostRequest(kind)` takes. The data is [`UiNode`](ui-nodes.md) data and styled text, as RPC clients receive it ([rpc.md](rpc.md#extension-ui)). `apply(update)` receives the current state as a reset when the client joins, then every change; leaving delivers an empty reset. Answer a request with `conversation.liveState.answer(requestId, response, client.id)`: the first valid answer from an attached client that accepts the request's kind wins. A request stays pending when its clients leave, so a client that joins later finds it.
- `move`: how the client follows its structural intents. `{ kind: "in_place", prepare?, onMoved }` moves the client: `prepare(to, from)` runs once it left the source, before it joins `to` and `to`'s extensions start; `onMoved(to, from)` runs once it joined. `{ kind: "redirect", redirect(sessionId, created), hostTarget?, hostsClientMoves?, hostsStoredSessions? }` keeps the client on its conversation and tells it where to reconnect (`created` when the move wrote the target's log). `hostTarget` takes the new, forked, and imported conversations that the moves an extension command starts for the client (`ctx.newSession()`, `ctx.fork()`, `ctx.switchSession()`) open in this host; with `hostsClientMoves`, those the client's own intents open too; with `hostsStoredSessions`, the stored ones a switch resumes, when it takes them. A target opened there runs its `withSession` once a client joined it. Any other target's log is written and closed, and opens wherever the client reconnects. A redirect client that anchors its conversation (the `InProcessConnector`'s) leaves it fenced until the target started, then closes it.
- `recoversInput`: an in-place client replays the durable queued input of each conversation it moves to before anything it runs there

The intents `openNewSession()`, `openStoredSession()`, `openStoredSessionById()`, `openFork()`, and `openImport()` open the target, move the client, then close the source per its anchor. Important behavior:

- They resolve with `{ cancelled: true }` when a source extension cancels (`session_before_switch` or `session_before_fork`), else with `{ cancelled: false, sessionId, seeded }`, where `sessionId` is the conversation the client moved to and `seeded` says whether `withSession` ran (`openFork()` also returns `selectedText` for a fork before a user message).
- The new conversation opens before the source closes: if it fails to open, the intent throws and the client stays on the source.
- Lifecycle order: `session_before_switch` or `session_before_fork` on the source, then the new conversation's `session_start`, then the source's `session_shutdown` (reason `new`, `resume`, or `fork`, with `targetSessionRef`) when it closes. A target that a redirect client reconnects to elsewhere starts there; a source that other clients, or `whenUnattached`, keep open closes later.
- An in-place client, or one that anchors its conversation, may not leave a conversation that is running a turn, a bash command, a session mutation, a goal, or a detached review, or that holds queued durable input. The extension command that asks for the move is the exception: its own durable input is settled as completed before the check. A redirect client that does not anchor its conversation may leave it busy while other clients stay on it, and when the target's log is only written for it.
- One client's intents run one at a time. An intent that waited while the client moved, or while its conversation's branch changed, fails as stale.
- Inside a subagent's conversation (lifetime `owner`) and a review finding discussion, intents reject.
- Event subscriptions belong to one `AgentSession`: re-subscribe in `onMoved`.

`conversation.whileOpen(operation)` runs `operation` against the session and keeps the conversation open until it settles: closing it waits. `conversation.lost` resolves when its session loses its log (see below); close the conversation, which releases its lock.

`AgentSession` owns its manager: `session.dispose()` installs the shutdown fence, and `await session.waitForClosed()` waits for pending writes, closes the session's log, and releases its lock and the SQLite store. `host.close(conversation)` emits `session_shutdown` and does the same for the conversation's session; `host.dispose()` closes every conversation.

### SubagentManager

`SubagentManager` starts isolated child conversations through a `ConversationFactory`, in a `ConversationHost` of its own. The manager attaches one client to each child through the host and reads the child's session directly: `handle.onEvent()` delivers its session events, and `handle.conversation` is the child's conversation, which a protocol client subscribes to for its log. Each child conversation has an `owner` lifetime: no client can move away from it, and it closes when its handle is disposed or, with `retainRuntimeOnDispose`, when the owner that retained it closes it. The manager's client answers no host requests, so a child's extension dialogs resolve to their defaults. Named starts use definitions from `ResourceLoader.getSubagents()`; project definitions are present only when project trust is active.

```typescript check
import {
  type ConversationFactory,
  createAgentSessionFromServices,
  createAgentSessionServices,
  getAgentDir,
  SubagentManager,
} from "@hansjm10/volt-coding-agent";

const cwd = process.cwd();
const agentDir = getAgentDir();

const parentServices = await createAgentSessionServices({ cwd, agentDir });
const childAllowedTools = ["read", "grep", "find", "ls"];

const createRuntime: ConversationFactory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
  const services = await createAgentSessionServices({ cwd, agentDir });
  return {
    ...(await createAgentSessionFromServices({
      services,
      sessionManager,
      sessionStartEvent,
      tools: childAllowedTools,
    })),
    services,
    diagnostics: services.diagnostics,
  };
};

const subagents = new SubagentManager({
  createRuntime,
  cwd,
  agentDir,
  resourceLoader: parentServices.resourceLoader,
  allowedTools: childAllowedTools,
});

const handle = await subagents.startByName("scout");
try {
  const done = handle.waitForEnd();
  await handle.prompt("Find the auth entry points");
  const result = await done;
  const lastMessage = handle.conversation.session.messages.at(-1);
  console.log(result.status, result.error, result.sessionId, lastMessage);
} finally {
  await handle.dispose();
}
```

During normal execution, `waitForEnd()` resolves after the child session settles, including automatic retries, overflow compaction, queued continuations, and child background jobs. Native background delegation keeps parent cancellation and delegation ownership until that work settles. Direct SDK callers using `retainRuntimeOnDispose: true` must abort and drain active child work before disposing the handle; the external owner receives the child's `host` and `conversation` from `onRuntimeCreated` and must eventually close the conversation (`host.close(conversation)`). Retaining a conversation alone does not preserve delegation ownership after direct handle disposal. The result has this contract:

```typescript
interface SubagentResult {
  id: string;
  sessionId: string;
  status: "completed" | "failed" | "cancelled";
  error?: string;
  event: SubagentEndEvent;
}
```

`status` is the authoritative terminal outcome, and `error` supplies terminal failure detail when available. Do not infer the outcome from `event` or its assistant stop reasons: the latest low-level `agent_end` retains attempt history and can contain an error from a retry that was subsequently aborted.

Cancellation remains authoritative while a child is prepared but not yet published. If `handle.abort()` is called or the delegation scope aborts before the first prompt is accepted, a later `handle.prompt()` rejects, rolls back the prepared runtime registration, disposes the handle, and leaves no activity or registry record. Any already committed child session row is retained and remains addressable by its session identity.

Definition-less `start()` children join the session tree exactly like definition-backed ones — they share the session-wide registry, the delegation scope's ceilings, and depth accounting — but they are fail-closed for nested delegation: only a definition can declare an `allowedSubagents` policy, so an unnamed child cannot spawn further subagents.

A manager passed to a session as `subagentToolManager` belongs to that conversation (one conversation per manager): every child it starts is `subagent` work of the conversation (`session.work`), recorded before the child's first prompt, with the child's conversation as its `child`. A stop of the session (`session.abort()`) leaves subagents running; `session.work.cancel(id)` stops one. A subagent running when the conversation closes stays open, suspended, and resumes only when asked (`session.work.resume(id)`, the `resume_work` intent, or the tool's `{ resume }` mode), which reopens the child's log and prompts it to finish its task. `manager.startWork(agent, task)` starts a subagent as conversation work without a tool call; it runs until it ends or is cancelled. A manager that belongs to no conversation records no work.

To expose the built-in `subagent` tool in an SDK-created parent session, pass the manager as `subagentToolManager`. It is active by default when no explicit tool allowlist is provided:

```typescript check
import { createAgentSession, type SubagentManager } from "@hansjm10/volt-coding-agent";

function openParent(subagents: SubagentManager) {
  return createAgentSession({
    subagentToolManager: subagents,
  });
}
```

If you pass `tools`, the allowlist remains strict and must include `subagent` when delegation should stay available:

```typescript check
import { createAgentSession, type SubagentManager } from "@hansjm10/volt-coding-agent";

function openParent(subagents: SubagentManager) {
  return createAgentSession({
    tools: ["subagent", "read", "grep", "find", "ls"],
    subagentToolManager: subagents,
  });
}
```

Root sessions retain compatibility support for single `{ agent: string, task: string }`, parallel `{ tasks: Array<{ agent: string, task: string }> }`, chain `{ chain: Array<{ agent: string, task: string }> }`, list `{ list: true, cursor?: number }`, and follow `{ follow: string }` calls on `subagent`. In a runtime whose `SubagentManager` has a `SubagentRuntimeContext`, `subagent` is spawn-only and the child-only `subagent_registry` tool owns list and follow. It remains registered when depth, child-count, or child-name policy leaves no spawnable definitions. List mode returns up to 50 session-wide registry records per page, newest first by immutable registration sequence, within the aggregate output byte limit; when more records remain it reports a `nextCursor` registration-sequence cursor, so pages stay exact while records change state. Follow mode reuses an existing run by id, waits when it is still running, and prefixes the returned output with an untrusted-data notice because followed runs were prompted elsewhere in the tree.

When the built-in `subagent` tool's manager implements the atomic spawn-confirmation methods — including `SubagentManager` — spawn modes are two-phase. The initial request internally lists the live registry and returns a one-time token without starting a child. Repeating the exact normalized request with `confirm: string` set to that token starts it. Reservations live in the shared session registry, so concurrent identical requests across different branches produce only one token; other callers observe the pending or claimed reservation. Tokens expire after five minutes, are request-bound and one-time. Custom `SubagentToolManager` implementations without the atomic methods retain immediate spawn behavior; direct `SubagentManager.startByName()` calls are unchanged.

Every child of a `SubagentManager` has these limits, whatever its conversation factory passes on:

- `web_fetch` reads only URLs from the child's own successful `web_search` results. It never reads a URL from the child's task, because the parent's model writes the task and could put data into the URL.
- The built-in `display_image`, `present`, and `request_user_input` tools are not offered. An extension's own tool of any of these names is.
- LSP diagnostics that arrive once the child is idle start no further turn.

Custom conversation factories that support nested delegation must construct each child session's manager with the `subagentContext` passed to the `ConversationFactory`, and pass that manager as `subagentToolManager`. Two more things depend on it. With the context, a child connects to eager MCP servers only on first use; without it, the child starts every one of them itself. With the context, a child whose new log names no model leaves the user's default Fast mode aside; without it, the child takes that default. When a start supplies no `sessionManager` and the manager has a `parentSessionManager` whose log names a model, the child's new log starts with the parent's current model, thinking level, and Fast mode. A log the start supplies keeps what it names, and without a `parentSessionManager` (as in the example above) the new log names no model, so the child starts with whatever its factory configures for a new conversation. Pass `subagentContext.unlistedModel` as the child's `model` so a model its log names that the registry does not list, such as a custom model id, runs as the parent runs it instead of falling back; the field is set only when the manager starting the child belongs to a conversation (was passed as `subagentToolManager`). Explicit `tools` and `excludeTools` policies treat `subagent` and `subagent_registry` as separate names; omitting the registry name from an explicit child allowlist disables direct registry calls and its snapshot guidance, but not the spawn tool's internal registry preflight.

Parallel mode accepts up to 8 tasks per call with max concurrency 4, rejects exact duplicate agent/task pairs before starting, keeps result ordering stable, and returns mixed-status details for partial failures. Chain mode runs up to 8 steps sequentially, replaces `{previous}` with the prior successful step output, returns the final successful step output on full success, and stops at the first failed step. Recursive delegation is fail-closed unless `allowedSubagents` is explicit, and every descendant shares the root delegation scope's cancellation signal and accounting. Structural spawn safeguards default to depth 5, 100 starts, and 16 active descendants; exhausting one rejects a new spawn without aborting admitted descendants. Each child runtime receives a wrap-up warning after 80 assistant turns and must return a tool-free final report after its turn 120. A child that tries to keep using tools in that report turn is aborted without affecting parallel siblings. Token, cost, and deadline budgets remain unlimited by default. A host can override the per-runtime thresholds through `SubagentManagerOptions.turnLimits` and tree-wide aggregate limits through `SubagentManagerOptions.delegationLimits`; every field accepts `Number.POSITIVE_INFINITY` explicitly, and setting per-runtime `maxTurns` to it without `warnAtTurns` disables both default turn stages. An unset `warnAtTurns` otherwise clamps to `min(80, maxTurns)` so a smaller explicit cap keeps a consistent warning stage, and an explicit `warnAtTurns` above a finite `maxTurns` is rejected instead of silently never firing. Model-visible output is capped at 50 KB per task/step and 100 KB in aggregate for parallel and list modes. Details payloads retain at most 100 task entries per snapshot with one shared aggregate output-text byte budget — omitted entries are counted in `summary.omittedTasks` and full output stays reachable through child sessions and the registry — so details stay well under remote frame limits regardless of future cap changes; tool details also store the final tree-budget snapshot.

For example, an SDK host can customize the staged turn limits and opt into other finite tree-wide consumption budgets:

```typescript check
import { SubagentManager, type SubagentManagerOptions } from "@hansjm10/volt-coding-agent";

function createBudgetedSubagents(options: SubagentManagerOptions) {
  return new SubagentManager({
    ...options,
    turnLimits: {
      warnAtTurns: 200,
      maxTurns: 250,
    },
    delegationLimits: {
      maxTotalTokens: 2_000_000,
      maxTotalCostUsd: 25,
      maxDurationMs: 30 * 60 * 1000,
    },
  });
}
```

Crossing a configured token, cost, or deadline budget aborts that delegation tree and its active descendants. Each child's turn budget instead requests its final report at `maxTurns`; refusing that report by requesting another tool aborts only that child.

### Background jobs

`AgentSession` augments its native `bash` and `subagent` tools with `background: true` and provides a `jobs` control tool. Include `jobs` in explicit tool allowlists when background work is needed. Standalone tool factories and custom/extension execution overrides are not automatically detached.

The initial subagent confirmation preflight remains synchronous. A confirmed single, parallel, or chain spawning call can return a job ID before children finish. The `jobs` tool supports `list`, `read`, `wait`, and `cancel`; `read` and `wait` return bounded, non-consuming snapshots. See [Background jobs](usage.md#background-jobs) for arguments and limits.

Jobs are `job` work items of the conversation (`session.work`, the conversation's work registry; `session.jobs` reads and controls its jobs). `session.waitForIdle()` reports foreground settlement but does not wait for still-running jobs. `session.work.running()` lists the work this runtime runs, cancelling work included, and `session.work.busy()` says whether any of it runs (not merely awaiting approval); `session.work.waitForIdle()` joins every executor without cancellation. A hosted conversation's single activity check is `HostedConversation.isActive()` (an operation holds it, work runs, or a `whileOpen` hold is pending), with `waitForIdle()` to join what made it active; a daemon worker keeps a detached conversation open while it is active, and a client that moves in place or anchors the conversation may not leave it while it is active. `session.abort()` cancels both foreground and running work (subagents, reviews, approved host actions, and extension work whose kind restricts remote clients excepted) and joins cleanup. `dispose()` synchronously fences new jobs; `waitForClosed()` joins their cleanup, and a job still running then ends `interrupted`. Running jobs block reload, tree navigation, and Plan entry. Compaction keeps their IDs valid. A completed or failed job queues a notice that resumes an idle conversation and otherwise enters the next request; cancelled and interrupted jobs never notify.

Host policies registered with `session.registerTurnPolicy({ nextAction })` return `undefined` for no change, `{ type: "stop" }` for explicit termination, or `{ type: "pause" }` for a resumable interruption. Returning `context.defaultAction` is an explicit override, not a no-op. A turn that ends on a policy stop, a tool stop, or a forced final response fences the notices of the jobs it started, including still-running workers, without cancelling them or discarding output; newly launched jobs notify as usual. Ordinary completion and compaction pauses preserve notices.

While `session.abort()` drains cleanup, a shared admission gate prevents new foreground turns, continuations, compaction/tree operations, and native Bash/subagent work. This includes custom messages with `triggerTurn: true` when they would start a turn. Pending reservations cannot restart after the gate reopens. Queue storage, non-triggering custom messages, and job inspection remain available. Admission reopens after cleanup settles, even when abort reports a cleanup error; disposal keeps it closed permanently.

A job's start and result are recorded in the conversation's log, so a finished job's output stays readable by ID after a restart; a job running when the runtime stops ends `interrupted` when the conversation opens again. A remote transport disconnect does not cancel jobs while the host runtime is retained.

Protocol clients see jobs as `job` work items in their fold, follow a running job through the live `work/<workId>` value, read its output with the `work_output` query, and cancel it with the `cancel_work` intent. See [RPC mode](rpc.md#live-lane).

Native `tool_result` hooks run once for actual background completion rather than for the start acknowledgement. Completion hooks receive the job's abort signal through `ctx.signal`. Live output is available through `jobs` before completion hooks; `jobs` result hooks can inspect or transform those reads. Keep asynchronous completion hooks cancellation-aware and avoid assuming they run during a foreground model turn.

### LSP health and outcomes

`session.getLspStatus()` returns an on-demand snapshot with `enabled`, `workspaceRoot`, configured/per-root `servers`, and optional `traceFile`. Disabled and unused servers remain inspectable; reading status never starts a server, probes an executable, or offers an install. Per-root state distinguishes idle from failed and process startup from initialized readiness. Version, capability, coverage, recent error, and operation/latency evidence may be unknown until an operation runs.

The model-facing `lsp` action `status` accepts optional `path`; all other actions require a path. Normal tool allowlists/exclusions still apply. Status is a read in Plan mode; rename/fix remain writes, and Plan never permits automatic installation.

Explicit LSP tool results and automatic edit/write diagnostics carry `details.lsp`: bounded operation identity, trigger/action, completion time, outcome/reason, language/server, duration/cold-start timing, diagnostic/result counts, freshness, and source. Prefer this evidence over parsing human-readable text. Explicit failures set the normal `isError` flag; diagnostic failure never turns a successful edit/write into a failed mutation. No-publication timeouts are not clean results. RPC clients continue to use the existing tool-result error projection.

See [LSP](lsp.md) for exact fields, TypeScript >=7 repair consent, Swift coverage limits, and the offline `volt lsp audit` command. Headless hosts do not install automatically; eligible interactive/RPC hosts must obtain explicit consent for reviewed built-in repairs.

### Prompting and Message Queueing

`PromptOptions` controls prompt expansion, queueing behavior while streaming, and prompt preflight notifications:

```typescript
interface PromptOptions {
  expandPromptTemplates?: boolean;
  images?: ImageContent[];
  streamingBehavior?: "steer" | "followUp";
  source?: InputSource;
  preflightResult?: (success: boolean) => void;
}
```

`preflightResult` is called once per `prompt()` invocation:

- `true` when the prompt was accepted, queued, or handled immediately
- `false` when prompt preflight rejected before acceptance

It fires before `prompt()` resolves. `prompt()` still resolves only after the full accepted run finishes, including retries. Failures after acceptance are reported through the normal event and message stream, not through `preflightResult(false)`.

The `prompt()` method handles prompt templates, extension commands, and message sending:

```typescript check
import { readFile } from "node:fs/promises";
import { createAgentSession } from "@hansjm10/volt-coding-agent";

const { session } = await createAgentSession();

// Basic prompt (when not streaming)
await session.prompt("What files are here?");

// With images
await session.prompt("What's in this image?", {
  images: [{ type: "image", data: await readFile("image.png", "base64"), mimeType: "image/png" }],
});

// During streaming: must specify how to queue the message
await session.prompt("Stop and do this instead", { streamingBehavior: "steer" });
await session.prompt("After you're done, also check X", { streamingBehavior: "followUp" });
```

**Behavior:**
- **Extension commands** (e.g., `/mycommand`): Execute immediately, even during streaming. They manage their own LLM interaction via `volt.sendMessage()`.
- **File-based prompt templates** (from `.md` files): Expanded to their content before sending or queueing.
- **During streaming without `streamingBehavior`**: Throws an error. Use `steer()` or `followUp()` directly, or specify the option.
- **`preflightResult(true)`**: Means the prompt was accepted, queued, or handled immediately.
- **`preflightResult(false)`**: Means preflight rejected before acceptance.

For explicit queueing during streaming:

```typescript check session
// Queue a steering message for delivery after the current assistant turn finishes its tool calls
await session.steer("New instruction");

// Queue a follow-up, delivered only when the agent has no more tool calls or steering messages
await session.followUp("After you're done, also do this");
```

Both `steer()` and `followUp()` expand file-based prompt templates but error on extension commands (extension commands cannot be queued). They resolve once the input is saved to the queue, not when it is delivered. A steer or follow-up sent while the session is idle starts a turn.

Every prompt, steer, follow-up, and queued extension message is a durable client input in the session log. Pass a `clientMessageId` to make a resubmission idempotent; input sent without one gets a `local-` identity. The queue is read from the log: `queue_update` events list the queued steering and follow-up input as `{ clientMessageId, text }` whenever the queue changes (a protocol client reads it from its client fold's `queue`), `pendingMessageCount` counts it, and input still queued when the process exits is recovered when the session is reopened. `clearQueue()` withdraws every queued input durably and returns the text of the user input it withdrew; the input leaves the queue once that is recorded, and when it cannot be, `clearQueue()` rejects and the queue stays as it was; a `client_input_outcome` event with reason `queue_cleared` reports each identified input it withdrew. The queue holds at most 128 inputs, extension messages included. To inspect recoverable input without opening a session, use `clientInputRecovery(sessionManager.getConversationState())` from `@hansjm10/volt-agent-core`; its `records` are the queued inputs.

### Host inference accounting

`createAgentSession({ inferenceAccounting })` accepts an awaited host-only metadata sink. It is used by isolated review sessions and also observes their compaction requests. The callback receives the selected model after auth resolution and returns `{ observe(usage, sequence, terminal, response): Promise<void> }`. `observe` receives cumulative usage snapshots, stream sequence, whether the attempt is terminal, and whether a terminal assistant response was observed (rather than a thrown request/stream failure). Replace earlier snapshots for that request; do not add them. The hook receives no prompt or response content.

The admission callback finishes before provider dispatch. Observer promises are awaited; unlike `session.subscribe` listeners, rejection fails inference. Hosts must preserve request identity, bound retained metadata, and drain writes before reporting durable completion. Provider-internal HTTP retries are not separate admissions. An admitted request interrupted before dispatch is still a pending host attempt, not proof of a provider charge. Ordinary automatic session naming is outside this hook; isolated review sessions use deterministic names to avoid those cosmetic calls.

`Usage.availability` distinguishes complete, partial, and unavailable provider reporting; absent metadata remains unknown. Preserve partial counters on failure instead of claiming zero. Model-priced estimates are not invoices or subscription charges. This hook does not persist anything by itself or enable a general billing service.

### Session state

`AgentSession` exposes an owned, read-only runtime snapshot through `session.state`. The model, thinking level, Fast mode, and plan come from the session log: `setModel()`, `setThinkingLevel()`, and `setFastModeEnabled()` commit an entry and resolve after it commits. Read the current values from the session instead of keeping your own copy. Mutate the session only through its explicit methods.

```typescript check session
import { getModel } from "@hansjm10/volt-ai";

// Access current state
const state = session.state;

// state.messages: AgentMessage[] - conversation history
// state.model: Model - current model
// state.thinkingLevel: ThinkingLevel - current thinking level
// state.systemPrompt: string - system prompt
// state.tools: AgentTool[] - available tools
// state.streamingMessage?: AgentMessage - current partial assistant message
// state.errorMessage?: string - latest assistant error

// Change the model and thinking level; each commits an entry to the session log
const model = getModel("openai", "gpt-5.4");
if (model) await session.setModel(model);
await session.setThinkingLevel("high");
await session.setFastModeEnabled(true);

// Change the active tool projection
session.setActiveToolsByName(["read", "bash"]);

// Wait for the full session prompt transaction to settle
await session.waitForIdle();
```

`session.waitForIdle()` includes prompt preflight, retries, compaction, and queued continuations. `session.waitForNotBusy()` waits until `session.isBusy` is false, which also covers `!` commands, extension commands, and reload; do not await it from inside an extension command. `session.dispose()` installs the close fence synchronously; call `await session.waitForClosed()` outside callbacks when teardown must fully drain.

### Events

Subscribe to events to receive streaming output and lifecycle notifications. Volt snapshots the listener list and gives every listener the same deeply frozen JSON-data snapshot, typed `DeepReadonly<AgentSessionEvent>` (`DeepReadonly` comes from `@hansjm10/volt-ai`); build your own values from an event instead of changing it. Writing to an event throws, and neither that nor throwing synchronously or returning a rejected promise can affect session state or suppress later listeners. Listener promises are observed only to contain rejection; they do not delay session work.

The source event is validated and owned even when there are no listeners. Public custom-message inputs, finalized messages, and tool final/update results are validated before acceptance, so invalid producer data fails explicitly instead of silently dropping an event. Accepted event and persisted values are limited to `null`, booleans, strings, finite numbers other than negative zero, dense arrays, and ordinary plain objects with enumerable string-keyed data properties. Omit absent optional properties. `undefined`, cycles, sparse/accessor/symbol-keyed objects, custom prototypes, `Map`, `Set`, `Date`, typed arrays, buffers, `ArrayBuffer`, `SharedArrayBuffer`, and other rich objects are rejected; convert them to plain JSON representations first.

```typescript check session
session.subscribe((event) => {
  switch (event.type) {
    // Streaming text from assistant
    case "message_update":
      if (event.assistantMessageEvent.type === "text_delta") {
        process.stdout.write(event.assistantMessageEvent.delta);
      }
      if (event.assistantMessageEvent.type === "thinking_delta") {
        // Thinking output (if thinking enabled)
      }
      break;
    
    // Tool execution
    case "tool_execution_start":
      console.log(`Tool: ${event.toolName}`);
      break;
    case "tool_execution_update":
      // Streaming tool output
      break;
    case "tool_execution_end":
      console.log(`Result: ${event.isError ? "error" : "success"}`);
      break;
    
    // Message lifecycle
    case "message_start":
      // New message starting
      break;
    case "message_end":
      // Message complete
      break;
    
    // Agent lifecycle
    case "agent_start":
      // Agent started processing prompt
      break;
    case "agent_end":
      // Agent run finished (event.messages contains new messages).
      // A retry or compaction/queued continuation may still follow.
      break;
    case "agent_settled":
      // Foreground prompt settled. Outstanding background jobs may later resume the session.
      break;
    
    // Turn lifecycle (one LLM response + tool calls)
    case "turn_start":
      break;
    case "turn_end":
      // event.message: assistant response
      // event.toolResults: tool results from this turn
      break;
    
    // Session events (queue, compaction, retry)
    case "queue_update":
      // { clientMessageId, text } entries, read from the session log
      console.log(event.steering, event.followUp);
      break;
    case "compaction_start":
    case "compaction_end":
    case "auto_retry_start":
    case "auto_retry_end":
      break;
  }
});
```

## Options Reference

### Directories

```typescript check
import { createAgentSession, getAgentDir } from "@hansjm10/volt-coding-agent";

const { session } = await createAgentSession({
  cwd: process.cwd(), // default working directory
  agentDir: getAgentDir(), // default global config directory
});
```

`cwd` is used by `DefaultResourceLoader` for:
- Project extensions (`.volt/extensions/`)
- Project skills:
  - `.volt/skills/`
  - `.agents/skills/` in `cwd` and ancestor directories (up to git repo root, or filesystem root when not in a repo)
- Project prompts (`.volt/prompts/`)
- Context files (`AGENTS.md` walking up from cwd)
- Workspace session-store directory selection

`agentDir` is used by `DefaultResourceLoader` for:
- Global extensions (`extensions/`)
- Global skills:
  - `skills/` under `agentDir` (for example `~/.volt/agent/skills/`)
  - `~/.agents/skills/`
- Global prompts (`prompts/`)
- Global context file (`AGENTS.md`)
- Settings (`settings.json`)
- Custom models (`models.json`)
- Credentials (`auth.json`)
- The default SQLite session store (`sessions/sessions.sqlite`), shared by every working directory

When you pass a custom `ResourceLoader`, `cwd` and `agentDir` no longer control resource discovery. `agentDir` still selects the default session store, and `cwd` still sets the new session's directory and tool path resolution.

### Model

```typescript check
import { getModel } from "@hansjm10/volt-ai";
import { AuthStorage, createAgentSession, ModelRegistry } from "@hansjm10/volt-coding-agent";

const authStorage = AuthStorage.create();
const modelRegistry = ModelRegistry.create(authStorage);

// Find specific built-in model (doesn't check if API key exists)
const opus = getModel("anthropic", "claude-opus-4-5");
const haiku = getModel("anthropic", "claude-haiku-4-5");
if (!opus || !haiku) throw new Error("Model not found");

// Find any model by provider/id, including custom models from models.json
// (doesn't check if API key exists)
const customModel = modelRegistry.find("my-provider", "my-model");

// Get only models that have valid API keys configured
const available = await modelRegistry.getAvailable();

const { session } = await createAgentSession({
  model: opus,
  thinkingLevel: "medium", // off, minimal, low, medium, high, xhigh, max
  
  // Models for cycling (Ctrl+P in interactive mode)
  scopedModels: [
    { model: opus, thinkingLevel: "high" },
    { model: haiku, thinkingLevel: "off" },
  ],
  
  authStorage,
  modelRegistry,
});
```

If no model is provided:
1. Tries to restore from session (if continuing)
2. Uses default from settings
3. Falls back to first available model

The session's model and thinking level come from its log. A configured or selected model or thinking level that the branch does not name is committed as a `model_change` or `thinking_level_change` entry when the session opens. A resumed session whose model has no credentials commits its fallback model and reports it in `modelFallbackMessage`.

> See [examples/sdk/02-custom-model.ts](../examples/sdk/02-custom-model.ts)

### API Keys and OAuth

API key resolution priority (handled by AuthStorage):
1. Runtime overrides (via `setRuntimeApiKey`, not persisted)
2. Stored credentials in `auth.json` (API keys or OAuth tokens)
3. Environment variables (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, etc.)
4. Fallback resolver (for custom provider keys from `models.json`)

```typescript check
import { AuthStorage, createAgentSession, ModelRegistry, SessionManager } from "@hansjm10/volt-coding-agent";

// Default: uses ~/.volt/agent/auth.json and ~/.volt/agent/models.json
const authStorage = AuthStorage.create();
const modelRegistry = ModelRegistry.create(authStorage);

const { session } = await createAgentSession({
  sessionManager: SessionManager.inMemory(),
  authStorage,
  modelRegistry,
});

// Runtime API key override (not persisted to disk)
authStorage.setRuntimeApiKey("anthropic", "sk-my-temp-key");

// Custom auth storage location
const customAuth = AuthStorage.create("/my/app/auth.json");
const customRegistry = ModelRegistry.create(customAuth, "/my/app/models.json");

const { session: customSession } = await createAgentSession({
  sessionManager: SessionManager.inMemory(),
  authStorage: customAuth,
  modelRegistry: customRegistry,
});

// No custom models.json (built-in models only)
const simpleRegistry = ModelRegistry.inMemory(authStorage);
```

> See [examples/sdk/09-api-keys-and-oauth.ts](../examples/sdk/09-api-keys-and-oauth.ts)

### System Prompt

Use a `ResourceLoader` to override the system prompt:

```typescript check
import { createAgentSession, DefaultResourceLoader, getAgentDir } from "@hansjm10/volt-coding-agent";

const loader = new DefaultResourceLoader({
  cwd: process.cwd(),
  agentDir: getAgentDir(),
  systemPromptOverride: () => "You are a helpful assistant.",
});
await loader.reload();

const { session } = await createAgentSession({ resourceLoader: loader });
```

> See [examples/sdk/03-custom-prompt.ts](../examples/sdk/03-custom-prompt.ts)

### Tools

Specify which built-in tools to enable:

- Built-in tool names: `read`, `bash`, `jobs`, `edit`, `write`, `image_gen`, `display_image`, `present`, `video_read`, `web_search`, `web_fetch`, `grep`, `find`, `ls`, `inspect`, `lsp`, `subagent`, child-only `subagent_registry`, `mcp`, and `run_code`
- Default built-ins: `read`, `bash`, `jobs`, `edit`, `write`, `display_image` (not in subagents or the CLI's text print mode), `present` (ordinary top-level Build turns only), `video_read` when `model.input` includes `"image"`, `web_search`, `web_fetch`, `lsp` (status remains available when LSP is disabled), `image_gen` when an OpenAI Codex model is selected, `subagent` when spawning is available, `subagent_registry` when the manager belongs to a child runtime, and `run_code` when the [`codeMode.enabled`](settings.md#code-mode) setting is on (pass it in `tools` to enable it without the setting)
- `noTools: "all"` disables all tools
- `noTools: "builtin"` disables default built-ins, including `subagent`, while keeping extension and custom tools enabled
- `excludeTools` disables specific built-in, extension, or custom tool names after any `tools` allowlist is applied. The CLI excludes `display_image` and `present` this way in text print mode (`volt -p`), where the user sees only the reply's text. `runPrintMode` itself excludes nothing, so do the same in an SDK program that shows only text

The `edit` tool returns `details.diff` for Volt's TUI display and `details.patch` as a standard unified patch for SDK consumers. The Codex-only `image_gen` tool can read and upload local reference images and write generated PNG files; include it in an explicit `tools` allowlist when an SDK session should retain that authority.

```typescript check
import { createAgentSession, type CreateAgentSessionOptions } from "@hansjm10/volt-coding-agent";

// Pick one tool policy for the session.
const readOnly: CreateAgentSessionOptions = { tools: ["read", "grep", "find", "ls"] };
const selected: CreateAgentSessionOptions = { tools: ["read", "bash", "grep"] };
const recordings: CreateAgentSessionOptions = { tools: ["read", "video_read"] };
const withoutBash: CreateAgentSessionOptions = { excludeTools: ["bash"] };

const { session } = await createAgentSession(readOnly);
```

`display_image` shows progress. After verification, the model may call [`present`](usage.md#final-images) alone with `{ images: [{ path, caption? }] }` to show 1–5 final images. Success triggers `final_response`: one final reply with tools disabled. If the call fails, the model can retry. Include `present` separately in an explicit `tools` allowlist. It is unavailable in Plan mode, during approved plan execution or an active goal, in subagents, in CLI text print mode, and in `run_code` scripts.

[`video_read`](usage.md#inspecting-screen-recordings) is a direct function tool, not a provider-specific video API. Include it in an explicit `tools` list to allow the model to inspect trusted local recordings using FFmpeg and FFprobe on the host's `PATH`. Plan mode requires both `workspace.read` and `process.inspect`. Subagents can use it within their grants; immutable reviews and `run_code` scripts cannot.

A path-only call returns JSON text. With `start_seconds` and `end_seconds`, the result alternates a numbered timestamp and a PNG `ImageContent` for each frame. Keep these blocks in order when rendering or forwarding a result. `details` contains `metadata`, output `width` and `height`, and `timestamps` in seconds (empty for metadata). The session retains the images even when a client hides previews. `images.blockImages` prevents frame extraction and filters earlier images from model requests while set.

#### Tools with Custom cwd

When you pass a custom `cwd`, `createAgentSession()` builds selected built-in tools for that cwd.

```typescript check
import { createAgentSession, SessionManager } from "@hansjm10/volt-coding-agent";

const cwd = "/path/to/project";

const { session } = await createAgentSession({
  cwd,
  tools: ["read", "bash", "grep"], // Omit to use the default tools
  sessionManager: SessionManager.inMemory(cwd),
});
```

> See [examples/sdk/05-tools.ts](../examples/sdk/05-tools.ts)

### Custom Tools

```typescript check
import { Type } from "typebox";
import { createAgentSession, defineTool } from "@hansjm10/volt-coding-agent";

// Inline custom tool
const myTool = defineTool({
  name: "my_tool",
  label: "My Tool",
  description: "Does something useful",
  parameters: Type.Object({
    input: Type.String({ description: "Input value" }),
  }),
  execute: async (_toolCallId, params) => ({
    content: [{ type: "text", text: `Result: ${params.input}` }],
    details: {},
  }),
});

// Pass custom tools directly
const { session } = await createAgentSession({
  customTools: [myTool],
});
```

Use `defineTool()` for standalone definitions and arrays like `customTools: [myTool]`. Inline `volt.registerTool({ ... })` already infers parameter types correctly.

A custom tool's optional `present()` says how its calls look on every client, as `UiNode` data (see [Tool Presentation](extensions.md#tool-presentation)); without one, its calls show the generic presentation. SDK tools are host code, so their presentations' actions may send any intent.

Custom tools passed via `customTools` are combined with extension-registered tools. Extensions loaded by the ResourceLoader can also register tools via `volt.registerTool()`.

Every final tool result and streamed update must satisfy the lossless JSON grammar described under [Events](#events). Invalid final results become explicit failed tool results. An invalid streamed update aborts the linked tool signal, suppresses later updates, waits for tool settlement, and then becomes the explicit failure; callbacks after settlement are ignored.

If you pass `tools`, include each custom or extension tool name you want enabled, for example `tools: ["read", "bash", "my_tool"]`.

> See [examples/sdk/05-tools.ts](../examples/sdk/05-tools.ts)

### Extensions

Extensions are loaded by the `ResourceLoader`. `DefaultResourceLoader` discovers extensions from `~/.volt/agent/extensions/`, `.volt/extensions/`, and the `packages` and `extensionPaths` settings; `extensions.<id>.enabled` decides which of them run (see [Settings](settings.md#extensions)).

```typescript check
import { createAgentSession, DefaultResourceLoader, defineManifest, getAgentDir } from "@hansjm10/volt-coding-agent";

const loader = new DefaultResourceLoader({
  cwd: process.cwd(),
  agentDir: getAgentDir(),
  additionalExtensionPaths: ["/path/to/my-extension.ts"],
  extensionFactories: [
    {
      manifest: defineManifest({ id: "inline-logger", displayName: "Inline Logger" }),
      factory: (volt) => {
        volt.on("agent_start", () => {
          console.log("[Inline Extension] Agent starting");
        });
      },
    },
  ],
});
await loader.reload();

const { session } = await createAgentSession({ resourceLoader: loader });
```

Each entry of `extensionFactories` is an extension's [manifest](extensions.md#manifest) (without `entry`) and its factory; they load after the discovered extensions, and one whose id another extension already has is not loaded. Extensions can register tools, subscribe to events, add commands, and more. See [extensions.md](extensions.md) for the full API.

What extensions show (dialogs, notifications, status items, panels, presentations, and work detail) is data in each conversation's live state and projected entries. An SDK app shows it through a [protocol client](#protocol-clients), or a `HostClient` with a `live` view that answers the host requests it accepts (see [ConversationHost](#conversationhost)).

**Event Bus:** Extensions can communicate via `volt.events`. Pass a shared `eventBus` to `DefaultResourceLoader` if you need to emit or listen from outside:

```typescript check
import { createEventBus, DefaultResourceLoader, getAgentDir } from "@hansjm10/volt-coding-agent";

const eventBus = createEventBus();
const loader = new DefaultResourceLoader({
  cwd: process.cwd(),
  agentDir: getAgentDir(),
  eventBus,
});
await loader.reload();

eventBus.on("my-extension:status", (data) => console.log(data));
```

> See [examples/sdk/06-extensions.ts](../examples/sdk/06-extensions.ts) and [docs/extensions.md](extensions.md)

### Managed extension services

Extensions can use `request_boundary`, `ctx.services`, and `volt.getServicesStatus()` to prepare bounded read-only context. No extension or auxiliary model is enabled by the SDK. See [Managed context preparation](extensions.md#managed-context-preparation) for task ownership, services, and context admission semantics.

`session.registerTurnPolicy(policy)` adds a turn policy to the session's conversation. Policies run after the session's own policy, in registration order: each `beforeToolCall` sees the decision so far on its event (a block is final, and the latest reason wins), and each `nextAction` sees the action so far as `context.defaultAction`. Registration snapshots and freezes the `beforeToolCall` and `nextAction` callbacks. Mutating the original object no longer changes registered behavior. The returned callable `PolicyRegistration` removes the policy; `registration.update(nextPolicy)` replaces its complete callback snapshot in place, and `registration.invalidate()` revokes previous authorization after a closure-state change. Make closure changes and invalidation synchronously, without an intervening await. Updates and removals preserve other registrations and their order. Removed handles cannot update or invalidate.

Tool-policy revisions cover every managed operation, the complete source-validation collection, and final provider admission. Changes during collection or later admission awaits omit optional context with `authority_changed` rather than retrying validation or extending deadlines. Mandatory context continues normally. These controls do not sandbox trusted extensions or later provider payload hooks. Extension call/result policies use the same [registration-handle contract](extensions.md#updating-tool-policies).

Hosts may tighten the default resource ceilings and opt into a bounded first-request preparation wait when constructing a session:

```typescript check
import { createAgentSession } from "@hansjm10/volt-coding-agent";

const { session } = await createAgentSession({
  extensionServicesLimits: {
    perRuntimeTasks: 2,
    perExtensionTasks: 1,
    taskTimeoutMs: 3000,
    maxTaskTimeoutMs: 5000,
    suffixBytes: 8192,
    firstRequestWaitMs: 50, // Default 0; at most 100 ms, shared across extensions.
  },
});
```

All supplied limits must be finite nonnegative integers. Resource ceilings can only tighten defaults; `firstRequestWaitMs` is the exception, with default 0 and maximum 100. Extensions must synchronously request that allowance at the first boundary; configuration alone does not add a delay. Workspace services require active trusted native `read`, `find`, `grep`, or `lsp` implementations. `readSkill` uses an exact native-loaded catalog resource grant and a registered trusted read implementation, without activating general reads. Custom overrides are not silently bypassed. Metadata-only SDK skills have no native file identity and are omitted from the managed catalog; use `DefaultResourceLoader` or the native `loadSkills`/`loadSkillsFromDir` results for resource-backed skills. Managed task completion cannot start model inference; cleanup participates in session teardown. The process-wide ceiling includes revoked callbacks that have not settled.

This is a trusted-extension execution convenience, not a sandbox, provider spending cap, transparent cache, or additional permission for network export. Generic operation diagnostics contain metadata, not source text.

### Skills

```typescript check
import {
  createAgentSession,
  createSyntheticSourceInfo,
  DefaultResourceLoader,
  getAgentDir,
  type Skill,
} from "@hansjm10/volt-coding-agent";

const customSkill: Skill = {
  name: "my-skill",
  description: "Custom instructions",
  filePath: "/path/to/SKILL.md",
  baseDir: "/path/to",
  sourceInfo: createSyntheticSourceInfo("/path/to/SKILL.md", { source: "sdk" }),
  disableModelInvocation: false,
};

const loader = new DefaultResourceLoader({
  cwd: process.cwd(),
  agentDir: getAgentDir(),
  skillsOverride: (current) => ({
    skills: [...current.skills, customSkill],
    diagnostics: current.diagnostics,
  }),
});
await loader.reload();

const { session } = await createAgentSession({ resourceLoader: loader });
```

> See [examples/sdk/04-skills.ts](../examples/sdk/04-skills.ts)

### Context Files

```typescript check
import { createAgentSession, DefaultResourceLoader, getAgentDir } from "@hansjm10/volt-coding-agent";

const loader = new DefaultResourceLoader({
  cwd: process.cwd(),
  agentDir: getAgentDir(),
  agentsFilesOverride: (current) => ({
    agentsFiles: [
      ...current.agentsFiles,
      { path: "/virtual/AGENTS.md", content: "# Guidelines\n\n- Be concise" },
    ],
  }),
});
await loader.reload();

const { session } = await createAgentSession({ resourceLoader: loader });
```

> See [examples/sdk/07-context-files.ts](../examples/sdk/07-context-files.ts)

### Slash Commands

```typescript check
import {
  createAgentSession,
  createSyntheticSourceInfo,
  DefaultResourceLoader,
  getAgentDir,
  type PromptTemplate,
} from "@hansjm10/volt-coding-agent";

const customCommand: PromptTemplate = {
  name: "deploy",
  description: "Deploy the application",
  filePath: "/virtual/prompts/deploy.md",
  sourceInfo: createSyntheticSourceInfo("/virtual/prompts/deploy.md", { source: "sdk" }),
  content: "# Deploy\n\n1. Build\n2. Test\n3. Deploy",
};

const loader = new DefaultResourceLoader({
  cwd: process.cwd(),
  agentDir: getAgentDir(),
  promptsOverride: (current) => ({
    prompts: [...current.prompts, customCommand],
    diagnostics: current.diagnostics,
  }),
});
await loader.reload();

const { session } = await createAgentSession({ resourceLoader: loader });
```

> See [examples/sdk/08-prompt-templates.ts](../examples/sdk/08-prompt-templates.ts)

### Session Management

The default session directory, `getDefaultSessionDir(agentDir?)` (`<agentDir>/sessions`), holds one authoritative `sessions.sqlite` store for every working directory; a custom session directory holds its own. `getDefaultSessionDirPath(agentDir?)` returns the same path without creating it. Persisted sessions use stable references:

```typescript
interface SessionReference {
  readonly sessionDirectory: string;
  readonly storeId: string;
  readonly sessionId: string;
  readonly sessionGeneration: string;
}
```

Persisted factories and store queries are asynchronous. JSONL paths are explicit snapshot imports only.

```typescript check
import { createAgentSession, SessionManager } from "@hansjm10/volt-coding-agent";

// In-memory (no persistence)
const { session } = await createAgentSession({
  sessionManager: SessionManager.inMemory(),
});

session.dispose();
await session.waitForClosed();

// New persistent session
const { session: persisted } = await createAgentSession({
  sessionManager: await SessionManager.create(process.cwd()),
});

// Release its lock before continuing the most recent session.
persisted.dispose();
await persisted.waitForClosed();

const { session: continued, modelFallbackMessage } = await createAgentSession({
  sessionManager: await SessionManager.continueRecent(process.cwd()),
});
if (modelFallbackMessage) {
  console.log("Note:", modelFallbackMessage);
}

continued.dispose();
await continued.waitForClosed();

// Summary-only listing and deep search return SessionInfo objects with stable refs.
// list, search, and continueRecent match exactly this canonical cwd; listAll reads the whole store.
// Search scans extracted searchable text one session at a time.
const currentProjectSessions = await SessionManager.list(process.cwd());
const matchingSessions = await SessionManager.search(process.cwd(), "authentication");
const allSessions = await SessionManager.listAll();
const selectedRef = currentProjectSessions[0]?.ref;

if (selectedRef) {
  const { session: opened } = await createAgentSession({
    sessionManager: await SessionManager.open(selectedRef),
  });
  console.log(opened.sessionId);
  // A session is open for writing in one place at a time; closing it releases its lock.
  opened.dispose();
  await opened.waitForClosed();
}

// Read a session without taking its lock, even while it is open elsewhere.
if (selectedRef) {
  const reader = await SessionManager.openReadOnly(selectedRef);
  try {
    console.log(reader.getEntries().length);
  } finally {
    await reader.closePersistence();
  }
}

// Explicitly import or export a JSONL interchange snapshot
const imported = await SessionManager.importFromJsonl("/path/to/session-snapshot.jsonl");
try {
  const importedRef = imported.getSessionRef();
  if (importedRef) {
    await SessionManager.exportJsonlSnapshot(importedRef, "/path/to/export.jsonl");
  }
} finally {
  await imported.closePersistence();
}
```

New-session, resume, fork, clone, and import of a live session go through a `ConversationHost` (see [ConversationHost](#conversationhost)).

`AgentSession.sessionRef` is the current persisted reference, or `undefined` for an in-memory session. `AgentSession.sessionId` is always available.

A persisted session can be open for writing in only one place at a time, across processes and within one process. `SessionManager.create`, `open`, `continueRecent`, `forkFrom` (for the new session), `importFromJsonl`, and `delete` take the session's lock, and closing the manager (`closePersistence()`, or disposing the session or closing the conversation that owns it) releases it. While another host has the session open they throw `ConversationLockedError` (`code: "conversation_locked"`); that includes a [daemon worker](daemon.md#conversation-workers) hosting it for an interactive TUI or a phone. Attach to such a session with `volt -r` or `volt --session <id>` instead. `SessionManager.openReadOnly` takes no lock and rejects writes. A client's move to another conversation takes the target's lock before the conversation it leaves releases its own.

An OS lock gives no loss signal, so a writer that is no longer the session's only writer finds out when a commit cannot be confirmed: a fence conflict, a missing session, or an outcome that cannot be resolved. The session then ends instead of reloading. `SessionManager.lost`, `AgentSession.lost`, and `HostedConversation.lost` resolve with the error; the session cancels its work and rejects further writes. Close the conversation (which releases the lock), report the error, and reopen the session to continue from what was saved.

**SessionManager: catalog and read view**

`SessionManager` is the session catalog (the static `create`, `open`, `openReadOnly`, `inMemory`, `continueRecent`, `createBranched`, `forkFrom`, `importFromJsonl`, `list`, `search`, `exportJsonlSnapshot`, and `delete`) and a read view of one session's log. A manager holds one session for its whole life; open another manager for another session.

```typescript check
import { SessionManager } from "@hansjm10/volt-coding-agent";

const selectedRef = (await SessionManager.list(process.cwd()))[0]?.ref;
if (!selectedRef) throw new Error("No saved session");
const sm = await SessionManager.open(selectedRef);
try {
  const entries = sm.getEntries();
  const tree = sm.getTree();
  const path = sm.getBranch();
  const leaf = sm.getLeafEntry();
  const id = sm.getLeafId();
  if (!id) throw new Error("Empty session");
  const entry = sm.getEntry(id);
  const children = sm.getChildren(id);
  const label = sm.getLabel(id);

  // The fold of the session's log: leaf, branch context, plan, labels, name, and client inputs
  const state = sm.getConversationState();
  console.log(state.context.messages.length, state.context.model, state.context.thinkingLevel, state.context.fastMode);
} finally {
  await sm.closePersistence();
}
```

`getConversationState()` returns the fold of the session's log from `@hansjm10/volt-agent-core`, an immutable value that a later commit replaces. Its `context` holds the branch's `messages` (with compaction and branch summaries applied), `model`, `thinkingLevel`, and `fastMode`, and its `planning` is `null` until the branch commits a plan state. For log entries outside a session, use `fold` and `buildContext` from `@hansjm10/volt-agent-core`.

**Writing a session: `SessionWriter`**

Sessions are written through a `SessionWriter`, never through `SessionManager` itself:

- Before a session opens, write through `sessionManager.logWriter`: `appendMessage`, `appendCustomEntry`, `appendCustomMessageEntry`, `appendModelChange`, `appendThinkingLevelChange`, `appendFastModeChange`, `appendPlanningState`, `appendSessionInfo`, `appendLabelChange`, `recordStartingGitContext`, `recordPrReviewBinding`, and the structural `appendCompaction`, `branch`, `resetLeaf`, and `branchWithSummary`.
- While an `AgentSession` is open, its conversation is the log's only writer: write through `session.sessionWriter`. The log writer refuses writes meanwhile. Compaction and tree navigation are the session's own operations (`session.compact()`, `session.navigateTree()`).

Code that runs in either phase takes the `SessionWriter` interface; its `sessionManager` is the view it writes. Every write resolves after its entries commit, and the view already holds them; read the entry a model, thinking level, Fast mode, plan, name, or label write appended from `getLeafId()`. Writes run one at a time, reads return committed state only, and entry listeners see an entry only after it commits. A write whose commit rolls back rejects with `SessionAtomicAppendError` and leaves the session unchanged and writable.

```typescript check
import { createAgentSession, SessionManager } from "@hansjm10/volt-coding-agent";

const sm = await SessionManager.create(process.cwd());
await sm.logWriter.appendSessionInfo("Seeded session");
await sm.logWriter.appendMessage({ role: "user", content: [{ type: "text", text: "Context" }], timestamp: Date.now() });

// Copy the branch ending at an entry into a new session beside the source
const branched = await SessionManager.createBranched(sm, sm.getLeafId()!);
await branched.closePersistence();

const { session } = await createAgentSession({ sessionManager: sm });
try {
  await session.sessionWriter.appendLabelChange(session.sessionManager.getLeafId()!, "checkpoint");
} finally {
  session.dispose();
  await session.waitForClosed();
}
```

Callers that directly own a persisted `SessionManager` must await `closePersistence()` before deleting its session directory or exiting; it waits for writes already called and closes the session's log, which releases its lock. Static list, search, context lookup, export, and delete operations release their scoped store ownership before resolving.

> See [examples/sdk/11-sessions.ts](../examples/sdk/11-sessions.ts) and [Session Format](session-format.md)

### Settings Management

```typescript check
import { createAgentSession, SettingsManager, SessionManager } from "@hansjm10/volt-coding-agent";

// Load global and project settings, then override them for this session.
const settingsManager = SettingsManager.create(process.cwd());
settingsManager.applyOverrides({
  compaction: { enabled: false },
  retry: { enabled: true, maxRetries: 5 },
});
const { session } = await createAgentSession({ settingsManager });

// In-memory (no file I/O, for testing)
const { session: testSession } = await createAgentSession({
  settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
  sessionManager: SessionManager.inMemory(),
});

// Custom directories
const { session: customSession } = await createAgentSession({
  settingsManager: SettingsManager.create("/custom/cwd", "/custom/agent"),
});
```

**Static factories:**
- `SettingsManager.create(cwd, agentDir?)` - Load from files
- `SettingsManager.inMemory(settings?)` - No file I/O

**Project-specific settings:**

Settings load from two locations and merge:
1. Global: `~/.volt/agent/settings.json`
2. Project: `<cwd>/.volt/settings.json`

Project overrides global. Nested objects merge keys. Setters modify global settings by default.

**Persistence and error handling semantics:**

- Settings getters/setters are synchronous for in-memory state.
- Setters enqueue persistence writes asynchronously.
- Call `await settingsManager.flush()` when you need a durability boundary (for example, before process exit or before asserting file contents in tests).
- `SettingsManager` does not print settings I/O errors. Use `settingsManager.drainErrors()` and report them in your app layer.

> See [examples/sdk/10-settings.ts](../examples/sdk/10-settings.ts)

## ResourceLoader

Use `DefaultResourceLoader` to discover extensions, skills, prompts, themes, and context files.

```typescript check
import {
  DefaultResourceLoader,
  getAgentDir,
} from "@hansjm10/volt-coding-agent";

const loader = new DefaultResourceLoader({
  cwd: process.cwd(),
  agentDir: getAgentDir(),
});
await loader.reload();

const extensions = loader.getExtensions();
const skills = loader.getSkills();
const prompts = loader.getPrompts();
const themes = loader.getThemes();
const subagents = loader.getSubagents();
const contextFiles = loader.getAgentsFiles().agentsFiles;
```

## Return Value

`createAgentSession()` returns:

```typescript
interface CreateAgentSessionResult {
  // The session
  session: AgentSession;
  
  // Extensions result (for runner setup)
  extensionsResult: LoadExtensionsResult;
  
  // Warning if session model couldn't be restored
  modelFallbackMessage?: string;
}

interface LoadExtensionsResult {
  extensions: Extension[];
  errors: Array<{ path: string; error: string }>;
  runtime: ExtensionRuntime;
}
```

## Complete Example

```typescript check
import { getModel } from "@hansjm10/volt-ai";
import { Type } from "typebox";
import {
  AuthStorage,
  createAgentSession,
  DefaultResourceLoader,
  defineTool,
  ModelRegistry,
  SessionManager,
  SettingsManager,
} from "@hansjm10/volt-coding-agent";

// Set up auth storage (custom location)
const authStorage = AuthStorage.create("/custom/agent/auth.json");

// Runtime API key override (not persisted)
if (process.env.MY_KEY) {
  authStorage.setRuntimeApiKey("anthropic", process.env.MY_KEY);
}

// Model registry (no custom models.json)
const modelRegistry = ModelRegistry.inMemory(authStorage);

// Inline tool
const statusTool = defineTool({
  name: "status",
  label: "Status",
  description: "Get system status",
  parameters: Type.Object({}),
  execute: async () => ({
    content: [{ type: "text", text: `Uptime: ${process.uptime()}s` }],
    details: {},
  }),
});

const model = getModel("anthropic", "claude-opus-4-5");
if (!model) throw new Error("Model not found");

// In-memory settings with overrides
const settingsManager = SettingsManager.inMemory({
  compaction: { enabled: false },
  retry: { enabled: true, maxRetries: 2 },
});

const loader = new DefaultResourceLoader({
  cwd: process.cwd(),
  agentDir: "/custom/agent",
  settingsManager,
  systemPromptOverride: () => "You are a minimal assistant. Be concise.",
});
await loader.reload();

const { session } = await createAgentSession({
  cwd: process.cwd(),
  agentDir: "/custom/agent",

  model,
  thinkingLevel: "off",
  authStorage,
  modelRegistry,

  tools: ["read", "bash", "status"],
  customTools: [statusTool],
  resourceLoader: loader,

  sessionManager: SessionManager.inMemory(),
  settingsManager,
});

try {
  session.subscribe((event) => {
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      process.stdout.write(event.assistantMessageEvent.delta);
    }
  });

  await session.prompt("Get status and list files.");
} finally {
  session.dispose();
  await session.waitForClosed();
}
```

## Run Modes

The SDK exports run mode utilities for building custom interfaces on top of a `ConversationHost`. Each mode attaches its own client to the conversation it is given and moves in place with that client's session changes. Create the host with the mode's extension mode: `"rpc"` for the interactive TUI and RPC mode, whose clients drive the host, and `"print"` or `"json"` for print runs (`ExtensionMode` is `"rpc" | "json" | "print"`). The examples below share this factory and startup conversation:

```typescript check
import {
  type ConversationFactory,
  ConversationHost,
  createAgentSessionFromServices,
  createAgentSessionServices,
  getAgentDir,
  SessionManager,
} from "@hansjm10/volt-coding-agent";

const factory: ConversationFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
  const services = await createAgentSessionServices({ cwd });
  return {
    ...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent })),
    services,
    diagnostics: services.diagnostics,
  };
};
const host = new ConversationHost({ factory, agentDir: getAgentDir(), extensionMode: "rpc" });
const opened = await host.open({
  kind: "adopt",
  sessionManager: await SessionManager.create(process.cwd()),
  cwd: process.cwd(),
});
if (opened.cancelled) throw new Error("cancelled");
const conversation = opened.conversation;
```

### InteractiveMode

Full TUI interactive mode with editor, chat history, and all built-in commands. The TUI is a protocol client: `new InteractiveMode(connector, options)` connects its client through a `ConversationConnector` (with `connectThrough`) and reaches its conversations only through that client's intents, queries, and subscription.

The `volt` CLI builds it over its own daemon connector: its conversations run in the [daemon's conversation workers](daemon.md#conversation-workers), outlive the TUI, and are shared with other terminals and paired phones. That connector is not exported, and `main(args, { extensionFactories })` refuses to start interactive mode, since extension factories run in the calling process. To run the TUI over conversations of your own process, use `InProcessConnector`: it serves the TUI's client a `ConversationHost` of the same process over a loopback connection on the local profile, with no daemon, no phones, and nothing outliving the host. Its snapshots carry in full only the entries the TUI's transcript shows, from the newest compaction on: of the others, the views, tool result details, the images of user messages, client inputs and tool results, shell output, and the output text and result data of finished work are left out, a tool result keeps the first 200 characters of its text, and another snapshot follows a compaction or a branch move. For every entry whole, use [`createLoopbackClient`](#protocol-clients). `/remote` and `/worktree` need the daemon and report that it is unavailable. The client follows its moves by reconnecting: a structural intent (`/clear`, `/resume`, `/fork`, ...) opens the target in the host, ends the client's connection, and the client opens the target through the connector again, subscribing from a snapshot. The conversation the client leaves closes once the target started, and quitting closes the host's conversations.

```typescript check host
import { InProcessConnector, InteractiveMode } from "@hansjm10/volt-coding-agent";

const connector = InProcessConnector.start({ host, conversation, modelScopePatterns: ["claude-*"] });
const mode = new InteractiveMode(connector, {
  settingsScope: {
    cwd: conversation.cwd,
    projectTrusted: conversation.session.settingsManager.isProjectTrusted(),
  },
  initialMessage: "Hello",
  initialImages: [],
  initialMessages: [],
});

await mode.run();
```

- `InProcessConnector.start({host, conversation, modelScopePatterns?})`: `modelScopePatterns` are the `--models` patterns a profile switch keeps. `connector.conversation` is the conversation the client shows.
- `ConversationConnector` is `{open(target, options?), stopServing(), dispose(options?), daemonWorkspaceName(), onThemeSnapshot(listener)}` plus the optional `runsInBackground` (conversations keep running after the client quits, so quitting during a turn or with an active goal offers to leave it running), `daemon` (the daemon `/remote` and `/worktree` reach), `reconnects`, and `hostRestarting()`. `open({kind: "startup"} | {kind: "session", sessionId, resume?})` resolves `{transport, sessionId, workspaceName?, notices}`, or rejects with `ConversationUnavailableError` when opening again would not help. Its options carry what the open may need from the user: `onStatus` (what it waits for), `askWorkspaceRegistration(directory)` (a sensitive directory no workspace holds: `"shared"`, `"local"`, or undefined to open nothing), `askHostRequest(request, signal)` (a question the host asks before the conversation is open, such as its project trust prompt), and `signal` (aborted once the client gave the open up; what it still opens is closed).
- `connectThrough(connector, options)` connects a `ProtocolClient` through it (with `followMoves: "reconnect"`) and follows its moves; `onMoving(giveUp)` hears of each move the client can go back from, and `giveUp()` leads it back to the conversation it left until the target is open; the intents and queries the client sends while it moves go out on the new connection, and the connector's host answers an intent the client retries there as it answered it. A connector that `reconnects` (its host runs in another process) also resumes the client after a connection that ended unannounced: the client keeps its state and holds what it sends, and `connectThrough` opens the conversation again with backoff (from 250 ms up to 5 s between attempts), reporting each attempt to `onReconnecting({attempt, reason, error?})` and the resumed connection to `onReconnected()`, until the client is connected or `open` rejects with `ConversationUnavailableError` (then `onStopped(error)`). Queries, input intents (the log keeps each input once), and what the client held go out on the new connection; any other intent that went out and was not answered fails with `ProtocolConnectionLostError`, since it may have run on a host the client no longer reaches. When the host ended the connection shutting down, `hostRestarting()` says whether the host itself restarts (the client resumes) or an extension's `ctx.shutdown()` ended it (the client stops, and `onShutdownRequested` runs).
- `settingsScope: {cwd, projectTrusted, profile?}` says where the TUI reads its own display settings (theme, editor, alerts, and the other keys [Settings](settings.md#who-reads-a-setting) lists) until its client tells it where the conversation runs; from then on it follows the `conversation_info` and `settings` queries. Without it, the TUI starts with the process's cwd, untrusted, and no profile.
- Other options: `autoTrustOnReloadCwd`, `initialMessage`, `initialImages`, `initialMessages`, `verbose`, and `tuiMode`.

### runPrintMode

Single-shot mode: send prompts, output result, close the conversation it ends on, exit (host `extensionMode: "print"` or `"json"`):

```typescript check host
import { runPrintMode } from "@hansjm10/volt-coding-agent";

await runPrintMode(host, conversation, {
  mode: "text",
  initialMessage: "Hello",
  initialImages: [],
  messages: ["Follow up"],
});
```

### runRpcMode

RPC mode serves one protocol client on stdio, on the local profile (host `extensionMode: "rpc"`). The client anchors its conversation: the conversation closes when the connection ends, and the mode ends when its conversation loses its log.

```typescript check host
import { runRpcMode } from "@hansjm10/volt-coding-agent";

await runRpcMode(host, conversation);
```

`runRpcMode(host, conversation, { transport })` serves the protocol on another `RpcTransport` instead of stdio.

See [RPC mode](rpc.md) for the protocol.

## Protocol clients

`ProtocolClient` speaks protocol 1 on any `RpcTransport`: it says hello, subscribes to the conversation the host attached it to, and keeps that conversation's client fold (`client.state`) and live fold (`client.live`). It follows the moves its intents make, resubscribes after a gap in the live lane, and on another `connect` resumes after its position.

For a conversation of an in-process host, `createLoopbackClient` serves the conversation to a new client over an in-memory transport, on the local profile:

```typescript check host
import { createLoopbackClient } from "@hansjm10/volt-coding-agent";

const client = await createLoopbackClient(host, conversation, { hostRequests: ["confirm"] });
await client.promptAndWait("List the files here");
console.log(client.state.entries.length, client.live.values.get("usage"));
const { models } = await client.query("models");
await client.intent("set_model", { provider: models[0]!.provider, modelId: models[0]!.id });
await client.stop(); // also closes the conversation: the client anchors it
```

- `client.intent(name, input, { intentId?, conversation?, expectedOrdinal? })` resolves with the `accepted` frame and rejects with `ProtocolRejectedError` (its `reason` has the rejection code). An intent that changes the conversation is rejected `stale` when the conversation moved to another branch after `expectedOrdinal` or, without one, after the intent reached the host, so await `navigate_tree` before you send a prompt for the branch it leads to (see "Branch fences" in [RPC](rpc.md#intents)).
- `client.query(name, params)` resolves with the result and rejects with `ProtocolQueryError`.
- `client.prompt(message)` sends a prompt intent with a fresh durable `clientMessageId`; `client.waitForIdle()` resolves once no operation runs and no input is pending, and `client.promptAndWait(message)` does both.
- `client.answer(requestId, response)` answers a host request; `client.onFrame(listener)` sees every host frame and `client.onChange(listener)` every state change.
- Pass `anchor: false` when another owner keeps the conversation open after the client stops.

`spawnRpcClient(options)` runs `volt --mode rpc` as a child process and connects to it; `client.stop()` ends the process. For another transport, connect a `ProtocolClient` yourself and serve the other end with `serveConnection(transport, localProfile, { host, conversation })`.

## RPC Mode Alternative

For subprocess-based integration without building with the SDK, use the CLI directly:

```bash
volt --mode rpc --no-session
```

See [RPC documentation](rpc.md) for the protocol.

The SDK is preferred when:
- You want type safety
- You're in the same Node.js process
- You need direct access to agent state
- You want to customize tools/extensions programmatically

RPC mode is preferred when:
- You're integrating from another language
- You want process isolation
- You're building a language-agnostic client

## Exports

The main entry point exports:

```typescript
// Factory
createAgentSession
SubagentManager

// Conversation host
ConversationHost
HostedConversation
type ConversationFactory
type HostClient
openNewSession
openStoredSession
openStoredSessionById
openFork
openImport
executePlan

// Run modes and connectors
InteractiveMode
InProcessConnector
type ConversationConnector
connectThrough
ConversationUnavailableError
runPrintMode
runRpcMode

// Protocol clients, the protocol server, and transports
ProtocolClient
LoopbackClient
createLoopbackClient
RpcProcessClient
spawnRpcClient
ProtocolRejectedError
ProtocolQueryError
ProtocolConnectionLostError
serveConnection
localProfile
createLoopbackRpcTransportPair

// Auth and Models
AuthStorage
ModelRegistry

// Resource loading
DefaultResourceLoader
type ResourceLoader
createEventBus

// Helpers
defineTool
getAgentDir
getPackageDir
getReadmePath
getDocsPath
getExamplesPath

// Session management
SessionManager
ConversationLockedError
type SessionReference
type SessionWriter
SettingsManager

// Tool factories
createCodingTools
createReadOnlyTools
createReadTool, createBashTool, createEditTool, createWriteTool, createImageGenTool
createWebSearchTool, createWebFetchTool, createGrepTool, createFindTool, createLsTool
createInspectionTool, createLspToolDefinition, createSubagentTool, createSubagentRegistryTool, createMcpTool

// Types
type CreateAgentSessionOptions
type CreateAgentSessionResult
type ExtensionFactory
type ExtensionAPI
type ToolDefinition
type CustomMessageInput
type JsonPrimitive
type JsonValue
type JsonObject
type JsonCompatible
type JsonCompatibleInput
type Skill
type PromptTemplate
type Tool
```

For extension types, see [extensions.md](extensions.md) for the full API.
