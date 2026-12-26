import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import type { AgentAbortSource, AgentMessage, ThinkingLevel, WorkRecord } from "@hansjm10/volt-agent-core";
import type { Api, DeepReadonly, Model } from "@hansjm10/volt-ai";
import { WORK_OUTPUT_MAX_UTF8_BYTES } from "@hansjm10/volt-protocol/work";
import type { SessionWorktreeDaemon } from "../../daemon/session-worktree.ts";
import type { AgentSessionEvent, SessionStats } from "../agent-session.ts";
import { ConversationLockedError } from "../conversation-log/conversation-lock.ts";
import type { ResourceDiagnostic } from "../diagnostics.ts";
import { ConversationHost } from "../host/conversation-host.ts";
import type { ConversationFactory, HostedConversation, SubagentRuntimeContext } from "../host/hosted-conversation.ts";
import { openFork, openNewSession, openStoredSession } from "../host/session-intents.ts";
import { sameFilesystemLocation } from "../host/session-summaries.ts";
import type { HostClient } from "../host/targets.ts";
import { parseModelPattern } from "../model-resolver.ts";
import type { ResourceLoader } from "../resource-loader.ts";
import { SessionManager, type SessionReference } from "../session-manager.ts";
import type { SessionScratchLocation } from "../session-scratch.ts";
import {
	type WorkContext,
	WorkError,
	type WorkExecution,
	type WorkExecutor,
	type WorkKindDefinition,
	type WorkRegistry,
	workText,
} from "../work/registry.ts";
import type {
	SubagentCapacityLimitSnapshot,
	SubagentSpawnCapacityConstraint,
	SubagentSpawnCapacityPhase,
	SubagentSpawnCapacityProposal,
	SubagentSpawnCapacitySnapshot,
} from "./capacity.ts";
import {
	type SubagentDelegationBatchReservation,
	type SubagentDelegationReservation,
	SubagentDelegationScope,
	type SubagentDelegationScopeLimits,
	type SubagentDelegationScopeOptions,
	SubagentLimitError,
} from "./delegation-scope.ts";
import type { SubagentDefinition } from "./index.ts";
import {
	type SubagentFollowResult,
	SubagentRegistry,
	type SubagentRegistryRecord,
	type SubagentRegistrySnapshot,
	type SubagentRunStatus,
	type SubagentSpawnConfirmationPreflight,
} from "./registry.ts";
import { SUBAGENT_REGISTRY_TOOL_NAME } from "./tool-names.ts";
import { SubagentTurnBudget, type SubagentTurnLimits } from "./turn-budget.ts";
import { readSubagentWorkInput, SUBAGENT_WORK_KIND, subagentToolActivity, subagentWorkKind } from "./work.ts";

export type SubagentEvent = DeepReadonly<AgentSessionEvent>;
export type SubagentEndEvent = Extract<SubagentEvent, { type: "agent_end" }>;
export type SubagentEventListener = (event: SubagentEvent) => void;

export interface SubagentActivityEvent {
	sequence: number;
	timestamp: number;
	event: SubagentEvent;
}

/** Retained view of a child run, including its live event flow and completed transcript. */
export interface SubagentActivity {
	id: string;
	sessionId: string;
	agent: {
		name: string;
		source: SubagentDefinition["source"] | undefined;
	};
	task?: string;
	status: SubagentRunStatus;
	startedAt: number;
	updatedAt: number;
	finishedAt?: number;
	abortRequested: boolean;
	events: readonly SubagentActivityEvent[];
	droppedEvents: number;
	transcript: readonly AgentMessage[];
	sessionStats?: SessionStats;
	error?: string;
}

export type SubagentActivityListener = (activityId: string) => void;

/** How a child's run ended. */
export type SubagentResultStatus = Extract<SubagentRunStatus, "completed" | "failed" | "cancelled">;

export interface SubagentResult {
	id: string;
	sessionId: string;
	event: SubagentEndEvent;
	status: SubagentResultStatus;
	error?: string;
}

export interface SubagentHandle {
	id: string;
	sessionId: string;
	/** The child's conversation, in the manager's host for its children: a client subscribes to it for the child's log. */
	readonly conversation: HostedConversation;
	/**
	 * Send a message to the child. A rejection before the run is published
	 * (prompt preflight, cancellation, or the host's runtime registration commit)
	 * rolls back registry/activity publication and disposes this handle. The
	 * already committed child session row is retained. Cancellation remains
	 * authoritative when requested before the first prompt.
	 */
	prompt(message: string): Promise<void>;
	abort(source?: AgentAbortSource): Promise<void>;
	getSessionStats(): Promise<SessionStats>;
	waitForEnd(): Promise<SubagentResult>;
	dispose(): Promise<void>;
	onEvent(listener: SubagentEventListener): () => void;
}

export interface SubagentRuntimeCreatedEvent {
	id: string;
	sessionId: string;
	/** The child's conversation, in the manager's host for its children. */
	host: ConversationHost;
	conversation: HostedConversation;
	definition?: SubagentDefinition;
	parentSessionId?: string;
	parentSessionRef?: SessionReference;
}

/** Host-owned registration prepared before prompting and committed only after prompt preflight succeeds. */
export interface SubagentRuntimeRegistration {
	commit(): void;
	rollback(): Promise<void>;
}

export interface SubagentManagerOptions {
	createRuntime: ConversationFactory;
	cwd: string;
	/**
	 * The directory the parent's project was resolved from, when it is not the
	 * parent's cwd (a conversation the `worktree` tool moved): children load
	 * their project from it, wherever they run.
	 */
	projectCwd?: string;
	agentDir: string;
	workspaceName?: string;
	baseRef?: string;
	resourceLoader?: ResourceLoader;
	/**
	 * Parent session used to create durable child sessions when start options do not supply one. A child
	 * session created this way starts with the model, thinking level, and Fast mode the parent runs with.
	 */
	parentSessionManager?: SessionManager;
	/** Maximum tool policy inherited from the parent context. Definition tools are intersected with this list. */
	allowedTools?: string[];
	/** Current subagent identity and delegation policy when this manager belongs to a child runtime. */
	subagentContext?: SubagentRuntimeContext;
	/**
	 * Tree-wide limit overrides for scopes this manager creates. Structural
	 * admission ceilings have finite defaults; aggregate token, cost, and
	 * deadline budgets abort only when this option supplies finite values.
	 */
	delegationLimits?: SubagentDelegationScopeLimits;
	/** Per-child turn safeguards; every parallel, chained, or nested runtime receives its own budget. */
	turnLimits?: SubagentTurnLimits;
	/** Keep child conversations open after the manager's client of each one detaches. Another owner must close them. */
	retainRuntimeOnDispose?: boolean;
	/** How the child conversations restore a managed checkout: a conversation worker's route to its daemon. */
	worktreeDaemon?: SessionWorktreeDaemon;
	/** Called after a child runtime is ready so hosts can prepare it for live attachment. */
	onRuntimeCreated?: (
		event: SubagentRuntimeCreatedEvent,
	) => SubagentRuntimeRegistration | Promise<SubagentRuntimeRegistration> | Promise<void> | void;
}

export interface SubagentDelegationScopeLease {
	scope: SubagentDelegationScope;
	owned: boolean;
}

export interface SubagentSpawnPreflight extends SubagentSpawnConfirmationPreflight {
	capacity: SubagentSpawnCapacitySnapshot;
}

/** Opaque whole-batch admission consumed only by the manager that issued it. */
export interface SubagentSpawnBatchLease {
	readonly scope: SubagentDelegationScope;
	readonly capacity: SubagentSpawnCapacitySnapshot;
	release(): void;
}

export type SubagentSpawnAdmissionResult =
	| { status: "admitted"; capacity: SubagentSpawnCapacitySnapshot; lease: SubagentSpawnBatchLease }
	| { status: "invalid" }
	| { status: "capacity-rejected"; preflight: SubagentSpawnPreflight };

export interface SubagentStartOptions {
	cwd?: string;
	agentDir?: string;
	sessionManager?: SessionManager;
	/** Shared root admission and accounting scope for all descendants created by one delegation tool call. */
	delegationScope?: SubagentDelegationScope;
	/** Whole-batch admission issued by this manager for a confirmed spawn request. */
	spawnBatchLease?: SubagentSpawnBatchLease;
	/** The tool call that starts the child: its work item records it. */
	toolCallId?: string;
}

/**
 * The conversation a manager belongs to: each child it starts is a
 * `subagent` work item of that conversation (subagents/work.ts).
 */
export interface SubagentWorkBinding {
	/** The conversation's work registry. */
	work(): WorkRegistry;
	/** The tool policy a resumed child is clamped to: the conversation's, as for a new start. */
	allowedTools(): string[] | undefined;
	/** The directory the conversation works in now: where a child runs unless its start names another. */
	workDirectory?(): string;
	/** The conversation's scratch directory, which its children nest theirs under. */
	scratch?(): SessionScratchLocation | undefined;
	/**
	 * The object the conversation runs a model as that its registry does not list, such as a custom `--model`
	 * id; undefined for a listed model or one the conversation does not know.
	 */
	unlistedModel?(provider: string, modelId: string): Model<Api> | undefined;
}

/** How a manager runs one child beyond its start options. */
interface SubagentRunControl {
	/** The run's work ends it: its conversation closes once the run ends. */
	readonly detached?: boolean;
	/** Continue suspended work under its id instead of starting new work. */
	readonly resume?: { readonly item: WorkRecord; readonly task?: string };
	/** The work the child's work belongs to in the conversation's log. */
	readonly parentWorkId?: string;
}

/** How a subagent run that is work of the manager's conversation starts (`startRun`). */
export interface SubagentRunOptions {
	/** The child's working directory: the manager's by default. */
	readonly cwd?: string;
	/**
	 * Limits of the run and its descendants. They only tighten the limits the run
	 * runs within: the manager's, or in a subagent runtime those of its
	 * delegation tree, which still apply.
	 */
	readonly limits?: SubagentDelegationScopeLimits;
	/** Turn limits of the child and its descendants, under the same rule. */
	readonly turnLimits?: SubagentTurnLimits;
	/** The work the run belongs to in the conversation's log. */
	readonly parentWorkId?: string;
	/**
	 * Aborting it stops the run: a start under way rejects, its child taking no task or its work cancelled once the
	 * child took it, and a started run's work is cancelled.
	 */
	readonly signal?: AbortSignal;
}

/** How a subagent run ended. */
export interface SubagentRunEnd {
	readonly status: SubagentResultStatus;
	/** The child's final reply, when it gave one. */
	readonly output?: string;
	readonly error?: string;
	/** What the child's replies reported using: their tokens (cache reads and writes included) and cost. */
	readonly usage: { readonly tokens: number; readonly cost: number };
}

/** A started subagent run: its work id, its child conversation, and how it ends. */
export interface SubagentRun {
	readonly workId: string;
	readonly conversation: string;
	/** Resolves once the run ended and its conversation closed (waiting at most 10 seconds for that); never rejects. */
	readonly ended: Promise<SubagentRunEnd>;
}

export interface SubagentStartByNameOptions extends SubagentStartOptions {
	resourceLoader?: ResourceLoader;
	/** Maximum tool policy inherited from the parent context. Definition tools are intersected with this list. */
	allowedTools?: string[];
}

export class SubagentDefinitionNotFoundError extends Error {
	readonly agentName: string;
	readonly availableNames: string[];
	readonly diagnostics: ResourceDiagnostic[];

	constructor(agentName: string, availableNames: string[], diagnostics: ResourceDiagnostic[] = []) {
		super(
			agentName.trim() ? `Subagent definition "${agentName}" was not found` : "Subagent definition name is required",
		);
		this.name = "SubagentDefinitionNotFoundError";
		this.agentName = agentName;
		this.availableNames = availableNames;
		this.diagnostics = diagnostics;
	}
}

export class SubagentDefinitionConfigurationError extends Error {
	readonly agentName: string;
	readonly field: "model" | "thinking";

	constructor(agentName: string, field: "model" | "thinking", message: string) {
		super(`Invalid subagent definition "${agentName}" ${field}: ${message}`);
		this.name = "SubagentDefinitionConfigurationError";
		this.agentName = agentName;
		this.field = field;
	}
}

const VALID_THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const MAX_RETAINED_ACTIVITIES = 50;
const MAX_RETAINED_ACTIVITY_EVENTS = 2_000;
const DELEGATION_SNAPSHOT_MAX_RECORDS = 25;
/** Longest a started run's `ended` waits, after the run ended, for its conversation to close. */
const RUN_CLOSE_WAIT_MS = 10_000;

interface SubagentCallerBatchReservation {
	reserve(): () => void;
	release(): void;
}

interface SubagentBatchAdmissionState {
	caller: SubagentCallerBatchReservation;
	tree: SubagentDelegationBatchReservation;
}

interface MutableSubagentActivity {
	id: string;
	sessionId: string;
	agent: SubagentActivity["agent"];
	task: string | undefined;
	status: SubagentRunStatus;
	startedAt: number;
	updatedAt: number;
	finishedAt: number | undefined;
	abortRequested: boolean;
	events: SubagentActivityEvent[];
	droppedEvents: number;
	transcript: AgentMessage[];
	sessionStats: SessionStats | undefined;
	error: string | undefined;
	conversation: HostedConversation | undefined;
	nextSequence: number;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function closeConsumedSessionManager(manager: SessionManager, error: unknown, message: string): Promise<never> {
	try {
		await manager.closePersistence();
	} catch (closeError) {
		throw new AggregateError([error, closeError], message);
	}
	throw error;
}

function capacityLimitSnapshot(
	maximum: number | undefined,
	used: number,
	reserved: number,
): SubagentCapacityLimitSnapshot {
	return {
		maximum: maximum === undefined || !Number.isFinite(maximum) ? null : maximum,
		used,
		reserved,
		remaining: maximum === undefined || !Number.isFinite(maximum) ? null : Math.max(0, maximum - used - reserved),
	};
}

function validateCapacityProposal(proposal: SubagentSpawnCapacityProposal): void {
	if (!Number.isSafeInteger(proposal.requestedStarts) || proposal.requestedStarts <= 0) {
		throw new Error("Subagent capacity requestedStarts must be a positive safe integer");
	}
	if (!Number.isSafeInteger(proposal.peakConcurrentStarts) || proposal.peakConcurrentStarts <= 0) {
		throw new Error("Subagent capacity peakConcurrentStarts must be a positive safe integer");
	}
	if (proposal.peakConcurrentStarts > proposal.requestedStarts) {
		throw new Error("Subagent capacity peakConcurrentStarts cannot exceed requestedStarts");
	}
}

/** Start-time system prompt context containing only registry-controlled run metadata. */
function formatDelegationSnapshot(snapshot: SubagentRegistrySnapshot): string | undefined {
	if (snapshot.records.length === 0) {
		return undefined;
	}
	const lines = snapshot.records.map((record) => {
		const followability =
			record.followability === "current"
				? "current run; not followable"
				: record.followability === "ancestor"
					? "ancestor; not followable"
					: record.followability === "dependency-cycle"
						? "dependency cycle; not followable"
						: "followable";
		return `- ${record.id} ${record.status} [${followability}]`;
	});
	const omitted = snapshot.total - snapshot.records.length;
	return [
		"Delegated subagent runs already recorded in this session (snapshot at your start):",
		...lines,
		...(omitted > 0 ? [`…and ${omitted} more.`] : []),
		`Call the ${SUBAGENT_REGISTRY_TOOL_NAME} tool with { "list": true } for the current state and untrusted task prompts. Only use { "follow": "<id>" } for runs marked [followable]; continue independently for current, ancestor, or dependency-cycle runs.`,
	].join("\n");
}

function getFinalAssistantText(event: SubagentEndEvent): string | undefined {
	for (let index = event.messages.length - 1; index >= 0; index -= 1) {
		const message = event.messages[index];
		if (!message || message.role !== "assistant") {
			continue;
		}
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content)) {
			return undefined;
		}
		const text = content
			.filter(
				(part): part is { type: "text"; text: string } =>
					typeof part === "object" &&
					part !== null &&
					(part as { type?: unknown }).type === "text" &&
					typeof (part as { text?: unknown }).text === "string",
			)
			.map((part) => part.text)
			.join("\n")
			.trim();
		return text.length > 0 ? text : undefined;
	}
	return undefined;
}

function resolveTerminalResult(
	event: SubagentEndEvent,
	abortRequested: boolean,
	limitError: string | undefined,
): Pick<SubagentResult, "status" | "error"> {
	if (abortRequested) {
		return { status: "cancelled", ...(limitError === undefined ? {} : { error: limitError }) };
	}
	for (let index = event.messages.length - 1; index >= 0; index -= 1) {
		const message = event.messages[index];
		if (!message || message.role !== "assistant") {
			continue;
		}
		const assistant = message as { stopReason?: unknown; error?: { message?: unknown } };
		if (assistant.stopReason === "aborted") {
			return { status: "cancelled" };
		}
		if (assistant.stopReason === "error") {
			return {
				status: "failed",
				...(typeof assistant.error?.message === "string" ? { error: assistant.error.message } : {}),
			};
		}
		return { status: "completed" };
	}
	return { status: "completed" };
}

function isThinkingLevel(value: string): value is ThinkingLevel {
	return VALID_THINKING_LEVELS.includes(value as ThinkingLevel);
}

function normalizeUniqueNames(names: readonly string[] | undefined): string[] | undefined {
	if (!names) {
		return undefined;
	}
	return Array.from(new Set(names.map((name) => name.trim()).filter((name) => name.length > 0)));
}

function resolveEffectiveTools(options: {
	requestedTools: string[] | undefined;
	excludedTools: string[] | undefined;
	allowedTools: string[] | undefined;
	defaultTools: string[];
}): string[] | undefined {
	const normalizedRequested = normalizeUniqueNames(options.requestedTools);
	const normalizedAllowed = normalizeUniqueNames(options.allowedTools);
	const normalizedExcluded = normalizeUniqueNames(options.excludedTools);
	let effectiveTools: string[] | undefined;

	if (normalizedRequested && normalizedAllowed) {
		const allowed = new Set(normalizedAllowed);
		effectiveTools = normalizedRequested.filter((toolName) => allowed.has(toolName));
	} else if (normalizedRequested) {
		effectiveTools = normalizedRequested;
	} else if (normalizedAllowed) {
		effectiveTools = normalizedAllowed;
	} else if (normalizedExcluded) {
		effectiveTools = normalizeUniqueNames(options.defaultTools);
	}

	if (!effectiveTools || !normalizedExcluded) {
		return effectiveTools;
	}

	const excluded = new Set(normalizedExcluded);
	return effectiveTools.filter((toolName) => !excluded.has(toolName));
}

const RESUME_ID_PREVIEW_CHARS = 120;
const SUBAGENT_RESUME_PROMPT =
	"You were interrupted before completing your task. Review the conversation so far, finish the original task, and reply with your complete final report.";

/** `text` within the work output bound, keeping its start: a report reads from the top. */
function boundedOutput(text: string): { text: string; truncated: boolean } {
	if (Buffer.byteLength(text, "utf8") <= WORK_OUTPUT_MAX_UTF8_BYTES) return { text, truncated: false };
	let low = 0;
	let high = Math.min(text.length, WORK_OUTPUT_MAX_UTF8_BYTES);
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		if (Buffer.byteLength(text.slice(0, middle), "utf8") <= WORK_OUTPUT_MAX_UTF8_BYTES) low = middle;
		else high = middle - 1;
	}
	const last = text.charCodeAt(low - 1);
	if (last >= 0xd800 && last <= 0xdbff) low -= 1;
	return { text: text.slice(0, low), truncated: true };
}

/** What a child's ended run records on its work: its final report, and why it failed or which limit stopped it. */
function subagentExecution(result: SubagentResult): WorkExecution {
	const output = result.status === "cancelled" ? undefined : getFinalAssistantText(result.event);
	return {
		outcome: result.status,
		...(output === undefined ? {} : { result: { output: boundedOutput(output) } }),
		...(result.error === undefined ? {} : { error: result.error }),
	};
}

/** When `record`'s work started and finished, from the entries `sessionManager`'s log holds for it. */
function workTimes(
	sessionManager: SessionManager | undefined,
	record: WorkRecord,
): { startedAt?: number; finishedAt?: number } {
	const at = (ordinal: number | undefined): number | undefined => {
		const timestamp = ordinal === undefined ? undefined : sessionManager?.getCommittedEntryAt(ordinal)?.timestamp;
		const time = timestamp === undefined ? Number.NaN : Date.parse(timestamp);
		return Number.isNaN(time) ? undefined : time;
	};
	const startedAt = at(record.startedOrdinal);
	const finishedAt = at(record.finishedOrdinal);
	return {
		...(startedAt === undefined ? {} : { startedAt }),
		...(finishedAt === undefined ? {} : { finishedAt }),
	};
}

class LocalSubagentHandle implements SubagentHandle {
	readonly id: string;
	readonly sessionId: string;
	readonly conversation: HostedConversation;
	/** Runs the child's work until its run ends; a resumed run is prompted with `continuation` first. */
	runWork: ((ctx: WorkContext, continuation?: string) => Promise<WorkExecution>) | undefined;
	/** Leaves the child conversation, which closes it unless its runtime is retained. */
	private readonly leave: () => Promise<void>;
	private readonly sessionRef: SessionReference | undefined;
	private readonly abortRuntime: (source?: AgentAbortSource) => Promise<void>;
	private readonly removeFromManager: (id: string) => void;
	private readonly onPromptAccepted: (message: string) => void;
	private readonly onPromptFailed: (error: unknown) => Promise<void>;
	/** Record the child's work before its first prompt. */
	private readonly recordWork: (message: string) => Promise<void>;
	private workRecorded = false;
	private readonly onAbortRequested: () => void;
	private readonly isAbortRequested: () => boolean;
	private readonly resolveTerminalResult: (event: SubagentEndEvent) => Pick<SubagentResult, "status" | "error">;
	private readonly onTerminal: () => void;
	private readonly onDispose: () => Promise<void>;
	private waitForIdle: (() => Promise<void>) | undefined;
	private readonly isIdle: () => boolean;
	private readonly eventListeners = new Set<SubagentEventListener>();
	private readonly endPromise: Promise<SubagentResult>;
	private resolveEnd: (result: SubagentResult) => void = () => {};
	private rejectEnd: (error: Error) => void = () => {};
	private latestEndEvent: SubagentEndEvent | undefined;
	private settlementWatcherStarted = false;
	private promptStarted = false;
	private promptAccepted = false;
	private promptMessageObserved = false;
	private promptSettlementObserved = false;
	private endSettled = false;
	private ownershipSettled = false;
	private disposed = false;
	private disposePromise: Promise<void> | undefined;

	constructor(options: {
		id: string;
		sessionId: string;
		conversation: HostedConversation;
		sessionRef: SessionReference | undefined;
		leave: () => Promise<void>;
		abortRuntime: (source?: AgentAbortSource) => Promise<void>;
		removeFromManager: (id: string) => void;
		onPromptAccepted: (message: string) => void;
		onPromptFailed: (error: unknown) => Promise<void>;
		recordWork: (message: string) => Promise<void>;
		onAbortRequested: () => void;
		isAbortRequested: () => boolean;
		resolveTerminalResult: (event: SubagentEndEvent) => Pick<SubagentResult, "status" | "error">;
		onTerminal: () => void;
		onDispose: () => Promise<void>;
		waitForIdle: () => Promise<void>;
		isIdle: () => boolean;
	}) {
		this.id = options.id;
		this.sessionId = options.sessionId;
		this.conversation = options.conversation;
		this.runWork = undefined;
		this.sessionRef = options.sessionRef;
		this.leave = options.leave;
		this.abortRuntime = options.abortRuntime;
		this.removeFromManager = options.removeFromManager;
		this.onPromptAccepted = options.onPromptAccepted;
		this.onPromptFailed = options.onPromptFailed;
		this.recordWork = options.recordWork;
		this.onAbortRequested = options.onAbortRequested;
		this.isAbortRequested = options.isAbortRequested;
		this.resolveTerminalResult = options.resolveTerminalResult;
		this.onTerminal = options.onTerminal;
		this.onDispose = options.onDispose;
		this.waitForIdle = options.waitForIdle;
		this.isIdle = options.isIdle;
		this.endPromise = new Promise<SubagentResult>((resolve, reject) => {
			this.resolveEnd = resolve;
			this.rejectEnd = reject;
		});
		void this.endPromise.catch(() => {});
	}

	async prompt(message: string): Promise<void> {
		this.assertOpen();
		this.promptStarted = true;
		try {
			if (this.isAbortRequested()) {
				throw new Error(`Subagent ${this.id} was aborted before prompt acceptance`);
			}
			if (!this.workRecorded) {
				this.workRecorded = true;
				await this.recordWork(message);
			}
			await this.promptChild(message, () => {
				// Cancellation can land after the prompt is queued but before its
				// preflight admits it. Abort again at that boundary so an earlier
				// idle-session abort cannot admit provider work.
				if (this.isAbortRequested()) {
					void this.abortRuntime().catch(() => undefined);
					throw new Error(`Subagent ${this.id} was aborted before prompt acceptance`);
				}
				// Publish before marking acceptance: publishing can itself fail
				// (daemon hosts re-check preconditions when committing the runtime
				// registration), and a publish failure must take the unpublished
				// rollback path below, which disposes this handle.
				this.onPromptAccepted(message);
				this.promptAccepted = true;
			});
			// Handler-owned prompts may settle before their admission is reported.
			// Join that settlement only once the admission is authoritative.
			if (this.promptSettlementObserved) this.startSettlementWatcher();
		} catch (error) {
			const cleanupErrors: unknown[] = [];
			try {
				await this.onPromptFailed(error);
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
			this.settleOwnership();
			if (!this.promptAccepted) {
				// An unpublished prompt failure rolled the start back; daemon hosts
				// dispose the prepared child runtime, so the handle cannot be
				// retried. Dispose it so later calls fail with a clear
				// disposed-handle error instead of generic disposed-session errors.
				try {
					await this.dispose();
				} catch (cleanupError) {
					if (!cleanupErrors.includes(cleanupError)) cleanupErrors.push(cleanupError);
				}
			}
			if (cleanupErrors.length > 0) {
				throw new AggregateError([error, ...cleanupErrors], "Subagent prompt failed and cleanup did not complete");
			}
			throw error;
		}
	}

	async abort(source?: AgentAbortSource): Promise<void> {
		this.assertOpen();
		this.onAbortRequested();
		// Abort the in-process runtime directly so cancellation is signalled before
		// concurrent disposal can close the loopback transport.
		await this.abortRuntime(source);
	}

	async getSessionStats(): Promise<SessionStats> {
		this.assertOpen();
		return { ...this.conversation.session.getSessionStats(), sessionRef: this.sessionRef };
	}

	/**
	 * Prompt the child; `onAccepted` runs once its preflight admitted the
	 * prompt, before this resolves. A failure before admission rejects.
	 */
	private promptChild(message: string, onAccepted: () => void): Promise<void> {
		return new Promise((resolve, reject) => {
			let admitted = false;
			void this.conversation.session
				.prompt(message, {
					clientMessageId: randomUUID(),
					source: "rpc",
					preflightResult: (result) => {
						if (!result.success || admitted) return;
						admitted = true;
						try {
							onAccepted();
							resolve();
						} catch (error) {
							reject(error);
						}
					},
				})
				.catch((error: unknown) => {
					if (!admitted) reject(error);
				});
		});
	}

	waitForEnd(): Promise<SubagentResult> {
		return this.endPromise;
	}

	onEvent(listener: SubagentEventListener): () => void {
		this.eventListeners.add(listener);
		return () => {
			this.eventListeners.delete(listener);
		};
	}

	dispose(): Promise<void> {
		if (this.disposePromise) {
			return this.disposePromise;
		}
		this.disposed = true;
		this.waitForIdle = undefined;
		const abortInFlightRun = !this.endSettled && !this.isAbortRequested();
		if (abortInFlightRun) {
			// Disposing a still-running child must not orphan its turn: when the
			// runtime is retained (daemon hosts keep child runtimes attachable),
			// leaving only detaches the manager's client and the child would
			// keep running on a result nobody can receive. Abort the runtime
			// directly — the public abort() asserts the handle is still open — and
			// do it fire-and-forget so a slow-to-cancel child cannot wedge
			// disposal (and with it a lease handoff). Skipped when an abort was
			// already requested through another cancellation path so the runtime is
			// signalled exactly once. Mark the abort request before rejecting the end
			// promise so the manager's terminal handler records "aborted" rather
			// than "failed".
			this.onAbortRequested();
			void this.abortRuntime("disposal").catch(() => undefined);
		}
		this.settleOwnership();
		if (!this.endSettled) {
			this.endSettled = true;
			this.rejectEnd(new Error(`Subagent ${this.id} was disposed before completion`));
		}
		this.disposePromise = Promise.resolve().then(async () => {
			const cleanupErrors: unknown[] = [];
			try {
				await this.leave();
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
			try {
				await this.onDispose();
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			} finally {
				this.eventListeners.clear();
				this.removeFromManager(this.id);
			}
			if (cleanupErrors.length === 1) throw cleanupErrors[0];
			if (cleanupErrors.length > 1) {
				throw new AggregateError(cleanupErrors, `Subagent ${this.id} cleanup did not complete`);
			}
		});
		return this.disposePromise;
	}

	handleEvent(event: SubagentEvent): void {
		if (this.disposed) {
			return;
		}
		if (
			event.type === "message_start" &&
			(event.message.role === "user" || event.message.role === "custom") &&
			this.promptStarted
		) {
			this.promptMessageObserved = true;
		}
		if (event.type === "agent_end" && this.promptMessageObserved) {
			this.latestEndEvent = event;
		}
		if (event.type === "agent_settled" && this.promptStarted) {
			this.promptSettlementObserved = true;
		}
		for (const listener of this.eventListeners) {
			try {
				listener(event);
			} catch {
				// Listener failures should not break the child's event stream.
			}
		}
		// agent_end is a turn projection, not the prompt transaction's terminal
		// boundary: retry and compaction continuations emit intermediate agent_end
		// events. AgentSession publishes agent_settled only after all continuations
		// have finished, so select the latest result at that authoritative boundary.
		if (event.type === "agent_settled" && this.promptAccepted) this.startSettlementWatcher();
	}

	private startSettlementWatcher(): void {
		if (this.settlementWatcherStarted || this.disposed || this.endSettled || !this.promptAccepted) return;
		this.settlementWatcherStarted = true;
		void this.settleAfterIdle();
	}

	private async settleAfterIdle(): Promise<void> {
		const waitForIdle = this.waitForIdle;
		this.waitForIdle = undefined;
		if (!waitForIdle) {
			return;
		}
		try {
			do {
				await waitForIdle();
				if (this.disposed || this.endSettled) return;
				// A retained runtime can admit another foreground turn while its
				// background jobs or persistence drain. Recheck at the ownership cutoff.
			} while (!this.isIdle());
		} catch (error) {
			if (!this.disposed && !this.endSettled) {
				this.endSettled = true;
				this.settleOwnership();
				this.rejectEnd(error instanceof Error ? error : new Error(String(error)));
			}
			return;
		}

		if (this.disposed || this.endSettled) {
			return;
		}
		const latestEndEvent = this.latestEndEvent;
		if (!this.promptMessageObserved || !latestEndEvent) {
			this.endSettled = true;
			this.settleOwnership();
			this.rejectEnd(new Error(`Subagent ${this.id} settled without an agent result`));
			return;
		}
		this.endSettled = true;
		this.settleOwnership();
		const event = latestEndEvent.willRetry ? { ...latestEndEvent, willRetry: false } : latestEndEvent;
		const terminal = this.resolveTerminalResult(event);
		this.resolveEnd({ id: this.id, sessionId: this.sessionId, event, ...terminal });
	}

	private assertOpen(): void {
		if (this.disposed) {
			throw new Error(`Subagent ${this.id} is disposed`);
		}
	}

	private settleOwnership(): void {
		if (this.ownershipSettled) return;
		this.ownershipSettled = true;
		this.onTerminal();
	}
}

export class SubagentManager {
	private readonly createRuntime: ConversationFactory;
	/** The hosts of this manager's child conversations, one per agent dir. */
	private readonly childHosts = new Map<string, ConversationHost>();
	private readonly cwd: string;
	private readonly projectCwd?: string;
	private readonly agentDir: string;
	private readonly workspaceName?: string;
	private readonly baseRef?: string;
	private readonly resourceLoader?: ResourceLoader;
	private readonly parentSessionManager?: SessionManager;
	/** The conversation this manager belongs to: its children are work there. */
	private workBinding: SubagentWorkBinding | undefined;
	private hydrationPromise: Promise<void> | undefined;
	private readonly allowedTools?: string[];
	private readonly subagentContext?: SubagentRuntimeContext;
	private readonly delegationLimits?: SubagentDelegationScopeLimits;
	private readonly turnLimits?: SubagentTurnLimits;
	private readonly retainRuntimeOnDispose: boolean;
	private readonly worktreeDaemon: SessionWorktreeDaemon | undefined;
	private readonly onRuntimeCreated?: (
		event: SubagentRuntimeCreatedEvent,
	) => SubagentRuntimeRegistration | Promise<SubagentRuntimeRegistration> | Promise<void> | void;
	private readonly handles = new Map<string, LocalSubagentHandle>();
	private readonly activities = new Map<string, MutableSubagentActivity>();
	private readonly activityListeners = new Set<SubagentActivityListener>();
	private childStartCount = 0;
	private reservedChildStartCount = 0;
	private readonly batchAdmissions = new WeakMap<SubagentSpawnBatchLease, SubagentBatchAdmissionState>();
	private disposePromise: Promise<void> | undefined;
	private pendingStartCount = 0;
	private readonly pendingStartWaiters = new Set<() => void>();
	/** Lazily created when this manager belongs to the root session; children share it via context. */
	private ownedRegistry: SubagentRegistry | undefined;

	constructor(options: SubagentManagerOptions) {
		this.createRuntime = options.createRuntime;
		this.cwd = options.cwd;
		this.projectCwd = options.projectCwd;
		this.agentDir = options.agentDir;
		this.workspaceName = options.workspaceName;
		this.baseRef = options.baseRef;
		this.resourceLoader = options.resourceLoader;
		this.parentSessionManager = options.parentSessionManager;
		this.allowedTools = normalizeUniqueNames(options.allowedTools);
		this.subagentContext = options.subagentContext;
		this.delegationLimits = options.delegationLimits;
		this.turnLimits = options.turnLimits;
		this.retainRuntimeOnDispose = options.retainRuntimeOnDispose ?? false;
		this.worktreeDaemon = options.worktreeDaemon;
		this.onRuntimeCreated = options.onRuntimeCreated;
	}

	isSubagentRuntime(): boolean {
		return this.subagentContext !== undefined;
	}

	/** The parent conversation's scratch directory, in a child runtime: its own nests under it. */
	scratchParent(): SessionScratchLocation | undefined {
		return this.subagentContext?.scratchParent;
	}

	/** An open child conversation this manager started, by conversation id. */
	childConversation(id: string): HostedConversation | undefined {
		for (const host of this.childHosts.values()) {
			const child = host.get(id);
			if (child && !child.closed) return child;
		}
		return undefined;
	}

	/**
	 * Bind the manager to its conversation: each child it starts from now on
	 * is a `subagent` work item there, recorded before the child's first
	 * prompt. Returns the kind the conversation's registry runs it with. A
	 * manager belongs to one conversation.
	 */
	workKind(binding: SubagentWorkBinding): WorkKindDefinition {
		if (this.workBinding) throw new Error("The subagent manager already belongs to a conversation");
		this.workBinding = binding;
		return subagentWorkKind({
			resume: (item, signal) => this.prepareResume(item, signal),
			childConversation: (id) => this.childConversation(id),
		});
	}

	/**
	 * Start a subagent as work of the manager's conversation, detached from any
	 * tool call: it runs until it ends or its work is cancelled, then its
	 * conversation closes. Resolves once the child accepted `task`.
	 */
	async startWork(agentName: string, task: string): Promise<{ workId: string; conversation: string }> {
		const run = await this.startRun(agentName, task);
		return { workId: run.workId, conversation: run.conversation };
	}

	/**
	 * Start a subagent as work of the manager's conversation, as `startWork`
	 * does, in `options.cwd` and under `options.limits`. Resolves once the child
	 * accepted `task`; `ended` resolves with how the run ended.
	 */
	async startRun(agentName: string, task: string, options: SubagentRunOptions = {}): Promise<SubagentRun> {
		if (!this.workBinding) throw new Error("Subagents start as work only in a conversation");
		const { signal } = options;
		if (signal?.aborted) throw new Error("Operation aborted");
		// Clamped to the conversation's tool policy, as a tool's start and a resume are.
		const allowedTools = this.workBinding.allowedTools();
		const scope = this.createRunScope(options);
		let handle: LocalSubagentHandle;
		try {
			handle = await this.startNamed(
				agentName,
				{
					...(allowedTools === undefined ? {} : { allowedTools }),
					...(options.cwd === undefined ? {} : { cwd: options.cwd }),
					...(scope === undefined ? {} : { delegationScope: scope.scope }),
				},
				{ detached: true, ...(options.parentWorkId === undefined ? {} : { parentWorkId: options.parentWorkId }) },
			);
		} catch (error) {
			scope?.dispose();
			throw error;
		}
		let tokens = 0;
		let cost = 0;
		handle.onEvent((event) => {
			if (event.type !== "message_end" || event.message.role !== "assistant") return;
			const usage = event.message.usage;
			tokens += usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
			cost += usage.cost.total;
		});
		const ended = handle
			.waitForEnd()
			.then(
				(result): SubagentRunEnd => {
					const output = getFinalAssistantText(result.event);
					return {
						status: result.status,
						...(output === undefined ? {} : { output }),
						...(result.error === undefined ? {} : { error: result.error }),
						usage: { tokens, cost },
					};
				},
				(error: unknown): SubagentRunEnd => ({
					status: "failed",
					error: errorMessage(error),
					usage: { tokens, cost },
				}),
			)
			.then(async (end) => {
				// The run's conversation closes as its work ends: wait for it, so what the child held
				// (such as its checkout) is free once `ended` resolves. Bounded: a close that hangs
				// does not hold the caller.
				let timer: ReturnType<typeof setTimeout> | undefined;
				await Promise.race([
					handle.conversation.whenClosed(),
					new Promise<void>((resolve) => {
						timer = setTimeout(resolve, RUN_CLOSE_WAIT_MS);
						timer.unref?.();
					}),
				]);
				clearTimeout(timer);
				return end;
			})
			.finally(() => scope?.dispose());
		// An abort while the child starts or takes its task refuses its prompt, before its work is recorded or at
		// admission at the latest, so it requests nothing of its model.
		const refuse = (): void => {
			void handle.abort().catch(() => undefined);
		};
		signal?.addEventListener("abort", refuse, { once: true });
		if (signal?.aborted) refuse();
		try {
			// A rejected prompt disposes the handle; its work, if recorded, ends failed (cancelled when aborted).
			await handle.prompt(task);
		} finally {
			signal?.removeEventListener("abort", refuse);
		}
		if (signal) {
			const cancel = (): void => {
				void this.cancelRun(handle.id).catch(() => undefined);
			};
			if (signal.aborted) {
				// Aborted as the child took its task.
				cancel();
				throw new Error("Operation aborted");
			}
			signal.addEventListener("abort", cancel, { once: true });
			void ended.then(() => signal.removeEventListener("abort", cancel));
		}
		return { workId: handle.id, conversation: handle.sessionId, ended };
	}

	/**
	 * The delegation scope of a run that asks for its own limits: within the
	 * scope it would otherwise run in (its subagent runtime's tree, or a tree
	 * under the manager's limits), so each requested limit applies only where
	 * it is stricter. `dispose` frees both once the run ended.
	 */
	private createRunScope(
		options: SubagentRunOptions,
	): { scope: SubagentDelegationScope; dispose(): void } | undefined {
		if (options.limits === undefined && options.turnLimits === undefined) return undefined;
		const tree = this.createDelegationScope();
		const disposeTree = (): void => {
			if (tree.owned) tree.scope.dispose();
		};
		let scope: SubagentDelegationScope;
		try {
			scope = new SubagentDelegationScope({
				parent: tree.scope,
				...(options.limits === undefined ? {} : { limits: options.limits }),
				...(options.turnLimits === undefined ? {} : { turnLimits: options.turnLimits }),
			});
		} catch (error) {
			disposeTree();
			throw error;
		}
		return {
			scope,
			dispose: () => {
				scope.dispose();
				disposeTree();
			},
		};
	}

	/** Cancel a subagent run that is work of the manager's conversation. */
	async cancelRun(workId: string): Promise<void> {
		const work = this.workBinding?.work();
		if (!work) throw new Error("Subagents run as work only in a conversation");
		await work.cancel(workId);
	}

	createDelegationScope(options: SubagentDelegationScopeOptions = {}): SubagentDelegationScopeLease {
		this.assertNotDisposed();
		const inherited = this.subagentContext?.delegationScope;
		if (inherited) {
			return { scope: inherited, owned: false };
		}
		return {
			scope: new SubagentDelegationScope({
				limits: this.delegationLimits,
				turnLimits: this.turnLimits,
				...options,
			}),
			owned: true,
		};
	}

	/** All delegated runs recorded in this runtime tree's session-wide registry. */
	listDelegations(): SubagentRegistryRecord[] {
		return this.getRegistry().list();
	}

	/** Delegated runs annotated with follow safety relative to this runtime. */
	listDelegationsForCaller(): SubagentRegistryRecord[] {
		return this.getRegistry().listForFollower(this.subagentContext?.subagentId);
	}

	prepareSpawnConfirmation(
		requestKey: string,
		proposal: SubagentSpawnCapacityProposal,
		options?: { reissuePending?: boolean },
	): SubagentSpawnPreflight {
		validateCapacityProposal(proposal);
		const scopeLease = this.createDelegationScope();
		const capacity = this.createSpawnCapacitySnapshot(proposal, "advisory", scopeLease.scope);
		if (scopeLease.owned) {
			scopeLease.scope.dispose();
		}
		const registry = this.getRegistry();
		if (!capacity.fits) {
			registry.cancelPendingSpawnConfirmation(requestKey);
			return {
				...registry.inspectSpawnConfirmation(requestKey, this.subagentContext?.subagentId),
				capacity,
			};
		}
		return {
			...registry.prepareSpawnConfirmation(requestKey, this.subagentContext?.subagentId, undefined, options),
			capacity,
		};
	}

	claimSpawnConfirmation(
		requestKey: string,
		token: string,
		proposal: SubagentSpawnCapacityProposal,
		options: { signal?: AbortSignal } = {},
	): SubagentSpawnAdmissionResult {
		validateCapacityProposal(proposal);
		const registry = this.getRegistry();
		const confirmation = registry.claimSpawnConfirmation(requestKey, token);
		if (!confirmation) {
			return { status: "invalid" };
		}

		const scopeLease = this.createDelegationScope(options);
		const advisory = this.createSpawnCapacitySnapshot(proposal, "advisory", scopeLease.scope);
		if (!advisory.fits) {
			confirmation.release();
			if (scopeLease.owned) {
				scopeLease.scope.dispose();
			}
			return {
				status: "capacity-rejected",
				preflight: {
					...registry.inspectSpawnConfirmation(requestKey, this.subagentContext?.subagentId),
					capacity: { ...advisory, phase: "admission-rejected" },
				},
			};
		}

		const caller = this.reserveCallerBatch(proposal.requestedStarts);
		let tree: SubagentDelegationBatchReservation;
		try {
			tree = scopeLease.scope.reserveBatch({
				requestedStarts: proposal.requestedStarts,
				peakActiveDescendants: proposal.peakConcurrentStarts,
				depth: (this.subagentContext?.depth ?? 0) + 1,
			});
		} catch (error) {
			caller.release();
			confirmation.release();
			if (scopeLease.owned) {
				scopeLease.scope.dispose();
			}
			throw error;
		}

		const capacity = this.createSpawnCapacitySnapshot(proposal, "admitted", scopeLease.scope, true);
		let released = false;
		let lease: SubagentSpawnBatchLease;
		lease = {
			scope: scopeLease.scope,
			capacity,
			release: () => {
				if (released) return;
				released = true;
				this.batchAdmissions.delete(lease);
				tree.release();
				caller.release();
				confirmation.release();
				if (scopeLease.owned) {
					scopeLease.scope.dispose();
				}
			},
		};
		this.batchAdmissions.set(lease, { caller, tree });
		return { status: "admitted", capacity, lease };
	}

	/** Result of an existing run in the tree, waiting for completion when still running. */
	followDelegation(subagentId: string, options: { signal?: AbortSignal } = {}): Promise<SubagentFollowResult> {
		return this.getRegistry().follow(this.subagentContext?.subagentId, subagentId, options.signal);
	}

	/**
	 * Resume suspended subagent work of the manager's conversation, then wait
	 * for its result. The run continues under its id through the work
	 * registry: its child's log reopens and the child is prompted to finish
	 * its task. Aborting `signal` cancels the resumed run.
	 */
	async resumeDelegation(subagentId: string, options: { signal?: AbortSignal } = {}): Promise<SubagentFollowResult> {
		const work = this.workBinding?.work();
		if (!work) throw new Error("Subagent resume is not available in this session.");
		await this.ensureRegistryHydrated();
		if (options.signal?.aborted) throw new Error("Operation aborted");
		const preview =
			subagentId.length <= RESUME_ID_PREVIEW_CHARS
				? subagentId
				: `${subagentId.slice(0, RESUME_ID_PREVIEW_CHARS - 1)}…`;
		const record = work.get(subagentId);
		if (record?.kind !== SUBAGENT_WORK_KIND || record.outcome !== undefined) {
			throw new Error(
				`Subagent run "${preview}" is not suspended in this conversation. Use { follow: "<id>" } for finished runs or { list: true } to inspect the registry.`,
			);
		}
		try {
			await work.resume(subagentId);
		} catch (error) {
			if (!(error instanceof WorkError)) throw error;
			throw new Error(`Subagent run "${preview}" cannot resume: ${error.message}`);
		}
		const cancel = (): void => {
			void work.cancel(subagentId).catch(() => undefined);
		};
		options.signal?.addEventListener("abort", cancel, { once: true });
		// An abort that landed while the child was being prepared stops the run it resumed.
		if (options.signal?.aborted) cancel();
		try {
			return await this.followDelegation(subagentId, options);
		} finally {
			options.signal?.removeEventListener("abort", cancel);
		}
	}

	private getRegistry(): SubagentRegistry {
		if (this.subagentContext) {
			return this.subagentContext.registry;
		}
		this.ownedRegistry ??= new SubagentRegistry();
		return this.ownedRegistry;
	}

	async start(options: SubagentStartOptions = {}): Promise<SubagentHandle> {
		let finishStart = (): void => undefined;
		let releaseReservation = (): void => undefined;
		let scopeLease: SubagentDelegationScopeLease | undefined;
		let treeReservation: SubagentDelegationReservation | undefined;
		let managerTransferred = false;
		try {
			finishStart = this.beginStart();
			releaseReservation = this.reserveChildStart(undefined);
			scopeLease = this.resolveDelegationScope(options.delegationScope);
			treeReservation = scopeLease.scope.reserve("subagent", (this.subagentContext?.depth ?? 0) + 1);
			managerTransferred = true;
			return await this.startRuntime(
				options,
				undefined,
				{
					scopeLease,
					reservation: treeReservation,
				},
				{},
			);
		} catch (error) {
			releaseReservation();
			treeReservation?.rollback();
			if (scopeLease?.owned) scopeLease.scope.dispose();
			if (options.sessionManager && !managerTransferred) {
				return await closeConsumedSessionManager(
					options.sessionManager,
					error,
					"Subagent start failed and its consumed manager could not be closed",
				);
			}
			throw error;
		} finally {
			finishStart();
		}
	}

	listDefinitions(options: { resourceLoader?: ResourceLoader } = {}): SubagentDefinition[] {
		const resourceLoader = options.resourceLoader ?? this.resourceLoader;
		return resourceLoader?.getSubagents().definitions ?? [];
	}

	/**
	 * Definitions permitted by this runtime's delegation policy (`allowedSubagents`),
	 * ignoring exhaustible depth and child-start budgets. Callers use this to distinguish
	 * never-permitted names from exhausted budgets, which report precise errors on start.
	 */
	listPermittedDefinitions(options: { resourceLoader?: ResourceLoader } = {}): SubagentDefinition[] {
		const definitions = this.listDefinitions(options);
		const allowedSubagents = normalizeUniqueNames(this.subagentContext?.allowedSubagents);
		if (!allowedSubagents) {
			return definitions;
		}
		const allowedNames = new Set(allowedSubagents);
		return definitions.filter((definition) => allowedNames.has(definition.name));
	}

	/** Definitions this runtime may delegate to right now, including depth and child-start budgets. */
	listAvailableDefinitions(options: { resourceLoader?: ResourceLoader } = {}): SubagentDefinition[] {
		const context = this.subagentContext;
		if (
			context &&
			((context.maxSubagentDepth !== undefined && context.depth >= context.maxSubagentDepth) ||
				(context.maxChildAgents !== undefined &&
					this.childStartCount + this.reservedChildStartCount >= context.maxChildAgents))
		) {
			return [];
		}
		return this.listPermittedDefinitions(options);
	}

	/** List active and recently completed child runs, newest and active first. */
	listActivities(): SubagentActivity[] {
		return Array.from(this.activities.values())
			.sort((left, right) => {
				if (left.status === "running" && right.status !== "running") return -1;
				if (left.status !== "running" && right.status === "running") return 1;
				return right.startedAt - left.startedAt;
			})
			.map((activity) => this.snapshotActivity(activity));
	}

	/** Subscribe to live child activity changes. Snapshots remain available after handle disposal. */
	subscribeActivities(listener: SubagentActivityListener): () => void {
		this.activityListeners.add(listener);
		return () => {
			this.activityListeners.delete(listener);
		};
	}

	getDefinition(agentName: string, options: { resourceLoader?: ResourceLoader } = {}): SubagentDefinition {
		return this.resolveDefinition(agentName, options.resourceLoader);
	}

	startByName(agentName: string, options: SubagentStartByNameOptions = {}): Promise<SubagentHandle> {
		return this.startNamed(agentName, options, {});
	}

	private async startNamed(
		agentName: string,
		options: SubagentStartByNameOptions,
		control: SubagentRunControl,
	): Promise<LocalSubagentHandle> {
		let finishStart = (): void => undefined;
		let releaseReservation = (): void => undefined;
		let scopeLease: SubagentDelegationScopeLease | undefined;
		let treeReservation: SubagentDelegationReservation | undefined;
		let managerTransferred = false;
		try {
			finishStart = this.beginStart();
			const definition = this.getDefinition(agentName, { resourceLoader: options.resourceLoader });
			if (options.spawnBatchLease) {
				const admission = this.batchAdmissions.get(options.spawnBatchLease);
				if (!admission) {
					throw new Error("Cannot start subagent: the spawn batch admission is invalid or released.");
				}
				releaseReservation = admission.caller.reserve();
				scopeLease = { scope: options.spawnBatchLease.scope, owned: false };
				treeReservation = admission.tree.reserve(definition.name);
			} else {
				releaseReservation = this.reserveChildStart(definition.name);
				scopeLease = this.resolveDelegationScope(options.delegationScope);
				treeReservation = scopeLease.scope.reserve(definition.name, (this.subagentContext?.depth ?? 0) + 1);
			}
			managerTransferred = true;
			return await this.startRuntime(
				options,
				{
					definition,
					allowedTools: options.allowedTools ?? this.allowedTools,
				},
				{
					scopeLease,
					reservation: treeReservation,
				},
				control,
			);
		} catch (error) {
			releaseReservation();
			treeReservation?.rollback();
			if (scopeLease?.owned) scopeLease.scope.dispose();
			if (options.sessionManager && !managerTransferred) {
				return await closeConsumedSessionManager(
					options.sessionManager,
					error,
					"Named subagent start failed and its consumed manager could not be closed",
				);
			}
			throw error;
		} finally {
			finishStart();
		}
	}

	async dispose(): Promise<void> {
		if (!this.disposePromise) {
			this.disposePromise = (async () => {
				await this.waitForPendingStarts();
				const handles = Array.from(this.handles.values());
				try {
					const results = await Promise.allSettled(handles.map(async (handle) => handle.dispose()));
					const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
					if (errors.length > 0) {
						throw new AggregateError(errors, "Subagent manager cleanup did not complete");
					}
				} finally {
					this.activityListeners.clear();
				}
			})();
		}
		await this.disposePromise;
	}

	private createSpawnCapacitySnapshot(
		proposal: SubagentSpawnCapacityProposal,
		phase: SubagentSpawnCapacityPhase,
		scope: SubagentDelegationScope,
		admitted = false,
	): SubagentSpawnCapacitySnapshot {
		const context = this.subagentContext;
		const callerDepth = context?.depth ?? 0;
		const callerDepthReserved = this.reservedChildStartCount > 0 ? 1 : 0;
		const caller = {
			maxChildAgents: capacityLimitSnapshot(
				context?.maxChildAgents,
				this.childStartCount,
				this.reservedChildStartCount,
			),
			depth: capacityLimitSnapshot(context?.maxSubagentDepth, callerDepth, callerDepthReserved),
		};
		const tree = scope.capacitySnapshot();
		const constraints: SubagentSpawnCapacityConstraint[] = [];
		if (tree.disposed) constraints.push("delegation-scope-disposed");
		if (tree.aborted) constraints.push("delegation-scope-aborted");
		if (caller.maxChildAgents.remaining !== null && caller.maxChildAgents.remaining < proposal.requestedStarts) {
			constraints.push("caller-max-child-agents");
		}
		if (caller.depth.maximum !== null && callerDepth + 1 > caller.depth.maximum) {
			constraints.push("caller-max-subagent-depth");
		}
		if (tree.maxStarts.remaining !== null && tree.maxStarts.remaining < proposal.requestedStarts) {
			constraints.push("tree-max-starts");
		}
		if (
			tree.maxActiveDescendants.remaining !== null &&
			tree.maxActiveDescendants.remaining < proposal.peakConcurrentStarts
		) {
			constraints.push("tree-max-active-descendants");
		}
		if (tree.maxDepth.maximum !== null && callerDepth + 1 > tree.maxDepth.maximum) {
			constraints.push("tree-max-depth");
		}
		return {
			phase,
			proposal: { ...proposal },
			caller,
			tree,
			fits: admitted || constraints.length === 0,
			constraints: admitted ? [] : constraints,
		};
	}

	private reserveCallerBatch(requestedStarts: number): SubagentCallerBatchReservation {
		const context = this.subagentContext;
		if (
			context?.maxChildAgents !== undefined &&
			this.childStartCount + this.reservedChildStartCount + requestedStarts > context.maxChildAgents
		) {
			throw new Error(
				`Subagent "${context.agentName}" cannot reserve ${requestedStarts} child starts within maxChildAgents ${context.maxChildAgents}.`,
			);
		}
		if (context?.maxSubagentDepth !== undefined && context.depth >= context.maxSubagentDepth) {
			throw new Error(
				`Subagent "${context.agentName}" cannot reserve child starts at maxSubagentDepth ${context.maxSubagentDepth}.`,
			);
		}

		let remainingStarts = requestedStarts;
		let released = false;
		this.reservedChildStartCount += remainingStarts;
		return {
			reserve: () => {
				if (released || remainingStarts <= 0) {
					throw new Error("Cannot start subagent: the admitted caller reservation has no remaining permits.");
				}
				remainingStarts -= 1;
				this.reservedChildStartCount = Math.max(0, this.reservedChildStartCount - 1);
				this.childStartCount += 1;
				let rolledBack = false;
				return () => {
					if (rolledBack) return;
					rolledBack = true;
					this.childStartCount = Math.max(0, this.childStartCount - 1);
					if (!released) {
						remainingStarts += 1;
						this.reservedChildStartCount += 1;
					}
				};
			},
			release: () => {
				if (released) return;
				released = true;
				this.reservedChildStartCount = Math.max(0, this.reservedChildStartCount - remainingStarts);
				remainingStarts = 0;
			},
		};
	}

	private reserveChildStart(agentName: string | undefined): () => void {
		const context = this.subagentContext;
		if (context) {
			if (!agentName) {
				throw new Error(`Subagent "${context.agentName}" cannot start unnamed child subagents.`);
			}

			if (context.maxSubagentDepth !== undefined && context.depth >= context.maxSubagentDepth) {
				throw new Error(
					`Subagent "${context.agentName}" cannot delegate to "${agentName}": maxSubagentDepth ${context.maxSubagentDepth} reached at depth ${context.depth}.`,
				);
			}

			const allowedSubagents = normalizeUniqueNames(context.allowedSubagents);
			if (allowedSubagents && allowedSubagents.length === 0) {
				throw new Error(
					`Subagent "${context.agentName}" cannot delegate to "${agentName}": no child subagents are allowed.`,
				);
			}
			if (allowedSubagents && !allowedSubagents.includes(agentName)) {
				throw new Error(
					`Subagent "${context.agentName}" cannot delegate to "${agentName}". Allowed subagents: ${allowedSubagents.join(", ")}.`,
				);
			}

			if (
				context.maxChildAgents !== undefined &&
				this.childStartCount + this.reservedChildStartCount >= context.maxChildAgents
			) {
				throw new Error(
					`Subagent "${context.agentName}" cannot start more than ${context.maxChildAgents} child subagent${context.maxChildAgents === 1 ? "" : "s"}.`,
				);
			}
		}

		this.childStartCount += 1;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.childStartCount = Math.max(0, this.childStartCount - 1);
		};
	}

	private assertNotDisposed(): void {
		if (this.disposePromise) throw new Error("Subagent manager is disposed");
	}

	private beginStart(): () => void {
		this.assertNotDisposed();
		this.pendingStartCount += 1;
		let finished = false;
		return () => {
			if (finished) return;
			finished = true;
			this.pendingStartCount = Math.max(0, this.pendingStartCount - 1);
			if (this.pendingStartCount === 0) {
				for (const resolve of this.pendingStartWaiters) resolve();
				this.pendingStartWaiters.clear();
			}
		};
	}

	private waitForPendingStarts(): Promise<void> {
		if (this.pendingStartCount === 0) return Promise.resolve();
		return new Promise((resolve) => this.pendingStartWaiters.add(resolve));
	}

	private resolveDelegationScope(requested: SubagentDelegationScope | undefined): SubagentDelegationScopeLease {
		const inherited = this.subagentContext?.delegationScope;
		if (requested) {
			// A subagent runtime's children stay in its delegation tree: a scope outside it would lift the tree's limits.
			if (inherited && !requested.isWithin(inherited)) {
				throw new Error("Cannot start subagent: the delegation scope is outside this subagent's delegation tree.");
			}
			return { scope: requested, owned: false };
		}
		if (inherited) return { scope: inherited, owned: false };
		return {
			scope: new SubagentDelegationScope({ limits: this.delegationLimits, turnLimits: this.turnLimits }),
			owned: true,
		};
	}

	/**
	 * Every child joins the session tree, definition-backed or not: unnamed SDK
	 * starts share the same registry, delegation scope, and depth accounting, and
	 * are fail-closed for nested delegation because only a definition can declare
	 * an `allowedSubagents` policy.
	 */
	private createChildSubagentContext(
		id: string,
		definition: SubagentDefinition | undefined,
		delegationScope: SubagentDelegationScope,
		unlistedModel: Model<Api> | undefined,
	): SubagentRuntimeContext {
		const parentPath = this.subagentContext?.path ?? [];
		const agentName = definition?.name ?? "subagent";
		const inheritedMaxDepth = this.subagentContext?.maxSubagentDepth;
		const definitionMaxDepth = definition?.maxSubagentDepth;
		const maxSubagentDepth =
			inheritedMaxDepth === undefined
				? definitionMaxDepth
				: definitionMaxDepth === undefined
					? inheritedMaxDepth
					: Math.min(inheritedMaxDepth, definitionMaxDepth);
		const scratch = this.workBinding?.scratch?.();
		return {
			depth: (this.subagentContext?.depth ?? 0) + 1,
			agentName,
			subagentId: id,
			path: [...parentPath, agentName],
			delegationScope,
			registry: this.getRegistry(),
			allowedSubagents: definition?.allowedSubagents ?? [],
			...(maxSubagentDepth !== undefined ? { maxSubagentDepth } : {}),
			...(definition?.maxChildAgents !== undefined ? { maxChildAgents: definition.maxChildAgents } : {}),
			...(unlistedModel === undefined ? {} : { unlistedModel }),
			...(scratch === undefined
				? {}
				: {
						scratchParent: {
							sessionsDirectory: scratch.sessionsDirectory,
							rootDirectoryName: scratch.rootDirectoryName,
							directory: scratch.directory,
						},
					}),
		};
	}

	private async startRuntime(
		options: SubagentStartOptions,
		definitionOptions?: {
			definition: SubagentDefinition;
			allowedTools?: string[];
		},
		delegation?: {
			scopeLease: SubagentDelegationScopeLease;
			reservation: SubagentDelegationReservation;
		},
		control: SubagentRunControl = {},
	): Promise<LocalSubagentHandle> {
		// A new child runs where its start names, else where the conversation works now, and then loads its project
		// where the conversation does. A resumed child runs where its log records, which the conversation may have
		// left since, and loads the project its first start chose.
		const conversationProject = control.resume
			? readSubagentWorkInput(control.resume.item.input).conversationProject === true
			: options.cwd === undefined;
		const resumedCwd = control.resume === undefined ? undefined : options.sessionManager?.getCwd();
		const cwd = resumedCwd ?? options.cwd ?? this.workBinding?.workDirectory?.() ?? this.cwd;
		const projectCwd = conversationProject ? (this.projectCwd ?? this.cwd) : this.projectCwd;
		const agentDir = options.agentDir ?? this.agentDir;
		if (!delegation) {
			throw new Error("Subagent delegation scope is required");
		}
		let sessionManager = options.sessionManager;
		let managerTransferred = false;
		let id: string;
		let subagentContext: SubagentRuntimeContext;
		const childHost = this.childHost(agentDir);
		let runtime: HostedConversation;
		try {
			id = control.resume?.item.workId ?? `sa_${randomUUID()}`;
			if (sessionManager === undefined) {
				sessionManager = await this.createDefaultChildSessionManager(cwd);
				await this.inheritModelSelection(sessionManager);
			}
			// The log names its model by provider and id only: one the registry does not list runs as the parent runs it.
			const namedModel = sessionManager.getConversationState().context.model;
			subagentContext = this.createChildSubagentContext(
				id,
				definitionOptions?.definition,
				delegation.scopeLease.scope,
				namedModel ? this.workBinding?.unlistedModel?.(namedModel.provider, namedModel.modelId) : undefined,
			);
			managerTransferred = true;
			runtime = await this.openChild(childHost, {
				cwd,
				...(projectCwd === undefined ? {} : { projectCwd }),
				sessionManager,
				subagentContext,
			});
		} catch (error) {
			if (sessionManager && !managerTransferred) {
				return await closeConsumedSessionManager(
					sessionManager,
					error,
					"Subagent runtime preparation failed and its manager could not be closed",
				);
			}
			throw error;
		}
		let published = false;
		let abortRequested = false;
		/** The message of the limit that stopped the run, unless something else stopped it first. */
		let limitError: string | undefined;
		const markRunAbortRequested = (turnLimitError?: string): void => {
			if (abortRequested) return;
			abortRequested = true;
			// Every stop here marks the run before it aborts the child's session: one aborted already was
			// stopped in its own conversation, and the usage of its last reply may cross a limit only now.
			if (!runtime.session.signal?.aborted) {
				const scopeReason: unknown = delegation.scopeLease.scope.signal.reason;
				limitError =
					turnLimitError ?? (scopeReason instanceof SubagentLimitError ? scopeReason.message : undefined);
			}
			this.markActivityAbortRequested(id);
		};
		const budgetFinalizers: Array<() => void> = [];
		const teardownBudgetWiring = (): void => {
			const cleanupErrors: unknown[] = [];
			for (const finalize of budgetFinalizers.splice(0).reverse()) {
				try {
					finalize();
				} catch (error) {
					cleanupErrors.push(error);
				}
			}
			if (cleanupErrors.length === 1) throw cleanupErrors[0];
			if (cleanupErrors.length > 1) {
				throw new AggregateError(cleanupErrors, "Subagent turn-budget cleanup did not complete");
			}
		};
		/** Leaves the child: detaches the manager's client, which closes the child unless its runtime is retained. */
		let leaveChild: (() => Promise<void>) | undefined;
		let runtimeFinalizerTransferredToClient = false;
		let runtimeRegistration: SubagentRuntimeRegistration | undefined;
		let rollbackRuntimeRegistrationPromise: Promise<void> | undefined;
		let rollbackRuntimeRegistrationErrorReported = false;
		const rollbackRuntimeRegistration = async (): Promise<void> => {
			if (published) return;
			if (!rollbackRuntimeRegistrationPromise) {
				const registration = runtimeRegistration;
				runtimeRegistration = undefined;
				rollbackRuntimeRegistrationPromise = Promise.resolve().then(async () => {
					await registration?.rollback();
				});
			}
			try {
				await rollbackRuntimeRegistrationPromise;
			} catch (error) {
				if (rollbackRuntimeRegistrationErrorReported) return;
				rollbackRuntimeRegistrationErrorReported = true;
				throw error;
			}
		};
		try {
			const turnBudget = new SubagentTurnBudget(delegation.scopeLease.scope.turnLimits);
			let requiresFinalTurnReport = false;
			let stopAfterTurnForBudget = false;
			let pendingBudgetDelivery: string | undefined;
			let finalResponseSatisfiedBudget = false;
			const abortForTurnBudget = (): void => {
				stopAfterTurnForBudget = true;
				markRunAbortRequested(`Subagent ${id} exceeded its ${turnBudget.limits.maxTurns}-turn limit (maxTurns).`);
				void runtime.session.abort().catch(() => undefined);
			};
			const unregisterBudgetPolicy = runtime.session.registerTurnPolicy({
				beforeToolCall: async () => {
					if (!requiresFinalTurnReport) return undefined;
					return {
						block: true,
						reason:
							"This subagent's turn budget is exhausted. Do not use tools; return your best final report now.",
					};
				},
				nextAction: async (context) => {
					if (context.requestAuthority === "final_response") {
						pendingBudgetDelivery = undefined;
						finalResponseSatisfiedBudget = requiresFinalTurnReport;
						return undefined;
					}
					if (pendingBudgetDelivery !== undefined) {
						const content = pendingBudgetDelivery;
						pendingBudgetDelivery = undefined;
						return {
							type: "request",
							reason: "delivery",
							deliveries: [
								{
									messages: [
										{
											role: "user",
											content: [{ type: "text", text: content }],
											timestamp: Date.now(),
										},
									],
								},
							],
						};
					}
					if (stopAfterTurnForBudget && context.completedTurn) return { type: "stop" };
					return undefined;
				},
			});
			budgetFinalizers.push(unregisterBudgetPolicy);
			const unsubscribeSessionAccounting = runtime.session.subscribe(
				(event) => {
					if (event.type === "turn_end") {
						// turn_end also fires for error/aborted turns; those deliberately
						// consume budget so a flaky child still converges on its report
						// stage instead of retrying without bound.
						delegation.scopeLease.scope.recordTurn();
						if (finalResponseSatisfiedBudget) {
							finalResponseSatisfiedBudget = false;
							return;
						}
						const requestedTool =
							event.message.role === "assistant" &&
							event.message.content.some((content) => content.type === "toolCall");
						if (requiresFinalTurnReport) {
							stopAfterTurnForBudget = true;
							if (requestedTool) abortForTurnBudget();
							return;
						}
						const turnBudgetEvent = turnBudget.recordTurn();
						if (!turnBudgetEvent) return;
						if (turnBudgetEvent.stage === "exceeded") {
							// Defensive backstop only: both final-report branches below keep
							// requiresFinalTurnReport set, which short-circuits before
							// recordTurn, so this handler never advances the budget past
							// maxTurns itself.
							abortForTurnBudget();
							return;
						}
						if (turnBudgetEvent.stage === "warning") {
							if (!requestedTool) return;
							pendingBudgetDelivery = `This subagent has used ${turnBudgetEvent.turnsUsed} of its ${turnBudgetEvent.maxTurns} allowed turns. Stop broad exploration, finish the current line of inquiry, and begin synthesizing a report.`;
							return;
						}
						if (!requestedTool) {
							// The child finished naturally at its limit. Keep the report-only
							// posture so a later re-prompt yields tool-blocked one-turn
							// replies instead of burning a turn into the exceeded backstop.
							requiresFinalTurnReport = true;
							stopAfterTurnForBudget = true;
							return;
						}
						requiresFinalTurnReport = true;
						pendingBudgetDelivery = `This subagent has reached its ${turnBudgetEvent.maxTurns}-turn limit. Do not call any more tools. Return your best final report now, including useful findings, evidence, and any unresolved gaps.`;
						return;
					}
					if (event.type !== "message_end" || event.message.role !== "assistant") return;
					const usage = event.message.usage;
					delegation.scopeLease.scope.recordUsage(
						usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
						usage.cost.total,
					);
				},
				{ monitorGitContext: false },
			);
			budgetFinalizers.push(unsubscribeSessionAccounting);
			if (definitionOptions) {
				await this.applyDefinitionToRuntime(
					runtime,
					definitionOptions.definition,
					definitionOptions.allowedTools,
					subagentContext,
				);
			}

			let handle: LocalSubagentHandle | undefined;
			const disposeRuntimeOnClose = !this.retainRuntimeOnDispose;
			const childClient = this.createChildClient(childHost, runtime, id, disposeRuntimeOnClose);
			const unsubscribeEvents = runtime.session.subscribe(
				(event) => {
					this.recordActivityEvent(id, event);
					handle?.handleEvent(event);
				},
				{ monitorGitContext: false },
			);
			// An anchoring client owns the runtime's close from here, including when attaching fails.
			runtimeFinalizerTransferredToClient = disposeRuntimeOnClose;
			leaveChild = async () => {
				unsubscribeEvents();
				if (childHost.conversationOf(childClient) !== undefined) await childHost.detach(childClient);
				else if (disposeRuntimeOnClose && !runtime.closed) await childHost.close(runtime);
			};
			await childHost.attach(childClient, runtime);
			void runtime.startRecoveredClientInputs().catch(() => undefined);
			runtimeRegistration = await this.notifyRuntimeCreated({
				id,
				host: childHost,
				conversation: runtime,
				definition: definitionOptions?.definition,
			});
			const publish = (message: string): void => {
				if (published) return;
				runtimeRegistration?.commit();
				runtimeRegistration = undefined;
				published = true;
				// A resumed run took its record back when it was prepared.
				if (!control.resume) {
					this.getRegistry().register({
						id,
						...(this.subagentContext ? { parentId: this.subagentContext.subagentId } : {}),
						agent: {
							name: definitionOptions?.definition.name ?? "subagent",
							...(definitionOptions?.definition.source ? { source: definitionOptions.definition.source } : {}),
						},
						path: subagentContext.path,
					});
					this.getRegistry().setTask(id, message);
				}
				this.registerActivity(id, runtime, definitionOptions?.definition, control.resume?.task ?? message);
			};
			/** Why the child's prompt failed, and whether a stop was asked for first. */
			let promptFailure: { readonly error: unknown; readonly stopped: boolean } | undefined;
			/**
			 * The child's work: it ends with the child's run, which a cancel or
			 * close of the work stops. A resumed run is prompted to continue first.
			 * The tool the child runs, or ran last, is the work's live progress.
			 */
			const runWork = async (ctx: WorkContext, continuation?: string): Promise<WorkExecution> => {
				const stop = (): void => {
					markRunAbortRequested();
					void runtime.session.abort().catch(() => undefined);
				};
				ctx.signal.addEventListener("abort", stop, { once: true });
				if (ctx.signal.aborted) stop();
				const unsubscribeActivity = runtime.session.subscribe(
					(event) => {
						if (event.type !== "tool_execution_start") return;
						ctx.progress({ text: workText(subagentToolActivity(event.toolName, event.args)) });
					},
					{ monitorGitContext: false },
				);
				try {
					const completion = handle!.waitForEnd();
					if (continuation !== undefined) await handle!.prompt(continuation);
					return subagentExecution(await completion);
				} catch (error) {
					const stopped = promptFailure?.stopped ?? abortRequested;
					return stopped
						? { outcome: "cancelled", ...(limitError === undefined ? {} : { error: limitError }) }
						: { outcome: "failed", error: errorMessage(promptFailure?.error ?? error) };
				} finally {
					unsubscribeActivity();
					ctx.signal.removeEventListener("abort", stop);
					if (control.detached) {
						await handle!.dispose().catch(() => undefined);
						// A detached run's conversation closes with the run, also where the host retains
						// children for live attachment: nothing else would close it before its owner does.
						if (!runtime.closed) await childHost.close(runtime).catch(() => undefined);
					}
				}
			};
			/** Record the child's work before its first prompt, in the conversation the manager belongs to. */
			const recordWork = async (message: string): Promise<void> => {
				const work = this.workBinding?.work();
				if (!work || control.resume) return;
				const childLog = runtime.session.sessionManager;
				const ref = childLog.getSessionRef();
				await work.start(
					SUBAGENT_WORK_KIND,
					{
						agent: definitionOptions?.definition.name ?? "subagent",
						task: message,
						// A resume loads the same project, wherever the conversation works then.
						...(conversationProject ? { conversationProject: true } : {}),
					},
					(ctx) => runWork(ctx),
					{
						workId: id,
						...(options.toolCallId === undefined ? {} : { toolCallId: options.toolCallId }),
						// A nested child's parent is its parent run, in the parent conversation's log.
						...(control.parentWorkId !== undefined
							? { parentWorkId: control.parentWorkId }
							: this.subagentContext
								? { parentWorkId: this.subagentContext.subagentId }
								: {}),
						child: { conversation: childLog.getSessionId(), ...(ref === undefined ? {} : { ref }) },
					},
				);
			};
			let idleActivityRevision = -1;
			handle = new LocalSubagentHandle({
				id,
				sessionId: runtime.session.sessionId,
				conversation: runtime,
				sessionRef: runtime.session.sessionRef,
				leave: leaveChild,
				abortRuntime: (source) => runtime.session.abort(source),
				removeFromManager: (handleId) => {
					this.handles.delete(handleId);
				},
				onPromptAccepted: publish,
				recordWork,
				onPromptFailed: async (error) => {
					promptFailure ??= { error, stopped: abortRequested };
					if (published) {
						this.finishActivity(
							id,
							abortRequested ? "cancelled" : "failed",
							abortRequested ? limitError : errorMessage(error),
						);
						return;
					}
					await rollbackRuntimeRegistration();
				},
				onAbortRequested: () => markRunAbortRequested(),
				isAbortRequested: () => abortRequested,
				resolveTerminalResult: (event) => resolveTerminalResult(event, abortRequested, limitError),
				// Turn-budget wiring outlives the first terminal: scope accounting on
				// a disposed scope is a guarded no-op, while the per-runtime turn
				// posture keeps applying to re-prompts until the runtime is disposed.
				onTerminal: () => {
					delegation.reservation.release();
					if (delegation.scopeLease.owned) delegation.scopeLease.scope.dispose();
				},
				onDispose: async () => {
					teardownBudgetWiring();
					await rollbackRuntimeRegistration();
				},
				waitForIdle: async () => {
					idleActivityRevision = runtime.session.activityRevision;
					await runtime.session.waitForIdle();
					await runtime.session.work.waitForIdle();
					await runtime.session.waitForIdle();
				},
				isIdle: () =>
					idleActivityRevision === runtime.session.activityRevision &&
					!runtime.session.isStreaming &&
					runtime.session.work.running().length === 0,
			});
			delegation.reservation.commit(id, () => {
				markRunAbortRequested();
				void runtime.session.abort();
			});
			handle.runWork = runWork;
			this.handles.set(id, handle);
			void handle.waitForEnd().then(
				(result) => {
					this.finishActivity(id, result.status, result.error);
					const output = getFinalAssistantText(result.event);
					this.getRegistry().complete(id, result.status, {
						...(output !== undefined ? { output } : {}),
						...(result.error !== undefined ? { error: result.error } : {}),
					});
				},
				(error: unknown) => {
					const status = abortRequested ? "cancelled" : "failed";
					const message = abortRequested ? limitError : errorMessage(error);
					this.finishActivity(id, status, message);
					this.getRegistry().complete(id, status, message !== undefined ? { error: message } : {});
				},
			);
			return handle;
		} catch (error) {
			const cleanupErrors: unknown[] = [];
			try {
				teardownBudgetWiring();
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
			if (leaveChild) {
				try {
					await leaveChild();
				} catch (cleanupError) {
					cleanupErrors.push(cleanupError);
				}
			}
			try {
				await rollbackRuntimeRegistration();
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
			if (!runtimeFinalizerTransferredToClient) {
				try {
					await childHost.close(runtime);
				} catch (cleanupError) {
					cleanupErrors.push(cleanupError);
				}
			}
			if (cleanupErrors.length > 0) {
				throw new AggregateError([error, ...cleanupErrors], "Subagent startup failed and cleanup did not complete");
			}
			throw error;
		}
	}

	private registerActivity(
		id: string,
		conversation: HostedConversation,
		definition: SubagentDefinition | undefined,
		task: string,
	): void {
		const now = Date.now();
		const activity: MutableSubagentActivity = {
			id,
			sessionId: conversation.session.sessionId,
			agent: {
				name: definition?.name ?? "subagent",
				source: definition?.source,
			},
			task,
			status: "running",
			startedAt: now,
			updatedAt: now,
			finishedAt: undefined,
			abortRequested: false,
			events: [],
			droppedEvents: 0,
			transcript: [],
			sessionStats: undefined,
			error: undefined,
			conversation,
			nextSequence: 0,
		};
		this.activities.set(id, activity);
		this.trimActivities();
		this.notifyActivity(activity);
	}

	private markActivityAbortRequested(id: string): void {
		const activity = this.activities.get(id);
		if (!activity || activity.status !== "running") return;
		activity.abortRequested = true;
		activity.updatedAt = Date.now();
		this.notifyActivity(activity);
	}

	private recordActivityEvent(id: string, event: SubagentEvent): void {
		const activity = this.activities.get(id);
		if (!activity) return;
		const now = Date.now();
		const previous = activity.events[activity.events.length - 1];
		const coalesceMessageUpdate = previous?.event.type === "message_update" && event.type === "message_update";
		const coalesceToolUpdate =
			previous?.event.type === "tool_execution_update" &&
			event.type === "tool_execution_update" &&
			previous.event.toolCallId === event.toolCallId;
		if (previous && (coalesceMessageUpdate || coalesceToolUpdate)) {
			previous.timestamp = now;
			previous.event = event;
		} else {
			activity.events.push({ sequence: activity.nextSequence, timestamp: now, event });
			activity.nextSequence += 1;
			if (activity.events.length > MAX_RETAINED_ACTIVITY_EVENTS) {
				activity.events.shift();
				activity.droppedEvents += 1;
			}
		}
		activity.updatedAt = now;
		this.notifyActivity(activity);
	}

	private finishActivity(id: string, status: SubagentResultStatus, error?: string): void {
		const activity = this.activities.get(id);
		if (!activity || activity.status !== "running") return;
		const conversation = activity.conversation;
		if (conversation) {
			activity.transcript = [...conversation.session.messages];
			activity.sessionStats = conversation.session.getSessionStats();
		}
		const now = Date.now();
		activity.conversation = undefined;
		activity.status = status;
		activity.finishedAt = now;
		activity.updatedAt = now;
		activity.error = error;
		this.notifyActivity(activity);
		this.trimActivities();
	}

	private snapshotActivity(activity: MutableSubagentActivity): SubagentActivity {
		const conversation = activity.conversation;
		const transcript = conversation ? [...conversation.session.messages] : [...activity.transcript];
		const sessionStats = conversation ? conversation.session.getSessionStats() : activity.sessionStats;
		return {
			id: activity.id,
			sessionId: activity.sessionId,
			agent: { ...activity.agent },
			...(activity.task !== undefined ? { task: activity.task } : {}),
			status: activity.status,
			startedAt: activity.startedAt,
			updatedAt: activity.updatedAt,
			...(activity.finishedAt !== undefined ? { finishedAt: activity.finishedAt } : {}),
			abortRequested: activity.abortRequested,
			events: activity.events.map((entry) => ({ ...entry })),
			droppedEvents: activity.droppedEvents,
			transcript,
			...(sessionStats ? { sessionStats } : {}),
			...(activity.error ? { error: activity.error } : {}),
		};
	}

	private notifyActivity(activity: MutableSubagentActivity): void {
		for (const listener of this.activityListeners) {
			try {
				listener(activity.id);
			} catch {
				// Observer failures must not affect child execution.
			}
		}
	}

	private trimActivities(): void {
		while (this.activities.size > MAX_RETAINED_ACTIVITIES) {
			let oldestTerminal: MutableSubagentActivity | undefined;
			for (const activity of this.activities.values()) {
				if (activity.status !== "running") {
					oldestTerminal = activity;
					break;
				}
			}
			if (!oldestTerminal) return;
			this.activities.delete(oldestTerminal.id);
		}
	}

	private async createDefaultChildSessionManager(cwd: string): Promise<SessionManager> {
		if (!this.parentSessionManager?.isPersisted()) {
			return SessionManager.inMemory(cwd);
		}
		const parentSession = this.parentSessionManager.getSessionRef();
		if (!parentSession) {
			throw new Error("Persisted parent session is missing its session reference");
		}
		return SessionManager.create(cwd, this.parentSessionManager.getSessionDir(), {
			origin: "subagent",
			parentSession,
		});
	}

	/**
	 * Start a new child's log with the model, thinking level, and Fast mode the parent conversation runs
	 * with now, as its log names them: the child runs with its parent's selection, not the defaults of a new
	 * conversation. A definition's `model` and `thinking` apply over it. A log a start supplies, such as a
	 * resumed child's, keeps its own.
	 */
	private async inheritModelSelection(child: SessionManager): Promise<void> {
		const parent = this.parentSessionManager?.getConversationState().context;
		// A parent that names no model selected nothing to inherit.
		if (!parent?.model) return;
		await child.logWriter.appendModelChange(parent.model.provider, parent.model.modelId);
		await child.logWriter.appendThinkingLevelChange(parent.thinkingLevel);
		if (parent.fastMode) await child.logWriter.appendFastModeChange(true);
	}

	/**
	 * Recover the runs of earlier processes into the registry from the
	 * conversation's `subagent` work and, through each child's locator, the
	 * child logs' (root manager only: descendants share the root registry).
	 * Lazy and idempotent; awaited from the model-facing paths before registry
	 * reads. A child log that cannot be read leaves its descendants out.
	 */
	async ensureRegistryHydrated(): Promise<void> {
		const binding = this.workBinding;
		if (this.subagentContext || !binding) {
			return;
		}
		this.hydrationPromise ??= this.hydrateWork(binding.work()).catch((error) => {
			// An unexpected failure must not brick later registry reads on a memoized rejection.
			this.hydrationPromise = undefined;
			throw error;
		});
		return this.hydrationPromise;
	}

	private async hydrateWork(work: WorkRegistry): Promise<void> {
		// Work this process runs registers as it publishes; the rest is history or suspended.
		const running = new Set(work.running().map((record) => record.workId));
		await this.hydrateRuns(
			this.getRegistry(),
			work.list().filter((record) => !running.has(record.workId)),
			this.parentSessionManager,
			[],
			undefined,
			new Set(),
			(id) => work.get(id),
		);
	}

	private async hydrateRuns(
		registry: SubagentRegistry,
		records: Iterable<WorkRecord>,
		log: SessionManager | undefined,
		ancestorPath: readonly string[],
		parentId: string | undefined,
		visited: Set<string>,
		source?: (id: string) => WorkRecord | undefined,
	): Promise<void> {
		for (const record of records) {
			if (record.kind !== SUBAGENT_WORK_KIND) continue;
			const { agent, task } = readSubagentWorkInput(record.input);
			const path = [...ancestorPath, agent];
			const time = workTimes(log, record);
			registry.hydrate({
				id: record.workId,
				...(parentId === undefined ? {} : { parentId }),
				agent: { name: agent },
				path,
				...(task === undefined ? {} : { task }),
				status: record.outcome ?? "suspended",
				...(record.result?.output === undefined ? {} : { output: record.result.output.text }),
				...(record.error === undefined ? {} : { error: record.error }),
				startedAt: time.startedAt ?? Date.now(),
				...(time.finishedAt === undefined ? {} : { finishedAt: time.finishedAt }),
				...(record.outcome === undefined && source ? { source: () => source(record.workId) } : {}),
			});
			const ref = record.child?.ref;
			if (!ref) continue;
			const key = JSON.stringify([ref.storeId, ref.sessionId, ref.sessionGeneration]);
			if (visited.has(key)) continue;
			visited.add(key);
			// One macrotask per child keeps large log loads from monopolizing the event loop.
			await new Promise((resolve) => setImmediate(resolve));
			let child: SessionManager;
			try {
				child = await SessionManager.openReadOnly(ref);
			} catch {
				continue;
			}
			try {
				await this.hydrateRuns(
					registry,
					child.getConversationState().work.values(),
					child,
					path,
					record.workId,
					visited,
				);
			} finally {
				await child.closePersistence();
			}
		}
	}

	/**
	 * Prepare suspended subagent work to continue: reopen its child's log and
	 * runtime under its id, clamped to the conversation's tool policy as a new
	 * start is. The returned executor prompts the child to finish its task.
	 */
	private async prepareResume(item: WorkRecord, signal: AbortSignal): Promise<WorkExecutor> {
		const { agent, task } = readSubagentWorkInput(item.input);
		const definition = this.getDefinition(agent);
		const ref = item.child?.ref;
		if (!ref) throw new Error("its conversation was not persisted");
		if (signal.aborted) throw new Error("Operation aborted");
		let sessionManager: SessionManager;
		try {
			sessionManager = await SessionManager.open(ref);
		} catch (error) {
			if (error instanceof ConversationLockedError) throw error;
			throw new Error("its conversation's log no longer exists");
		}
		// The locator must name a subagent log this conversation created.
		const header = sessionManager.getHeader();
		const parentId = this.parentSessionManager?.getSessionId();
		if (header?.origin !== "subagent" || parentId === undefined || header.parentSession?.sessionId !== parentId) {
			await sessionManager.closePersistence().catch(() => undefined);
			throw new Error("its log is not a subagent conversation of this conversation");
		}
		const allowedTools = this.workBinding?.allowedTools();
		const handle = await this.startNamed(
			agent,
			{ sessionManager, ...(allowedTools === undefined ? {} : { allowedTools }) },
			{ detached: true, resume: { item, ...(task === undefined ? {} : { task }) } },
		);
		// The record runs again before its work does, so a follow waits for the resumed run.
		this.getRegistry().resumed({
			id: item.workId,
			...(this.subagentContext ? { parentId: this.subagentContext.subagentId } : {}),
			agent: { name: definition.name, source: definition.source },
			path: [...(this.subagentContext?.path ?? []), definition.name],
			...(task === undefined ? {} : { task }),
		});
		const runWork = handle.runWork;
		if (!runWork) throw new Error("its runtime did not start");
		// A child stopped before it took its task is given the task, as far as its work kept it.
		const started = handle.conversation.session.messages.some((message) => message.role === "user");
		const continuation = started || task === undefined ? SUBAGENT_RESUME_PROMPT : task;
		// Delivered only when a client resumed a run a tool call had started: the finish of a run the model resumed,
		// or one an extension or a client started, asks for no notice, and the kind delivers none by itself.
		const deliver = { text: `Read its result with the \`subagent\` tool: \`{ "follow": "${item.workId}" }\`.` };
		return async (ctx) => ({ ...(await runWork(ctx, continuation)), deliver });
	}

	private async notifyRuntimeCreated(options: {
		id: string;
		host: ConversationHost;
		conversation: HostedConversation;
		definition?: SubagentDefinition;
	}): Promise<SubagentRuntimeRegistration | undefined> {
		if (!this.onRuntimeCreated) {
			return undefined;
		}
		const parentSessionRef = this.parentSessionManager?.getSessionRef();
		return (
			(await this.onRuntimeCreated({
				id: options.id,
				sessionId: options.conversation.session.sessionId,
				host: options.host,
				conversation: options.conversation,
				...(options.definition ? { definition: options.definition } : {}),
				...(this.parentSessionManager ? { parentSessionId: this.parentSessionManager.getSessionId() } : {}),
				...(parentSessionRef ? { parentSessionRef } : {}),
			})) ?? undefined
		);
	}

	private resolveDefinition(
		agentName: string,
		resourceLoaderOverride: ResourceLoader | undefined,
	): SubagentDefinition {
		const resourceLoader = resourceLoaderOverride ?? this.resourceLoader;
		if (!resourceLoader) {
			throw new SubagentDefinitionNotFoundError(agentName, []);
		}

		const result = resourceLoader.getSubagents();
		const definition = result.definitions.find((candidate) => candidate.name === agentName.trim());
		if (!definition) {
			throw new SubagentDefinitionNotFoundError(
				agentName,
				result.definitions.map((candidate) => candidate.name),
				result.diagnostics,
			);
		}
		return definition;
	}

	private async applyDefinitionToRuntime(
		runtime: HostedConversation,
		definition: SubagentDefinition,
		allowedTools: string[] | undefined,
		subagentContext: SubagentRuntimeContext | undefined,
	): Promise<void> {
		const allowedSubagents = normalizeUniqueNames(definition.allowedSubagents) ?? [];
		const activeTools = resolveEffectiveTools({
			requestedTools: definition.tools,
			excludedTools:
				allowedSubagents.length === 0
					? [...(definition.excludedTools ?? []), "subagent"]
					: definition.excludedTools,
			allowedTools,
			defaultTools: runtime.session.getActiveToolNames(),
		});
		if (activeTools) {
			runtime.session.setActiveToolsByName(activeTools);
		}
		runtime.session.appendSystemPromptContext(definition.systemPrompt);
		if (runtime.session.getActiveToolNames().includes(SUBAGENT_REGISTRY_TOOL_NAME)) {
			const snapshot = formatDelegationSnapshot(
				this.getRegistry().snapshotForFollower(
					DELEGATION_SNAPSHOT_MAX_RECORDS,
					subagentContext?.subagentId,
					this.subagentContext?.subagentId,
				),
			);
			if (snapshot) {
				runtime.session.appendSystemPromptContext(snapshot);
			}
		}

		let thinkingLevel = this.validateThinkingLevel(definition);
		if (definition.model) {
			const availableModels = await runtime.session.modelRegistry.getAvailable();
			const resolved = parseModelPattern(definition.model, availableModels, {
				allowInvalidThinkingLevelFallback: false,
			});
			if (!resolved.model) {
				throw new SubagentDefinitionConfigurationError(
					definition.name,
					"model",
					`model reference "${definition.model}" is not available or is not configured`,
				);
			}
			await runtime.session.setModel(resolved.model, { persistDefault: false });
			thinkingLevel ??= resolved.thinkingLevel;
		}

		if (thinkingLevel) {
			await runtime.session.setThinkingLevel(thinkingLevel, { persistDefault: false });
		}
	}

	private validateThinkingLevel(definition: SubagentDefinition): ThinkingLevel | undefined {
		if (!definition.thinking) {
			return undefined;
		}
		// Discovery keeps invalid frontmatter as diagnostics, but definition-backed starts fail
		// before prompting so callers get a clear configuration error for this subagent.
		if (!isThinkingLevel(definition.thinking)) {
			throw new SubagentDefinitionConfigurationError(
				definition.name,
				"thinking",
				`"${definition.thinking}" is not a supported thinking level`,
			);
		}
		return definition.thinking;
	}

	/**
	 * The manager's client of one child conversation: it binds the child's
	 * extensions and, when it anchors the child, closes it as it leaves. It
	 * answers no host requests, so the child's dialogs resolve to their
	 * defaults. A child is pinned, so its session changes fail.
	 */
	private createChildClient(
		host: ConversationHost,
		conversation: HostedConversation,
		id: string,
		anchor: boolean,
	): HostClient {
		const client: HostClient = {
			id: `subagent:${id}`,
			...(anchor ? { anchor: true } : {}),
			surface: {
				commandContextActions: {
					waitForIdle: () => conversation.session.waitForIdle(),
					newSession: (options) => openNewSession(host, client, options),
					fork: async (entryId, options) => {
						const result = await openFork(host, client, entryId, options);
						return result.cancelled
							? result
							: { cancelled: false, sessionId: result.sessionId, seeded: result.seeded };
					},
					navigateTree: async (targetId, options) => {
						const result = await conversation.session.navigateTree(targetId, {
							summarize: options?.summarize,
							customInstructions: options?.customInstructions,
							replaceInstructions: options?.replaceInstructions,
							label: options?.label,
						});
						return { cancelled: result.cancelled };
					},
					switchSession: (sessionRef, options) => openStoredSession(host, client, sessionRef, options),
					reload: () => conversation.session.reload(),
				},
			},
			move: { kind: "in_place", onMoved: () => {} },
		};
		return client;
	}

	/**
	 * The host of this manager's child conversations under `agentDir`. A child
	 * stays open until the manager's client of it, or the owner that retains
	 * it, closes it.
	 */
	private childHost(agentDir: string): ConversationHost {
		let host = this.childHosts.get(agentDir);
		if (!host) {
			host = new ConversationHost({
				factory: this.createRuntime,
				agentDir,
				extensionMode: "rpc",
				whenUnattached: "keep",
				...(this.worktreeDaemon === undefined ? {} : { worktreeDaemon: this.worktreeDaemon }),
			});
			this.childHosts.set(agentDir, host);
		}
		return host;
	}

	/** Open a child conversation over `sessionManager`, owned by this manager: no client can move away from it. */
	private async openChild(
		host: ConversationHost,
		options: {
			cwd: string;
			projectCwd?: string;
			sessionManager: SessionManager;
			subagentContext: SubagentRuntimeContext;
		},
	): Promise<HostedConversation> {
		const opened = await host.open(
			{ kind: "adopt", sessionManager: options.sessionManager, cwd: options.cwd },
			{
				subagentContext: options.subagentContext,
				lifetime: "owner",
				...(options.projectCwd === undefined || sameFilesystemLocation(options.projectCwd, options.cwd)
					? {}
					: { projectCwd: options.projectCwd }),
				...(this.workspaceName === undefined ? {} : { workspaceName: this.workspaceName }),
				...(this.baseRef === undefined ? {} : { baseRef: this.baseRef }),
			},
		);
		if (opened.cancelled) throw new Error("Subagent conversation open was cancelled");
		return opened.conversation;
	}
}
