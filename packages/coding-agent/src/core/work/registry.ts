/**
 * The work a hosted conversation runs (RFC §7): one registry per
 * conversation.
 *
 * A kind declares how its work behaves: its notice delivery, whether a
 * client may cancel it, whether it survives a restart (a kind that can
 * `resume`), how many items run at once, its title, what of its input the
 * log keeps, and how a client opens it. `start` records the work, then runs
 * its executor; every change is a `work_*` entry the conversation's kernel
 * writes, so only the host writes work. The registry holds the executors of
 * the work this runtime runs; open work without one is suspended (resumable
 * work after a restart) until `resume` attaches an executor or `cancel`
 * finishes it.
 *
 * Durable checkpoints are coarse: a state transition (cancelling, resumed)
 * and the conversation work moves to (a review's next pass, `child`) are
 * written at once, a kind phase at most once every
 * {@link WORK_CHECKPOINT_INTERVAL_MS} (a later phase replaces one still
 * waiting, and a finish drops it), and an item records at most
 * {@link WORK_CHECKPOINTS_MAX} checkpoints over its lifetime, its resumes
 * included; later phases stay live only. Fine-grained progress, output, and
 * the kind's detail reach clients through the live `work/<workId>` value
 * (live.ts), so clients read output again only when its value changes; a
 * finished item's notice follows its kind's delivery (RFC §7.1): it commits
 * with the finish and carries metadata only. Work a tool call started and a
 * client resumed has lost the call that waited for it: the text its executor
 * gives is queued as a quiet notice (`message`) although its kind delivers
 * nothing. Work belongs to the turn that started it, or whose own call resumed
 * it, so once the host fences that turn (`Conversation.fenceTurn`) the work
 * finishes without a notice, however long it runs afterwards, and a notice
 * still queued is withdrawn. Work a client resumed belongs to no turn.
 *
 * Work of a kind that needs approval starts `awaiting_approval`; its
 * executor runs once `approve` checkpoints `running`, and a cancel or close
 * before then ends it without running.
 *
 * Closing the conversation stops every executor: resumable work stays open,
 * suspended on the next open, and other work finishes `interrupted`. An
 * executor that ignores the stop is left behind; while it runs, no other
 * executor in the process resumes its work. A runtime that ended without
 * closing leaves its work open for the next open to reconcile. Removing a
 * kind (its extension reloaded) stops its work the same way, without
 * waiting: what the executors return or report afterwards no longer counts.
 * Removing it with a grace period (its extension was disabled) cancels its
 * work instead: each executor is aborted and waited for up to the grace
 * period, and work still open then finishes `cancelled`.
 *
 * A kind's remote policy (`requires`, `remote`) is copied into `work_started`,
 * so what a remote client may do with work stays known after its kind is
 * removed; while the kind is registered, its current policy applies too.
 * Whether the kind opens its work (`opens`) is copied the same way, so a
 * client shows an open action from the log alone.
 */

import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import {
	ConversationError,
	type ConversationState,
	type ConversationWork,
	type ConversationWorkFinish,
	type WorkRecord,
} from "@hansjm10/volt-agent-core";
import type { JsonValue } from "@hansjm10/volt-ai";
import {
	BUILTIN_WORK_KINDS,
	EXTENSION_WORK_KIND_PATTERN,
	type RemoteCapability,
	type UiNode,
	WORK_CHECKPOINT_MAX_SERIALIZED_BYTES,
	WORK_NOTICE_CUSTOM_TYPE,
	WORK_OUTPUT_MAX_UTF8_BYTES,
	WORK_TEXT_MAX_CHARS,
	WORK_TITLE_MAX_CHARS,
	type WorkChild,
	type WorkDelivery,
	type WorkKind,
	type WorkProgress,
	type WorkResult,
	WorkResultChildSchema,
	WorkResultSchema,
	workPayloadBoundsError,
} from "@hansjm10/volt-protocol";
import { Check } from "typebox/value";
import type { ConversationHost } from "../host/conversation-host.ts";
import type { LiveState } from "../host/live-state.ts";
import type { HostClient } from "../host/targets.ts";
import type { WorkDetailInput } from "../ui/presentation.ts";
import { WorkLiveFeed } from "./live.ts";

/** The least time between two durable phase checkpoints of one item. */
export const WORK_CHECKPOINT_INTERVAL_MS = 10_000;

/** Most checkpoints one item records over its lifetime; later phases reach clients through the live value only. */
export const WORK_CHECKPOINTS_MAX = 256;

/** How long closing waits for executors to stop before it finishes their work without them. */
export const WORK_CLOSE_GRACE_MS = 2_000;

/**
 * Most notices of finished work queued at once in a conversation; past it a
 * result is recorded without one, so notices never crowd out client input.
 */
export const WORK_NOTICES_MAX_QUEUED = 16;

/** Longest own text of a notice, in characters, after the line that names its work. */
export const WORK_NOTICE_TEXT_MAX_CHARS = 20_000;

/**
 * The executors running in this process, by conversation and work id, until
 * they return: one closing left behind still counts, so a reopened
 * conversation does not resume its work a second time.
 */
const EXECUTING = new Set<string>();

/** Work ids the registry accepts: they name live keys and appear in notices. */
const WORK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const EXTENSION_WORK_KIND = new RegExp(EXTENSION_WORK_KIND_PATTERN);
const BUILTIN_KINDS: ReadonlySet<string> = new Set(BUILTIN_WORK_KINDS);

// ============================================================================
// Kinds and executors
// ============================================================================

/** How an executor ended the work. Only the registry ends work `interrupted`. */
export interface WorkExecution {
	readonly outcome: "completed" | "failed" | "cancelled";
	readonly result?: WorkResult;
	readonly error?: string;
	/**
	 * `false`: the result already reached its reader, such as a tool waiting
	 * for it, so the finish queues no notice. `{text}`: the notice's own text,
	 * at most {@link WORK_NOTICE_TEXT_MAX_CHARS}, after the line that names
	 * the work, instead of the summary.
	 */
	readonly deliver?: false | { readonly text: string };
}

/** What an executor reports through. */
export interface WorkContext {
	readonly workId: string;
	/** Aborted when the work is cancelled or the conversation closes. */
	readonly signal: AbortSignal;
	/** Fine-grained progress: the live value only, coalesced. */
	progress(progress: WorkProgress, detail?: UiNode): void;
	/** A kind phase: live at once, and durable as a coarse checkpoint at most every {@link WORK_CHECKPOINT_INTERVAL_MS}. */
	checkpoint(progress: WorkProgress, detail?: UiNode): void;
	/**
	 * The conversation the work runs in from now on, such as a review's next
	 * pass: a checkpoint written at once, in order with the item's other
	 * writes, which a client follows to observe the work. Resolves once it is
	 * written, or dropped: past the item's {@link WORK_CHECKPOINTS_MAX}, once
	 * the work stopped counting, or when the log refuses it.
	 */
	child(child: WorkChild): Promise<void>;
	/** Output: its newest {@link WORK_OUTPUT_MAX_UTF8_BYTES} become the result's output unless the execution names its own. */
	output(text: string): void;
	/**
	 * Output as a snapshot, for work whose tool reports its newest output
	 * whole: `text` replaces the output reported so far, and `bytes` is how
	 * much output the work produced in all.
	 */
	outputSnapshot(output: { readonly text: string; readonly truncated: boolean; readonly bytes: number }): void;
}

export type WorkExecutor = (ctx: WorkContext) => Promise<WorkExecution>;

/** Who opens work: the client and the host it is attached through. */
export interface WorkOpenContext {
	readonly host: ConversationHost;
	readonly client: HostClient;
	/** Recheck the caller's authority before a mutation; throws when stale. */
	readonly assertCurrent?: () => void;
}

/**
 * What opening work did: named the conversation the work runs in for the
 * client to subscribe to, moved the client to a conversation, or was
 * cancelled.
 */
export type WorkOpened = { readonly conversation: string; readonly moved: boolean } | { readonly cancelled: true };

export interface WorkKindDefinition {
	readonly kind: WorkKind;
	readonly delivery: WorkDelivery;
	/** Whether a client may cancel the kind's work. */
	readonly cancellable: boolean;
	/** `false`: aborting the conversation's run leaves the kind's work running, as `requires` and `remote.cancel: false` do. */
	readonly cancelOnAbort?: false;
	/**
	 * Remote capabilities a client needs, beyond the intent's or query's own,
	 * to cancel, resume, open, or read the output of the kind's work. A kind
	 * that requires any never cancels with the run, which a remote client
	 * without them may stop.
	 */
	readonly requires?: readonly RemoteCapability[];
	/**
	 * Whether a paired remote device may cancel or resume the kind's work at
	 * all, whatever its capabilities; by default it may. A kind this host has
	 * not registered allows a remote device neither.
	 */
	readonly remote?: { readonly cancel: boolean; readonly resume: boolean };
	/** The kind's work starts awaiting approval instead of running. */
	readonly approval?: boolean;
	/** `tool_grant`: the kind's work starts only from a tool call, under that call's grant. */
	readonly scoped?: "tool_grant";
	/** Most items of the kind open at once in the conversation: running, awaiting approval, or suspended. */
	readonly maxActive: number;
	/** The one-line title lists and notices show. */
	title(input: JsonValue): string;
	/** The input the log keeps, when it must not be what the executor took. */
	redactInput?(input: JsonValue): JsonValue;
	/** Open the conversation an item runs in or produced. */
	open?(item: WorkRecord, ctx: WorkOpenContext): Promise<WorkOpened>;
	/**
	 * Prepare suspended work to continue: the executor that continues it, once
	 * what it runs in is ready. A kind that declares it is resumable: its open
	 * work survives a restart suspended instead of interrupted. The registry
	 * writes the `running` checkpoint after the preparation; a preparation that
	 * fails leaves the work suspended. `signal` aborts when the work is
	 * cancelled or the conversation closes meanwhile: the executor then still
	 * runs, with its signal aborted, to release what was prepared.
	 */
	resume?(item: WorkRecord, signal: AbortSignal): WorkExecutor | Promise<WorkExecutor>;
	/**
	 * The detail of a running item, presented from its record, progress, and
	 * output: pure and synchronous. A detail the executor reports with its
	 * progress replaces it; one the presenter throws for is left out.
	 */
	detail?(work: WorkDetailInput): UiNode | undefined;
}

/** How removing a kind cancels its open work: how long its executors get to stop, and the error the work finishes with. */
export interface WorkKindCancellation {
	readonly graceMs: number;
	readonly error: string;
}

export interface WorkStartOptions {
	/** The work that started this one. */
	readonly parentWorkId?: string;
	/** The tool call that started it. */
	readonly toolCallId?: string;
	/** The conversation it runs in. */
	readonly child?: WorkChild;
	/** A caller's id, such as a subagent's; generated by default. */
	readonly workId?: string;
	/** The item's title instead of the one its kind derives from the input. */
	readonly title?: string;
	/** `awaiting_approval` for kinds that need approval (they never start `running`), else `running` by default. */
	readonly state?: "running" | "awaiting_approval";
}

export type WorkErrorCode =
	| "unknown_kind"
	| "unknown_work"
	| "invalid"
	| "limit"
	| "finished"
	| "running"
	| "not_cancellable"
	| "not_resumable"
	| "unavailable"
	| "closed";

export class WorkError extends Error {
	readonly code: WorkErrorCode;

	constructor(code: WorkErrorCode, message: string) {
		super(message);
		this.name = "WorkError";
		this.code = code;
	}
}

/** A work item's output: what running work produced so far, or what its result kept. */
export interface WorkOutput {
	readonly text: string;
	/** Older output was dropped; only the newest is kept. */
	readonly truncated: boolean;
	/** The work finished: its output no longer changes. */
	readonly final: boolean;
}

/** What a registry reads and writes through. */
export interface WorkRegistryHost {
	/** The conversation's id. */
	conversationId(): string;
	/** The conversation kernel's work writes. */
	work(): ConversationWork;
	/** The conversation's fold: its work records, and the queued input notices join. */
	state(): Pick<ConversationState, "work" | "clientInputs">;
	/** The live state the `work/<workId>` values go to. */
	live(): LiveState;
	/** The turn running now: work started meanwhile belongs to it, and fencing that turn drops its notices. */
	turnId(): string | undefined;
	/** An executor attached or detached: what `running()` returns changed. */
	runningChanged?(): void;
}

// ============================================================================
// Text and output bounds
// ============================================================================

/** `text` within `max` UTF-16 code units, an ellipsis marking a cut. */
function truncate(text: string, max: number): string {
	if (text.length <= max) return text;
	let end = max - 1;
	const last = text.charCodeAt(end - 1);
	if (last >= 0xd800 && last <= 0xdbff) end--;
	return `${text.slice(0, end)}…`;
}

/** Text a client renders: no terminal control sequences, at most `max` characters. */
export function workText(text: string, max = WORK_TEXT_MAX_CHARS): string {
	const plain = stripVTControlCharacters(text)
		.replace(/\r\n?/g, "\n")
		.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
	return truncate(plain, max);
}

/** One non-empty line without control characters, at most {@link WORK_TITLE_MAX_CHARS}. */
function workTitle(text: string, fallback: string): string {
	const line = stripVTControlCharacters(text)
		.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, " ")
		.trim();
	return truncate(line.length > 0 ? line : fallback, WORK_TITLE_MAX_CHARS);
}

/** The newest {@link WORK_OUTPUT_MAX_UTF8_BYTES} of `text`, starting at a character. */
function outputTail(text: string, truncated: boolean): { text: string; truncated: boolean } {
	const buffer = Buffer.from(text, "utf8");
	if (buffer.byteLength <= WORK_OUTPUT_MAX_UTF8_BYTES) return { text, truncated };
	let start = buffer.byteLength - WORK_OUTPUT_MAX_UTF8_BYTES;
	while (start < buffer.byteLength && ((buffer[start] ?? 0) & 0xc0) === 0x80) start++;
	return { text: buffer.subarray(start).toString("utf8"), truncated: true };
}

/** The output running work reported, kept to its newest bytes. */
class OutputTail {
	private text = "";
	private bytes = 0;
	private truncated = false;
	/** Every byte reported, older output included. */
	received = 0;

	append(text: string): void {
		if (text.length === 0) return;
		const bytes = Buffer.byteLength(text, "utf8");
		this.received += bytes;
		this.text += text;
		this.bytes += bytes;
		// Cut in batches, so a stream of small writes stays linear.
		if (this.bytes > 2 * WORK_OUTPUT_MAX_UTF8_BYTES) this.cut();
	}

	/** Replace the output with a snapshot of the newest; `received` becomes `bytes` unless it is less. */
	replace(text: string, truncated: boolean, bytes: number): void {
		const tail = outputTail(text, truncated);
		this.text = tail.text;
		this.bytes = Buffer.byteLength(tail.text, "utf8");
		this.truncated = tail.truncated;
		this.received = Math.max(this.received, Number.isSafeInteger(bytes) && bytes > 0 ? bytes : this.bytes);
	}

	snapshot(): { text: string; truncated: boolean } {
		this.cut();
		return { text: this.text, truncated: this.truncated };
	}

	private cut(): void {
		if (this.bytes <= WORK_OUTPUT_MAX_UTF8_BYTES) return;
		const tail = outputTail(this.text, true);
		this.text = tail.text;
		this.bytes = Buffer.byteLength(tail.text, "utf8");
		this.truncated = true;
	}
}

const RESULT_NOT_RECORDED = "The work's result could not be recorded";

/**
 * Whether stopping the conversation's run cancels a kind's running work. A
 * stop can come from a remote client, so a kind that keeps its work from
 * some remote clients (`requires`, `remote.cancel`) never cancels with it.
 */
function cancelsWithRun(definition: WorkKindDefinition): boolean {
	return (
		definition.cancellable &&
		definition.cancelOnAbort !== false &&
		(definition.requires?.length ?? 0) === 0 &&
		definition.remote?.cancel !== false
	);
}

/** The message of what an executor threw; never throws, whatever it threw. */
function errorMessage(error: unknown): string {
	try {
		const message = error instanceof Error ? error.message : String(error);
		return typeof message === "string" ? message : "Unknown error";
	} catch {
		return "Unknown error";
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether an executor returned an execution: kinds may be extension code. */
function isExecution(value: unknown): value is WorkExecution {
	if (!isRecord(value)) return false;
	const outcome = value.outcome;
	return outcome === "completed" || outcome === "failed" || outcome === "cancelled";
}

/** The parts of an executor's result the log can hold: well-typed, bounded, and JSON. */
function keptResult(
	workId: string,
	outcome: ConversationWorkFinish["outcome"],
	given: unknown,
	reported: { text: string; truncated: boolean } | undefined,
): WorkResult {
	const result = isRecord(given) ? given : {};
	const output = isRecord(result.output) && typeof result.output.text === "string" ? result.output : undefined;
	const child = isRecord(result.child) ? { conversation: result.child.conversation } : undefined;
	const kept: WorkResult = {
		...(typeof result.summary === "string" ? { summary: workText(result.summary) } : {}),
		...(output !== undefined
			? { output: outputTail(output.text as string, output.truncated === true) }
			: reported === undefined
				? {}
				: { output: reported }),
		...(child !== undefined && Check(WorkResultChildSchema, child) ? { child } : {}),
	};
	if (!Check(WorkResultSchema, kept)) return {};
	if (result.data === undefined) return kept;
	const withData: WorkResult = { ...kept, data: result.data as WorkResult["data"] };
	// Data that is not JSON or over its bound is dropped; the rest of the result stays.
	try {
		return workPayloadBoundsError({ type: "work_finished", payload: { workId, outcome, result: withData } }) ===
			undefined
			? withData
			: kept;
	} catch {
		return kept;
	}
}

// ============================================================================
// Registry
// ============================================================================

interface Phase {
	readonly progress: WorkProgress;
	readonly detail?: UiNode;
}

/** Work this runtime runs: its executor and what the registry tracks for it. */
interface ActiveWork {
	readonly workId: string;
	readonly definition: WorkKindDefinition;
	readonly controller: AbortController;
	readonly output: OutputTail;
	readonly done: PromiseWithResolvers<void>;
	/** The registry's writes of this item, in order: a cancel's checkpoint commits before the finish. */
	writes: Promise<unknown>;
	/** A cancel was requested. */
	cancelling: boolean;
	/** The conversation is closing: a cancelled execution leaves resumable work open and interrupts other work. */
	closing: boolean;
	/** A client resumed it: no tool call waits for its result. */
	readonly byClient: boolean;
	/** Work awaiting approval: resolves true once approved, false once it is stopped first. */
	readonly approval?: PromiseWithResolvers<boolean>;
	/** The executor's outcome no longer counts: the work is being finished, or was left. */
	detached: boolean;
	lastCheckpoint: number;
	/** The last phase written, serialized: an unchanged phase is not written again. */
	lastPhase?: string;
	pendingPhase?: Phase;
	checkpointTimer?: ReturnType<typeof setTimeout>;
}

export class WorkRegistry {
	private readonly host: WorkRegistryHost;
	private readonly kinds = new Map<string, WorkKindDefinition>();
	private readonly active = new Map<string, ActiveWork>();
	/** Starts admitted but not yet attached, by kind: they count against `maxActive`. */
	private readonly starting = new Map<string, number>();
	private readonly liveFeed: WorkLiveFeed;
	private readonly listeners = new Set<() => void>();
	private closed = false;

	constructor(host: WorkRegistryHost) {
		this.host = host;
		this.liveFeed = new WorkLiveFeed(() => host.live());
	}

	/**
	 * Register a kind. The returned function removes it and stops the work it
	 * runs without waiting for the executors, whose results and reports no
	 * longer count: resumable work stays open, suspended, and other work
	 * finishes `interrupted`. With `cancel`, it cancels the kind's open work
	 * instead, cancellable or not: each executor is aborted and waited for up
	 * to `graceMs`, and work still open then finishes `cancelled` with `error`.
	 * The kind accepts no new work meanwhile.
	 */
	register(definition: WorkKindDefinition): (cancel?: WorkKindCancellation) => Promise<void> {
		if (!BUILTIN_KINDS.has(definition.kind) && !EXTENSION_WORK_KIND.test(definition.kind)) {
			throw new WorkError("invalid", `Invalid work kind ${JSON.stringify(definition.kind)}`);
		}
		if (!Number.isSafeInteger(definition.maxActive) || definition.maxActive < 1) {
			throw new WorkError("invalid", `Work kind ${definition.kind} must allow at least one running item`);
		}
		if (this.kinds.has(definition.kind)) {
			throw new WorkError("invalid", `Work kind ${definition.kind} is already registered`);
		}
		this.kinds.set(definition.kind, definition);
		return async (cancel) => {
			if (this.kinds.get(definition.kind) !== definition) return;
			this.kinds.delete(definition.kind);
			if (cancel) {
				await this.cancelKind(definition, cancel);
				return;
			}
			const stopping = [...this.active.values()].filter((active) => active.definition === definition);
			await Promise.all(stopping.map((active) => this.leave(active, `Work kind ${definition.kind} was removed`)));
		};
	}

	/**
	 * Cancel the open work of a kind just removed: abort each executor, wait
	 * up to the grace period, then finish what is still open `cancelled`.
	 * Never rejects.
	 */
	private async cancelKind(definition: WorkKindDefinition, cancel: WorkKindCancellation): Promise<void> {
		const stopping = [...this.active.values()].filter((active) => active.definition === definition);
		for (const active of stopping) {
			if (active.detached || active.cancelling) continue;
			active.cancelling = true;
			const record = this.get(active.workId);
			if (record?.outcome === undefined && record?.state !== "cancelling") {
				void this.write(active, () => this.host.work().checkpoint(active.workId, { state: "cancelling" })).catch(
					() => undefined,
				);
			}
			active.controller.abort(new Error(cancel.error));
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const grace = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, cancel.graceMs);
			timer.unref?.();
		});
		await Promise.race([Promise.all(stopping.map((active) => active.done.promise)), grace]);
		if (timer !== undefined) clearTimeout(timer);
		// Executors that ignored the abort are left behind; their work ends without them.
		await Promise.all(stopping.map((active) => this.abandon(active, cancel.error)));
		// Open work without an executor here ends as well: no executor of the kind can run it again.
		for (const record of this.list()) {
			if (record.kind !== definition.kind || record.outcome !== undefined || this.active.has(record.workId))
				continue;
			await this.host
				.work()
				.finish(record.workId, { outcome: "cancelled", error: workText(cancel.error), deliver: false })
				.catch(() => undefined);
		}
	}

	/** Finish `active`'s work `cancelled` without its executor, which no longer counts. Never rejects. */
	private async abandon(active: ActiveWork, error: string): Promise<void> {
		if (active.detached) return;
		active.detached = true;
		this.clearCheckpoint(active);
		try {
			await active.writes.catch(() => undefined);
			if (this.get(active.workId)?.outcome === undefined) {
				await this.host
					.work()
					.finish(active.workId, { outcome: "cancelled", error: workText(error), deliver: false });
			}
		} catch {
			// A lost log is reconciled by the next open.
		} finally {
			this.detach(active);
		}
	}

	/**
	 * Settle the open work a previous runtime left (once per runtime): the
	 * conversation's kernel finishes non-resumable work as `interrupted`, and
	 * resumable work stays suspended. Hosts run it before `session_start`;
	 * `start`, `cancel`, and `resume` run it first too.
	 */
	async reconcile(): Promise<void> {
		await this.host.work().reconcile();
	}

	/** Record `kind` work started with `input`, then run `execute`. Resolves with the started record. */
	async start(
		kind: string,
		input: JsonValue,
		execute: WorkExecutor,
		options: WorkStartOptions = {},
	): Promise<WorkRecord> {
		this.assertOpen();
		const definition = this.kinds.get(kind);
		if (!definition) throw new WorkError("unknown_kind", `Work kind ${JSON.stringify(kind)} is not registered`);
		if (definition.scoped === "tool_grant" && options.toolCallId === undefined) {
			throw new WorkError("invalid", `${kind} work starts only from a tool call`);
		}
		if (definition.approval === true && options.state === "running") {
			throw new WorkError("invalid", `${kind} work starts awaiting approval`);
		}
		const workId = options.workId ?? randomUUID();
		if (!WORK_ID_PATTERN.test(workId)) throw new WorkError("invalid", `Invalid work id ${JSON.stringify(workId)}`);
		const title = workTitle(options.title ?? definition.title(input), definition.kind);
		const stored = definition.redactInput ? definition.redactInput(input) : input;
		this.reserve(definition);
		try {
			await this.reconcile();
			this.assertOpen();
			const turnId = this.host.turnId();
			const record = await this.host.work().start({
				// Its turn's fence drops the work's notice, however long the work runs.
				...(turnId === undefined ? {} : { turnId }),
				workId,
				kind: definition.kind,
				title,
				...(options.parentWorkId === undefined ? {} : { parentWorkId: options.parentWorkId }),
				input: stored,
				cancellable: definition.cancellable,
				delivery: definition.delivery,
				resume: definition.resume !== undefined,
				state: options.state ?? (definition.approval === true ? "awaiting_approval" : "running"),
				...(options.toolCallId === undefined ? {} : { toolCallId: options.toolCallId }),
				...(options.child === undefined ? {} : { child: options.child }),
				...(definition.requires === undefined || definition.requires.length === 0
					? {}
					: { requires: [...new Set(definition.requires)] }),
				...(definition.remote === undefined ? {} : { remote: { ...definition.remote } }),
				...(definition.open === undefined ? {} : { opens: true }),
			});
			const active = this.attach(record, definition);
			// A kind removed while the work started runs none of it.
			if (this.kinds.get(definition.kind) === definition) this.run(active, execute);
			else void this.leave(active, `Work kind ${definition.kind} was removed`);
			return record;
		} finally {
			this.release(definition);
		}
	}

	/**
	 * Cancel open work of a cancellable kind. Running work's executor is
	 * aborted at once and the work checkpoints `cancelling`; it finishes with
	 * whatever its executor returns. Suspended work finishes `cancelled` at once.
	 */
	async cancel(workId: string): Promise<WorkRecord> {
		this.assertOpen();
		await this.reconcile();
		const record = this.requireOpen(workId);
		if (!this.cancellable(record)) throw new WorkError("not_cancellable", `Work ${workId} cannot be cancelled`);
		const active = this.active.get(workId);
		if (active) {
			if (!active.cancelling && !active.detached) {
				active.cancelling = true;
				// The executor stops at once; its finish is written after the checkpoint.
				const checkpoint =
					record.state === "cancelling"
						? undefined
						: this.write(active, () => this.host.work().checkpoint(workId, { state: "cancelling" }));
				active.controller.abort(new Error("Work cancelled"));
				try {
					await checkpoint;
				} catch (error) {
					// Work that finished meanwhile needs no cancelling.
					if (this.get(workId)?.outcome === undefined) throw error;
				}
			}
			return this.get(workId) ?? record;
		}
		try {
			await this.host.work().finish(workId, { outcome: "cancelled" });
		} catch (error) {
			// A concurrent cancel finished it first.
			if (this.get(workId)?.outcome === undefined) throw error;
		}
		return this.get(workId) ?? record;
	}

	/**
	 * Whether a client may cancel `record`: open work of a cancellable kind,
	 * or suspended work this host cannot resume, which nothing else could end.
	 */
	cancellable(record: WorkRecord): boolean {
		if (record.outcome !== undefined) return false;
		if (record.cancellable) return true;
		return !this.active.has(record.workId) && !this.resumable(record);
	}

	/**
	 * Whether a paired remote device may cancel or resume `record`: as the
	 * `remote` policy its kind declared when it started allows, and never for
	 * a kind this host has not registered. Its `requires` applies besides.
	 */
	remoteAllows(record: WorkRecord, operation: "cancel" | "resume"): boolean {
		const definition = this.kinds.get(record.kind);
		// Both what the work recorded and what its kind says now must allow it.
		return (
			definition !== undefined && (record.remote?.[operation] ?? true) && (definition.remote?.[operation] ?? true)
		);
	}

	/**
	 * Let work awaiting approval run: a `running` checkpoint, then its
	 * executor. Rejects when it was cancelled or the conversation closed
	 * first: then it never runs.
	 */
	async approve(workId: string): Promise<WorkRecord> {
		this.assertOpen();
		const record = this.requireOpen(workId);
		const active = this.active.get(workId);
		if (!active?.approval || record.state !== "awaiting_approval" || active.detached || active.cancelling) {
			throw new WorkError("unavailable", `Work ${workId} is not awaiting approval`);
		}
		await this.write(active, () => this.host.work().checkpoint(workId, { state: "running" }));
		if (active.controller.signal.aborted) {
			throw new WorkError("unavailable", `Work ${workId} stopped before it could run`);
		}
		active.approval.resolve(true);
		return this.get(workId) ?? record;
	}

	/**
	 * Continue suspended work: open running work of a resumable kind that no
	 * executor runs. Its kind prepares it first; a `running` checkpoint then
	 * records that it runs again. A preparation that fails leaves the work
	 * suspended, unless it was cancelled meanwhile. `byClient`: a client
	 * resumes it, and not a call of the running turn, so stopping that turn
	 * does not concern it, and the end of work a tool call started reaches the
	 * model as a quiet notice.
	 */
	async resume(workId: string, { byClient = false }: { readonly byClient?: boolean } = {}): Promise<WorkRecord> {
		this.assertOpen();
		await this.reconcile();
		const record = this.requireOpen(workId);
		if (this.active.has(workId) || EXECUTING.has(this.executingKey(workId))) {
			throw new WorkError("running", `Work ${workId} is running`);
		}
		if (!record.resume) throw new WorkError("not_resumable", `Work ${workId} cannot resume`);
		if (record.state !== "running") throw new WorkError("not_resumable", `Work ${workId} is ${record.state}`);
		const definition = this.kinds.get(record.kind);
		if (!definition?.resume) {
			throw new WorkError("unavailable", `Work of kind ${record.kind} cannot resume in this host`);
		}
		this.reserve(definition, workId);
		// Resumed work belongs to the turn whose call resumes it; a client's resume is of no turn.
		const turnId = byClient ? undefined : this.host.turnId();
		let active: ActiveWork;
		try {
			active = this.attach(record, definition, byClient);
		} finally {
			this.release(definition);
		}
		let execute: WorkExecutor;
		try {
			execute = await definition.resume(record, active.controller.signal);
		} catch (error) {
			EXECUTING.delete(this.executingKey(workId));
			// A cancel or close meanwhile ends the work as it does running work.
			if (active.cancelling || active.closing) {
				await this.settle(active, { outcome: "cancelled" });
			} else {
				active.detached = true;
				this.detach(active);
			}
			if (error instanceof WorkError) throw error;
			throw new WorkError("unavailable", `Work ${workId} cannot resume: ${errorMessage(error)}`);
		}
		if (!active.controller.signal.aborted) {
			try {
				await this.write(active, () =>
					this.host.work().checkpoint(workId, { state: "running", ...(turnId === undefined ? {} : { turnId }) }),
				);
			} catch (error) {
				// The prepared executor still runs, stopped, to release what it holds; the work stays suspended.
				active.closing = true;
				active.controller.abort(error);
				this.run(active, execute);
				throw error;
			}
		}
		this.run(active, execute);
		return this.get(workId) ?? record;
	}

	/** Open the conversation `workId` runs in or produced, as its kind does; finished work included. */
	async open(workId: string, ctx: WorkOpenContext): Promise<WorkOpened> {
		this.assertOpen();
		const record = this.get(workId);
		if (!record) throw new WorkError("unknown_work", `Unknown work ${JSON.stringify(workId)}`);
		const definition = this.kinds.get(record.kind);
		if (!definition?.open) throw new WorkError("unavailable", `Work of kind ${record.kind} has nothing to open`);
		return await definition.open(record, ctx);
	}

	/** The record of `workId`, open or finished. */
	get(workId: string): WorkRecord | undefined {
		return this.host.state().work.get(workId);
	}

	/** Every work record of the conversation, in start order. */
	list(): WorkRecord[] {
		return [...this.host.state().work.values()];
	}

	/** The work this runtime runs: open work with an executor. */
	running(): WorkRecord[] {
		return [...this.active.keys()].flatMap((workId) => this.get(workId) ?? []);
	}

	/** Whether the conversation closed: true before the closing aborts any executor. */
	get isClosed(): boolean {
		return this.closed;
	}

	/**
	 * Whether work runs here: an executor attached to work that does not await
	 * approval. Work awaiting approval and suspended work keep nothing alive.
	 */
	busy(): boolean {
		return this.busyWork().length > 0;
	}

	/** Resolves once no work runs here, as {@link busy} counts it. */
	async waitForNotBusy(): Promise<void> {
		for (let busy = this.busyWork(); busy.length > 0; busy = this.busyWork()) {
			await Promise.race(busy.map((active) => active.done.promise));
		}
	}

	/** Whether `record` is suspended: open work of a resumable kind that no executor of this process runs. */
	suspended(record: WorkRecord): boolean {
		return record.outcome === undefined && record.resume && !this.active.has(record.workId);
	}

	/** Whether this host can open `record`: its kind is registered and opens its work. */
	opens(record: WorkRecord): boolean {
		return this.kinds.get(record.kind)?.open !== undefined;
	}

	/**
	 * Observe the conversation's work: a work entry committed, or an executor
	 * attached or detached. Listeners run synchronously; their failures are
	 * ignored. Progress reaches clients through the live values instead.
	 */
	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	/** The conversation committed work entries. */
	changed(): void {
		for (const listener of [...this.listeners]) {
			try {
				listener();
			} catch {
				// Observers never affect work.
			}
		}
	}

	/** Whether stopping the conversation's run cancels `workId`: work this runtime runs of a kind that cancels with it. */
	cancelsWithRun(workId: string): boolean {
		const active = this.active.get(workId);
		return active !== undefined && cancelsWithRun(active.definition);
	}

	/** The signal of work this runtime runs, awaiting approval included: aborted once it is cancelled or the conversation closes. */
	signal(workId: string): AbortSignal | undefined {
		return this.active.get(workId)?.controller.signal;
	}

	/** A cancelled executor can still account for its work. An abandoned or closing one cannot write. */
	isAttached(workId: string, signal: AbortSignal): boolean {
		const active = this.active.get(workId);
		return (
			!this.closed &&
			active !== undefined &&
			!active.closing &&
			!active.detached &&
			active.controller.signal === signal
		);
	}

	/**
	 * The remote capabilities, beyond an intent's or query's own, a client
	 * needs to act on `workId`: what its kind required when the work started,
	 * as `work_started` records it (so it holds after the kind is removed),
	 * and what the kind requires now.
	 */
	requires(workId: string): readonly RemoteCapability[] {
		const record = this.get(workId);
		if (!record) return [];
		return [...new Set([...(record.requires ?? []), ...(this.kinds.get(record.kind)?.requires ?? [])])];
	}

	/** The output of `workId`, or undefined for unknown work. */
	output(workId: string): WorkOutput | undefined {
		const record = this.get(workId);
		if (!record) return undefined;
		if (record.outcome !== undefined) {
			const output = record.result?.output;
			return { text: output?.text ?? "", truncated: output?.truncated ?? false, final: true };
		}
		const active = this.active.get(workId);
		if (active && active.output.received > 0) return { ...active.output.snapshot(), final: false };
		return { text: "", truncated: false, final: false };
	}

	/**
	 * Withdraw the queued notice of finished `workId`: a reader took its
	 * result another way. False when it queued none, or a turn already took it.
	 */
	async withdrawNotice(workId: string): Promise<boolean> {
		const { inputs, queued } = this.host.state().clientInputs;
		for (const clientMessageId of queued) {
			const input = inputs.get(clientMessageId);
			if (input?.origin !== "host" || input.state !== "accepted") continue;
			const notices = input.queuedInput?.messages ?? [];
			const names = notices.some(
				(message) =>
					message.role === "custom" &&
					message.customType === WORK_NOTICE_CUSTOM_TYPE &&
					isRecord(message.details) &&
					message.details.workId === workId,
			);
			if (!names) continue;
			try {
				return await this.host.work().withdrawHostInput(clientMessageId);
			} catch {
				// A lost log is reconciled by the next open.
				return false;
			}
		}
		return false;
	}

	/** Resolves once the executor of `workId` detached: its work finished, or closing left it open. */
	async settled(workId: string): Promise<void> {
		await this.active.get(workId)?.done.promise;
	}

	/** Resolves once no executor runs. */
	async waitForIdle(): Promise<void> {
		while (this.active.size > 0) {
			await Promise.all([...this.active.values()].map((active) => active.done.promise));
		}
	}

	/**
	 * Stop every executor. `cancelled` (the run was aborted) cancels each
	 * running item of a cancellable kind that does not opt out with
	 * `cancelOnAbort: false`, as `cancel` does, and resolves once their
	 * executors stopped. `closed` (the conversation closes; no work starts
	 * afterwards) aborts every executor and waits up to
	 * {@link WORK_CLOSE_GRACE_MS}: resumable work stays open, suspended on
	 * the next open, and other work finishes `interrupted` unless it completed
	 * or failed meanwhile.
	 */
	async cancelAll(reason: "cancelled" | "closed"): Promise<void> {
		if (reason === "cancelled") {
			const cancellable = [...this.active.values()].filter((active) => cancelsWithRun(active.definition));
			await Promise.allSettled(cancellable.map((active) => this.cancel(active.workId)));
			await Promise.all(cancellable.map((active) => active.done.promise));
			return;
		}
		if (this.closed) return;
		this.closed = true;
		const stopping = [...this.active.values()];
		for (const active of stopping) {
			active.closing = true;
			this.clearCheckpoint(active);
			active.controller.abort(new Error("The conversation closed"));
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const grace = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, WORK_CLOSE_GRACE_MS);
			timer.unref?.();
		});
		await Promise.race([Promise.all(stopping.map((active) => active.done.promise)), grace]);
		if (timer !== undefined) clearTimeout(timer);
		// Executors that ignored the abort are left behind; their work ends without them.
		for (const active of stopping) await this.leave(active, "The conversation closed");
		this.liveFeed.close();
	}

	/**
	 * Stop `active`'s executor and leave it: what it returns or reports from
	 * now on no longer counts. Resumable work stays open, suspended; other open
	 * work finishes `interrupted`. Never rejects.
	 */
	private async leave(active: ActiveWork, reason: string): Promise<void> {
		if (active.detached) return;
		active.detached = true;
		active.closing = true;
		this.clearCheckpoint(active);
		active.controller.abort(new Error(reason));
		try {
			await active.writes.catch(() => undefined);
			if (active.definition.resume === undefined && this.get(active.workId)?.outcome === undefined) {
				await this.host.work().finish(active.workId, { outcome: "interrupted" });
			}
		} catch {
			// A lost log is reconciled by the next open.
		} finally {
			this.detach(active);
		}
	}

	private assertOpen(): void {
		if (this.closed) throw new WorkError("closed", "The conversation is closed");
	}

	/** Whether this host could resume `record`: open running work of a registered kind that resumes. */
	private resumable(record: WorkRecord): boolean {
		return record.resume && record.state === "running" && this.kinds.get(record.kind)?.resume !== undefined;
	}

	private executingKey(workId: string): string {
		return `${this.host.conversationId()}\u0000${workId}`;
	}

	/** Whether another notice fits the conversation's queue: notices never crowd out client input. */
	private noticeFits(): boolean {
		const { inputs, queued } = this.host.state().clientInputs;
		let notices = 0;
		for (const clientMessageId of queued) if (inputs.get(clientMessageId)?.origin === "host") notices++;
		return notices < WORK_NOTICES_MAX_QUEUED;
	}

	private requireOpen(workId: string): WorkRecord {
		const record = this.get(workId);
		if (!record) throw new WorkError("unknown_work", `Unknown work ${JSON.stringify(workId)}`);
		if (record.outcome !== undefined) throw new WorkError("finished", `Work ${workId} already finished`);
		return record;
	}

	/**
	 * Count a start against its kind's `maxActive`, or refuse it. Suspended
	 * work counts too: it stays open until it is resumed or cancelled, so
	 * restarts never pile it up. A resume does not count its own item twice.
	 */
	private reserve(definition: WorkKindDefinition, resuming?: string): void {
		let open = this.starting.get(definition.kind) ?? 0;
		for (const active of this.active.values()) if (active.definition.kind === definition.kind) open++;
		for (const record of this.host.state().work.values()) {
			if (record.kind === definition.kind && record.workId !== resuming && this.suspended(record)) open++;
		}
		if (open >= definition.maxActive) {
			const suspended = definition.resume === undefined ? "" : ", suspended ones included";
			throw new WorkError(
				"limit",
				`At most ${definition.maxActive} ${definition.kind} work items run at once${suspended}`,
			);
		}
		this.starting.set(definition.kind, (this.starting.get(definition.kind) ?? 0) + 1);
	}

	/** The executors of work that does not await approval. */
	private busyWork(): ActiveWork[] {
		return [...this.active.values()].filter((active) => this.get(active.workId)?.state !== "awaiting_approval");
	}

	private release(definition: WorkKindDefinition): void {
		const starting = (this.starting.get(definition.kind) ?? 1) - 1;
		if (starting > 0) this.starting.set(definition.kind, starting);
		else this.starting.delete(definition.kind);
	}

	private attach(record: WorkRecord, definition: WorkKindDefinition, byClient = false): ActiveWork {
		const active: ActiveWork = {
			workId: record.workId,
			definition,
			controller: new AbortController(),
			output: new OutputTail(),
			done: Promise.withResolvers<void>(),
			writes: Promise.resolve(),
			cancelling: false,
			closing: false,
			byClient,
			...(record.state === "awaiting_approval" ? { approval: Promise.withResolvers<boolean>() } : {}),
			detached: false,
			lastCheckpoint: Number.NEGATIVE_INFINITY,
		};
		active.controller.signal.addEventListener("abort", () => active.approval?.resolve(false), { once: true });
		this.active.set(record.workId, active);
		EXECUTING.add(this.executingKey(record.workId));
		const present = definition.detail;
		this.liveFeed.attach(
			record.workId,
			present === undefined ? undefined : (progress) => this.presentDetail(active, present, progress),
		);
		this.runningChanged();
		if (this.closed) {
			// The conversation closed while the work started: it ends as the closing left it.
			active.closing = true;
			active.controller.abort(new Error("The conversation closed"));
		}
		return active;
	}

	/** The detail the kind presents for running `active`, or none when it throws or returns nothing. */
	private presentDetail(
		active: ActiveWork,
		present: NonNullable<WorkKindDefinition["detail"]>,
		progress: WorkProgress | undefined,
	): UiNode | undefined {
		const record = this.get(active.workId);
		if (!record || record.outcome !== undefined) return undefined;
		// Every client sees the detail: a kind that keeps its work from some remote clients presents
		// without the input and output those clients may not read.
		const gated = (active.definition.requires?.length ?? 0) > 0;
		try {
			return present({
				workId: record.workId,
				title: record.title,
				input: gated ? null : record.input,
				state: record.state === "cancelling" || active.cancelling ? "cancelling" : "running",
				...(progress === undefined ? {} : { progress }),
				output: gated
					? { text: "", truncated: false, bytes: active.output.received }
					: { ...active.output.snapshot(), bytes: active.output.received },
			});
		} catch {
			return undefined;
		}
	}

	private detach(active: ActiveWork): void {
		this.clearCheckpoint(active);
		if (this.active.get(active.workId) === active) this.active.delete(active.workId);
		this.liveFeed.detach(active.workId);
		active.done.resolve();
		this.runningChanged();
	}

	private runningChanged(): void {
		try {
			this.host.runningChanged?.();
		} catch {
			// Observers never affect work.
		}
		this.changed();
	}

	/** Run `write` after the item's earlier writes. */
	private write<T>(active: ActiveWork, write: () => Promise<T>): Promise<T> {
		const result = active.writes.then(write, write);
		active.writes = result.catch(() => undefined);
		return result;
	}

	private run(active: ActiveWork, execute: WorkExecutor): void {
		const ctx: WorkContext = {
			workId: active.workId,
			signal: active.controller.signal,
			progress: (progress, detail) => {
				if (!active.detached) this.liveFeed.progress(active.workId, progress, detail);
			},
			checkpoint: (progress, detail) => {
				if (active.detached) return;
				this.liveFeed.progress(active.workId, progress, detail);
				this.schedulePhase(active, { progress, ...(detail === undefined ? {} : { detail }) });
			},
			child: async (child) => {
				if (active.detached) return;
				if ((this.get(active.workId)?.checkpoints ?? WORK_CHECKPOINTS_MAX) >= WORK_CHECKPOINTS_MAX) return;
				// A child the log refuses is dropped: the work runs on, unobserved there.
				await this.write(active, () => this.host.work().checkpoint(active.workId, { child })).catch(
					() => undefined,
				);
			},
			output: (text) => {
				if (active.detached || typeof text !== "string") return;
				active.output.append(text);
				this.liveFeed.output(active.workId, active.output.received);
			},
			outputSnapshot: ({ text, truncated, bytes }) => {
				if (active.detached || typeof text !== "string") return;
				active.output.replace(text, truncated === true, bytes);
				this.liveFeed.output(active.workId, active.output.received);
			},
		};
		const key = this.executingKey(active.workId);
		void (async () => {
			let execution: unknown;
			try {
				// The executor runs after `start` resolved, and work awaiting approval once it is approved.
				await Promise.resolve();
				execution =
					active.approval && !(await active.approval.promise) ? { outcome: "cancelled" } : await execute(ctx);
			} catch (error) {
				execution = active.controller.signal.aborted
					? { outcome: "cancelled" }
					: { outcome: "failed", error: errorMessage(error) };
			} finally {
				EXECUTING.delete(key);
			}
			await this.settle(active, execution);
		})();
	}

	/** The executor returned: finish the work, unless closing leaves it open or it was already left. Never rejects. */
	private async settle(active: ActiveWork, execution: unknown): Promise<void> {
		if (active.detached) return;
		active.detached = true;
		this.clearCheckpoint(active);
		try {
			await active.writes.catch(() => undefined);
			if (this.get(active.workId)?.outcome !== undefined) return;
			const finish = this.finishOf(active, execution);
			if (finish) await this.finish(active, finish);
		} catch {
			// A result that could not be read still ends the work.
			await this.host
				.work()
				.finish(active.workId, { outcome: "failed", error: RESULT_NOT_RECORDED, deliver: false })
				.catch(() => undefined);
		} finally {
			this.detach(active);
		}
	}

	private finishOf(active: ActiveWork, execution: unknown): ConversationWorkFinish | undefined {
		const known = isExecution(execution) ? execution : undefined;
		let outcome: ConversationWorkFinish["outcome"] = known?.outcome ?? "failed";
		if (active.closing && outcome === "cancelled") {
			// Closing stopped it: resumable work stays open for the next open.
			if (active.definition.resume !== undefined) return undefined;
			outcome = "interrupted";
		}
		const result = keptResult(
			active.workId,
			outcome,
			known?.result,
			active.output.received > 0 ? active.output.snapshot() : undefined,
		);
		const error = known ? known.error : "The work's executor returned no outcome";
		const delivers = known?.deliver !== false && this.noticeFits();
		const notice = isRecord(known?.deliver) && typeof known.deliver.text === "string" ? known.deliver.text : "";
		const text = workText(notice, WORK_NOTICE_TEXT_MAX_CHARS);
		const record = this.get(active.workId);
		// A kind's own text follows the line naming its work, so no notice passes for another work's.
		const own =
			record && text.trim().length > 0
				? `${record.title} (${record.kind} ${record.workId}) ${outcome === "failed" ? "failed" : "completed"}.\n${text}`
				: undefined;
		// The call that started the work ended before a client resumed it: only a notice tells the model.
		const quiet = active.byClient && record?.toolCallId !== undefined ? { delivery: "message" as const } : {};
		return {
			outcome,
			...(Object.keys(result).length === 0 ? {} : { result }),
			...(typeof error === "string" ? { error: workText(error) } : {}),
			...(!delivers ? { deliver: false as const } : own === undefined ? {} : { deliver: { text: own, ...quiet } }),
		};
	}

	private async finish(active: ActiveWork, finish: ConversationWorkFinish): Promise<void> {
		try {
			await this.host.work().finish(active.workId, finish);
		} catch (error) {
			const refused =
				error instanceof ConversationError &&
				(error.code === "invalid_argument" || error.code === "commit_rolled_back");
			if (!refused) return;
			// A result or notice the log refused still ends the work, without them.
			await this.host
				.work()
				.finish(active.workId, {
					outcome: finish.outcome === "completed" ? "failed" : finish.outcome,
					error: RESULT_NOT_RECORDED,
					deliver: false,
				})
				.catch(() => undefined);
		}
	}

	/** Write a phase now, or once {@link WORK_CHECKPOINT_INTERVAL_MS} passed since the last one. */
	private schedulePhase(active: ActiveWork, phase: Phase): void {
		active.pendingPhase = phase;
		if (active.checkpointTimer !== undefined) return;
		const wait = active.lastCheckpoint + WORK_CHECKPOINT_INTERVAL_MS - Date.now();
		if (wait <= 0) {
			this.writePhase(active);
			return;
		}
		active.checkpointTimer = setTimeout(() => {
			active.checkpointTimer = undefined;
			this.writePhase(active);
		}, wait);
		active.checkpointTimer.unref?.();
	}

	private writePhase(active: ActiveWork): void {
		const phase = active.pendingPhase;
		active.pendingPhase = undefined;
		if (!phase || active.detached) return;
		// Past its lifetime's checkpoints, an item's phases stay live only.
		if ((this.get(active.workId)?.checkpoints ?? WORK_CHECKPOINTS_MAX) >= WORK_CHECKPOINTS_MAX) return;
		active.lastCheckpoint = Date.now();
		// A phase over the checkpoint bound drops its detail, then its steps; one that is not JSON is dropped.
		let checkpoint: Phase | undefined;
		let serialized: string | undefined;
		try {
			const { steps: _steps, ...stepless } = phase.progress;
			for (const candidate of [phase, { progress: phase.progress }, { progress: stepless }]) {
				serialized = JSON.stringify(candidate);
				if (
					Buffer.byteLength(serialized, "utf8") + active.workId.length + 16 <=
					WORK_CHECKPOINT_MAX_SERIALIZED_BYTES
				) {
					checkpoint = candidate;
					break;
				}
			}
		} catch {
			return;
		}
		if (!checkpoint || serialized === active.lastPhase) return;
		active.lastPhase = serialized;
		const written = checkpoint;
		// A phase the log refuses is dropped; the live value showed it.
		void this.write(active, () => this.host.work().checkpoint(active.workId, written)).catch(() => undefined);
	}

	private clearCheckpoint(active: ActiveWork): void {
		if (active.checkpointTimer !== undefined) clearTimeout(active.checkpointTimer);
		active.checkpointTimer = undefined;
		active.pendingPhase = undefined;
	}
}
