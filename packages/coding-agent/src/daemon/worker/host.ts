/**
 * A conversation worker (Phase 7 plan §1, D11 revised): a process that keeps
 * conversations open without clients, each top-level conversation the
 * daemon sends it (`worker_open`) in a `ConversationHost` of its own in
 * `rpc` extension mode, with the conversations it claims for each
 * (`hosted.ts`). It connects to the daemon with role `worker` and the
 * single-use token of its launch, receives the conversation it was spawned
 * for, opens its stored log (taking its lock), or for a TUI's new one creates
 * it once it decided the project's trust (#1127), and reports `worker_ready`;
 * the daemon may then route more compatible conversations to it, up to its
 * cap, each answered the same way. A conversation's extensions start when
 * its first client attaches. While it runs it reports which conversations it
 * hosts are active, debounced.
 *
 * A phone's open spawns it with the phone's tool policy; a TUI's with the
 * TUI's environment and its spawn-only options, shared by every
 * conversation it hosts (the daemon routes here only opens with the same
 * compatibility key), and each conversation's session-level options, which
 * it and every conversation it creates are built from
 * (`conversation-factory.ts`); for `--no-session` around an in-memory
 * conversation (D15), in a worker that is never shared. A TUI-opened
 * conversation decides its project trust as it opens (P7-8b): its trust
 * prompts ask the TUI whose open it is, through the daemon
 * (`worker_host_request`), and what it decides for a project applies to
 * that TUI's later conversations here (its client key), never to another
 * TUI's. Every hosted conversation's settings and credentials are watched
 * (D12), and the computer stays awake while one of them keeps a goal going.
 *
 * The daemon relays clients to it: a relay offer names a conversation it
 * hosts and the client's kind, and the worker redeems it and serves the
 * stream: a phone's on the remote profile (`serve-phone.ts`), a TUI's on the
 * terminal profile (`serve-local.ts`). The phone's daemon-backed intents and
 * queries, and its authority, go to the daemon over the worker's connection,
 * scoped to that relay; a lost authority ends the stream with its fatal code.
 * Its completion pushes go the same way, scoped to the conversation and the
 * phone, so a run it started still notifies it once its relay closed. A
 * client's own structural intents redirect it, the target's log written here
 * and opened wherever it reconnects (for a
 * TUI, with the change's `session_start` reason its open carries); the moves
 * an extension command starts for it open here (D1), and so do all of an
 * in-memory conversation's (D15), whose logs exist nowhere else.
 *
 * It closes one group when the daemon asks (`worker_close`): a close that
 * is not forced (retention) is refused when a conversation of the group is
 * active as it arrives; otherwise the group admits no new work, running
 * turns and work finish for at most 60 s on a forced close and are then
 * stopped (at once for lost authority), its clients' streams end, and its
 * conversations close (`session_shutdown{quit}`) and are released, the
 * top-level one last. A top-level conversation that closes on its own (it
 * lost its log) closes its group the same way. Its other groups serve on.
 *
 * It stops when the daemon asks, once it hosts nothing or without the
 * option to refuse: a stop that is not forced is refused when a hosted
 * conversation is active as it arrives; otherwise the worker admits no new
 * work in any conversation, lets running turns and work finish for at most
 * 60 s on a forced stop (then stops them; a stop for lost authority does at
 * once), ends its clients' streams, closes its conversations
 * (`session_shutdown{quit}`), has the daemon end the processes descended from
 * it (`worker_exit`), and exits. A stop or a close for lost authority that
 * arrives while it stops for another reason stops at once what runs in the
 * conversations it covers: every one, or the closed group's. Losing its
 * daemon connection stops it the same way, without the daemon: a worker never
 * outlives its daemon. A crash takes every conversation it hosts with it;
 * their clients reconnect, and spawn a replacement. A stop waits for the
 * conversations still opening, which then close: when the daemon shuts down,
 * for at most 5 s, since nobody waits for them there anymore (#1814).
 *
 * What it stops, it closes first and aborts then: a subagent stays open in
 * the log, suspended until a client resumes it, and other work ends
 * `interrupted`.
 *
 * A worker spawned for a TUI's trust preflight hosts nothing: it decides the
 * project trust of a conversation in the TUI's directory as an open would,
 * asking that TUI, reports it with the store it leads to
 * (`worker_trust_preflighted`), and exits.
 *
 * For its whole run it holds a share of the daemon's worker gate
 * (`worker-gate.ts`), so a restarted daemon admits nothing until it exited.
 * The log of a conversation it opens may still be locked by a previous
 * holder that is exiting: the open retries for up to 75 s, then fails
 * `conversation_locked`.
 */

import { realpath } from "node:fs/promises";
import { ConversationLockedError } from "../../core/conversation-log/conversation-lock.ts";
import type { ProjectTrustContext } from "../../core/extensions/index.ts";
import { closeExtensionGroup, processRequired } from "../../core/extensions/thread-host.ts";
import { hostRequestTrustContext } from "../../core/host/trust-prompts.ts";
import { resolveConversationProject } from "../../core/project-trust.ts";
import type { AuthorityLoss, ProtocolConnection } from "../../core/protocol/server/connection.ts";
import { isIrohRemoteHostHandshakeFailureOutcome } from "../../core/remote/iroh/protocol.ts";
import { DefaultResourceLoader } from "../../core/resource-loader.ts";
import { SessionManager, type SessionReference } from "../../core/session-manager.ts";
import { SessionStoreError } from "../../core/session-store/index.ts";
import { SettingsManager } from "../../core/settings-manager.ts";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "../../core/trust-manager.ts";
import { withConversationEnvironment } from "../../utils/conversation-environment.ts";
import { extensionPlacement } from "../../utils/extension-placement.ts";
import type { WorkerSpawnSpec } from "../control-protocol.ts";
import { KeepAwakeController } from "../keep-awake.ts";
import { createDaemonLogger } from "../log.ts";
import { getDaemonPaths } from "../paths.ts";
import { TREE_SWEEP_TIMEOUT_MS } from "../process-tree.ts";
import { admitRemoteIntent } from "../remote-intents.ts";
import { type ResolvedSessionTargetWithManager, resolveIrohRemoteSessionTarget } from "../session-target.ts";
import type { SessionWorktreeDaemon } from "../session-worktree.ts";
import { holdWorkerGate } from "../worker-gate.ts";
import type { WorkerExit, WorkerExitReason, WorkerLaunchRequest } from "../worker-launcher.ts";
import { isPathInside } from "../workspace-directory.ts";
import {
	cliTrustDecisions,
	createIrohRemoteAgentRuntimeWithSessionSelection,
	decideTuiSessionStore,
	type IrohRemoteAgentRuntime,
	type IrohRemoteSubagentRuntimeCreatedEvent,
	type TuiSessionStore,
	type WorkerCliOptions,
} from "./conversation-factory.ts";
import {
	type WorkerCloseEvent,
	WorkerDaemonClient,
	type WorkerOpenFailureOutcome,
	type WorkerRelayOffer,
	type WorkerStopEvent,
} from "./daemon-client.ts";
import { type WorkerConversation, WorkerConversations } from "./hosted.ts";
import { serveLocalRelay } from "./serve-local.ts";
import { servePhoneRelay } from "./serve-phone.ts";

/** How long a worker waits for the conversation it opens after its hello. */
const SPAWN_SPEC_TIMEOUT_MS = 30_000;
/** How often a worker samples whether its conversations are active. */
const ACTIVITY_SAMPLE_MS = 250;
/** How long a forced stop, or the daemon's loss, lets a running turn finish. */
export const WORKER_TURN_CAP_MS = 60_000;
/** How long a worker retries the lock of a log it opens while another holder has it. */
export const WORKER_LOCK_RETRY_MS = 75_000;
/** How long a stop for the daemon's shutdown waits for conversations still opening (an extension that loads slowly). */
const SHUTDOWN_OPENING_WAIT_MS = 5_000;
/** Past the turn cap, how long closing the conversations may take before a stopping worker exits anyway. */
const EXIT_DEADLINE_MARGIN_MS = 10_000;
const LOCK_RETRY_FIRST_DELAY_MS = 50;
const LOCK_RETRY_MAX_DELAY_MS = 2_000;

export interface RunWorkerOptions {
	/** How long an open retries a held lock; `WORKER_LOCK_RETRY_MS` by default. */
	readonly lockRetryMs?: number;
	/** Once aborted, the worker stops as on a forced stop: a running turn finishes, for at most 60 s. */
	readonly signal?: AbortSignal;
	/** What keeps the computer awake for one conversation while its goal is active; a process of its own by default. */
	readonly createKeepAwake?: () => KeepAwakeController;
	/** The worker began to stop. */
	onStopping?(reason: WorkerExitReason): void;
}

/** How a worker's run ended. */
export interface WorkerRun {
	readonly exit: WorkerExit;
	/**
	 * Whether the daemon ended the processes descended from the worker as it exits (`worker_exit`): false when it
	 * could not, undefined when it was not asked (no connection) or did not answer.
	 */
	readonly descendantsEnded: boolean | undefined;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * The outcome the failed open of `spec` is reported with, if any: `session_exists` when the store has the id of the
 * conversation it was to create, else the phone-facing one the error carries.
 */
function failureOutcome(error: unknown, spec: WorkerSpawnSpec): WorkerOpenFailureOutcome | undefined {
	if ("create" in spec.session && error instanceof SessionStoreError && error.code === "session_already_exists") {
		return "session_exists";
	}
	const outcome = typeof error === "object" && error !== null ? (error as { outcome?: unknown }).outcome : undefined;
	return isIrohRemoteHostHandshakeFailureOutcome(outcome) ? outcome : undefined;
}

/** Throw unless `cwd` stays inside `root`, both resolved. */
async function assertInsideRoot(root: string, cwd: string): Promise<void> {
	let rootReal: string;
	let cwdReal: string;
	try {
		rootReal = await realpath(root);
		cwdReal = await realpath(cwd);
	} catch {
		throw Object.assign(new Error("session working directory is unavailable"), { outcome: "session_unavailable" });
	}
	if (!isPathInside(rootReal, cwdReal)) {
		throw Object.assign(new Error("stored session working directory is outside the authorized workspace"), {
			outcome: "session_unavailable",
		});
	}
}

/**
 * Open `ref` for writing (in `cwd`, when given, instead of its stored one),
 * retrying while another holder has its lock: a replacement opens once the
 * previous holder exited. Gives up at `retryMs`, or once `signal` aborts,
 * with the lock's error.
 */
async function openRetryingLock(
	ref: SessionReference,
	retryMs: number,
	signal: AbortSignal,
	cwd?: string,
): Promise<SessionManager> {
	const deadline = Date.now() + retryMs;
	let delayMs = LOCK_RETRY_FIRST_DELAY_MS;
	for (;;) {
		try {
			return await SessionManager.open(ref, cwd);
		} catch (error) {
			if (!(error instanceof ConversationLockedError) || signal.aborted || Date.now() + delayMs > deadline) {
				throw error;
			}
		}
		await new Promise<void>((resolve) => {
			const wake = () => {
				clearTimeout(timer);
				signal.removeEventListener("abort", wake);
				resolve();
			};
			const timer = setTimeout(wake, delayMs);
			signal.addEventListener("abort", wake, { once: true });
		});
		delayMs = Math.min(delayMs * 2, LOCK_RETRY_MAX_DELAY_MS);
	}
}

/**
 * The trust prompts of the TUI-opened conversation `sessionId` as it opens:
 * asked of the TUI whose open it is, through the daemon, each closing
 * without an answer once its timeout passes or its signal aborts. Once the
 * daemon cannot ask the TUI (it left), nothing more is asked.
 */
function openerTrustContext(client: WorkerDaemonClient, sessionId: string, cwd: string): ProjectTrustContext {
	let reachable = true;
	return hostRequestTrustContext({
		cwd,
		mode: "rpc",
		hasUI: () => reachable,
		ask: async (request, signal) => {
			if (!reachable || signal?.aborted) return undefined;
			const closed = AbortSignal.any([
				...(signal === undefined ? [] : [signal]),
				...(request.timeoutMs === undefined ? [] : [AbortSignal.timeout(request.timeoutMs)]),
			]);
			const answer = await Promise.race([
				client.hostRequest(sessionId, request),
				new Promise<"closed">((resolve) =>
					closed.addEventListener("abort", () => resolve("closed"), { once: true }),
				),
			]);
			if (answer === "closed") return undefined;
			if (answer === undefined) reachable = false;
			return answer?.response;
		},
		// Nothing shows a notice before the conversation is open, as nothing did at the CLI's interactive startup.
		notify: () => {},
	});
}

/** The options a TUI-opened worker builds its conversations from, its trust prompts asking the opener of `sessionId`. */
function tuiCliOptions(
	spec: Extract<WorkerSpawnSpec, { origin: "tui" }>,
	client: WorkerDaemonClient,
	trustSessions: Map<string, Map<string, boolean>>,
): WorkerCliOptions {
	const session = trustSession(trustSessions, spec.clientKey);
	// What the opener's trust preflight decided counts as decided in one of its conversations.
	if (spec.projectTrust !== undefined) session.set(spec.projectTrust.path, spec.projectTrust.trusted);
	return {
		config: spec.config,
		sessionOptions: spec.sessionOptions,
		...(spec.modelScopePatterns === undefined ? {} : { modelScopePatterns: spec.modelScopePatterns }),
		trust: {
			opener: (cwd) => openerTrustContext(client, spec.session.sessionId, cwd),
			session,
		},
	};
}

/** Decide the project trust a TUI's trust preflight asks for, and the store its conversations are stored in. */
async function preflightTrust(
	spec: WorkerSpawnSpec,
	agentDir: string,
	client: WorkerDaemonClient,
	trustSessions: Map<string, Map<string, boolean>>,
): Promise<TuiSessionStore> {
	if (spec.origin !== "tui" || !("trustPreflight" in spec.session)) throw new Error("Not a trust preflight");
	const cli = tuiCliOptions(spec, client, trustSessions);
	return decideTuiSessionStore({
		agentDir,
		cwd: spec.cwd,
		cli,
		decisions: cliTrustDecisions(agentDir, spec.cwd, cli),
		profile: spec.config.profile,
		sessionDir: undefined,
		// Nothing shows an extension's warning before the conversation is open.
		onExtensionError: () => {},
	});
}

class AdmissionDeclined extends Error {}

type TerminalOpen = Extract<WorkerSpawnSpec, { origin: "tui" }>;

/** A hook can override even an inherited saved decision. Never execute one during placement. */
export function establishedProjectTrust(
	spec: TerminalOpen,
	agentDir: string,
	session: ReadonlyMap<string, boolean> | undefined,
): boolean | undefined {
	const { trustPath } = resolveConversationProject(agentDir, spec.cwd);
	if (!trustPath) return;
	if (spec.config.trust !== undefined) return spec.config.trust;
	if (spec.projectTrust?.path === trustPath) return spec.projectTrust.trusted;
	const previous = session?.get(trustPath);
	if (previous !== undefined) return previous;
	if (spec.config.extensions?.length || extensionPlacement(agentDir) !== "empty") return;
	return new ProjectTrustStore(agentDir).get(trustPath) ?? undefined;
}

/** A replacement process receives the original spec, but none of this process's session-only choices. */
function canReopen(spec: TerminalOpen, agentDir: string, session: ReadonlyMap<string, boolean> | undefined): boolean {
	try {
		const { projectCwd, trustPath } = resolveConversationProject(agentDir, spec.cwd);
		if (!hasTrustRequiringProjectResources(projectCwd)) return true;
		const repeatable = establishedProjectTrust(spec, agentDir, undefined);
		return (
			trustPath !== undefined &&
			repeatable !== undefined &&
			repeatable === establishedProjectTrust(spec, agentDir, session)
		);
	} catch {
		return false;
	}
}

/** What the worker does with the subagents of the conversations it opens. */
interface WorkerSubagents {
	/** Claim and host the conversation of one that starts. */
	readonly register: (
		event: IrohRemoteSubagentRuntimeCreatedEvent,
	) => ReturnType<WorkerConversations["registerChild"]>;
	/** Close those a conversation leaves finished in a worktree. */
	readonly close: NonNullable<SessionWorktreeDaemon["closeSubagents"]>;
}

/**
 * Open a top-level conversation in a host of its own: a stored log, for a TUI's `--no-session` one in memory, or
 * for a TUI's new one a log created once its project trust is decided.
 */
async function openConversation(
	spec: WorkerSpawnSpec,
	agentDir: string,
	client: WorkerDaemonClient,
	lock: { readonly retryMs: number; readonly signal: AbortSignal },
	subagents: WorkerSubagents,
	/** The project trust decided for each TUI's conversations here, by client key, then project. */
	trustSessions: Map<string, Map<string, boolean>>,
): Promise<IrohRemoteAgentRuntime> {
	if (spec.origin === "tui" && spec.terminalEnv && !spec.config.noExtensions) {
		// This is the only retryable point. Nothing has opened a writer, run a factory or prompted.
		try {
			const opener = resolveConversationProject(agentDir, spec.cwd);
			const session = trustSessions.get(spec.clientKey);
			let saved: boolean | undefined;
			for (const cwd of new Set([spec.cwd, spec.projectCwd ?? spec.cwd])) {
				const { projectCwd, trustPath } = cwd === spec.cwd ? opener : resolveConversationProject(agentDir, cwd);
				const matches = trustPath !== undefined && trustPath === opener.trustPath;
				let known = matches ? spec.config.trust : undefined;
				if (known === undefined && hasTrustRequiringProjectResources(projectCwd)) {
					if (!matches) throw new AdmissionDeclined();
					known = establishedProjectTrust(spec, agentDir, session);
					if (known === undefined) throw new AdmissionDeclined();
					saved = known;
				}
				const settingsManager = SettingsManager.create(projectCwd, agentDir, {
					profile: spec.config.profile,
					projectTrusted: known ?? true,
				});
				await new DefaultResourceLoader({
					cwd: projectCwd,
					agentDir,
					settingsManager,
					additionalExtensionPaths: spec.config.extensions,
				}).checkExtensionPlacement();
				const current = resolveConversationProject(agentDir, cwd);
				if (current.trustPath !== trustPath || current.projectCwd !== projectCwd) throw new AdmissionDeclined();
			}
			if (saved !== undefined && opener.trustPath !== undefined) {
				if (establishedProjectTrust(spec, agentDir, session) !== saved) throw new AdmissionDeclined();
				// Carry the decision into normal store selection, scoped to this opener.
				trustSession(trustSessions, spec.clientKey).set(opener.trustPath, saved);
			}
		} catch {
			throw new AdmissionDeclined("Extensions require the original process environment");
		}
	}
	const workspace = { name: spec.workspace.name, path: spec.workspace.path };
	const primary = spec.session;
	if ("trustPreflight" in primary) throw new Error("A trust preflight opens no conversation");
	const target: ResolvedSessionTargetWithManager<SessionManager> | undefined =
		"create" in primary
			? undefined
			: "inMemory" in primary
				? {
						sessionId: primary.sessionId,
						selection: "created",
						workspaceName: workspace.name,
						workspacePath: workspace.path,
						sessionManager: SessionManager.inMemory(spec.cwd, { id: primary.sessionId }),
					}
				: await resolveIrohRemoteSessionTarget({ kind: "session", sessionId: primary.sessionId }, workspace, {
						list: async () => [{ id: primary.sessionId, ref: primary }],
						find: async (sessionId) => (sessionId === primary.sessionId ? primary : undefined),
						// A TUI's stored conversation runs in the directory it opened it in.
						open: (opened) =>
							openRetryingLock(opened, lock.retryMs, lock.signal, spec.origin === "tui" ? spec.cwd : undefined),
						create: () => Promise.reject(new Error("A worker opens a stored conversation")),
					});
	const { runtime } = await createIrohRemoteAgentRuntimeWithSessionSelection({
		agentDir,
		cwd: spec.cwd,
		projectCwd: spec.projectCwd,
		workspaceName: spec.workspace.name,
		...(spec.baseRef === undefined ? {} : { baseRef: spec.baseRef }),
		...(spec.origin === "phone"
			? {
					toolPolicy: spec.toolPolicy,
					projectTrusted: spec.projectTrusted,
					// The tree the conversation works in: a pull request review loads its project from another.
					workRoot: spec.root,
					...(spec.profile === undefined ? {} : { profile: spec.profile }),
				}
			: {
					// A conversation the TUI's own session change led to starts as the in-process host started it.
					...(spec.sessionStart === undefined
						? {}
						: { sessionStartEvent: { type: "session_start" as const, ...spec.sessionStart } }),
					cli: tuiCliOptions(spec, client, trustSessions),
					...(spec.config.profile === undefined ? {} : { profile: spec.config.profile }),
				}),
		...(target !== undefined
			? { resolvedSessionTarget: target }
			: {
					createSession: {
						sessionId: primary.sessionId,
						...("sessionDir" in primary && primary.sessionDir !== undefined
							? { sessionDir: primary.sessionDir }
							: {}),
					},
				}),
		validateCwd: (cwd) => assertInsideRoot(spec.root, cwd),
		onSubagentRuntimeCreated: subagents.register,
		// Managed checkouts are restored by the daemon over the worker's own connection.
		worktreeDaemon: {
			restore: (sessionRef, cwd) => client.restoreWorktree(sessionRef, cwd),
			create: (cwd, options) => client.createWorktree(cwd, options),
			list: (cwd) => client.listWorktrees(cwd),
			remove: (cwd, id) => client.removeWorktree(cwd, id),
			listCreated: (cwd, sessionId) => client.listWorktrees(cwd, { sessionId }),
			removeCreated: (cwd, id, sessionId) => client.removeWorktree(cwd, id, { sessionId }),
			closeSubagents: subagents.close,
		},
	});
	return runtime;
}

/** The log a conversation opened from `spec` created once its project trust was decided, which `worker_ready` reports. */
function createdRef(spec: WorkerSpawnSpec, opened: IrohRemoteAgentRuntime): SessionReference | undefined {
	return "create" in spec.session ? opened.conversation.session.sessionManager.getSessionRef() : undefined;
}

/** The project trust decided for the conversations of the TUI `clientKey` (its session), kept for the worker's lifetime. */
function trustSession(sessions: Map<string, Map<string, boolean>>, clientKey: string): Map<string, boolean> {
	let session = sessions.get(clientKey);
	if (session === undefined) {
		session = new Map();
		sessions.set(clientKey, session);
	}
	return session;
}

/**
 * Run one conversation worker until it stops, holding its share of the
 * daemon's worker gate throughout. Resolves how it ended; never rejects.
 * While it has its daemon, every way it ends asks the daemon to end the
 * processes descended from it first (`worker_exit`).
 */
export async function runWorker(request: WorkerLaunchRequest, options: RunWorkerOptions = {}): Promise<WorkerRun> {
	let gate: ReturnType<typeof holdWorkerGate>;
	try {
		gate = holdWorkerGate(request.agentDir);
	} catch (error) {
		return { exit: { reason: "failed", error: errorMessage(error) }, descendantsEnded: undefined };
	}
	// A daemon holds the gate while it waits for an earlier daemon's workers: this worker's daemon is gone.
	if (!gate) {
		return {
			exit: { reason: "failed", error: "the daemon that spawned this worker is gone" },
			descendantsEnded: undefined,
		};
	}
	try {
		return await serveWorker(request, options);
	} finally {
		gate.close();
	}
}

/**
 * Stop now what runs in `hosted`, conversations that close. Their work closes before their turns abort, all in one
 * tick, so each registry knows that its conversation closes before anything ends: subagents stay open, suspended,
 * and other work ends `interrupted`. Closing a conversation's work aborts its subagents' conversations, so the work
 * of those closes first: they were hosted after it.
 */
async function stopRunning(hosted: readonly WorkerConversation[]): Promise<void> {
	const closing = hosted.toReversed().map(({ conversation }) => conversation.work.cancelAll("closed"));
	const aborting = hosted.map(({ conversation }) => conversation.session.abort());
	await Promise.allSettled([...closing, ...aborting]);
}

/** Whether `promise` settled within `ms`. */
async function settledWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<false>((resolve) => {
		timer = setTimeout(() => resolve(false), ms);
		timer.unref?.();
	});
	const settled = promise.then(
		() => true,
		() => true,
	);
	try {
		return await Promise.race([settled, late]);
	} finally {
		clearTimeout(timer);
	}
}

/** Admit nothing new in `hosted`, let running turns and work finish (at most `capMs` when given, then stop them). */
async function quiesce(hosted: readonly WorkerConversation[], capMs: number | undefined): Promise<void> {
	for (const { conversation } of hosted) {
		try {
			conversation.session.suspendAdmission();
		} catch {
			// A conversation already closing admits nothing.
		}
	}
	if (capMs === undefined) return;
	const idle = Promise.all(hosted.map(({ conversation }) => conversation.waitForIdle()));
	if (!(await settledWithin(idle, capMs))) await stopRunning(hosted);
}

async function serveWorker(request: WorkerLaunchRequest, options: RunWorkerOptions): Promise<WorkerRun> {
	let conversations: WorkerConversations | undefined;
	/**
	 * The top-level conversations being opened, by session: a stop or a close meanwhile waits for them. One that opens
	 * once the stop went on without it closes at once.
	 */
	const opening = new Map<string, Promise<unknown>>();
	/** Aborts the open of a routed conversation (a lock it still retries): a forced close of it cancels it. */
	const openAborts = new Map<string, AbortController>();
	/** The groups being closed, by their top-level conversation. */
	const closingGroups = new Map<string, Promise<void>>();
	let stopping: Promise<WorkerRun> | undefined;
	let shuttingDown = false;
	/** The active conversations last reported; undefined forces the next report. */
	let reportedActive: string | undefined = "";
	let sampler: ReturnType<typeof setInterval> | undefined;
	const exit = Promise.withResolvers<WorkerRun>();
	/** Aborted once the worker stops: an open still retrying a held lock gives up. */
	const halted = new AbortController();
	/** The streams the worker serves, by relay. */
	const served = new Map<string, ProtocolConnection>();
	/** Relays whose client lost its authority, with the fatal code their stream ends with. */
	const losses = new Map<string, AuthorityLoss>();
	const serving = new Set<Promise<void>>();
	const lockRetryMs = options.lockRetryMs ?? WORKER_LOCK_RETRY_MS;
	/** What the worker decided for each TUI's conversations, by client key: never another TUI's. */
	const trustSessions = new Map<string, Map<string, boolean>>();

	const active = (): boolean => conversations?.active() ?? false;

	/** The subagents of the conversations `hosted` opens: none closes while a client the worker serves shows it. */
	const subagentsOf = (hosted: WorkerConversations): WorkerSubagents => ({
		register: (event) => hosted.registerChild(event),
		close: (sessionId, root) =>
			hosted.closeSubagents(sessionId, root, (conversation) =>
				[...served.values()].some((connection) => connection.observes(conversation)),
			),
	});

	/** End the streams serving the conversations of `hosted`. */
	const endStreams = async (hosted: readonly WorkerConversation[], shutdown: boolean): Promise<void> => {
		const members = new Set(hosted.map(({ conversation }) => conversation));
		await Promise.allSettled(
			[...served.values()]
				.filter((connection) => connection.conversation !== undefined && members.has(connection.conversation))
				.map((connection) => (shutdown ? connection.shutdown() : connection.close())),
		);
	};

	/**
	 * End as `exit`: ask the daemon to end the processes descended from this worker (`worker_exit`; not once it
	 * is lost), waiting as long as that can take, then close the connection.
	 */
	const leave = async (exit: WorkerExit): Promise<WorkerRun> => {
		const descendantsEnded =
			exit.reason === "stopped" || exit.reason === "failed"
				? await client.exit(exit.reason, exit.error, TREE_SWEEP_TIMEOUT_MS)
				: undefined;
		await client.close().catch(() => undefined);
		return { exit, descendantsEnded };
	};

	/**
	 * Admit nothing new, let a running turn finish (at most `capMs` when given), end the streams, close every
	 * conversation, and exit. Past the turn cap and margin it exits even if closing its conversations hangs, so a
	 * worker never outlives its daemon for long and a restarted daemon (which waits for it on the worker gate)
	 * starts.
	 */
	const stop = (reason: WorkerExitReason, capMs: number | undefined, shutdown = false): Promise<WorkerRun> => {
		shuttingDown ||= shutdown;
		if (!stopping) options.onStopping?.(reason);
		halted.abort();
		stopping ??= (async (): Promise<WorkerRun> => {
			clearInterval(sampler);
			const closed = (async (): Promise<string | undefined> => {
				const opened = Promise.allSettled([...opening.values()]);
				await (shuttingDown ? settledWithin(opened, SHUTDOWN_OPENING_WAIT_MS) : opened);
				conversations?.beginStopping();
				const hosted = conversations?.list() ?? [];
				await quiesce(hosted, capMs);
				// A daemon shutdown tells its clients so (`ended{shutdown}`, `fatal{host_shutdown}`); other stops end their streams.
				await Promise.allSettled(
					[...served.values()].map((connection) => (shuttingDown ? connection.shutdown() : connection.close())),
				);
				await Promise.allSettled([...serving]);
				try {
					await conversations?.closeAll();
					return undefined;
				} catch (disposeError) {
					return errorMessage(disposeError);
				}
			})();
			let deadline: ReturnType<typeof setTimeout> | undefined;
			const late = new Promise<string>((resolve) => {
				deadline = setTimeout(
					() => resolve("did not finish stopping"),
					WORKER_TURN_CAP_MS + EXIT_DEADLINE_MARGIN_MS,
				);
			});
			const error = await Promise.race([closed, late]);
			clearTimeout(deadline);
			return leave({ reason, ...(error === undefined ? {} : { error }) });
		})();
		void stopping.then(exit.resolve);
		return stopping;
	};

	/**
	 * Close the group of the top-level conversation `top`: it admits nothing
	 * new, a running turn finishes for at most `capMs` (when given), its
	 * clients' streams end, and its conversations close and are released.
	 */
	const closeGroup = (top: string, capMs: number | undefined): Promise<void> => {
		const pending = closingGroups.get(top);
		if (pending) {
			if (capMs === 0) void stopRunning(conversations?.group(top) ?? []);
			return pending;
		}
		const task = (async () => {
			const hosted = conversations?.group(top) ?? [];
			await quiesce(hosted, capMs);
			await endStreams(hosted, false);
			await conversations?.closeGroup(top);
		})();
		closingGroups.set(top, task);
		void task.finally(() => closingGroups.delete(top));
		return task;
	};

	const onStop = (event: WorkerStopEvent): void => {
		// Lost authority stops the turns at once: the clients it served may no longer act here.
		const authority = event.force && event.reason === "authority";
		if (stopping) {
			if (authority) void stopRunning(conversations?.list() ?? []);
			void client.stopResult(event.stopId, "stopped").catch(() => undefined);
			return;
		}
		// Answered once, from the idle check as the stop arrives.
		if (!event.force && active()) {
			reportedActive = undefined;
			void client.stopResult(event.stopId, "refused_active").catch(() => undefined);
			return;
		}
		void client.stopResult(event.stopId, "stopped").catch(() => undefined);
		void stop("stopped", authority ? 0 : event.force ? WORKER_TURN_CAP_MS : undefined, event.reason === "shutdown");
	};

	const onClose = (event: WorkerCloseEvent): void => {
		// Lost authority stops the group's turns at once.
		const authority = event.force && event.reason === "authority";
		void (async () => {
			// A conversation still opening closes once it opened (or failed to); a forced close stops its open.
			if (event.force) openAborts.get(event.sessionId)?.abort();
			await opening.get(event.sessionId)?.catch(() => undefined);
			const hosted = conversations;
			if (stopping || !hosted || hosted.top(event.sessionId) === undefined) {
				// Closed already, or the worker stops: nothing of it serves on. A stop may leave its turns their time.
				if (stopping && authority) void stopRunning(hosted?.group(event.sessionId) ?? []);
				await client.closeResult(event.closeId, "closed").catch(() => undefined);
				return;
			}
			// Answered once, from the group's idle check as the close arrives.
			if (!event.force && hosted.group(event.sessionId).some(({ conversation }) => conversation.isActive())) {
				reportedActive = undefined;
				await client.closeResult(event.closeId, "refused_active").catch(() => undefined);
				return;
			}
			await client.closeResult(event.closeId, "closed").catch(() => undefined);
			await closeGroup(event.sessionId, authority ? 0 : event.force ? WORKER_TURN_CAP_MS : undefined);
		})();
	};

	/** Open a top-level conversation the daemon sent, and report it open or failed. */
	const openTop = (spec: WorkerSpawnSpec): Promise<unknown> => {
		const sessionId = spec.session.sessionId;
		const abort = new AbortController();
		const task = withConversationEnvironment(spec, async () => {
			const hosted = conversations;
			if (stopping || !hosted || !first || opening.has(sessionId) || hosted.get(sessionId) !== undefined) {
				await client.openFailed(sessionId, "The worker cannot open the conversation now").catch(() => undefined);
				return;
			}
			// The daemon routes only compatible opens here: the same workspace and authority, opener, and never
			// an in-memory conversation (its worker is its own).
			if (
				spec.origin !== first.origin ||
				spec.workspace.name !== first.workspace.name ||
				spec.workspace.generation !== first.workspace.generation ||
				"inMemory" in spec.session ||
				"inMemory" in first.session ||
				"trustPreflight" in spec.session
			) {
				await client
					.openFailed(sessionId, "The conversation does not belong in this worker")
					.catch(() => undefined);
				return;
			}
			let opened: IrohRemoteAgentRuntime;
			try {
				opened = await openConversation(
					spec,
					request.agentDir,
					client,
					{ retryMs: lockRetryMs, signal: AbortSignal.any([halted.signal, abort.signal]) },
					subagentsOf(hosted),
					trustSessions,
				);
			} catch (error) {
				if (spec.origin === "tui" && spec.terminalEnv) closeExtensionGroup(spec.terminalEnv);
				if (!stopping) {
					await client
						.openFailed(
							sessionId,
							errorMessage(error),
							failureOutcome(error, spec),
							error instanceof AdmissionDeclined,
						)
						.catch(() => undefined);
				}
				return;
			}
			// A stop that arrived meanwhile closes what opened.
			if (stopping) {
				await opened.host.dispose().catch(() => undefined);
				return;
			}
			hosted.adoptTop(spec, opened);
			await client.ready(sessionId, createdRef(spec, opened)).catch(() => undefined);
		});
		opening.set(sessionId, task);
		openAborts.set(sessionId, abort);
		void task.finally(() => {
			if (opening.get(sessionId) === task) opening.delete(sessionId);
			if (openAborts.get(sessionId) === abort) openAborts.delete(sessionId);
		});
		return task;
	};

	/** Serve a relay the daemon offered for a client of a conversation this worker hosts. */
	const onRelayOffer = (offer: WorkerRelayOffer): void => {
		// An offer the worker does not take expires; the daemon tells the client to retry.
		const target = conversations?.get(offer.sessionId);
		const spec = target === undefined ? undefined : conversations?.specOf(target.conversation);
		if (stopping || !target || !conversations || !spec) return;
		const hosted = conversations;
		const relayId = offer.relayId;
		const conversation = target.conversation;
		const task = withConversationEnvironment(spec, async () => {
			let relay: Awaited<ReturnType<WorkerDaemonClient["openRelay"]>>;
			try {
				relay = await client.openRelay(offer);
			} catch {
				return;
			}
			const finished = () => served.delete(relayId);
			const onConnection = (connection: ProtocolConnection) => {
				served.set(relayId, connection);
				// A loss pushed before the stream was served ends it now.
				const loss = losses.get(relayId);
				if (loss !== undefined) void connection.close({ code: loss });
			};
			// The daemon names the client's kind in its offer and its preamble alike.
			if (relay.preamble.kind !== offer.clientKind) {
				relay.stream.destroy();
				return;
			}
			if (relay.preamble.kind === "local") {
				await serveLocalRelay({
					host: target.host,
					conversation,
					relay: { preamble: relay.preamble, stream: relay.stream, finished },
					// A TUI's structural intents redirect it; an extension's moves open here, and an in-memory
					// conversation's every move does (D15): its targets exist nowhere else.
					redirect: {
						hostTarget: (moved) => hosted.hostMoved(conversation, moved),
						hostsStoredSessions: true,
						hostsClientMoves: spec.origin === "tui" && "inMemory" in spec.session,
						onRedirected: (sessionId, created) => {
							// A conversation the move created carries the source's change association.
							if (created) void client.moved(conversation.id, sessionId).catch(() => undefined);
						},
					},
					admit: (intent) => admitRemoteIntent(intent, { shuttingDown: stopping !== undefined, subagent: false }),
					reviewDiscussions: hosted.reviewDiscussions(conversation),
					withStoredSession: (sessionId, change) => hosted.withStoredSession(conversation, sessionId, change),
					changePullRequest: (sessionId) => client.changePullRequest(sessionId),
					onConnection,
				});
				return;
			}
			const phonePreamble = relay.preamble;
			await servePhoneRelay({
				host: target.host,
				conversation,
				relay: { preamble: relay.preamble, stream: relay.stream, finished },
				agentDir: request.agentDir,
				daemon: {
					forward: (frame) => client.forward(relayId, frame),
					deliverNotification: (notification) =>
						client.deliverNotification(
							{
								sessionId: phonePreamble.resolvedTarget.sessionId,
								clientNodeId: phonePreamble.authorization.clientNodeId,
							},
							notification,
						),
					// The daemon re-reads the relay's authority before each frame acts (D4).
					revalidate: async () => (await client.authority(relayId)) === "current",
					ownsSession: (sessionId) => client.sessionOwned(relayId, sessionId),
					openFindingsChat: (run, replaces) => client.openFindingsChat(relayId, run, replaces),
				},
				// The phone's own structural intents redirect it; an extension's moves open here (D1).
				redirect: {
					hostTarget: (moved) => hosted.hostMoved(conversation, moved),
					hostsStoredSessions: true,
					onRedirected: (sessionId, created) => {
						void client.lastSession(relayId, sessionId).catch(() => undefined);
						// A conversation the move created carries the source's change association; a stored one keeps its own.
						if (created) void client.moved(conversation.id, sessionId).catch(() => undefined);
					},
				},
				admit: (intent, admitted) =>
					admitRemoteIntent(intent, {
						shuttingDown: stopping !== undefined,
						subagent: admitted.subagentContext !== undefined,
					}),
				authority: () => losses.get(relayId),
				reviewDiscussions: hosted.reviewDiscussions(conversation),
				changePullRequest: (sessionId) => client.changePullRequest(sessionId),
				onConnection,
			});
		}).finally(() => losses.delete(relayId));
		serving.add(task);
		void task.finally(() => serving.delete(task));
	};

	const onRelayAuthority = (relayId: string, loss: AuthorityLoss): void => {
		losses.set(relayId, loss);
		void served.get(relayId)?.close({ code: loss });
	};

	const client = new WorkerDaemonClient({
		socketPath: request.socketPath,
		workerId: request.workerId,
		workerToken: request.workerToken,
		onStop,
		onOpen: (spec) => void openTop(spec),
		onClose,
		onRelayOffer,
		onRelayAuthority,
		// The daemon is gone: workers never outlive it.
		onLost: () => void stop("daemon_lost", WORKER_TURN_CAP_MS),
	});

	try {
		await client.connect();
	} catch (error) {
		await client.close().catch(() => undefined);
		return { exit: { reason: "failed", error: errorMessage(error) }, descendantsEnded: undefined };
	}
	// The worker's process was asked to exit: it stops as on a forced stop.
	if (options.signal?.aborted) void stop("stopped", WORKER_TURN_CAP_MS);
	options.signal?.addEventListener("abort", () => void stop("stopped", WORKER_TURN_CAP_MS), { once: true });

	/** The conversation the worker was spawned for, once it arrived: every later one must match its workspace and opener. */
	let first: WorkerSpawnSpec | undefined;
	try {
		first = await client.spawnSpec(SPAWN_SPEC_TIMEOUT_MS);
	} catch (error) {
		if (stopping) return exit.promise;
		return leave({ reason: "failed", error: errorMessage(error) });
	}
	// A trust preflight hosts nothing: the worker reports what it decided, and exits.
	if ("trustPreflight" in first.session) {
		const sessionId = first.session.sessionId;
		try {
			const store = await preflightTrust(first, request.agentDir, client, trustSessions);
			if (!stopping) await client.trustPreflighted(sessionId, store);
		} catch (error) {
			if (stopping) return exit.promise;
			await client.openFailed(sessionId, errorMessage(error), failureOutcome(error, first)).catch(() => undefined);
			const run = await stop("failed", undefined);
			return { ...run, exit: { reason: "failed", error: errorMessage(error) } };
		}
		return stop("stopped", undefined);
	}
	const logger = createDaemonLogger({ logPath: getDaemonPaths(request.agentDir).logPath });
	// Every conversation of the worker is of one workspace (the daemon routes only compatible opens here).
	conversations = new WorkerConversations({
		client,
		workspaceName: first.workspace.name,
		log: logger.child("compaction"),
		createKeepAwake: options.createKeepAwake ?? (() => new KeepAwakeController({ log: logger.child("keep-awake") })),
		// Settings or credentials another process wrote: the clients on that conversation refetch them.
		onCatalogChanged: (conversation, catalog) => {
			for (const connection of served.values()) {
				if (connection.conversation === conversation) connection.changed(catalog);
			}
		},
	});
	// The first conversation's failure ends the worker: the daemon spawned it for that one.
	const hosted = conversations;
	let failure: unknown;
	let sessionRef: SessionReference | undefined;
	const opened = withConversationEnvironment(first, async () => {
		try {
			const result = await openConversation(
				first,
				request.agentDir,
				client,
				{ retryMs: lockRetryMs, signal: halted.signal },
				subagentsOf(hosted),
				trustSessions,
			);
			if (stopping) {
				await result.host.dispose().catch(() => undefined);
				return false;
			}
			hosted.adoptTop(first, result);
			sessionRef = createdRef(first, result);
			return true;
		} catch (error) {
			failure = error;
			return false;
		}
	});
	opening.set(first.session.sessionId, opened);
	// A stop may end the worker without it.
	const ready = await Promise.race([opened, exit.promise.then(() => false)]);
	opening.delete(first.session.sessionId);
	// A stop that arrived while it opened closed it, or left it behind.
	if (stopping) return exit.promise;
	if (!ready) {
		await client
			.openFailed(
				first.session.sessionId,
				errorMessage(failure),
				failureOutcome(failure, first),
				failure instanceof AdmissionDeclined,
			)
			.catch(() => undefined);
		return leave({ reason: "failed", error: errorMessage(failure) });
	}
	try {
		await client.ready(first.session.sessionId, sessionRef);
	} catch (error) {
		const run = await stop("failed", undefined);
		return { ...run, exit: { reason: "failed", error: errorMessage(error) } };
	}

	sampler = setInterval(() => {
		if (stopping) return;
		const now = (conversations?.activeIds() ?? []).sort();
		const pending = hosted
			.list()
			.flatMap(({ conversation, kind }) => {
				if (kind !== "conversation") return [];
				const spec = hosted.specOf(conversation);
				if (spec?.origin !== "tui" || !spec.terminalEnv || !processRequired.has(spec.terminalEnv)) return [];
				// An unattended handoff cannot answer a fresh trust question.
				if (!canReopen(spec, request.agentDir, trustSessions.get(spec.clientKey))) return [];
				return [conversation.id];
			})
			.sort();
		const key = JSON.stringify([now, pending]);
		if (key === reportedActive) return;
		reportedActive = key;
		void client.activity(now, pending).catch(() => undefined);
	}, ACTIVITY_SAMPLE_MS);
	sampler.unref?.();

	return exit.promise;
}
