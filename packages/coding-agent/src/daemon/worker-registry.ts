/**
 * The daemon's conversation workers (Phase 7 plan §1, D11 revised; the model
 * of record is docs/tla/WorkerRegistry.tla). Every conversation a client
 * opens runs in a worker the daemon spawns and supervises; the daemon hosts
 * none itself.
 *
 * Workers are shared. A worker hosts up to `MAX_WORKER_CONVERSATIONS`
 * top-level conversations, each in a host of its own, under one key
 * (workspace, generation) and one compatibility key (`worker-spawn-options.ts`:
 * the opener's kind, and a phone's tool policy, trust, and profile, or a
 * TUI's environment and spawn-only options). Each top-level conversation
 * heads a group: the conversations the worker claims for it (`worker_hosts`),
 * a subagent's child, a review sibling, the target of a move an extension
 * started, which count toward `MAX_WORKER_HOSTED_SESSIONS`. At most one
 * registered worker hosts a session, whatever its workspace.
 *
 * A worker's states are `starting` (spawned, its first conversation not open
 * yet), `live` (serving), `retiring` (it hosts nothing, or is fenced, or lost
 * its control connection) and `exited` (its process exited; the record is
 * gone). A top-level conversation is `opening`, `open`, or `closing`. An
 * open of a session:
 *
 *   open in a live worker  -> the caller's `attach` runs in the same turn as the lookup
 *   opening (or starting)  -> wait for that same open (concurrent opens share it)
 *   closing, or retiring   -> wait for its release or the worker's exit, then route
 *   nobody hosts it        -> route it into a live worker of the same key and
 *                             compatibility key with room (`worker_open`), else briefly
 *                             wait for a matching startup or spawn
 *
 * Retention is per group: a group is attached while any relayed stream of
 * one of its conversations is offered or open, else detached. The retention
 * TTL (`detachedRuntimeTtlMs` in the daemon's state settings) runs only while
 * the group is open, detached, and idle (the worker's last `worker_activity`);
 * when it fires, the worker is asked to close the group and may refuse because
 * it turned active. A worker that neither refuses a close nor finishes it
 * within `WORKER_CLOSE_TIMEOUT_MS` is stuck, and retires without the option to
 * refuse. A worker that hosts nothing after a release retires (`worker_stop`).
 * One conversation can be closed without the option to refuse (a revoked
 * client, a removed worktree, a phone's fresh pairing), leaving the worker's
 * other groups serving. A worker a TUI spawned for a conversation without a
 * session file (`--no-session`, D15) is exclusive to that TUI's client key:
 * it is never shared, no other client's open reaches what it hosts, it alone
 * claims conversations in its memory, and its group closes once its last
 * client left for `EXCLUSIVE_WORKER_RETENTION_MS` (its client reconnects
 * within it after a move). A fenced workspace closes admission for that
 * workspace and retires its workers without the option to refuse, until
 * their exit is observed. Authority lost while a worker retires for another
 * reason still reaches it, and stops at once the turns it covers: one group's,
 * or for a fence every one, within the time limit that already runs. A
 * worker's exit, however it happens, removes its record and fails the opens
 * that waited for its conversations. A worker opening a TUI's conversation
 * may ask the TUI whose open opens it (`worker_host_request`: its project
 * trust prompts, P7-8b); the wait for that conversation's `worker_ready`
 * pauses while the TUI is asked, and starts over once it answered. A TUI's
 * new conversation may be created by its worker once that decided its project
 * trust (#1127): its `worker_ready` reports the log, which the registry keeps
 * as the conversation's.
 *
 * A TUI's trust preflight spawns a worker of its own that hosts nothing: it
 * is never routed into, asks that TUI as an open would, reports what it
 * decided (`worker_trust_preflighted`), and exits. It counts as starting
 * until then, and retires like any worker that is.
 */

import { randomBytes, randomUUID } from "node:crypto";
import type { HostPromptRequest, HostResponse } from "@hansjm10/volt-protocol";
import type { SessionReference } from "../core/session-manager.ts";
import type { DistributiveOmit } from "./control-client.ts";
import {
	type ControlEvent,
	type ControlRequest,
	type ControlResponse,
	type ControlWorkerOrigin,
	type ControlWorkerStatus,
	createDaemonProof,
	type HelloBinding,
	type HelloMessage,
	helloProofMatches,
	type ProjectTrustDecision,
	type WorkerHostKind,
	type WorkerSpawnSpec,
	type WorkerStopReason,
} from "./control-protocol.ts";
import { TREE_SWEEP_TIMEOUT_MS } from "./process-tree.ts";
import type { LaunchedWorker, WorkerExit, WorkerLauncher } from "./worker-launcher.ts";
import {
	sessionOptionsAfterStartup,
	splitWorkerEnvironment,
	type WorkerCompatibility,
	workerCompatibilityKey,
} from "./worker-spawn-options.ts";
import { sameStoredSession } from "./workspace-sessions.ts";
import { type WorktreeLocation, worktreeKey } from "./worktree-path.ts";

/** How long a forced stop may take before the daemon kills the worker: its 60 s turn cap, and margin. */
export const WORKER_FORCED_STOP_TIMEOUT_MS = 75_000;

/** How long the daemon, as it stops, waits for its workers to exit: a forced stop, then the kill of a stuck worker. */
export const WORKERS_STOP_TIMEOUT_MS = WORKER_FORCED_STOP_TIMEOUT_MS + TREE_SWEEP_TIMEOUT_MS;

/**
 * How long a close of one conversation, forced or not, may take before the
 * daemon retires its worker: a forced close's 60 s turn cap, the 15 s its
 * head's release waits for the group's pending claims, and margin.
 */
export const WORKER_CLOSE_TIMEOUT_MS = 90_000;

/** How long a worker may take to open a conversation (a replacement retries a held lock for 75 s). */
export const WORKER_READY_TIMEOUT_MS = 90_000;

/** Allow a cold extension load under contention, without waiting out another session's 75 s log lock. */
export const WORKER_SHARE_WAIT_MS = 5_000;

/** The top-level conversations one worker hosts at most (D11 revised). */
export const MAX_WORKER_CONVERSATIONS = 6;

/** The conversations one worker may host at most: its top-level conversations and their claims. */
export const MAX_WORKER_HOSTED_SESSIONS = 256;

/** How long an exclusive (`--no-session`) worker outlives its last client: its client reconnects within it after a move. */
export const EXCLUSIVE_WORKER_RETENTION_MS = 10_000;

export type WorkerState = "starting" | "live" | "retiring";

/** A hosted session as the `sessions` query reports it (`runtimeState`, `runtimeActivity`). */
export interface WorkerSessionRuntime {
	readonly runtimeState: "attached" | "detached";
	readonly runtimeActivity: "running" | "idle";
}

/** The registry key of an open. */
export interface WorkerOpenKey {
	readonly workspaceName: string;
	readonly workspaceGeneration: number;
	readonly sessionId: string;
}

/** A relayed stream's client: a phone, or a local TUI. */
export type WorkerClientKind = "remote" | "local";

/**
 * How an open reached its conversation: it spawned the worker for it, it
 * routed it into a compatible live worker, or it found it open already.
 */
export type WorkerOpenOutcome = "spawned" | "routed" | "attached";

/** A live worker, as an open's `attach` sees it. */
export interface LiveWorker {
	readonly workerId: string;
	readonly origin: ControlWorkerOrigin;
	readonly workspaceName: string;
	readonly workspaceGeneration: number;
	/** The session the open reached. */
	readonly sessionId: string;
	/** Its log, when it is a stored top-level conversation (a new one's as its worker reported it). */
	readonly sessionRef: SessionReference | undefined;
	/** The worker's control connection, where its events go. */
	readonly connectionId: string;
	/**
	 * What the worker was spawned with: its tool policy, or its TUI's
	 * spawn-only options, are fixed for its lifetime (D9) and shared by every
	 * conversation it hosts.
	 */
	readonly spec: WorkerSpawnSpec;
	/** The compatibility key of every open routed into it (see `worker-spawn-options.ts`). */
	readonly compatibilityKey: string;
	/**
	 * Count a relayed stream of the session (an offer, then the stream it was
	 * redeemed for) as attached until the returned release runs: its group is
	 * not detached meanwhile. Release once; later calls do nothing.
	 */
	attach(kind: WorkerClientKind): () => void;
}

/** The conversation an open prepares, as the daemon resolved it; the registry adds the worker id. */
export type WorkerSpawnInput = DistributiveOmit<WorkerSpawnSpec, "workerId">;

/**
 * Ask the TUI whose open opens a conversation, until `signal` aborts: what it
 * answered (no `response` when it closed the question without one), or
 * undefined when it cannot be asked.
 */
export type OpenerAsk = (
	request: HostPromptRequest,
	signal: AbortSignal,
) => Promise<{ readonly response?: HostResponse } | undefined>;

/** What a TUI's trust preflight decided: the store its conversations are stored in, and the decision itself. */
export interface WorkerTrustPreflight {
	readonly sessionDir: string;
	readonly projectTrust?: ProjectTrustDecision;
}

/** An open failed: the worker could not open its conversation, or it exited first. */
export class WorkerOpenError extends Error {
	/** What the worker reported: a phone handshake outcome, such as conversation_locked, or session_exists. */
	readonly outcome: string | undefined;
	constructor(message: string, outcome?: string) {
		super(message);
		this.name = "WorkerOpenError";
		this.outcome = outcome;
	}
}

class ProcessRequired extends WorkerOpenError {}

export interface WorkerRegistryAuditEvent {
	readonly type:
		| "worker_spawned"
		| "worker_ready"
		| "worker_exited"
		| "worker_hosts"
		| "worker_stop"
		| "worker_open"
		| "worker_close";
	readonly workspace: string;
	readonly success: boolean;
	readonly error?: string;
	readonly details: Record<string, unknown>;
}

export interface WorkerRegistryOptions {
	readonly launcher: WorkerLauncher;
	readonly agentDir: string;
	/** The control socket workers connect to. */
	socketPath(): string;
	/** Send `event` to one control connection; false when it is gone. */
	sendTo(connectionId: string, event: ControlEvent): boolean;
	/** The workspace's current authority generation; undefined once it is unregistered. */
	currentGeneration(workspaceName: string): number | undefined;
	/** The daemon's `detachedRuntimeTtlMs` state setting, read whenever a detached idle group arms its timer. */
	detachedRuntimeTtlMs(): number;
	/**
	 * The log and placement of `sessionId` when `workspaceName` owns it, found in
	 * the given session directory or the default store. A worker claims only
	 * its own workspace's sessions.
	 */
	sessionInWorkspace(
		workspaceName: string,
		sessionId: string,
		sessionDirectory?: string,
	): Promise<{ ref: SessionReference; placement: { worktree?: WorktreeLocation } } | undefined>;
	audit(event: WorkerRegistryAuditEvent): void;
	log?(level: "info" | "warn" | "error", message: string, details?: Record<string, unknown>): void;
}

/** Retention follows actual conversations, not every reservation of a log. */
export interface OpenedWorkerSession {
	readonly sessionId: string;
	readonly sessionRef: SessionReference | null;
	readonly worktree: WorktreeLocation | undefined;
}

type HostsListener = (
	workspaceName: string,
	sessionId: string,
	hosted: boolean,
	released?: OpenedWorkerSession,
) => void;

interface HostedSession {
	worktree?: WorktreeLocation;
	/** A committed claim, as distinct from a pending open or a temporary write. */
	claimOpened?: boolean;
	/** `conversation`: a top-level conversation, heading its group. */
	readonly kind: "conversation" | WorkerHostKind;
	readonly parentSessionId?: string;
	/** The log found at claim time (provisional for moves), or null in memory. Top-level sessions use their spec. */
	claimedRef?: SessionReference | null;
	/** The top-level conversation whose group it is in (itself for one). */
	readonly top: string;
}

interface CloseRequest {
	readonly closeId: string;
	readonly reason: WorkerStopReason;
	readonly force: boolean;
	/** Settles once the conversation was released, or the worker exited. */
	readonly done: PromiseWithResolvers<void>;
}

/** A top-level conversation of a worker, and its group's retention. */
interface TopLevelConversation {
	processRequired?: boolean;
	/** Waiters must let the original opener reserve its one retry after an admission refusal. */
	admission?: PromiseWithResolvers<void>;
	handoff?: CloseRequest;
	state: "opening" | "open" | "closing";
	/** Whether the worker reported it open. */
	opened: boolean;
	/** What the worker opened it from, once it was sent. */
	spec: WorkerSpawnSpec | undefined;
	/** Opens of the group's conversations resolving to it that have not attached yet: it is not closed meanwhile. */
	routing: number;
	retention: ReturnType<typeof setTimeout> | undefined;
	close: CloseRequest | undefined;
	readonly ready: PromiseWithResolvers<void>;
	readyTimer: ReturnType<typeof setTimeout> | undefined;
	/** The TUI whose open opens it, which the worker may ask while it does. */
	ask: OpenerAsk | undefined;
	/** The worker's questions to `ask` unanswered: the wait for its readiness pauses meanwhile. */
	asking: number;
	/** Aborts those questions once it is gone. */
	readonly questions: AbortController;
}

/** A worker spawned for a TUI's trust preflight: who it asks, and what it decided. */
interface Preflight {
	readonly ask: OpenerAsk;
	/** Its questions to `ask` unanswered: the wait for its report pauses meanwhile. */
	asking: number;
	/** Aborts those questions once it is gone. */
	readonly questions: AbortController;
	readonly result: PromiseWithResolvers<WorkerTrustPreflight>;
}

interface StopRequest {
	readonly stopId: string;
	readonly reason: WorkerStopReason;
	readonly force: boolean;
}

interface WorkerRecord {
	/** Retained only for isolated hosts, to move a group without adopting the reconnecting client's environment. */
	isolatedEnv?: Readonly<Record<string, string>>;
	readonly workerId: string;
	readonly token: Buffer;
	tokenUsed: boolean;
	state: WorkerState;
	readonly origin: ControlWorkerOrigin;
	readonly workspaceName: string;
	readonly workspaceGeneration: number;
	/** The conversation it was spawned for. */
	readonly primarySessionId: string;
	/** Registry assignment: every hosted session, top-level ones and claims, in order. */
	readonly hosts: Map<string, HostedSession>;
	/** Its top-level conversations. */
	readonly conversations: Map<string, TopLevelConversation>;
	/** What it was spawned with (its first conversation's spec). */
	spec: WorkerSpawnSpec | undefined;
	readonly compatibilityKey: string;
	/** Distinct unowned opens waiting for this startup. They cannot be sent until the first ready. */
	waiters: number;
	readonly shareUntil: number;
	/** The only client key whose opens reach this worker (`--no-session`, D15). */
	readonly exclusiveTo: string | undefined;
	launched: LaunchedWorker | undefined;
	connectionId: string | undefined;
	/**
	 * Why it is being stopped without the option to refuse, undefined while it
	 * is not: `authority` once its key's generation was fenced, also when it
	 * was stopping for another reason already.
	 */
	forced: WorkerStopReason | undefined;
	/** The hosted conversations the worker last reported active. */
	active: Set<string>;
	readonly attachments: Map<number, { readonly kind: WorkerClientKind; readonly sessionId: string }>;
	stop: StopRequest | undefined;
	openFailure: WorkerOpenError | undefined;
	readonly exited: PromiseWithResolvers<WorkerExit>;
	/** Settles at the worker's next state change (a refused close or stop, a release, its exit); replaced after each. */
	changed: PromiseWithResolvers<void>;
	/** Claims refused once, audited once. */
	readonly refusedClaims: Set<string>;
	readyTimer: ReturnType<typeof setTimeout> | undefined;
	/** Spawned for a TUI's trust preflight: it hosts nothing. */
	preflight: Preflight | undefined;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function newConversation(): TopLevelConversation {
	const conversation: TopLevelConversation = {
		state: "opening",
		opened: false,
		spec: undefined,
		routing: 0,
		retention: undefined,
		close: undefined,
		ready: Promise.withResolvers<void>(),
		readyTimer: undefined,
		ask: undefined,
		asking: 0,
		questions: new AbortController(),
	};
	void conversation.ready.promise.catch(() => undefined);
	return conversation;
}

let attachmentSequence = 0;

export class WorkerRegistry {
	private readonly options: WorkerRegistryOptions;
	/** Registered workers: starting, live, or retiring. */
	private readonly workers = new Map<string, WorkerRecord>();
	/** The first opener of an unowned ID gets to choose its placement and answer its questions. */
	private readonly pending = new Map<string, Promise<void>>();
	/** Workspaces with a fence in flight: admission closes until its fenced workers exited. */
	private readonly fences = new Map<string, Promise<void>>();
	private readonly exitListeners = new Set<(workerId: string, exit: WorkerExit) => void>();
	private readonly retireListeners = new Set<
		(workerId: string, reason: WorkerStopReason, sessionIds: readonly string[]) => void
	>();
	private readonly hostsListeners = new Set<HostsListener>();
	/** Locations retired while each claim's placement and log are being resolved. */
	private readonly claimLookups = new Set<Set<string>>();
	private closed = false;
	private stopped: Promise<void> | undefined;

	constructor(options: WorkerRegistryOptions) {
		this.options = options;
	}

	// ==========================================================================
	// Opens
	// ==========================================================================

	/**
	 * Open `key` for a client: resolves with what `attach` returned, which runs
	 * synchronously with the lookup of the live worker hosting the session, so
	 * no retention can fire between them. With no host, the open routes into a
	 * live worker of the same key whose compatibility key is the open's
	 * (`compatibility` in `env`) and that has room, briefly waiting for a
	 * compatible startup when necessary, else spawns one. `prepare`
	 * builds the conversation either way, once. Concurrent opens of the session
	 * share that open and fail with it. A closing group or a retiring host is
	 * waited for until it was released or exited. An open of a fenced
	 * generation, a session another workspace's worker hosts, a session an
	 * exclusive worker of another client hosts, or a closed registry is
	 * refused. `attach` hears how this open reached the conversation.
	 */
	async open<T>(
		key: WorkerOpenKey,
		options: {
			/** What the worker this open spawns runs every conversation with; also who opens (its `origin`). */
			readonly compatibility: WorkerCompatibility;
			/** Selected by this opener. An attachment never changes the original placement. */
			readonly worktree?: WorktreeLocation;
			readonly prepare: () => Promise<WorkerSpawnInput>;
			readonly attach: (worker: LiveWorker, outcome: WorkerOpenOutcome) => T;
			/**
			 * Once aborted, this open waits for nothing more and rejects with the signal's reason, after a `prepare`
			 * under way finished. What a worker opens for it goes on: other opens of the conversation reach it.
			 */
			readonly signal?: AbortSignal;
			/** The opening client's key (a TUI's); phones have none. */
			readonly client?: string;
			/** A worker this open spawns admits no other client's open, and is never shared (`--no-session`, D15). */
			readonly exclusive?: boolean;
			/** The environment a worker this open spawns runs with (a TUI's); the daemon's own without one. */
			readonly env?: Readonly<Record<string, string>>;
			/** The opening TUI, which the worker opening the conversation may ask while this open opens it. */
			readonly ask?: OpenerAsk;
		},
	): Promise<T> {
		const origin = options.compatibility.origin;
		if (options.exclusive === true && options.client === undefined) {
			throw new WorkerOpenError("An exclusive worker needs its client's key", "invalid_conversation_target");
		}
		let compatibility = options.compatibility;
		let compatibilityKey = workerCompatibilityKey(compatibility, options.env);
		const deadline = Date.now() + WORKER_SHARE_WAIT_MS;
		let waited = false;
		let prepared: Promise<WorkerSpawnInput> | undefined;
		// A conversation is prepared once (a new one's log is created then), whichever worker opens it.
		const prepare = (): Promise<WorkerSpawnInput> => {
			prepared ??= options.prepare();
			const isolated = compatibility.origin === "tui" && compatibility.terminalEnv !== undefined;
			return prepared.then((input) => (input.origin === "tui" && isolated ? { ...input, terminalEnv: {} } : input));
		};
		let reserved: { readonly record: WorkerRecord; readonly outcome: "spawned" | "routed" } | undefined;
		for (;;) {
			options.signal?.throwIfAborted();
			if (this.closed) throw new WorkerOpenError("The daemon is shutting down");
			const fence = this.fences.get(key.workspaceName);
			if (fence) {
				await this.waitFor(fence, options.signal);
				continue;
			}
			if (this.options.currentGeneration(key.workspaceName) !== key.workspaceGeneration) {
				throw new WorkerOpenError("Workspace authority changed; reconnect", "workspace_authorization_removed");
			}
			const host = this.hostOf(key.sessionId);
			if (!host) {
				const pending = this.pending.get(key.sessionId);
				if (pending) {
					await this.waitFor(pending, options.signal);
					continue;
				}
				const placement = options.exclusive
					? { reason: "exclusive" }
					: this.placement(key, compatibility, compatibilityKey, deadline);
				if (placement.starting) {
					const { starting } = placement;
					const wake = Promise.withResolvers<void>();
					this.pending.set(key.sessionId, wake.promise);
					starting.waiters++;
					waited = true;
					const timer = setTimeout(wake.resolve, Math.min(starting.shareUntil, deadline) - Date.now());
					try {
						await this.waitFor(Promise.race([starting.changed.promise, wake.promise]), options.signal);
					} finally {
						clearTimeout(timer);
						starting.waiters--;
						this.pending.delete(key.sessionId);
						wake.resolve();
					}
					// No ownership or capacity was granted. Recheck every admission condition before taking either.
					continue;
				}
				const shared = placement.live;
				const record =
					shared ??
					this.reserve(key, origin, compatibilityKey, options.exclusive === true ? options.client : undefined);
				const conversation = this.reserveConversation(record, key.sessionId, options.worktree);
				conversation.ask = options.ask;
				if (compatibility.origin === "tui" && compatibility.terminalEnv)
					conversation.admission = Promise.withResolvers<void>();
				reserved = { record, outcome: shared ? "routed" : "spawned" };
				conversation.routing++;
				try {
					if (shared)
						await this.openIn(shared, key.sessionId, conversation, prepare, options.env, waited, options.signal);
					else await this.launch(record, prepare, options.env, placement.reason, waited, options.signal);
				} catch (error) {
					if (!(error instanceof ProcessRequired) || compatibility.origin !== "tui" || !compatibility.terminalEnv)
						throw error;
					// Only the reserving open retries. Reuse even a prepared fork exactly once.
					compatibility = { origin: "tui", config: compatibility.config };
					compatibilityKey = workerCompatibilityKey(compatibility, options.env);
				} finally {
					conversation.admission?.resolve();
					conversation.routing--;
					// Armed for a later turn; the attach below, in this turn, cancels it again.
					this.updateRetention(record);
				}
				continue;
			}
			if (host.workspaceName !== key.workspaceName) {
				throw new WorkerOpenError("The conversation is open in another workspace", "session_unavailable");
			}
			if (host.exclusiveTo !== undefined && host.exclusiveTo !== options.client) {
				throw new WorkerOpenError(
					"The conversation is open in a terminal without a session file; only that terminal reaches it",
					"conversation_in_use",
				);
			}
			const top = host.hosts.get(key.sessionId)?.top;
			const conversation = top === undefined ? undefined : host.conversations.get(top);
			const current = host.workspaceGeneration === key.workspaceGeneration;
			if (host.state === "live" && !host.forced && current && conversation?.state === "open") {
				try {
					return options.attach(
						this.liveView(host, key.sessionId),
						reserved?.record === host && top === key.sessionId ? reserved.outcome : "attached",
					);
				} finally {
					this.updateRetention(host);
				}
			}
			// Opening (or its worker starting): wait for that same open. Closing, retiring, or of a fenced
			// generation: route again once it was released or exited, unless a refused close or stop
			// leaves it serving. Either way the waiting open keeps its group from being closed meanwhile.
			const opening = current && !host.forced && host.state !== "retiring" && conversation?.state === "opening";
			if (conversation) conversation.routing++;
			try {
				await this.waitFor(opening ? conversation.ready.promise : host.changed.promise, options.signal);
			} catch (error) {
				if (!(error instanceof ProcessRequired)) throw error;
				if (conversation?.admission) await this.waitFor(conversation.admission.promise, options.signal);
			} finally {
				if (conversation) conversation.routing--;
				this.updateRetention(host);
			}
		}
	}

	/** Wait for `until`, or until `signal` aborts. */
	private async waitFor(until: Promise<unknown>, signal: AbortSignal | undefined): Promise<void> {
		if (!signal) {
			await until;
			return;
		}
		signal.throwIfAborted();
		const aborted = Promise.withResolvers<never>();
		const onAbort = () => aborted.reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			await Promise.race([until, aborted.promise]);
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}

	/** Wake the opens waiting on `record`'s state. */
	private notifyChanged(record: WorkerRecord): void {
		const changed = record.changed;
		record.changed = Promise.withResolvers<void>();
		changed.resolve();
	}

	/**
	 * Prefer the oldest eligible live worker, then a startup with a spare slot.
	 * Report the closest match for a miss without recording keys or environment values.
	 */
	private placement(
		key: WorkerOpenKey,
		compatibility: WorkerCompatibility,
		compatibilityKey: string,
		deadline: number,
	): { live?: WorkerRecord; starting?: WorkerRecord; reason: string } {
		const now = Date.now();
		let starting: WorkerRecord | undefined;
		let reason = "first_worker";
		let score = 0;
		const miss = (rank: number, why: string) => {
			if (rank > score) {
				score = rank;
				reason = why;
			}
		};
		for (const record of this.workers.values()) {
			if (record.workspaceName !== key.workspaceName) miss(1, "workspace");
			else if (record.workspaceGeneration !== key.workspaceGeneration) miss(2, "generation");
			else if (record.forced || record.state === "retiring") miss(3, "retiring");
			else if (record.exclusiveTo !== undefined || record.preflight) miss(4, "private_worker");
			else if (record.origin !== compatibility.origin) miss(5, "origin");
			else if (record.compatibilityKey !== compatibilityKey) {
				const envOnly =
					compatibility.origin === "tui" &&
					record.spec?.origin === "tui" &&
					workerCompatibilityKey(compatibility, undefined) === workerCompatibilityKey(record.spec, undefined);
				miss(envOnly ? 7 : 6, envOnly ? "environment" : "configuration");
			} else if (
				record.conversations.size + record.waiters >= MAX_WORKER_CONVERSATIONS ||
				record.hosts.size + record.waiters >= MAX_WORKER_HOSTED_SESSIONS
			) {
				miss(8, "capacity");
			} else if (record.state === "live" && record.connectionId !== undefined) {
				return { live: record, reason: "live" };
			} else if (record.openFailure) miss(9, "startup_failed");
			else if (record.conversations.get(record.primarySessionId)?.asking) miss(9, "startup_prompt");
			else if (now >= Math.min(deadline, record.shareUntil)) miss(9, "startup_timeout");
			else if (record.state === "starting") starting ??= record;
		}
		return { starting, reason };
	}

	/** Register a starting worker for `key` synchronously, so concurrent opens of the session wait for it. */
	private reserve(
		key: WorkerOpenKey,
		origin: ControlWorkerOrigin,
		compatibilityKey: string,
		exclusiveTo: string | undefined,
	): WorkerRecord {
		const record = this.newRecord(key, origin, compatibilityKey, exclusiveTo, undefined);
		this.workers.set(record.workerId, record);
		return record;
	}

	/** A starting worker's record for `key`, hosting nothing yet. */
	private newRecord(
		key: WorkerOpenKey,
		origin: ControlWorkerOrigin,
		compatibilityKey: string,
		exclusiveTo: string | undefined,
		preflight: Preflight | undefined,
	): WorkerRecord {
		return {
			workerId: `w-${randomUUID()}`,
			token: randomBytes(32),
			tokenUsed: false,
			state: "starting",
			origin,
			workspaceName: key.workspaceName,
			workspaceGeneration: key.workspaceGeneration,
			primarySessionId: key.sessionId,
			hosts: new Map(),
			conversations: new Map(),
			spec: undefined,
			compatibilityKey,
			waiters: 0,
			shareUntil: Date.now() + WORKER_SHARE_WAIT_MS,
			exclusiveTo,
			launched: undefined,
			connectionId: undefined,
			forced: undefined,
			active: new Set(),
			attachments: new Map(),
			stop: undefined,
			openFailure: undefined,
			exited: Promise.withResolvers<WorkerExit>(),
			changed: Promise.withResolvers<void>(),
			refusedClaims: new Set(),
			readyTimer: undefined,
			preflight,
		};
	}

	/**
	 * Decide a TUI's project trust in a worker spawned for it alone (`input`, a
	 * `trustPreflight` session of `key`'s workspace), which asks `ask` as an
	 * open's worker would: resolves what it decided once it reported it;
	 * rejects when it failed, exited first, or the workspace's authority
	 * changed. The worker hosts nothing, is never routed into, and exits.
	 */
	async preflight(
		key: { readonly workspaceName: string; readonly workspaceGeneration: number },
		options: {
			readonly compatibility: WorkerCompatibility;
			readonly input: WorkerSpawnInput;
			readonly ask: OpenerAsk;
			/** The environment the worker runs with (the TUI's). */
			readonly env?: Readonly<Record<string, string>>;
		},
	): Promise<WorkerTrustPreflight> {
		const { input } = options;
		if (input.origin !== "tui" || !("trustPreflight" in input.session)) {
			throw new Error("The prepared spawn is not a trust preflight");
		}
		for (let fence = this.fences.get(key.workspaceName); fence; fence = this.fences.get(key.workspaceName)) {
			await fence;
		}
		if (this.closed) throw new WorkerOpenError("The daemon is shutting down");
		if (
			this.options.currentGeneration(key.workspaceName) !== key.workspaceGeneration ||
			input.workspace.name !== key.workspaceName ||
			input.workspace.generation !== key.workspaceGeneration
		) {
			throw new WorkerOpenError("Workspace authority changed; reconnect", "workspace_authorization_removed");
		}
		const preflight: Preflight = {
			ask: options.ask,
			asking: 0,
			questions: new AbortController(),
			result: Promise.withResolvers<WorkerTrustPreflight>(),
		};
		void preflight.result.promise.catch(() => undefined);
		const record = this.newRecord(
			{ ...key, sessionId: input.session.sessionId },
			"tui",
			workerCompatibilityKey(options.compatibility, options.env),
			undefined,
			preflight,
		);
		this.workers.set(record.workerId, record);
		this.start(record, input, options.env, "preflight", false);
		return preflight.result.promise;
	}

	/** Register `sessionId` as a top-level conversation `record` opens, synchronously, so concurrent opens wait for it. */
	private reserveConversation(
		record: WorkerRecord,
		sessionId: string,
		worktree?: WorktreeLocation,
	): TopLevelConversation {
		const conversation = newConversation();
		record.conversations.set(sessionId, conversation);
		record.hosts.set(sessionId, { kind: "conversation", top: sessionId, worktree });
		this.hostsChanged(record.workspaceName, sessionId, true);
		return conversation;
	}

	private hostsChanged(
		workspaceName: string,
		sessionId: string,
		hosted: boolean,
		released?: OpenedWorkerSession,
	): void {
		for (const listener of [...this.hostsListeners]) listener(workspaceName, sessionId, hosted, released);
	}

	/** Why `input` cannot be the conversation `record` opens as `sessionId` (in `env`); undefined when it can be. */
	private mismatch(
		record: WorkerRecord,
		sessionId: string,
		input: WorkerSpawnInput,
		env: Readonly<Record<string, string>> | undefined,
	): string | undefined {
		if (input.session.sessionId !== sessionId || "trustPreflight" in input.session) {
			return "The prepared conversation is not the one the open was registered for";
		}
		// Only a TUI's open runs with an environment of its own, and an in-memory conversation only in its exclusive worker.
		if (
			input.origin !== record.origin ||
			(env !== undefined && input.origin !== "tui") ||
			"inMemory" in input.session !== (record.exclusiveTo !== undefined)
		) {
			return "The prepared conversation does not match the open's client";
		}
		if (input.workspace.name !== record.workspaceName || input.workspace.generation !== record.workspaceGeneration) {
			return "The prepared conversation's workspace authority changed";
		}
		if (workerCompatibilityKey(input, env) !== record.compatibilityKey) {
			return "The prepared conversation does not match the open's compatibility";
		}
		return undefined;
	}

	/**
	 * Build the spawn and start the worker; resolves once its first conversation is open, rejects with its failure,
	 * or once `signal` aborts.
	 */
	private async launch(
		record: WorkerRecord,
		prepare: () => Promise<WorkerSpawnInput>,
		env: Readonly<Record<string, string>> | undefined,
		reason: string,
		waited: boolean,
		signal: AbortSignal | undefined,
	): Promise<void> {
		const conversation = record.conversations.get(record.primarySessionId);
		if (!conversation) throw new Error("A starting worker has no conversation");
		let input: WorkerSpawnInput;
		try {
			input = await prepare();
			const mismatch = this.mismatch(record, record.primarySessionId, input, env);
			if (mismatch !== undefined) throw new Error(mismatch);
		} catch (error) {
			this.finish(record, { reason: "failed", error: errorMessage(error) }, error);
			throw error;
		}
		this.start(record, input, env, reason, waited);
		await this.waitFor(conversation.ready.promise, signal);
	}

	/** A placement snapshot for the workspace. Never include environment, configuration or keys. */
	private occupancy(record: WorkerRecord): { workers: number; conversations: number; detachedIdle: number } {
		let workers = 0;
		let conversations = 0;
		let detachedIdle = 0;
		for (const worker of this.workers.values()) {
			if (worker.workspaceName !== record.workspaceName) continue;
			workers++;
			for (const [top, conversation] of worker.conversations) {
				conversations++;
				if (this.detachedIdle(worker, top, conversation)) detachedIdle++;
			}
		}
		return { workers, conversations, detachedIdle };
	}

	/** Start the worker `record` registered for `input`; throws, having finished the record, when it cannot. */
	private start(
		record: WorkerRecord,
		input: WorkerSpawnInput,
		env: Readonly<Record<string, string>> | undefined,
		reason: string,
		waited: boolean,
	): void {
		if (record.state !== "starting" || record.forced || this.closed) {
			const error = new WorkerOpenError("Workspace authority changed; reconnect", "workspace_authorization_removed");
			this.finish(record, { reason: "failed", error: error.message }, error);
			throw error;
		}
		const split =
			input.origin === "tui" && env !== undefined && !record.preflight && record.exclusiveTo === undefined
				? splitWorkerEnvironment(input.config, env, input.terminalEnv !== undefined)
				: undefined;
		if (input.origin === "tui" && input.terminalEnv && split) record.isolatedEnv = split.base;
		record.spec = { ...input, workerId: record.workerId, ...(split?.terminal && { terminalEnv: split.terminal }) };
		const conversation = record.conversations.get(record.primarySessionId);
		if (conversation) conversation.spec = record.spec;
		this.options.audit({
			type: "worker_spawned",
			workspace: record.workspaceName,
			success: true,
			details: {
				workerId: record.workerId,
				origin: record.origin,
				sessionId: record.primarySessionId,
				workspaceGeneration: record.workspaceGeneration,
				reason,
				waited,
				workspaceOccupancy: this.occupancy(record),
			},
		});
		let launched: LaunchedWorker;
		try {
			launched = this.options.launcher.launch({
				workerId: record.workerId,
				workerToken: record.token.toString("base64url"),
				socketPath: this.options.socketPath(),
				agentDir: this.options.agentDir,
				// The workspace, not the first conversation's directory: the process outlives that conversation,
				// and its directory (a managed worktree) may be removed while others still run here.
				cwd: input.workspace.path,
				...(env === undefined ? {} : { env: split?.base ?? env }),
			});
		} catch (error) {
			this.finish(record, { reason: "failed", error: errorMessage(error) }, error);
			throw error;
		}
		record.launched = launched;
		this.options.log?.("info", "worker started", {
			workerId: record.workerId,
			pid: launched.pid,
			...(launched.logPath === undefined ? {} : { logPath: launched.logPath }),
		});
		this.armSpawnReady(record);
		void launched.exited.then(
			(exit) => this.finish(record, exit),
			(error: unknown) => this.finish(record, { reason: "crashed", error: errorMessage(error) }),
		);
	}

	/**
	 * Prepare the conversation routed into the live worker `record` and have
	 * the worker open it (`worker_open`); resolves once it is open there,
	 * rejects with its failure, or once `signal` aborts. A worker that does
	 * not report it within `WORKER_READY_TIMEOUT_MS` is asked to close it
	 * without the option to refuse, and the open fails.
	 */
	private async openIn(
		record: WorkerRecord,
		sessionId: string,
		conversation: TopLevelConversation,
		prepare: () => Promise<WorkerSpawnInput>,
		env: Readonly<Record<string, string>> | undefined,
		waited: boolean,
		signal: AbortSignal | undefined,
	): Promise<void> {
		let input: WorkerSpawnInput;
		try {
			input = await prepare();
			const mismatch = this.mismatch(record, sessionId, input, env);
			if (mismatch !== undefined) throw new Error(mismatch);
		} catch (error) {
			this.dropConversation(record, sessionId, conversation, error);
			throw error;
		}
		const connectionId = record.connectionId;
		if (
			this.workers.get(record.workerId) !== record ||
			record.state !== "live" ||
			record.forced ||
			this.closed ||
			connectionId === undefined ||
			record.conversations.get(sessionId) !== conversation ||
			conversation.state !== "opening"
		) {
			const error = new WorkerOpenError("The worker stopped serving; retry", "duplicate_conversation_connection");
			this.dropConversation(record, sessionId, conversation, error);
			throw error;
		}
		const terminal =
			input.origin === "tui" && env !== undefined
				? splitWorkerEnvironment(input.config, env, input.terminalEnv !== undefined).terminal
				: undefined;
		const spec: WorkerSpawnSpec = { ...input, workerId: record.workerId, ...(terminal && { terminalEnv: terminal }) };
		conversation.spec = spec;
		this.options.audit({
			type: "worker_open",
			workspace: record.workspaceName,
			success: true,
			details: {
				workerId: record.workerId,
				origin: record.origin,
				sessionId,
				workspaceGeneration: record.workspaceGeneration,
				conversations: record.conversations.size,
				reason: waited ? "shared_startup" : "live",
				waited,
				workspaceOccupancy: this.occupancy(record),
			},
		});
		if (!this.options.sendTo(connectionId, { type: "worker_open", spec })) {
			const error = new WorkerOpenError(
				"The worker's connection closed; retry",
				"duplicate_conversation_connection",
			);
			this.dropConversation(record, sessionId, conversation, error);
			throw error;
		}
		this.armOpenReady(record, sessionId, conversation);
		await this.waitFor(conversation.ready.promise, signal);
	}

	/** A worker that never reports ready (a lock it cannot take) is retired. */
	private armSpawnReady(record: WorkerRecord): void {
		clearTimeout(record.readyTimer);
		record.readyTimer = setTimeout(() => {
			if (record.state === "starting") void this.retire(record, "authority");
		}, WORKER_READY_TIMEOUT_MS);
		record.readyTimer.unref?.();
	}

	/** A routed conversation the worker does not report open is closed without the option to refuse, and its opens fail. */
	private armOpenReady(record: WorkerRecord, sessionId: string, conversation: TopLevelConversation): void {
		clearTimeout(conversation.readyTimer);
		conversation.readyTimer = setTimeout(() => {
			if (record.conversations.get(sessionId) !== conversation || conversation.opened) return;
			conversation.ready.reject(new WorkerOpenError("The worker did not open the conversation"));
			void this.closeTop(record, sessionId, conversation, "authority");
		}, WORKER_READY_TIMEOUT_MS);
		conversation.readyTimer.unref?.();
	}

	/**
	 * `worker_host_request`: the worker opening the TUI conversation
	 * `sessionId` asks the TUI whose open opens it. Its wait for readiness
	 * pauses until the TUI answered, then starts over. Undefined when nobody
	 * can be asked: no TUI's open opens it, or that TUI left.
	 */
	private async askOpener(
		record: WorkerRecord,
		sessionId: string,
		request: HostPromptRequest,
	): Promise<{ readonly response?: HostResponse } | undefined> {
		if (record.preflight !== undefined) return this.askPreflight(record, record.preflight, sessionId, request);
		const conversation = record.conversations.get(sessionId);
		const ask = conversation?.ask;
		if (
			conversation === undefined ||
			ask === undefined ||
			conversation.opened ||
			conversation.state !== "opening" ||
			record.hosts.get(sessionId)?.kind !== "conversation" ||
			conversation.questions.signal.aborted
		) {
			return undefined;
		}
		const spawning = record.state === "starting" && sessionId === record.primarySessionId;
		conversation.asking++;
		if (spawning) this.notifyChanged(record);
		clearTimeout(spawning ? record.readyTimer : conversation.readyTimer);
		try {
			return await ask(request, conversation.questions.signal);
		} finally {
			conversation.asking--;
			if (
				conversation.asking === 0 &&
				!conversation.opened &&
				record.conversations.get(sessionId) === conversation
			) {
				if (spawning) {
					if (record.state === "starting") this.armSpawnReady(record);
				} else {
					this.armOpenReady(record, sessionId, conversation);
				}
			}
		}
	}

	/**
	 * `worker_host_request` of a trust preflight's worker: asked of its TUI
	 * while it is starting, its wait for the report pausing meanwhile.
	 */
	private async askPreflight(
		record: WorkerRecord,
		preflight: Preflight,
		sessionId: string,
		request: HostPromptRequest,
	): Promise<{ readonly response?: HostResponse } | undefined> {
		if (sessionId !== record.primarySessionId || record.state !== "starting" || preflight.questions.signal.aborted) {
			return undefined;
		}
		preflight.asking++;
		clearTimeout(record.readyTimer);
		try {
			return await preflight.ask(request, preflight.questions.signal);
		} finally {
			preflight.asking--;
			if (preflight.asking === 0 && record.state === "starting" && this.workers.get(record.workerId) === record) {
				this.armSpawnReady(record);
			}
		}
	}

	/**
	 * Unregister a top-level conversation the worker does not hold (its open
	 * failed, or never reached the worker): the opens that waited for it fail
	 * with `error`, and a worker left with nothing retires.
	 */
	private dropConversation(
		record: WorkerRecord,
		sessionId: string,
		conversation: TopLevelConversation,
		error: unknown,
	): void {
		if (record.conversations.get(sessionId) !== conversation) return;
		this.removeConversation(record, sessionId, conversation);
		conversation.ready.reject(error instanceof Error ? error : new WorkerOpenError(errorMessage(error)));
		this.notifyChanged(record);
		this.retireIfEmpty(record);
	}

	/** Forget a top-level conversation: its timers stop, its questions to its TUI end, and its close settles. */
	private removeConversation(record: WorkerRecord, sessionId: string, conversation: TopLevelConversation): void {
		clearTimeout(conversation.retention);
		clearTimeout(conversation.readyTimer);
		conversation.questions.abort();
		conversation.retention = undefined;
		const released = this.openedSession(record, sessionId);
		record.conversations.delete(sessionId);
		record.hosts.delete(sessionId);
		record.active.delete(sessionId);
		conversation.close?.done.resolve();
		this.hostsChanged(record.workspaceName, sessionId, false, released);
	}

	/** The registered worker hosting `sessionId`, in any workspace. */
	private hostOf(sessionId: string): WorkerRecord | undefined {
		for (const record of this.workers.values()) {
			if (record.hosts.has(sessionId)) return record;
		}
		return undefined;
	}

	/** The top-level conversation heading `sessionId`'s group in `record`. */
	private topOf(
		record: WorkerRecord,
		sessionId: string,
	): { readonly id: string; readonly conversation: TopLevelConversation } | undefined {
		const top = record.hosts.get(sessionId)?.top;
		const conversation = top === undefined ? undefined : record.conversations.get(top);
		return top === undefined || conversation === undefined ? undefined : { id: top, conversation };
	}

	/** The sessions of `record` in the group of the top-level conversation `top`. */
	private groupOf(record: WorkerRecord, top: string): string[] {
		return [...record.hosts].filter(([, hosted]) => hosted.top === top).map(([sessionId]) => sessionId);
	}

	private liveView(record: WorkerRecord, sessionId: string): LiveWorker {
		const spec = record.spec;
		const connectionId = record.connectionId;
		if (!spec || connectionId === undefined) throw new Error("A live worker has no spawn or connection");
		return {
			workerId: record.workerId,
			origin: record.origin,
			workspaceName: record.workspaceName,
			workspaceGeneration: record.workspaceGeneration,
			sessionId,
			sessionRef: record.conversations.has(sessionId)
				? (this.sessionRefOf(record.workerId, sessionId) ?? undefined)
				: undefined,
			connectionId,
			spec,
			compatibilityKey: record.compatibilityKey,
			attach: (kind) => {
				// Offers go only to a live worker, and never to a closing group (the model's
				// NoOfferToRetiring and CloseOnlyDetached).
				if (
					this.workers.get(record.workerId) !== record ||
					record.state !== "live" ||
					record.forced ||
					this.topOf(record, sessionId)?.conversation.state !== "open"
				) {
					throw new WorkerOpenError(
						"The conversation's worker is closing it; retry",
						"duplicate_conversation_connection",
					);
				}
				const id = ++attachmentSequence;
				record.attachments.set(id, { kind, sessionId });
				this.updateRetention(record);
				return () => {
					if (!record.attachments.delete(id)) return;
					this.updateRetention(record);
				};
			},
		};
	}

	// ==========================================================================
	// The worker control role
	// ==========================================================================

	/**
	 * Admit a worker hello: the worker must be starting, proving the unused
	 * token its spawn issued (which never crosses the socket) on this
	 * connection (`binding`), a connection of its own. The token is spent
	 * here; the conversation the worker opens first follows the ack. Returns
	 * the daemon's proof of the token for the ack, or undefined when the hello
	 * is refused.
	 */
	admitWorker(
		hello: Extract<HelloMessage, { role: "worker" }>,
		binding: HelloBinding,
		connectionId: string,
	): string | undefined {
		const record = this.workers.get(hello.workerId);
		if (!record || record.state !== "starting" || record.tokenUsed || record.connectionId !== undefined) {
			return undefined;
		}
		const token = record.token.toString("base64url");
		if (!helloProofMatches("worker", token, binding, hello.workerProof)) return undefined;
		const spec = record.spec;
		if (!spec) return undefined;
		record.tokenUsed = true;
		record.connectionId = connectionId;
		// After the ack the control server writes once this returns.
		queueMicrotask(() => {
			if (record.connectionId === connectionId) this.options.sendTo(connectionId, { type: "worker_open", spec });
		});
		return createDaemonProof("worker", token, binding, hello.workerProof);
	}

	/** The worker a control connection speaks for, while it is registered. */
	workerOf(connectionId: string): string | undefined {
		for (const record of this.workers.values()) {
			if (record.connectionId === connectionId) return record.workerId;
		}
		return undefined;
	}

	/**
	 * Answer one request of a worker connection. Every request acts only on
	 * the worker the connection was admitted for.
	 */
	async handleWorkerRequest(
		connectionId: string,
		request: Extract<
			ControlRequest,
			{
				type:
					| "worker_host_request"
					| "worker_ready"
					| "worker_trust_preflighted"
					| "worker_open_failed"
					| "worker_activity"
					| "worker_hosts"
					| "worker_released"
					| "worker_stop_result"
					| "worker_close_result"
					| "worker_exit";
			}
		>,
	): Promise<ControlResponse> {
		const ok: ControlResponse = { type: "ok", id: request.id };
		const refuse = (code: string, message: string): ControlResponse => ({
			type: "error",
			id: request.id,
			code,
			message,
		});
		const record = [...this.workers.values()].find((candidate) => candidate.connectionId === connectionId);
		if (!record) return refuse("not_registered", "the worker is not registered");
		switch (request.type) {
			case "worker_host_request": {
				const answer = await this.askOpener(record, request.sessionId, request.request);
				if (answer === undefined)
					return refuse("unavailable", "no terminal waiting for that conversation can be asked");
				return {
					type: "worker_host_response",
					id: request.id,
					...(answer.response === undefined ? {} : { response: answer.response }),
				};
			}
			case "worker_ready": {
				const hosted = record.hosts.get(request.sessionId);
				if (hosted && hosted.kind !== "conversation" && !hosted.claimOpened) {
					const actual = request.sessionRef;
					if (hosted.kind === "moved" && hosted.claimedRef) {
						// The claim looked in the parent's store. ctx.switchSession can name another one.
						if (actual?.sessionId !== request.sessionId)
							return refuse("invalid_sessions", "missing move target log");
						if (!sameStoredSession(hosted.claimedRef, actual)) {
							return this.lookupClaim(
								record.workspaceName,
								request.sessionId,
								actual.sessionDirectory,
								(ref, worktree) => {
									if (
										record.hosts.get(request.sessionId) !== hosted ||
										hosted.claimOpened ||
										!ref ||
										!sameStoredSession(ref, actual)
									) {
										return refuse("invalid_sessions", "cannot confirm the move target log");
									}
									hosted.claimedRef = ref;
									hosted.worktree = worktree;
									hosted.claimOpened = true;
									return ok;
								},
							);
						}
					} else if (actual !== undefined) {
						return refuse("invalid_sessions", "unexpected log for a claimed conversation");
					}
					hosted.claimOpened = true;
					return ok;
				}
				const conversation = record.conversations.get(request.sessionId);
				// Of top-level conversations, only those the worker created after deciding trust report their log.
				const spec = conversation?.spec;
				const created = spec !== undefined && "create" in spec.session;
				if (created ? request.sessionRef?.sessionId !== request.sessionId : request.sessionRef !== undefined) {
					return refuse("invalid_sessions", "the worker reported a log the conversation was not created in");
				}
				if (record.state === "starting") {
					if (request.sessionId !== record.primarySessionId || !conversation) {
						return refuse("invalid_sessions", "the worker reported a conversation it was not spawned for");
					}
					record.state = "live";
					this.notifyChanged(record);
					clearTimeout(record.readyTimer);
					this.options.audit({
						type: "worker_ready",
						workspace: record.workspaceName,
						success: true,
						details: { workerId: record.workerId, sessionId: record.primarySessionId },
					});
				} else if (
					!conversation ||
					conversation.opened ||
					record.hosts.get(request.sessionId)?.kind !== "conversation"
				) {
					return refuse("invalid_sessions", "the worker reported a conversation it was not sent");
				}
				clearTimeout(conversation.readyTimer);
				if (created && spec !== undefined && request.sessionRef !== undefined) {
					conversation.spec = { ...spec, session: request.sessionRef };
					if (record.spec === spec) record.spec = conversation.spec;
				}
				conversation.opened = true;
				if (conversation.state === "opening") conversation.state = "open";
				conversation.ready.resolve();
				this.updateRetention(record);
				return ok;
			}
			case "worker_trust_preflighted": {
				const preflight = record.preflight;
				if (
					preflight === undefined ||
					record.state !== "starting" ||
					request.sessionId !== record.primarySessionId
				) {
					return refuse("invalid_sessions", "the worker was not spawned for that trust preflight");
				}
				preflight.result.resolve({
					sessionDir: request.sessionDir,
					...(request.projectTrust === undefined ? {} : { projectTrust: request.projectTrust }),
				});
				return ok;
			}
			case "worker_open_failed": {
				const conversation = record.conversations.get(request.sessionId);
				const failure = request.requiresProcess
					? new ProcessRequired(request.message)
					: new WorkerOpenError(request.message, request.outcome);
				if (record.state === "starting") {
					if (request.sessionId !== record.primarySessionId) {
						return refuse("invalid_sessions", "the worker reported a conversation it was not spawned for");
					}
					// The worker exits; its first conversation's opens fail with this once it did.
					record.openFailure = failure;
					this.notifyChanged(record);
					return ok;
				}
				if (!conversation || conversation.opened) {
					return refuse("invalid_sessions", "the worker reported a conversation it was not sent");
				}
				this.options.audit({
					type: "worker_open",
					workspace: record.workspaceName,
					success: false,
					error: request.outcome ?? "open_failed",
					details: { workerId: record.workerId, sessionId: request.sessionId },
				});
				this.dropConversation(record, request.sessionId, conversation, failure);
				return ok;
			}
			case "worker_activity": {
				record.active = new Set(request.activeSessionIds.filter((sessionId) => record.hosts.has(sessionId)));
				for (const [id, conversation] of record.conversations) {
					conversation.processRequired = request.processRequired?.includes(id) ?? false;
				}
				this.updateRetention(record);
				return ok;
			}
			case "worker_hosts": {
				// A claim never moves a conversation the worker hosts already: the release that would follow a
				// granted one would drop it while it is open. Only a sibling claim from another group may have
				// it closed first (`claim`).
				const parentTop = this.topOf(record, request.parentSessionId);
				const hosted = record.hosts.get(request.sessionId);
				if (hosted !== undefined && (request.kind !== "sibling" || hosted.top === parentTop?.id)) {
					return refuse("claimed", "the worker hosts that conversation already");
				}
				// A worker claims only its own workspace's stored sessions, and a `--no-session` one also the
				// conversations in its memory, which only its client reaches.
				const claim = (ref: SessionReference | null | undefined, worktree?: WorktreeLocation) =>
					ref === undefined
						? { code: "not_found", message: "no such session in the worker's workspace" }
						: this.claim(record, request.sessionId, request.kind, request.parentSessionId, ref, worktree);
				let refused: ReturnType<typeof claim>;
				if (hosted !== undefined) {
					// Its workspace is the worker's. `claim` grants nothing while it is hosted, so no log is kept.
					refused = claim(null);
				} else if (request.inMemory === true) {
					refused = claim(record.exclusiveTo !== undefined ? null : undefined);
				} else {
					// A sibling edit uses the requester's store, which can differ from the group's after a switch.
					const session =
						request.kind === "sibling"
							? this.sessionRefOf(record.workerId, request.parentSessionId)
							: parentTop?.conversation.spec?.session;
					refused = await this.lookupClaim(
						record.workspaceName,
						request.sessionId,
						session && "sessionDirectory" in session ? session.sessionDirectory : undefined,
						claim,
					);
				}
				const repeated = refused !== undefined && record.refusedClaims.has(request.sessionId);
				if (refused !== undefined && record.refusedClaims.size < MAX_WORKER_HOSTED_SESSIONS) {
					record.refusedClaims.add(request.sessionId);
				}
				if (!repeated) {
					this.options.audit({
						type: "worker_hosts",
						workspace: record.workspaceName,
						success: refused === undefined,
						...(refused === undefined ? {} : { error: refused.code }),
						details: {
							workerId: record.workerId,
							sessionId: request.sessionId,
							kind: request.kind,
							parentSessionId: request.parentSessionId,
						},
					});
				}
				return refused === undefined ? ok : refuse(refused.code, refused.message);
			}
			case "worker_released": {
				const hosted = record.hosts.get(request.sessionId);
				if (!hosted) return refuse("not_hosted", "the worker does not host that conversation");
				if (hosted.kind !== "conversation") {
					const released = this.openedSession(record, request.sessionId);
					record.hosts.delete(request.sessionId);
					record.active.delete(request.sessionId);
					this.hostsChanged(record.workspaceName, request.sessionId, false, released);
					this.updateRetention(record);
					return ok;
				}
				const conversation = record.conversations.get(request.sessionId);
				if (record.state === "starting" || !conversation?.opened) {
					return refuse("invalid_state", "the conversation is not open yet");
				}
				// What a conversation claimed closes before it: the registry never holds a group without its head.
				if (this.groupOf(record, request.sessionId).length > 1) {
					return refuse("group_open", "the conversation's group closes before it");
				}
				this.options.audit({
					type: "worker_close",
					workspace: record.workspaceName,
					success: true,
					details: {
						workerId: record.workerId,
						sessionId: request.sessionId,
						...(conversation.close === undefined ? {} : { reason: conversation.close.reason }),
					},
				});
				this.removeConversation(record, request.sessionId, conversation);
				const spec = conversation.spec;
				if (
					conversation.handoff &&
					conversation.close === conversation.handoff &&
					this.isServing(record.workerId) &&
					record.isolatedEnv &&
					spec?.origin === "tui" &&
					spec.terminalEnv &&
					"sessionDirectory" in spec.session
				) {
					// Reserve synchronously after writer release, before any reconnect can claim the session.
					// This is a resume, even if the original open created a new log or fork.
					const { workerId: _worker, sessionStart: _cause, terminalEnv, sessionOptions, ...resume } = spec;
					void this.open(
						{
							workspaceName: record.workspaceName,
							workspaceGeneration: record.workspaceGeneration,
							sessionId: request.sessionId,
						},
						{
							compatibility: { origin: "tui", config: spec.config },
							client: spec.clientKey,
							env: { ...record.isolatedEnv, ...terminalEnv },
							worktree: hosted.worktree,
							prepare: async () => ({ ...resume, sessionOptions: sessionOptionsAfterStartup(sessionOptions) }),
							attach: () => undefined,
						},
					).catch(() =>
						this.options.log?.("warn", "extension handoff could not reopen conversation", {
							sessionId: request.sessionId,
						}),
					);
				}
				this.notifyChanged(record);
				this.retireIfEmpty(record);
				return ok;
			}
			case "worker_stop_result": {
				const stop = record.stop;
				if (!stop || stop.stopId !== request.stopId) return refuse("not_found", "no such stop request");
				record.stop = undefined;
				if (
					request.outcome === "refused_active" &&
					!stop.force &&
					!record.forced &&
					record.state === "retiring" &&
					record.hosts.size > 0
				) {
					// It turned active: back to live; its groups' TTLs wait for idle again.
					record.state = "live";
					for (const sessionId of record.hosts.keys()) record.active.add(sessionId);
					this.notifyChanged(record);
					this.options.audit({
						type: "worker_stop",
						workspace: record.workspaceName,
						success: false,
						error: "refused_active",
						details: { workerId: record.workerId, reason: stop.reason },
					});
					this.updateRetention(record);
				}
				return ok;
			}
			case "worker_close_result": {
				const entry = [...record.conversations].find(
					([, candidate]) => candidate.close?.closeId === request.closeId,
				);
				if (!entry) return refuse("not_found", "no such close request");
				const [sessionId, conversation] = entry;
				const close = conversation.close;
				if (request.outcome === "refused_active" && close !== undefined && !close.force) {
					// A conversation of the group turned active, such as a job's wake: it stays open, and its
					// TTL waits for the worker to report it idle again.
					conversation.close = undefined;
					conversation.state = "open";
					record.active.add(sessionId);
					close.done.resolve();
					this.notifyChanged(record);
					this.options.audit({
						type: "worker_close",
						workspace: record.workspaceName,
						success: false,
						error: "refused_active",
						details: { workerId: record.workerId, sessionId, reason: close.reason },
					});
					this.updateRetention(record);
				}
				// Closed: the worker releases the group's conversations, the head last.
				return ok;
			}
			case "worker_exit": {
				// It exits next: the daemon ends what it started first, while it runs. Its record changes once it exited.
				const exit: WorkerExit = {
					reason: request.reason,
					...(request.error === undefined ? {} : { error: request.error }),
				};
				const ended = (await record.launched?.endDescendants?.(exit).catch(() => false)) ?? false;
				return { type: "worker_exit_result", id: request.id, descendantsEnded: ended };
			}
		}
	}

	/** Apply the placement before dropping the prune guard: its index can predate a retirement. */
	private async lookupClaim<T>(
		workspaceName: string,
		sessionId: string,
		directory: string | undefined,
		apply: (ref: SessionReference | undefined, worktree: WorktreeLocation | undefined) => T,
	): Promise<T> {
		const retired = new Set<string>();
		this.claimLookups.add(retired);
		try {
			const stored = await this.options
				.sessionInWorkspace(workspaceName, sessionId, directory)
				.catch(() => undefined);
			const worktree = stored?.placement.worktree;
			return apply(stored?.ref, worktree && retired.has(worktreeKey(worktree)) ? undefined : worktree);
		} finally {
			this.claimLookups.delete(retired);
		}
	}

	/**
	 * `worker_hosts`: the worker claims `sessionId` before opening it, into
	 * the group of the conversation `parentSessionId` it hosts. Refused unless
	 * the worker is live with a control connection, its generation is current
	 * and its workspace admits, the parent's group is not closing, and no
	 * registered worker hosts the session. A sibling claim of a session another
	 * group hosts, in this worker or another, closes that group early when it is
	 * detached and idle, as its TTL would (`retiring`: the claimant retries).
	 */
	private claim(
		record: WorkerRecord,
		sessionId: string,
		kind: WorkerHostKind,
		parentSessionId: string,
		claimedRef: SessionReference | null,
		worktree: WorktreeLocation | undefined,
	): { code: string; message: string } | undefined {
		if (record.state !== "live" || record.forced || record.connectionId === undefined) {
			return { code: "not_live", message: "the worker is not live" };
		}
		if (
			this.fences.has(record.workspaceName) ||
			this.options.currentGeneration(record.workspaceName) !== record.workspaceGeneration
		) {
			return { code: "fenced", message: "the workspace authority changed" };
		}
		const parent = this.topOf(record, parentSessionId);
		if (!parent) return { code: "not_hosted", message: "the worker does not host the parent conversation" };
		if (parent.conversation.state !== "open") {
			return { code: "closing", message: "the parent conversation is closing" };
		}
		// Hosted, maybe only since the claim arrived (an open routed it): never claimed into another group.
		const owner = this.hostOf(sessionId);
		if (owner) {
			// A conversation a detached, idle group keeps only until its TTL runs: retention closes that group
			// now, and the claimant retries once it was released. The claimant's own group never closes for it.
			const ownerTop = this.topOf(owner, sessionId);
			if (
				kind === "sibling" &&
				owner.workspaceName === record.workspaceName &&
				ownerTop !== undefined &&
				ownerTop.id !== parent.id &&
				(owner.state === "retiring" ||
					ownerTop.conversation.state === "closing" ||
					this.expire(owner, ownerTop.id, "sibling_claim"))
			) {
				return { code: "retiring", message: "the conversation is being closed where it is hosted; retry" };
			}
			return { code: "claimed", message: "a worker hosts that conversation already" };
		}
		if (record.hosts.size >= MAX_WORKER_HOSTED_SESSIONS) {
			return { code: "too_many", message: "the worker hosts too many conversations" };
		}
		record.hosts.set(sessionId, { kind, parentSessionId, top: parent.id, claimedRef, worktree });
		this.hostsChanged(record.workspaceName, sessionId, true);
		return undefined;
	}

	/** A worker's control connection closed: it stops admitting and exits; the registry waits for that. */
	onConnectionClosed(connectionId: string): void {
		for (const record of this.workers.values()) {
			if (record.connectionId !== connectionId) continue;
			record.connectionId = undefined;
			this.beginRetiring(record);
		}
	}

	// ==========================================================================
	// Retention and closes
	// ==========================================================================

	/** Whether a group of `record` is active, as the worker last reported it. */
	private groupActive(record: WorkerRecord, top: string): boolean {
		for (const [sessionId, hosted] of record.hosts) {
			if (hosted.top === top && record.active.has(sessionId)) return true;
		}
		return false;
	}

	/** Whether a relayed stream of a conversation in the group of `top` is offered or open. */
	private groupAttached(record: WorkerRecord, top: string): boolean {
		for (const attachment of record.attachments.values()) {
			if (record.hosts.get(attachment.sessionId)?.top === top) return true;
		}
		return false;
	}

	/**
	 * Whether the group of `top` is one the retention TTL applies to: its
	 * worker live, unfenced, and connected; the conversation open with no
	 * close pending; and the group detached, idle, and no open resolving to it.
	 */
	private detachedIdle(record: WorkerRecord, top: string, conversation: TopLevelConversation): boolean {
		return (
			this.workers.get(record.workerId) === record &&
			record.state === "live" &&
			!record.forced &&
			record.connectionId !== undefined &&
			conversation.state === "open" &&
			conversation.close === undefined &&
			conversation.routing === 0 &&
			!this.groupAttached(record, top) &&
			!this.groupActive(record, top)
		);
	}

	/** Arm the retention TTL of every detached idle group of `record`; cancel the others'. */
	private updateRetention(record: WorkerRecord): void {
		for (const [top, conversation] of record.conversations) {
			if (
				conversation.processRequired &&
				record.isolatedEnv &&
				this.isServing(record.workerId) &&
				conversation.state === "open" &&
				conversation.routing === 0 &&
				!conversation.close &&
				!this.groupActive(record, top) &&
				this.groupOf(record, top).length === 1 &&
				![...record.attachments.values()].some((a) => a.sessionId === top && a.kind === "remote")
			) {
				// A local TUI reconnects on stream loss. Leave phones, child sessions and active work alone.
				clearTimeout(conversation.retention);
				conversation.retention = undefined;
				conversation.handoff = this.sendClose(record, top, conversation, "retention", false);
				continue;
			}
			if (!this.detachedIdle(record, top, conversation)) {
				clearTimeout(conversation.retention);
				conversation.retention = undefined;
				continue;
			}
			if (conversation.retention !== undefined) continue;
			const ttlMs =
				record.exclusiveTo !== undefined ? EXCLUSIVE_WORKER_RETENTION_MS : this.options.detachedRuntimeTtlMs();
			conversation.retention = setTimeout(() => {
				conversation.retention = undefined;
				this.expire(record, top, ttlMs);
			}, ttlMs);
			conversation.retention.unref?.();
		}
	}

	/**
	 * The TTL fired on a detached, idle group, or a conversation in it is
	 * needed elsewhere (a sibling claim, `closeUnused`): ask the worker to
	 * close the group. It may refuse if it turned active. Whether the close
	 * went out.
	 */
	private expire(record: WorkerRecord, top: string, why: number | "sibling_claim" | "opened_elsewhere"): boolean {
		const conversation = record.conversations.get(top);
		if (!conversation || !this.detachedIdle(record, top, conversation)) return false;
		clearTimeout(conversation.retention);
		conversation.retention = undefined;
		this.sendClose(record, top, conversation, "retention", false);
		this.options.log?.("info", "closing a detached idle conversation", {
			workerId: record.workerId,
			sessionId: top,
			...(typeof why === "number" ? { ttlMs: why } : { why }),
		});
		return true;
	}

	/**
	 * Ask the worker to close the group of `top` (`worker_close`); no open
	 * reaches the group meanwhile. A worker that has neither refused the close
	 * nor released the group by the close timeout is stuck (a `session_shutdown`
	 * handler that never settles): it retires without the option to refuse, its
	 * other conversations' turns getting the 60 s cap (never aborted at once for
	 * this group's lost authority). A close that replaces this one has a timeout
	 * of its own.
	 */
	private sendClose(
		record: WorkerRecord,
		top: string,
		conversation: TopLevelConversation,
		reason: WorkerStopReason,
		force: boolean,
	): CloseRequest {
		const close: CloseRequest = {
			closeId: randomUUID(),
			reason,
			force,
			done: conversation.close?.done ?? Promise.withResolvers<void>(),
		};
		conversation.state = "closing";
		conversation.close = close;
		this.options.audit({
			type: "worker_close",
			workspace: record.workspaceName,
			success: true,
			details: { workerId: record.workerId, sessionId: top, reason, force, requested: true },
		});
		if (record.connectionId !== undefined) {
			this.options.sendTo(record.connectionId, {
				type: "worker_close",
				closeId: close.closeId,
				sessionId: top,
				reason,
				force,
			});
		}
		const timer = setTimeout(() => {
			if (
				conversation.close !== close ||
				record.conversations.get(top) !== conversation ||
				this.workers.get(record.workerId) !== record
			) {
				return;
			}
			this.options.log?.("warn", "worker did not close a conversation in time; retiring it", {
				workerId: record.workerId,
				sessionId: top,
				force,
			});
			void this.retire(record, "retention");
		}, WORKER_CLOSE_TIMEOUT_MS);
		timer.unref?.();
		void close.done.promise.then(() => clearTimeout(timer));
		return close;
	}

	/**
	 * Close the group of `top` without the option to refuse: the retire
	 * listeners hear its sessions first (their relays close), then the worker
	 * closes it, aborting a turn still running after 60 s (at once for lost
	 * authority). Resolves once the group's head was released, or the worker
	 * exited, which a stuck one does after the close timeout (`sendClose`).
	 */
	private async closeTop(
		record: WorkerRecord,
		top: string,
		conversation: TopLevelConversation,
		reason: WorkerStopReason,
	): Promise<void> {
		if (!conversation.close?.force) {
			clearTimeout(conversation.retention);
			conversation.retention = undefined;
			const sessionIds = this.groupOf(record, top);
			for (const listener of [...this.retireListeners]) listener(record.workerId, reason, sessionIds);
			this.sendClose(record, top, conversation, reason, true);
			this.notifyChanged(record);
		}
		await Promise.race([conversation.close?.done.promise, record.exited.promise]);
	}

	/** A live worker that hosts nothing retires: no open is routed to it again, and it is asked to stop. */
	private retireIfEmpty(record: WorkerRecord): void {
		if (this.workers.get(record.workerId) !== record || record.state !== "live" || record.hosts.size > 0) return;
		record.state = "retiring";
		this.sendStop(record, "retention", false);
		this.options.log?.("info", "retiring a worker that hosts nothing", { workerId: record.workerId });
	}

	private sendStop(record: WorkerRecord, reason: WorkerStopReason, force: boolean): void {
		const stop: StopRequest = { stopId: randomUUID(), reason, force };
		record.stop = stop;
		this.options.audit({
			type: "worker_stop",
			workspace: record.workspaceName,
			success: true,
			details: { workerId: record.workerId, reason, force },
		});
		if (record.connectionId !== undefined) {
			this.options.sendTo(record.connectionId, { type: "worker_stop", stopId: stop.stopId, reason, force });
		}
	}

	/** Stop admitting to `record`: it is retiring until its exit is observed; the opens waiting for its conversations fail. */
	private beginRetiring(record: WorkerRecord): void {
		if (this.workers.get(record.workerId) !== record) return;
		if (record.preflight !== undefined) {
			record.preflight.questions.abort();
			record.preflight.result.reject(
				record.openFailure ?? new WorkerOpenError("The worker stopped before it decided the project's trust"),
			);
		}
		for (const [sessionId, conversation] of record.conversations) {
			clearTimeout(conversation.retention);
			conversation.retention = undefined;
			if (!conversation.opened) {
				conversation.ready.reject(
					sessionId === record.primarySessionId && record.openFailure !== undefined
						? record.openFailure
						: new WorkerOpenError("The worker stopped before it opened the conversation"),
				);
			}
		}
		record.state = "retiring";
		this.notifyChanged(record);
	}

	/**
	 * Retire `record` without the option to refuse: its relays close first
	 * (the retire listeners), then it stops, aborting a turn still running
	 * after 60 s. A worker that has not exited by the forced-stop timeout (its
	 * event loop is blocked) is killed after the processes descended from it,
	 * so no fence waits for it forever. Authority lost while it retires for
	 * another reason sends one more stop, which aborts its turns at once; the
	 * forced-stop timeout keeps running from the first. Any other later call
	 * only waits.
	 * Resolves once it exited.
	 */
	private retire(record: WorkerRecord, reason: WorkerStopReason): Promise<WorkerExit> {
		if (!record.forced) {
			record.forced = reason;
			this.beginRetiring(record);
			const sessionIds = [...record.hosts.keys()];
			for (const listener of [...this.retireListeners]) listener(record.workerId, reason, sessionIds);
			this.sendStop(record, reason, true);
			const timer = setTimeout(() => {
				if (this.workers.get(record.workerId) !== record) return;
				this.options.log?.("warn", "worker did not exit after a forced stop; killing it", {
					workerId: record.workerId,
				});
				record.launched?.kill();
			}, WORKER_FORCED_STOP_TIMEOUT_MS);
			timer.unref?.();
			void record.exited.promise.then(() => clearTimeout(timer));
		} else if (reason === "authority" && record.forced !== "authority") {
			record.forced = reason;
			this.sendStop(record, reason, true);
		}
		return record.exited.promise;
	}

	/**
	 * Fence a workspace's authority (an unregister, a replace, a revocation, a
	 * tightened grant, a removed worktree): admission for the workspace closes,
	 * every registered worker of the workspace whose key is no longer current
	 * (all of them with `all`) retires without the option to refuse, and the
	 * returned promise resolves once their exits were observed, when admission
	 * reopens. Every conversation of such a worker is of the fenced workspace
	 * and generation. Call it after the authority changed in the daemon's state.
	 */
	fenceWorkspace(workspaceName: string, options: { all?: boolean; reason?: WorkerStopReason } = {}): Promise<void> {
		const previous = this.fences.get(workspaceName) ?? Promise.resolve();
		const current = this.options.currentGeneration(workspaceName);
		const fenced = [...this.workers.values()].filter(
			(record) =>
				record.workspaceName === workspaceName &&
				(options.all === true || current === undefined || record.workspaceGeneration !== current),
		);
		// Their relays close and their stops go out now; the fence settles once they exited.
		const exits = fenced.map((record) => this.retire(record, options.reason ?? "authority"));
		const settled = Promise.allSettled([previous, ...exits]).then(() => undefined);
		this.fences.set(workspaceName, settled);
		void settled.finally(() => {
			if (this.fences.get(workspaceName) === settled) this.fences.delete(workspaceName);
		});
		return settled;
	}

	/**
	 * Close the conversation hosting `sessionId` of `workspaceName` without the
	 * option to refuse (its client lost its authority, its worktree is being
	 * removed, a phone's fresh pairing replaces it): its group closes in its worker, and the
	 * worker's other groups keep serving. A worker already stopping without
	 * the option to refuse, for another reason than lost authority, is told of
	 * the close too, and its other groups keep the time that stop left them. A
	 * worker that is starting, or otherwise not live, retires instead.
	 * Resolves once the group was released or the worker exited; at once when
	 * no worker hosts it.
	 */
	async closeConversation(workspaceName: string, sessionId: string, reason: WorkerStopReason): Promise<void> {
		const record = this.hostOf(sessionId);
		if (!record || record.workspaceName !== workspaceName) return;
		const top = this.topOf(record, sessionId);
		const closable = record.forced ? record.forced !== "authority" : record.state === "live";
		if (!closable || !top) {
			await this.retire(record, reason);
			return;
		}
		await this.closeTop(record, top.id, top.conversation, reason);
	}

	/**
	 * Close the group hosting `sessionId` now, as its TTL would, when it is
	 * detached and idle: the conversation opens elsewhere next. One closing
	 * already, or whose worker retires, is waited for. Resolves whether no
	 * worker hosts it any more: false when it is in use, or its worker refused
	 * the close. Rejects once `signal` aborts.
	 */
	async closeUnused(sessionId: string, signal: AbortSignal): Promise<boolean> {
		for (let record = this.hostOf(sessionId); record; record = this.hostOf(sessionId)) {
			const top = this.topOf(record, sessionId);
			const ending = record.state === "retiring" || top?.conversation.state === "closing";
			if (!ending && (!top || !this.expire(record, top.id, "opened_elsewhere"))) return false;
			await this.waitFor(record.changed.promise, signal);
		}
		return true;
	}

	/** The workspace of the registered worker hosting `sessionId`, whichever it is. */
	workspaceHosting(sessionId: string): string | undefined {
		return this.hostOf(sessionId)?.workspaceName;
	}

	/**
	 * The working directory of the top-level conversation whose group
	 * `sessionId` is in; undefined when no worker hosts it, or its worker was
	 * not sent it yet.
	 */
	workingDirectoryOf(sessionId: string): string | undefined {
		const record = this.hostOf(sessionId);
		return record && this.topOf(record, sessionId)?.conversation.spec?.cwd;
	}

	/**
	 * Every session a registered worker of `workspaceName` hosts, whether a
	 * client is on it (`sessions[].runtimeState`, D18), and whether it runs
	 * (`sessions[].runtimeActivity`). `attached` while a relayed stream of it
	 * is offered or open, or its worker or top-level conversation is still
	 * starting; `detached` otherwise. `running` while the worker last reported
	 * it active (`worker_activity`, or a refused close or stop), the set whose
	 * members keep their group's retention TTL from running; `idle` otherwise,
	 * including while it starts, before the worker reported it.
	 */
	runtimeStates(workspaceName: string): Map<string, WorkerSessionRuntime> {
		const states = new Map<string, WorkerSessionRuntime>();
		for (const record of this.workers.values()) {
			if (record.workspaceName !== workspaceName) continue;
			const streamed = new Set([...record.attachments.values()].map((attachment) => attachment.sessionId));
			for (const sessionId of record.hosts.keys()) {
				const starting =
					record.state === "starting" || this.topOf(record, sessionId)?.conversation.state === "opening";
				states.set(sessionId, {
					runtimeState: starting || streamed.has(sessionId) ? "attached" : "detached",
					runtimeActivity: record.active.has(sessionId) ? "running" : "idle",
				});
			}
		}
		return states;
	}

	/** Whether a registered worker hosts `sessionId` of `workspaceName`. */
	hosts(workspaceName: string, sessionId: string): boolean {
		return this.hostOf(sessionId)?.workspaceName === workspaceName;
	}

	/** The registered worker hosting `sessionId` of `workspaceName`, who opened it, and why it hosts the session. */
	host(
		workspaceName: string,
		sessionId: string,
	):
		| {
				readonly workerId: string;
				readonly origin: ControlWorkerOrigin;
				readonly kind: "conversation" | WorkerHostKind;
		  }
		| undefined {
		const record = this.hostOf(sessionId);
		const hosted = record?.hosts.get(sessionId);
		return record && hosted && record.workspaceName === workspaceName
			? { workerId: record.workerId, origin: record.origin, kind: hosted.kind }
			: undefined;
	}

	/**
	 * Every session a registered worker of `workspaceName` hosts: why it hosts
	 * it, the top-level conversation of its group, and the directory of the
	 * store it is in, absent for one in memory or whose log is not known yet.
	 */
	hostedSessions(workspaceName: string): Array<{
		readonly sessionId: string;
		readonly kind: "conversation" | WorkerHostKind;
		readonly top: string;
		readonly sessionDirectory?: string;
	}> {
		return [...this.workers.values()]
			.filter((record) => record.workspaceName === workspaceName)
			.flatMap((record) =>
				[...record.hosts].map(([sessionId, { kind, top }]) => {
					const ref = this.sessionRefOf(record.workerId, sessionId);
					return { sessionId, kind, top, ...(ref ? { sessionDirectory: ref.sessionDirectory } : {}) };
				}),
			);
	}

	private openedSession(record: WorkerRecord, sessionId: string): OpenedWorkerSession | undefined {
		const hosted = record.hosts.get(sessionId);
		if (!hosted || !(hosted.claimOpened || record.conversations.get(sessionId)?.opened)) return undefined;
		const sessionRef = this.sessionRefOf(record.workerId, sessionId);
		return sessionRef === undefined ? undefined : { sessionId, sessionRef, worktree: hosted.worktree };
	}

	/** Includes detached conversations, but not claims held only for a stored-log edit. */
	openedSessions(workspaceName: string): OpenedWorkerSession[] {
		const sessions: OpenedWorkerSession[] = [];
		for (const record of this.workers.values()) {
			if (record.workspaceName !== workspaceName) continue;
			for (const sessionId of record.hosts.keys()) {
				const opened = this.openedSession(record, sessionId);
				if (opened) sessions.push(opened);
			}
		}
		return sessions;
	}

	/** Pruning can outlive a checkout's directory but not its hosted conversations. Forget only their placement. */
	retireWorktree(worktree: WorktreeLocation): void {
		const key = worktreeKey(worktree);
		for (const retired of this.claimLookups) retired.add(key);
		for (const record of this.workers.values()) {
			if (record.workspaceName !== worktree.workspaceName) continue;
			for (const hosted of record.hosts.values()) {
				if (hosted.worktree && worktreeKey(hosted.worktree) === key) hosted.worktree = undefined;
			}
		}
	}

	/** The hosted conversation's exact log, null for in-memory, undefined when not yet known. */
	sessionRefOf(workerId: string, sessionId: string): SessionReference | null | undefined {
		const record = this.workers.get(workerId);
		const session = record?.conversations.get(sessionId)?.spec?.session;
		if (session === undefined) {
			const hosted = record?.hosts.get(sessionId);
			if (hosted?.kind === "moved" && hosted.claimedRef && !hosted.claimOpened) return undefined;
			return hosted?.claimedRef;
		}
		if ("inMemory" in session) return null;
		return "sessionDirectory" in session ? session : undefined;
	}

	/** Whether the worker `workerId` hosts `sessionId`. */
	workerHosts(workerId: string, sessionId: string): boolean {
		return this.workers.get(workerId)?.hosts.has(sessionId) ?? false;
	}

	/** The control connection of a registered worker, once it said hello. */
	connectionOf(workerId: string): string | undefined {
		return this.workers.get(workerId)?.connectionId;
	}

	/** The workspace and generation of a registered worker. */
	keyOf(workerId: string): { readonly workspaceName: string; readonly workspaceGeneration: number } | undefined {
		const record = this.workers.get(workerId);
		return record
			? { workspaceName: record.workspaceName, workspaceGeneration: record.workspaceGeneration }
			: undefined;
	}

	/** The registered workers of `workspaceName`. */
	workersOf(workspaceName: string): string[] {
		return [...this.workers.values()]
			.filter((record) => record.workspaceName === workspaceName)
			.map((record) => record.workerId);
	}

	/** Retire the worker `workerId` without the option to refuse; resolves once it exited. */
	async retireWorker(workerId: string, reason: WorkerStopReason): Promise<void> {
		const record = this.workers.get(workerId);
		if (record) await this.retire(record, reason);
	}

	/**
	 * The daemon stops: admission closes, and every worker retires without the
	 * option to refuse. Resolves once each exited, one that `retire` had to
	 * kill after the forced-stop timeout included, or after
	 * `WORKERS_STOP_TIMEOUT_MS`, by which that kill is done. A later call
	 * waits for the first: no worker starts after it.
	 */
	stopAll(): Promise<void> {
		this.closed = true;
		this.stopped ??= (async () => {
			const exits = [...this.workers.values()].map((record) => this.retire(record, "shutdown"));
			let timer: ReturnType<typeof setTimeout> | undefined;
			const timedOut = new Promise<void>((resolve) => {
				timer = setTimeout(resolve, WORKERS_STOP_TIMEOUT_MS);
				timer.unref?.();
			});
			await Promise.race([Promise.allSettled(exits), timedOut]);
			clearTimeout(timer);
		})();
		return this.stopped;
	}

	/**
	 * Whether `workerId` may still act on its workspace: registered, live,
	 * not fenced or retiring, connected, and its generation current with no
	 * fence of its workspace in flight.
	 */
	isServing(workerId: string): boolean {
		const record = this.workers.get(workerId);
		return (
			record !== undefined &&
			record.state === "live" &&
			!record.forced &&
			record.connectionId !== undefined &&
			!this.fences.has(record.workspaceName) &&
			this.options.currentGeneration(record.workspaceName) === record.workspaceGeneration
		);
	}

	/** The worker exited: its record goes, and the opens that waited for it fail or route again. */
	private finish(record: WorkerRecord, exit: WorkerExit, cause?: unknown): void {
		if (this.workers.get(record.workerId) !== record) return;
		clearTimeout(record.readyTimer);
		const hosted = [...record.hosts.keys()].map((id) => [id, this.openedSession(record, id)] as const);
		this.workers.delete(record.workerId);
		const failure =
			cause instanceof Error
				? cause
				: (record.openFailure ??
					new WorkerOpenError(exit.error ?? "The worker exited before it opened the conversation"));
		for (const conversation of record.conversations.values()) {
			clearTimeout(conversation.retention);
			clearTimeout(conversation.readyTimer);
			conversation.questions.abort();
			conversation.retention = undefined;
			if (!conversation.opened) conversation.ready.reject(failure);
			conversation.close?.done.resolve();
		}
		record.preflight?.questions.abort();
		record.preflight?.result.reject(failure);
		if (record.launched !== undefined) {
			this.options.audit({
				type: "worker_exited",
				workspace: record.workspaceName,
				success: exit.reason === "stopped",
				...(exit.error === undefined ? {} : { error: exit.error }),
				details: { workerId: record.workerId, reason: exit.reason, sessionIds: [...record.hosts.keys()] },
			});
		}
		record.hosts.clear();
		record.conversations.clear();
		record.active.clear();
		for (const [sessionId, released] of hosted) this.hostsChanged(record.workspaceName, sessionId, false, released);
		record.exited.resolve(exit);
		this.notifyChanged(record);
		for (const listener of [...this.exitListeners]) listener(record.workerId, exit);
	}

	/** A worker exited; its relayed streams close (D19). */
	onWorkerExited(listener: (workerId: string, exit: WorkerExit) => void): () => void {
		this.exitListeners.add(listener);
		return () => {
			this.exitListeners.delete(listener);
		};
	}

	/** A registered worker started or stopped hosting a session (spawn, route, claim, release, exit). */
	onHostsChanged(listener: HostsListener): () => void {
		this.hostsListeners.add(listener);
		return () => {
			this.hostsListeners.delete(listener);
		};
	}

	/**
	 * Conversations of a worker close without the option to refuse (the
	 * worker retires, or one group is closed), naming them; their relayed
	 * streams close before they do.
	 */
	onWorkerRetiring(
		listener: (workerId: string, reason: WorkerStopReason, sessionIds: readonly string[]) => void,
	): () => void {
		this.retireListeners.add(listener);
		return () => {
			this.retireListeners.delete(listener);
		};
	}

	// ==========================================================================
	// Status
	// ==========================================================================

	list(sessionId?: string): ControlWorkerStatus[] {
		return [...this.workers.values()].map((record) => {
			const clients = { local: 0, remote: 0 };
			const sessionClients =
				sessionId !== undefined && record.hosts.has(sessionId) ? { sessionId, ...clients } : undefined;
			for (const attachment of record.attachments.values()) {
				clients[attachment.kind]++;
				if (sessionClients && attachment.sessionId === sessionId) sessionClients[attachment.kind]++;
			}
			return {
				workerId: record.workerId,
				pid: record.launched?.pid ?? 0,
				state: record.state,
				origin: record.origin,
				workspaceName: record.workspaceName,
				sessionIds: [...record.hosts.keys()],
				clients,
				...(sessionClients === undefined ? {} : { sessionClients }),
				...(record.launched?.logPath === undefined ? {} : { logPath: record.launched.logPath }),
			};
		});
	}

	/** Whether any worker is registered. */
	get size(): number {
		return this.workers.size;
	}
}
