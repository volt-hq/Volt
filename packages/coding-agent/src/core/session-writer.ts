/**
 * Session writes. A `SessionManager` is a read view of one session's log; its
 * entries are written by whoever writes that log:
 *
 * - before a conversation opens the log, the manager's {@link LogWriter}
 *   (setup, seeding, handoff, and metadata a host records before it publishes
 *   the session);
 * - while a live session's conversation holds the log, that session's writer
 *   ({@link ConversationSessionWriter}), whose writes are conversation intents.
 *
 * Code that may run in either phase takes a {@link SessionWriter}. Every write
 * resolves after its entries commit, and the writer's view already holds them.
 */

import { randomUUID } from "node:crypto";
import type { ImageContent, JsonCompatibleInput, JsonValue, Message, TextContent } from "@hansjm10/volt-ai";
import { RpcGitContextSchema } from "@hansjm10/volt-protocol";
import type { RpcGitContext } from "@hansjm10/volt-protocol/git-context";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { isDeepStrictEqual } from "util";
import { resolvePath } from "../utils/paths.ts";
import { collectEntriesForBranchSummary } from "./compaction/branch-summarization.ts";
import { collectFileOps, computeFileLists } from "./compaction/utils.ts";
import { toLogEntryDraft } from "./conversation-log/entry-codec.ts";
import {
	type BashExecutionMessage,
	type ClientUserMessage,
	type CustomMessage,
	withoutClientMessageId,
} from "./messages.ts";
import { type PlanningState, parsePlanningState } from "./planning.ts";
import type { PrReviewPlacement } from "./pr-review-placement.ts";
import type { ReviewLogState } from "./review-log-state.ts";
import { digestClientInputPayload, parseSessionEntryForAdmission } from "./session-entry-codec.ts";
import { REVIEW_SESSION_ENTRY_TYPE_NAMES } from "./session-entry-types.ts";
import type {
	BranchSummaryEntry,
	ClientInputQueuedEntry,
	ClientInputReceiptEntry,
	CompactionEntry,
	CustomEntry,
	CustomMessageEntry,
	FastModeChangeEntry,
	LabelEntry,
	ModelChangeEntry,
	PlanningStateChangeEntry,
	PrReviewBindingEntry,
	ReadonlySessionManager,
	ReviewAliasEntry,
	ReviewDiscussionEntry,
	ReviewDiscussionLinkEntry,
	ReviewDiscussionResetEntry,
	ReviewGeneralEntry,
	SessionEntry,
	SessionInfoEntry,
	SessionManager,
	SessionMessageEntry,
	SessionStartGitContextEntry,
	SessionWrite,
	ThinkingLevelChangeEntry,
} from "./session-manager.ts";
import { readonlySessionView } from "./session-manager.ts";
import { HOST_CUSTOM_MESSAGE_TYPES } from "./ui/message-presenters.ts";

type RecordOf<E extends SessionEntry> = Omit<E, "id" | "parentId" | "timestamp">;

/** A review record (session-entry-types.ts), without its envelope. */
export type ReviewRecord =
	| RecordOf<ReviewGeneralEntry>
	| RecordOf<ReviewAliasEntry>
	| RecordOf<ReviewDiscussionEntry>
	| RecordOf<ReviewDiscussionResetEntry>
	| RecordOf<ReviewDiscussionLinkEntry>;

/** What a review write appends, built from the committed review state, and what it resolves with. */
export interface ReviewRecords<T> {
	readonly records: readonly ReviewRecord[];
	readonly result: T;
}

/**
 * The writes of one session, before or while it is live. Each resolves after
 * its entry commits; `sessionManager` then holds it.
 */
export interface SessionWriter {
	/** The read view of the session this writer writes. */
	readonly sessionManager: SessionManager;
	/** Append a message as a child of the leaf; resolves with its entry id. */
	appendMessage(message: Message | CustomMessage | BashExecutionMessage): Promise<string>;
	/** Append extension data that never reaches the model; resolves with its entry id. */
	appendCustomEntry<T = JsonValue>(customType: string, data?: JsonCompatibleInput<T>): Promise<string>;
	/**
	 * Append an extension message that participates in model context; `display`
	 * shows it in the transcript. Resolves with its entry id.
	 */
	appendCustomMessageEntry<T = JsonValue>(
		customType: string,
		content: string | (TextContent | ImageContent)[],
		display: boolean,
		details?: JsonCompatibleInput<T>,
		timestamp?: number,
	): Promise<string>;
	appendModelChange(provider: string, modelId: string): Promise<void>;
	appendThinkingLevelChange(thinkingLevel: ThinkingLevelChangeEntry["thinkingLevel"]): Promise<void>;
	appendFastModeChange(enabled: boolean): Promise<void>;
	/** Append one complete Plan mode snapshot. */
	appendPlanningState(planning: PlanningState): Promise<void>;
	/** Set the session's display name. */
	appendSessionInfo(name: string): Promise<void>;
	/** Set, or with an empty or missing label clear, the label of a conversation entry. */
	appendLabelChange(targetId: string, label: string | undefined): Promise<void>;
	/**
	 * Record the first completed Git observation of a session this manager
	 * created. Resolves `false` when the session already has one or was not
	 * created by its manager.
	 */
	recordStartingGitContext(gitContext: RpcGitContext | null): Promise<boolean>;
	/**
	 * Record the immutable PR checkout identity of a session. Host admission
	 * awaits it before publishing the session; recording the same placement
	 * again is a no-op, and a different one is refused.
	 */
	recordPrReviewBinding(placement: PrReviewPlacement): Promise<void>;
	/**
	 * Append review records, host records that never move the leaf, which
	 * `build` makes from this session's committed review state; no other
	 * review record of the session commits between that read and the append,
	 * so a check `build` makes holds when its records commit. Resolves with
	 * `build`'s result.
	 */
	recordReviewState<T>(build: (state: ReviewLogState) => ReviewRecords<T>): Promise<T>;
}

/** Placeholder envelope of an entry admitted before its writer assigns its id and parent. */
const PENDING_ENTRY_ID = "pending";

const STARTING_GIT_CONTEXT = Type.Union([RpcGitContextSchema, Type.Null()]);

/**
 * Admit an entry when its write is called: the write then owns a canonical
 * copy of the caller's values, and invalid values are refused before the
 * write is queued. Its writer assigns the entry's id and parent when it commits.
 */
function admitEntry<T extends SessionEntry>(entry: T): T {
	return parseSessionEntryForAdmission(entry, `Session ${entry.type} entry`) as T;
}

function pendingEnvelope(timestamp = new Date().toISOString()): { id: string; parentId: null; timestamp: string } {
	return { id: PENDING_ENTRY_ID, parentId: null, timestamp };
}

function messageEntry(
	message: Message | ClientUserMessage | CustomMessage | BashExecutionMessage,
): SessionMessageEntry {
	return admitEntry<SessionMessageEntry>({
		type: "message",
		...pendingEnvelope(),
		// The client input identity moves from the runtime message to the entry envelope.
		...("clientMessageId" in message
			? { message: withoutClientMessageId(message), clientMessageId: message.clientMessageId }
			: { message }),
	});
}

function thinkingLevelEntry(thinkingLevel: ThinkingLevelChangeEntry["thinkingLevel"]): ThinkingLevelChangeEntry {
	return admitEntry<ThinkingLevelChangeEntry>({ type: "thinking_level_change", ...pendingEnvelope(), thinkingLevel });
}

function fastModeEntry(enabled: boolean): FastModeChangeEntry {
	return admitEntry<FastModeChangeEntry>({ type: "fast_mode_change", ...pendingEnvelope(), enabled });
}

function modelEntry(provider: string, modelId: string): ModelChangeEntry {
	return admitEntry<ModelChangeEntry>({ type: "model_change", ...pendingEnvelope(), provider, modelId });
}

function planningEntry(planning: PlanningState): PlanningStateChangeEntry {
	return admitEntry<PlanningStateChangeEntry>({
		type: "planning_state_change",
		...pendingEnvelope(),
		planning: parsePlanningState(planning),
	});
}

function customEntry(customType: string, data?: JsonValue): CustomEntry {
	return admitEntry<CustomEntry>({
		type: "custom",
		customType,
		...(data === undefined ? {} : { data }),
		...pendingEnvelope(),
	});
}

function sessionInfoEntry(name: string): SessionInfoEntry {
	return admitEntry<SessionInfoEntry>({ type: "session_info", ...pendingEnvelope(), name: name.trim() });
}

function customMessageEntry(
	customType: string,
	content: string | (TextContent | ImageContent)[],
	display: boolean,
	details?: JsonValue,
	timestamp?: number,
): CustomMessageEntry {
	return admitEntry<CustomMessageEntry>({
		type: "custom_message",
		customType,
		content,
		display,
		...(details === undefined ? {} : { details }),
		...pendingEnvelope(timestamp === undefined ? undefined : new Date(timestamp).toISOString()),
	});
}

function labelEntry(targetId: string, label: string | undefined): LabelEntry {
	return admitEntry<LabelEntry>({
		type: "label",
		...pendingEnvelope(),
		targetId,
		...(label === undefined ? {} : { label }),
	});
}

function startingGitContextEntry(gitContext: RpcGitContext | null): SessionStartGitContextEntry {
	if (!Check(STARTING_GIT_CONTEXT, gitContext)) {
		throw new Error("Cannot record invalid starting Git context metadata");
	}
	return admitEntry<SessionStartGitContextEntry>({
		type: "session_start_git_context",
		...pendingEnvelope(),
		gitContext,
	});
}

function prReviewBindingEntry(placement: PrReviewPlacement, sessionManager: SessionManager): PrReviewBindingEntry {
	const entry = admitEntry<PrReviewBindingEntry>({ type: "pr_review_binding", ...pendingEnvelope(), placement });
	if (resolvePath(entry.placement.cwd) !== sessionManager.getCwd()) {
		throw new Error("PR review binding cwd does not match the session");
	}
	return entry;
}

/** A review record admitted as an entry. Only the review types are review records. */
export function admitReviewRecord(record: ReviewRecord): SessionEntry {
	if (!REVIEW_SESSION_ENTRY_TYPE_NAMES.has(record.type)) {
		throw new Error(`Entry type ${JSON.stringify(record.type)} is not a review record`);
	}
	return admitEntry({ ...record, ...pendingEnvelope() } as SessionEntry);
}

/**
 * The writes code outside the host may make: every write but the host's review records, which only the host
 * writes (`recordReviewState`, and the `custom` entries whose type starts with {@link HOST_REVIEW_ENTRY_TYPE_PREFIX}),
 * and the host's custom messages ({@link reservedCustomType}).
 */
export interface ExtensionSessionWriter extends Omit<SessionWriter, "sessionManager" | "recordReviewState"> {
	/** The read-only view of the session this writer writes. */
	readonly sessionManager: ReadonlySessionManager;
}

/** The `custom` entry types of the host's review records start with this prefix: `volt.review.run` and its siblings. */
export const HOST_REVIEW_ENTRY_TYPE_PREFIX = "volt.review.";

/** Throws for a `custom` entry type the host keeps for itself: extensions may not write it. */
export function assertExtensionEntryType(customType: string): void {
	if (customType.startsWith(HOST_REVIEW_ENTRY_TYPE_PREFIX)) {
		throw new Error(`Custom entries of type ${customType} are the host's`);
	}
}

/**
 * The error of a custom message of a type `reserved` keeps for the host; none
 * for others. Extensions may not send or write any of the host's message
 * types, which the host presents as its own.
 */
export function reservedCustomType(
	message: { readonly customType?: unknown },
	reserved: ReadonlySet<string> = HOST_CUSTOM_MESSAGE_TYPES,
): Error | undefined {
	return typeof message.customType === "string" && reserved.has(message.customType)
		? new Error(`Custom messages of type ${message.customType} are the host's`)
		: undefined;
}

/**
 * `writer` as code outside the host gets it: its writes, without `recordReviewState` or any other method, and a
 * read-only view of its session whose methods return copies of the entries and header they read.
 */
export function extensionSessionWriter(writer: ExtensionSessionWriter): ExtensionSessionWriter {
	return Object.freeze({
		sessionManager: readonlySessionView(writer.sessionManager),
		appendMessage: async (message: Message | CustomMessage | BashExecutionMessage): Promise<string> => {
			const reserved = message.role === "custom" ? reservedCustomType(message) : undefined;
			if (reserved) throw reserved;
			return await writer.appendMessage(message);
		},
		appendCustomEntry: async <T = JsonValue>(customType: string, data?: JsonCompatibleInput<T>): Promise<string> => {
			assertExtensionEntryType(customType);
			return await writer.appendCustomEntry(customType, data);
		},
		appendCustomMessageEntry: async <T = JsonValue>(
			customType: string,
			content: string | (TextContent | ImageContent)[],
			display: boolean,
			details?: JsonCompatibleInput<T>,
			timestamp?: number,
		): Promise<string> => {
			const reserved = reservedCustomType({ customType });
			if (reserved) throw reserved;
			return await writer.appendCustomMessageEntry(customType, content, display, details, timestamp);
		},
		appendModelChange: writer.appendModelChange.bind(writer),
		appendThinkingLevelChange: writer.appendThinkingLevelChange.bind(writer),
		appendFastModeChange: writer.appendFastModeChange.bind(writer),
		appendPlanningState: writer.appendPlanningState.bind(writer),
		appendSessionInfo: writer.appendSessionInfo.bind(writer),
		appendLabelChange: writer.appendLabelChange.bind(writer),
		recordStartingGitContext: writer.recordStartingGitContext.bind(writer),
		recordPrReviewBinding: writer.recordPrReviewBinding.bind(writer),
	});
}

/** Whether `existing` already records `entry`'s placement; throws when it records another one. */
function bindsAgain(existing: PrReviewPlacement | undefined, entry: PrReviewBindingEntry): boolean {
	if (existing === undefined) return false;
	if (!isDeepStrictEqual(existing, entry.placement)) throw new Error("PR review binding is immutable");
	return true;
}

function compactionEntry(
	summary: string,
	firstKeptEntryId: string,
	tokensBefore: number,
	details?: JsonValue,
	fromHook?: boolean,
): CompactionEntry {
	return admitEntry<CompactionEntry>({
		type: "compaction",
		...pendingEnvelope(),
		summary,
		firstKeptEntryId,
		tokensBefore,
		...(details === undefined ? {} : { details }),
		...(fromHook === undefined ? {} : { fromHook }),
	});
}

function branchSummaryEntry(
	branchFromId: string | null,
	summary: string,
	files: { readFiles: string[]; modifiedFiles: string[] },
	details?: JsonValue,
	fromHook?: boolean,
): BranchSummaryEntry {
	return admitEntry<BranchSummaryEntry>({
		type: "branch_summary",
		...pendingEnvelope(),
		fromId: branchFromId ?? "root",
		summary,
		...files,
		...(details === undefined ? {} : { details }),
		...(fromHook === undefined ? {} : { fromHook }),
	});
}

/** A session manager's serialized commit lane, lent to its log writer. */
export interface SessionCommitLane {
	/**
	 * Build one batch against the committed view, commit it to the log, then
	 * install it in the view. Resolves with what `build` returned. An atomic
	 * batch reports a validation failure as a rolled-back `SessionAtomicAppendError`.
	 */
	commit<T>(build: (write: SessionWrite) => T, atomic?: boolean): Promise<T>;
}

/**
 * The writer of a session's log while no conversation holds it: setup before
 * a session opens, seeding, a handoff into a closed session, and metadata a
 * host records before it publishes the session. Writes run one at a time in
 * call order, each built against the committed view. While a live session's
 * conversation holds the log, every write is refused; write through that
 * session instead.
 */
export class LogWriter implements SessionWriter {
	readonly sessionManager: SessionManager;
	private readonly lane: SessionCommitLane;

	constructor(sessionManager: SessionManager, lane: SessionCommitLane) {
		this.sessionManager = sessionManager;
		this.lane = lane;
	}

	/**
	 * Does not write CompactionSummaryMessage or BranchSummaryMessage: those are
	 * top-level `compaction` and `branch_summary` entries (`appendCompaction`,
	 * `branchWithSummary`). A user message with a `clientMessageId` delivers that
	 * started client input.
	 */
	async appendMessage(message: Message | ClientUserMessage | CustomMessage | BashExecutionMessage): Promise<string> {
		const entry = messageEntry(message);
		return this.lane.commit((write) => write.message(entry));
	}

	async appendCustomEntry<T = JsonValue>(customType: string, data?: JsonCompatibleInput<T>): Promise<string> {
		const entry = customEntry(customType, data as JsonValue | undefined);
		return this.lane.commit((write) => write.place(entry));
	}

	async appendCustomMessageEntry<T = JsonValue>(
		customType: string,
		content: string | (TextContent | ImageContent)[],
		display: boolean,
		details?: JsonCompatibleInput<T>,
		timestamp?: number,
	): Promise<string> {
		const entry = customMessageEntry(customType, content, display, details as JsonValue | undefined, timestamp);
		return this.lane.commit((write) => write.place(entry));
	}

	async appendModelChange(provider: string, modelId: string): Promise<void> {
		const entry = modelEntry(provider, modelId);
		await this.lane.commit((write) => write.place(entry));
	}

	async appendThinkingLevelChange(thinkingLevel: ThinkingLevelChangeEntry["thinkingLevel"]): Promise<void> {
		const entry = thinkingLevelEntry(thinkingLevel);
		await this.lane.commit((write) => write.place(entry));
	}

	async appendFastModeChange(enabled: boolean): Promise<void> {
		const entry = fastModeEntry(enabled);
		await this.lane.commit((write) => write.place(entry));
	}

	async appendPlanningState(planning: PlanningState): Promise<void> {
		const entry = planningEntry(planning);
		await this.lane.commit((write) => write.place(entry));
	}

	async appendSessionInfo(name: string): Promise<void> {
		const entry = sessionInfoEntry(name);
		await this.lane.commit((write) => write.place(entry));
	}

	async appendLabelChange(targetId: string, label: string | undefined): Promise<void> {
		const entry = labelEntry(targetId, label);
		await this.lane.commit((write) => write.label(entry));
	}

	async recordStartingGitContext(gitContext: RpcGitContext | null): Promise<boolean> {
		const entry = startingGitContextEntry(gitContext);
		return this.lane.commit((write) => {
			// Checked on the lane, so of concurrent observations only the first commits.
			if (!this.sessionManager.capturesStartingGitContext()) return false;
			write.place(entry);
			return true;
		});
	}

	async recordPrReviewBinding(placement: PrReviewPlacement): Promise<void> {
		const entry = prReviewBindingEntry(placement, this.sessionManager);
		await this.lane.commit((write) => {
			if (!bindsAgain(write.state.prReviewBinding, entry)) write.place(entry);
		});
	}

	async recordReviewState<T>(build: (state: ReviewLogState) => ReviewRecords<T>): Promise<T> {
		// Built on the lane, against the committed view, so earlier writes are in the state it reads.
		return this.lane.commit((write) => {
			const { records, result } = build(this.sessionManager.getReviewState());
			for (const record of records) write.place(admitReviewRecord(record));
			return result;
		}, true);
	}

	/** Append a compaction summary as a child of the leaf; resolves with its entry id. */
	async appendCompaction<T = JsonValue>(
		summary: string,
		firstKeptEntryId: string,
		tokensBefore: number,
		details?: JsonCompatibleInput<T>,
		fromHook?: boolean,
	): Promise<string> {
		const entry = compactionEntry(
			summary,
			firstKeptEntryId,
			tokensBefore,
			details as JsonValue | undefined,
			fromHook,
		);
		return this.lane.commit((write) => write.place(entry));
	}

	/**
	 * Move the leaf to an earlier entry. The next write appends a child of it,
	 * which starts a new branch; no entry is changed or removed.
	 */
	async branch(branchFromId: string): Promise<void> {
		await this.lane.commit((write) => write.branch(branchFromId));
	}

	/** Move the leaf before the first entry: the next write appends a new root. */
	async resetLeaf(): Promise<void> {
		await this.lane.commit((write) => write.leaf(null));
	}

	/**
	 * Queue host messages as one durable input with a host origin, as a live
	 * session queues extension messages: the conversation that opens the log
	 * delivers them in one turn once it recovers its durable input. Resolves
	 * with the input's client message id.
	 */
	async queueHostMessages(delivery: "steer" | "follow_up", messages: readonly CustomMessage[]): Promise<string> {
		const clientMessageId = randomUUID();
		const input = { message: "", images: [] };
		const receipt = admitEntry<ClientInputReceiptEntry>({
			type: "client_input_receipt",
			...pendingEnvelope(),
			clientMessageId,
			command: delivery,
			semanticDigest: digestClientInputPayload(delivery, input),
			input,
			origin: "host",
		});
		const queuedInput = { delivery, message: "", images: [], messages: [...messages] };
		return this.lane.commit((write) => {
			const receiptId = write.place(receipt);
			write.place(
				admitEntry<ClientInputQueuedEntry>({
					type: "client_input_queued",
					...pendingEnvelope(),
					receiptId,
					clientMessageId,
					queuedInput,
				}),
			);
			return clientMessageId;
		}, true);
	}

	/**
	 * Move the leaf to `branchFromId` and append, in the same commit, a summary
	 * of the branch left behind as its child, with the files that branch read
	 * and modified. Resolves with the summary's id.
	 */
	async branchWithSummary<T = JsonValue>(
		branchFromId: string | null,
		summary: string,
		details?: JsonCompatibleInput<T>,
		fromHook?: boolean,
	): Promise<string> {
		return this.lane.commit((write) => {
			const { entries } = collectEntriesForBranchSummary(this.sessionManager, write.leafId, branchFromId);
			const files = computeFileLists(collectFileOps(entries));
			const entry = branchSummaryEntry(branchFromId, summary, files, details as JsonValue | undefined, fromHook);
			return write.branchWithSummary(branchFromId, entry);
		});
	}
}

/** The conversation intents a live session's writer commits through. */
export interface ConversationWriteIntents {
	/** Append host entries in one batch: a product type, or a core `custom`, `custom_message`, or `message`. */
	append(
		entries: readonly { readonly type: string; readonly payload: unknown }[],
		guard?: () => boolean,
	): Promise<readonly { readonly id: string }[]>;
	setModel(provider: string, modelId: string): Promise<void>;
	setThinkingLevel(thinkingLevel: ThinkingLevelChangeEntry["thinkingLevel"]): Promise<void>;
	setFastMode(enabled: boolean): Promise<void>;
	setPlanning(planning: PlanningState, guard?: () => boolean): Promise<void>;
	setName(name: string): Promise<void>;
	setLabel(targetId: string, label: string | undefined): Promise<void>;
}

/**
 * The writer of a live session: each write is an intent of the conversation
 * that holds the session's log, so the conversation stays its only writer.
 * Structural writes (navigation, compaction) are the session's own operations.
 */
export class ConversationSessionWriter implements SessionWriter {
	readonly sessionManager: SessionManager;
	private readonly intents: ConversationWriteIntents;
	/** One starting Git context per session: set while one may still be recorded. */
	private capturesStartingGitContext: boolean;
	/** PR review bindings record one at a time, so a repeat sees the binding before it. */
	private bindings: Promise<unknown> = Promise.resolve();
	/** Review records commit one write at a time, so each write reads the review state the previous one left. */
	private reviews: Promise<unknown> = Promise.resolve();

	constructor(sessionManager: SessionManager, intents: ConversationWriteIntents) {
		this.sessionManager = sessionManager;
		this.intents = intents;
		this.capturesStartingGitContext = sessionManager.capturesStartingGitContext();
	}

	/** Append one admitted host entry; resolves with its id after it commits. */
	private async append(entry: SessionEntry, guard?: () => boolean): Promise<string> {
		const draft = toLogEntryDraft(entry);
		const [committed] = await this.intents.append([{ type: draft.type, payload: draft.payload }], guard);
		if (!committed) throw new Error(`Session ${entry.type} entry was not committed`);
		return committed.id;
	}

	async appendMessage(message: Message | CustomMessage | BashExecutionMessage): Promise<string> {
		const entry = messageEntry(message);
		if (entry.clientMessageId !== undefined) {
			throw new Error("A client input's message commits only with its delivery");
		}
		return this.append(entry);
	}

	/** Live host writes only: neither extensions nor a pre-session writer can supply a commit guard. */
	guarded(
		guard: () => boolean,
	): Pick<SessionWriter, "appendCustomEntry" | "appendCustomMessageEntry" | "appendPlanningState"> {
		return {
			appendCustomEntry: async (type, data) => this.append(customEntry(type, data as JsonValue | undefined), guard),
			appendCustomMessageEntry: async (type, content, display, details, timestamp) =>
				this.append(customMessageEntry(type, content, display, details as JsonValue | undefined, timestamp), guard),
			appendPlanningState: async (planning) => this.intents.setPlanning(planningEntry(planning).planning, guard),
		};
	}

	async appendCustomEntry<T = JsonValue>(customType: string, data?: JsonCompatibleInput<T>): Promise<string> {
		return this.append(customEntry(customType, data as JsonValue | undefined));
	}

	async appendCustomMessageEntry<T = JsonValue>(
		customType: string,
		content: string | (TextContent | ImageContent)[],
		display: boolean,
		details?: JsonCompatibleInput<T>,
		timestamp?: number,
	): Promise<string> {
		return this.append(customMessageEntry(customType, content, display, details as JsonValue | undefined, timestamp));
	}

	async appendModelChange(provider: string, modelId: string): Promise<void> {
		const entry = modelEntry(provider, modelId);
		await this.intents.setModel(entry.provider, entry.modelId);
	}

	async appendThinkingLevelChange(thinkingLevel: ThinkingLevelChangeEntry["thinkingLevel"]): Promise<void> {
		await this.intents.setThinkingLevel(thinkingLevelEntry(thinkingLevel).thinkingLevel);
	}

	async appendFastModeChange(enabled: boolean): Promise<void> {
		await this.intents.setFastMode(fastModeEntry(enabled).enabled);
	}

	async appendPlanningState(planning: PlanningState): Promise<void> {
		await this.intents.setPlanning(planningEntry(planning).planning);
	}

	async appendSessionInfo(name: string): Promise<void> {
		await this.intents.setName(sessionInfoEntry(name).name ?? "");
	}

	async appendLabelChange(targetId: string, label: string | undefined): Promise<void> {
		const entry = labelEntry(targetId, label);
		if (!this.sessionManager.getEntry(entry.targetId)) throw new Error(`Entry ${entry.targetId} not found`);
		await this.intents.setLabel(entry.targetId, entry.label);
	}

	async recordStartingGitContext(gitContext: RpcGitContext | null): Promise<boolean> {
		const entry = startingGitContextEntry(gitContext);
		if (!this.capturesStartingGitContext || !this.sessionManager.capturesStartingGitContext()) return false;
		this.capturesStartingGitContext = false;
		try {
			await this.append(entry);
		} catch (error) {
			this.capturesStartingGitContext = true;
			throw error;
		}
		return true;
	}

	async recordPrReviewBinding(placement: PrReviewPlacement): Promise<void> {
		const entry = prReviewBindingEntry(placement, this.sessionManager);
		const recording = this.bindings.then(async () => {
			if (!bindsAgain(this.sessionManager.getPrReviewBinding(), entry)) await this.append(entry);
		});
		this.bindings = recording.catch(() => undefined);
		await recording;
	}

	async recordReviewState<T>(build: (state: ReviewLogState) => ReviewRecords<T>): Promise<T> {
		const recording = this.reviews.then(async () => {
			const { records, result } = build(this.sessionManager.getReviewState());
			if (records.length > 0) {
				const drafts = records.map((record) => toLogEntryDraft(admitReviewRecord(record)));
				await this.intents.append(drafts.map((draft) => ({ type: draft.type, payload: draft.payload })));
			}
			return result;
		});
		this.reviews = recording.catch(() => undefined);
		return recording;
	}
}
