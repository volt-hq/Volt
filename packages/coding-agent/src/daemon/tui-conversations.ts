/**
 * Conversations a local TUI opens in workers (Phase 7 plan §1, "Open and
 * attach"; D12, D15, D17): `conversation_open`, and the relayed streams
 * that reach the workers hosting them.
 *
 * Only a control connection that said hello as a TUI, with the daemon's
 * control token, opens one: the control server refuses the request on any
 * other connection, and phones never reach the control socket. The open
 * resolves its conversation's workspace from the conversation's working
 * directory: the managed worktree containing it (its parent workspace, the
 * checkout as its root), else the innermost registered workspace containing
 * it, else the directory registered as a workspace of its own (D17, as the
 * TUI registered it before). The conversation resolves read-only: a new one
 * gets its id here (its worker creates its log once it decided the project's
 * trust, in the TUI's `--session-dir`, else in the store the conversation's
 * settings name with that trust, and reports it when it is open, #1127; or a
 * `--no-session` worker keeps it in memory), a stored one is found in its session directory or in
 * the worker hosting it, and a fork's copy is written by the open. One a
 * worker hosts outside its own directory's workspace (the user continued it
 * in another directory, its own being gone) is joined in the workspace it
 * runs in, whatever directory the open names (#1838), as long as a client
 * shows it or work runs in it. An unused one is closed first, as its
 * retention TTL would, and opens where the user continues it (#1849): when
 * the open names another directory than the one it runs in, or when a
 * `/resume` names none and the one it runs in is gone too. The TUI of such a
 * `/resume` is asked whether to continue in its own directory. An open that
 * names none and is no `/resume` (a reconnect, the way back from a move that
 * failed) closes nothing and asks nothing. The registry then attaches the TUI
 * to the live worker hosting it, opens it in a live worker spawned with the
 * same environment and spawn-only options (the same compatibility key) that
 * has room (D11 revised), or spawns one with the TUI's environment and
 * options; an attach to a conversation that
 * was open already applies the open's session-level options once the TUI
 * attached, and names the spawn-only ones its worker does not share.
 *
 * An open the TUI's own session change led to (`/clear`, `/resume`, `/fork`,
 * ...) says so (`cause`): a worker that starts the conversation for it
 * reports that `session_start` reason, naming the conversation the TUI left
 * only when the daemon finds that one stored where the TUI says and running
 * in the same workspace, so a conversation's extensions are never pointed at
 * another workspace's conversation. An open that attaches to a running
 * conversation starts nothing.
 *
 * A TUI decides the project trust of its directory before it looks up a
 * stored conversation there (`project_trust_preflight`): its workspace
 * resolves as an open's does, and a worker spawned for that alone decides
 * the trust as an open's would, asking the TUI, and reports the store it
 * leads to and the decision, which the TUI's opens then carry.
 *
 * While a worker opens a conversation for a TUI's open, it may ask that TUI
 * its project trust prompts (P7-8b): the question goes to the control
 * connection of that open only, as `conversation_host_request`, and only
 * that connection's `conversation_host_response` answers it. A TUI that left,
 * the conversation's end, and the daemon's shutdown leave it unanswered.
 *
 * A daemon that stops waits for no conversation to open (#1814): every open
 * under way ends at once, refused `shutting_down`, and its TUI opens again
 * once the daemon is back.
 *
 * The answer carries a single-use relay id and token for the TUI's end of
 * its stream, valid for 10 s, during which the worker counts as attached.
 * When the TUI dials it, the daemon mints the worker's end: a local relay
 * offer, whose preamble carries the TUI's client key, its model scope, and
 * those session-level options. Local preambles are minted here only, for a
 * TUI's open; a phone's relay never carries one. The TUI's environment
 * reaches the worker's process only: it is never logged, never in a spawn
 * spec or preamble, and never leaves the local socket.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import type { Socket } from "node:net";
import { homedir } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";
import { uuidv7 } from "@hansjm10/volt-agent-core";
import type { HostPromptRequest, HostResponse } from "@hansjm10/volt-protocol";
import type { IrohRemoteAuditEventInput } from "../core/remote/iroh/audit.ts";
import { isIrohRemoteWorkspaceName } from "../core/remote/iroh/handshake.ts";
import type { IrohRemoteWorkspace } from "../core/remote/iroh/state.ts";
import { getIrohRemoteWorkspaceNameAlias } from "../core/remote/iroh/workspace.ts";
import { formatMissingSessionCwdPrompt } from "../core/session-cwd.ts";
import { type SessionLocation, SessionManager, type SessionReference } from "../core/session-manager.ts";
import { extensionPlacement } from "../utils/extension-placement.ts";
import type {
	ControlEvent,
	ControlRequest,
	ControlResponse,
	LocalRelayPreamble,
	SensitiveDirectoryReason,
	WorkerSessionOptions,
	WorkerSpawnOnlyOption,
} from "./control-protocol.ts";
import {
	createDaemonProof,
	encodeControlLine,
	type HelloBinding,
	type HelloProof,
	helloProofMatches,
} from "./control-protocol.ts";
import type { ControlConnection } from "./control-server.ts";
import {
	adaptRelaySocketToIrohStream,
	RELAY_TOKEN_TTL_MS,
	type RelayLifecycleOwner,
	RelayRegistry,
} from "./relay-stream.ts";
import { sensitiveDirectoryReason } from "./sensitive-directory.ts";
import { unavailableWorktreeMessage } from "./session-worktree.ts";
import {
	type LiveWorker,
	WorkerOpenError,
	type WorkerOpenOutcome,
	type WorkerRegistry,
	type WorkerSpawnInput,
} from "./worker-registry.ts";
import {
	checkWorkerSpawnOptions,
	differingSpawnOnlyOptions,
	normalizeWorkerAgentConfig,
	splitWorkerEnvironment,
} from "./worker-spawn-options.ts";
import { findStoredSessionLocation, type SessionPlacement, type WorkspaceSessions } from "./workspace-sessions.ts";
import { tryAcquireWorktreeLock } from "./worktree-lock.ts";
import { isOtherRuntimeWorktree, isPathUnderWorktreesRoot } from "./worktree-path.ts";

type ConversationOpenRequest = Extract<ControlRequest, { type: "conversation_open" }>;
type ProjectTrustPreflightRequest = Extract<ControlRequest, { type: "project_trust_preflight" }>;
type ConversationHostResponse = Extract<ControlRequest, { type: "conversation_host_response" }>;
/** What a TUI's worker is spawned with, and how its directory registers: from an open, or a trust preflight. */
type TuiSpawnRequest = Pick<ConversationOpenRequest, "spawn" | "clientKey" | "workspaceRegistration" | "projectTrust">;

/** A question a worker asks the TUI whose open it opens, or the daemon asks it (`settleDirectory`), until answered. */
interface Question {
	/** The control connection asked: the only one that answers. */
	readonly connectionId: string;
	/** Settles the question: with what the TUI answered, or undefined when it was not. */
	readonly settle: (answer: { readonly response?: HostResponse } | undefined) => void;
}

export interface TuiConversationsOptions {
	readonly agentDir: string;
	readonly workers: WorkerRegistry;
	/** Where the default store is, and where registered directories run: the placement every daemon lookup uses. */
	readonly sessions: WorkspaceSessions;
	/** The registered workspaces now. */
	workspaces(): readonly IrohRemoteWorkspace[];
	/** A workspace's current authority generation; undefined once it is unregistered. */
	currentGeneration(workspaceName: string): number | undefined;
	/**
	 * Register a workspace for a TUI's working directory no workspace contains
	 * (D17), local to this host when `localOnly`, only when no workspace has
	 * the name; resolves whether it did.
	 */
	registerWorkspace(name: string, path: string, localOnly: boolean): Promise<boolean>;
	/** Bind a session created in a managed worktree to it, so it stays there across restarts. */
	bindWorktreeSession(workspaceName: string, worktreeId: string, ref: SessionReference): Promise<void>;
	sendTo(connectionId: string, event: ControlEvent): boolean;
	audit(event: IrohRemoteAuditEventInput): void;
}

/** A sensitive directory no workspace holds: the TUI asks how to register it, and opens again. */
class WorkspaceConfirmationRequired extends Error {
	readonly directory: string;
	readonly reason: SensitiveDirectoryReason;
	constructor(directory: string, reason: SensitiveDirectoryReason) {
		super(`${directory} is not registered as a workspace; registering it needs the user's answer`);
		this.name = "WorkspaceConfirmationRequired";
		this.directory = directory;
		this.reason = reason;
	}
}

/** Names an auto-registration tries before it gives up. */
const MAX_REGISTRATION_ATTEMPTS = 100;

/** An open the daemon refused, with the control error code it answers. */
class TuiOpenError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "TuiOpenError";
		this.code = code;
	}
}

/** Where a conversation runs: its workspace, and the root its working directory stays inside. */
type Placement = SessionPlacement;

/** A TUI's conversation, resolved read-only. */
interface ResolvedOpen {
	readonly placement: Placement;
	readonly sessionId: string;
	readonly selection: "created" | "resumed";
	/** Whether a spawn keeps the conversation in memory (`--no-session`). */
	readonly inMemory: boolean;
	/** Whether its worker creates its log once it decided the project's trust: it is bound to its worktree once open. */
	readonly createdAfterTrust?: boolean;
	prepare(generation: number): Promise<WorkerSpawnInput>;
}

/** The TUI's end of a relay, issued with `conversation_opened` and redeemed once. */
interface Ticket {
	readonly relayId: string;
	/** Single-use; the TUI proves it in its relay hello. */
	readonly token: string;
	readonly worker: LiveWorker;
	readonly workspaceName: string;
	readonly sessionId: string;
	/** The TUI's control connection. */
	readonly connectionId: string;
	readonly preamble: Omit<LocalRelayPreamble, "type" | "relayId">;
	/** Ends the worker's attachment for this stream. */
	readonly release: () => void;
	readonly timer: ReturnType<typeof setTimeout>;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The real path of a directory; refused when it is not one. */
async function realDirectory(path: string): Promise<string> {
	try {
		const real = await realpath(path);
		if ((await stat(real)).isDirectory()) return real;
	} catch {
		// Refused below.
	}
	throw new TuiOpenError("invalid_cwd", "The conversation's working directory is not an accessible directory");
}

async function realPathOrUndefined(path: string): Promise<string | undefined> {
	try {
		return await realpath(path);
	} catch {
		return undefined;
	}
}

/** A session's reference in `directory`, without creating a store there. */
async function findStored(directory: string, sessionId: string): Promise<SessionReference | undefined> {
	return (await findStoredSessionLocation(directory, sessionId))?.ref;
}

export class TuiConversations {
	private readonly options: TuiConversationsOptions;
	/** The TUIs' ends of their relays, by relay id, until redeemed or expired. */
	private readonly tickets = new Map<string, Ticket>();
	/** The workers' ends: offered to a worker once its TUI dialed. */
	private readonly relays = new RelayRegistry();
	private readonly relayWorkers = new Map<RelayLifecycleOwner, string>();
	/** Registrations run one at a time: two opens of a new directory register it once. */
	private registering: Promise<unknown> = Promise.resolve();
	/** The questions workers, or the daemon itself, asked TUIs, by request id, until answered. */
	private readonly questions = new Map<string, Question>();
	/** Aborted once the daemon stops: opens under way end, none begins, and nobody is asked anything more. */
	private readonly stopping = new AbortController();

	constructor(options: TuiConversationsOptions) {
		this.options = options;
	}

	/** Answer a TUI's `conversation_open`. */
	async open(connection: ControlConnection, request: ConversationOpenRequest): Promise<ControlResponse> {
		const refuse = (code: string, message: string): ControlResponse => ({
			type: "error",
			id: request.id,
			code,
			message,
		});
		// The control server admits the request from TUIs only; this holds wherever it is called from.
		if (connection.client !== "tui") return refuse("forbidden", "Only a TUI opens conversations");
		if (this.stopping.signal.aborted) return refuse("shutting_down", "The daemon is shutting down");
		const invalid = checkWorkerSpawnOptions(request.spawn, request.target);
		if (invalid !== undefined) return refuse("invalid_request", invalid);
		let checkoutLock: ReturnType<typeof tryAcquireWorktreeLock>;
		try {
			const resolved = await this.resolve(request, connection.connectionId);
			const { worktree, root } = resolved.placement;
			const workspaceName = resolved.placement.workspace.name;
			if (worktree) {
				// Bridge placement through worker selection and binding, including forks created here.
				checkoutLock = tryAcquireWorktreeLock(this.options.agentDir, worktree.path, true);
				const current = (await this.registeredPlacement(root))?.worktree;
				if (
					!checkoutLock ||
					current?.path !== worktree.path ||
					current.workspaceName !== workspaceName ||
					current.id !== worktree.id ||
					current.checkoutArchive
				) {
					throw new TuiOpenError("session_unavailable", "The selected checkout is no longer available");
				}
			}
			const generation = this.options.currentGeneration(workspaceName);
			if (generation === undefined) throw new TuiOpenError("workspace_unavailable", "The workspace is unregistered");
			const { config, env } = request.spawn;
			// Even an empty object distinguishes an isolated opener with no terminal IDs
			// from a process that may have evaluated arbitrary extensions.
			const isolated =
				!resolved.inMemory &&
				!config.noExtensions &&
				splitWorkerEnvironment(config, env, true).terminal !== undefined &&
				extensionPlacement(this.options.agentDir) !== "process";
			const opened = await this.options.workers.open(
				{ workspaceName, workspaceGeneration: generation, sessionId: resolved.sessionId },
				{
					compatibility: { origin: "tui", config, ...(isolated && { terminalEnv: {} }) },
					signal: this.stopping.signal,
					client: request.clientKey,
					exclusive: resolved.inMemory,
					env: request.spawn.env,
					prepare: async () => this.withSessionStart(await resolved.prepare(generation), request, resolved),
					attach: (worker, outcome) => this.issueTicket(connection, request, resolved, worker, outcome),
					ask: (question, signal) => this.ask(connection.connectionId, resolved.sessionId, question, signal),
				},
			);
			// A session created in a managed worktree stays bound to it across daemon restarts (#83).
			if (worktree !== undefined) {
				const ref = opened.sessionRef;
				// Resume can supply the missing store of an ID-only binding. Do not
				// turn an unbound session (or a cwd override) into a binding.
				const qualify =
					resolved.selection === "resumed" &&
					ref !== undefined &&
					ref.sessionDirectory !== this.options.sessions.sessionDir &&
					worktree.sessionIds.includes(ref.sessionId);
				if ((resolved.createdAfterTrust === true && opened.outcome !== "attached") || qualify) {
					if (!ref) throw new Error("The conversation's log has no reference");
					await this.options.bindWorktreeSession(workspaceName, worktree.id, ref);
				}
			}
			return {
				type: "conversation_opened",
				id: request.id,
				relayId: opened.ticket.relayId,
				relayToken: opened.ticket.token,
				sessionId: resolved.sessionId,
				selection: resolved.selection,
				workspaceName,
				// The TUI tells its user when a workspace it asked to share or keep local already had its own visibility.
				...(resolved.placement.workspace.localOnly === true ? { localOnly: true as const } : {}),
				spawned: opened.spawned,
				ignoredOptions: opened.ignoredOptions,
				...(opened.sessionRef === undefined ? {} : { sessionDir: opened.sessionRef.sessionDirectory }),
			};
		} catch (error) {
			// Whatever it failed with, the daemon stops: the TUI opens again once it is back.
			if (this.stopping.signal.aborted) return refuse("shutting_down", "The daemon is shutting down");
			if (error instanceof WorkspaceConfirmationRequired) {
				return {
					type: "workspace_confirmation_required",
					id: request.id,
					directory: error.directory,
					reason: error.reason,
				};
			}
			if (error instanceof TuiOpenError) return refuse(error.code, error.message);
			if (error instanceof WorkerOpenError) return refuse(error.outcome ?? "open_failed", error.message);
			return refuse("open_failed", errorMessage(error));
		} finally {
			checkoutLock?.close();
		}
	}

	/**
	 * Answer a TUI's `project_trust_preflight`: a worker spawned for it alone
	 * decides the project trust of a conversation in its directory, asking it.
	 */
	async preflight(connection: ControlConnection, request: ProjectTrustPreflightRequest): Promise<ControlResponse> {
		const refuse = (code: string, message: string): ControlResponse => ({
			type: "error",
			id: request.id,
			code,
			message,
		});
		if (connection.client !== "tui") return refuse("forbidden", "Only a TUI decides a conversation's project trust");
		if (this.stopping.signal.aborted) return refuse("shutting_down", "The daemon is shutting down");
		if (!request.spawn.persist)
			return refuse("invalid_request", "A conversation without a session file is in no store");
		const invalid = checkWorkerSpawnOptions(request.spawn, { kind: "new" });
		if (invalid !== undefined) return refuse("invalid_request", invalid);
		try {
			const cwd = await realDirectory(request.spawn.cwd);
			const placement = await this.placement(cwd, request);
			const workspaceName = placement.workspace.name;
			const generation = this.options.currentGeneration(workspaceName);
			if (generation === undefined) throw new TuiOpenError("workspace_unavailable", "The workspace is unregistered");
			const sessionId = uuidv7();
			const decided = await this.options.workers.preflight(
				{ workspaceName, workspaceGeneration: generation },
				{
					compatibility: { origin: "tui", config: request.spawn.config },
					env: request.spawn.env,
					input: this.spec(placement, generation, { sessionId, trustPreflight: true }, cwd, request),
					ask: (question, signal) => this.ask(connection.connectionId, sessionId, question, signal),
				},
			);
			return {
				type: "project_trust_preflighted",
				id: request.id,
				sessionDir: decided.sessionDir,
				...(decided.projectTrust === undefined ? {} : { projectTrust: decided.projectTrust }),
			};
		} catch (error) {
			if (error instanceof WorkspaceConfirmationRequired) {
				return {
					type: "workspace_confirmation_required",
					id: request.id,
					directory: error.directory,
					reason: error.reason,
				};
			}
			if (error instanceof TuiOpenError) return refuse(error.code, error.message);
			if (error instanceof WorkerOpenError) return refuse(error.outcome ?? "open_failed", error.message);
			return refuse("open_failed", errorMessage(error));
		}
	}

	/**
	 * Ask the TUI on `connectionId` what a worker opening its conversation
	 * `sessionId` asks, or the daemon before it opens one (`settleDirectory`),
	 * until it answers, it left, `signal` aborts, or the daemon stops: what it
	 * answered, or undefined when it was not asked or gave no answer before.
	 */
	private ask(
		connectionId: string,
		sessionId: string,
		request: HostPromptRequest,
		signal: AbortSignal,
	): Promise<{ readonly response?: HostResponse } | undefined> {
		if (this.stopping.signal.aborted || signal.aborted) return Promise.resolve(undefined);
		const requestId = `hq-${randomUUID()}`;
		const asked = Promise.withResolvers<{ readonly response?: HostResponse } | undefined>();
		const onAbort = () => settle(undefined);
		const settle = (answer: { readonly response?: HostResponse } | undefined): void => {
			if (this.questions.get(requestId)?.settle !== settle) return;
			this.questions.delete(requestId);
			signal.removeEventListener("abort", onAbort);
			asked.resolve(answer);
		};
		this.questions.set(requestId, { connectionId, settle });
		signal.addEventListener("abort", onAbort, { once: true });
		if (!this.options.sendTo(connectionId, { type: "conversation_host_request", requestId, sessionId, request })) {
			settle(undefined);
		}
		return asked.promise;
	}

	/** A TUI's `conversation_host_response`: it answers only a question its own connection was asked. */
	answer(connection: ControlConnection, request: ConversationHostResponse): ControlResponse {
		const question = this.questions.get(request.requestId);
		if (connection.client !== "tui" || question === undefined || question.connectionId !== connection.connectionId) {
			return { type: "error", id: request.id, code: "not_found", message: "No such question" };
		}
		question.settle(request.response === undefined ? {} : { response: request.response });
		return { type: "ok", id: request.id };
	}

	/** A control connection closed: the questions it was asked are left unanswered. */
	connectionClosed(connectionId: string): void {
		for (const question of [...this.questions.values()]) {
			if (question.connectionId === connectionId) question.settle(undefined);
		}
	}

	/** The daemon stops: the opens under way end, every question is left unanswered, and nobody is asked again. */
	beginStopping(): void {
		this.stopping.abort();
		for (const question of [...this.questions.values()]) question.settle(undefined);
	}

	/**
	 * Count the TUI's stream as attached to `worker`, in the turn the registry
	 * looked it up in, and issue its end of the relay. A conversation this
	 * open opened (in a worker it spawned, or one it was routed into) was
	 * built with the open's options; one it found open keeps its own. The
	 * worker of a `--no-session` TUI has that TUI's own options: only the
	 * `--approve`/`--no-approve` left out for another project can differ,
	 * which ignores nothing.
	 */
	private issueTicket(
		connection: ControlConnection,
		request: ConversationOpenRequest,
		resolved: ResolvedOpen,
		worker: LiveWorker,
		outcome: WorkerOpenOutcome,
	): {
		ticket: Ticket;
		outcome: WorkerOpenOutcome;
		spawned: boolean;
		ignoredOptions: WorkerSpawnOnlyOption[];
		sessionRef: SessionReference | undefined;
	} {
		if (this.stopping.signal.aborted) throw new TuiOpenError("shutting_down", "The daemon is shutting down");
		const session = request.spawn.session;
		const attached = outcome === "attached";
		const apply: WorkerSessionOptions | undefined =
			!attached || Object.keys(session).length === 0 ? undefined : session;
		const release = worker.attach("local");
		const relayId = `rl-${uuidv7()}`;
		const ticket: Ticket = {
			relayId,
			token: randomBytes(32).toString("base64url"),
			worker,
			workspaceName: worker.workspaceName,
			sessionId: resolved.sessionId,
			connectionId: connection.connectionId,
			preamble: {
				kind: "local",
				sessionId: resolved.sessionId,
				clientKey: request.clientKey,
				...(request.spawn.modelScopePatterns === undefined
					? {}
					: { modelScopePatterns: [...request.spawn.modelScopePatterns] }),
				...(apply === undefined ? {} : { apply }),
			},
			release,
			timer: setTimeout(() => {
				if (this.tickets.get(relayId) !== ticket) return;
				this.tickets.delete(relayId);
				release();
			}, RELAY_TOKEN_TTL_MS),
		};
		ticket.timer.unref?.();
		this.tickets.set(relayId, ticket);
		return {
			ticket,
			outcome,
			spawned: outcome === "spawned",
			ignoredOptions:
				attached && !("inMemory" in worker.spec.session)
					? differingSpawnOnlyOptions(request.spawn.config, worker.spec)
					: [],
			sessionRef: worker.sessionRef,
		};
	}

	/**
	 * A relay hello: the TUI's end of a ticket (its stream is offered to the
	 * worker), or the worker redeeming that offer. False when it is neither.
	 */
	admitRelay(
		relayId: string,
		proof: HelloProof | undefined,
		binding: HelloBinding,
		socket: Socket,
		bufferedRemainder: Buffer,
	): boolean {
		const ticket = this.tickets.get(relayId);
		if (!ticket) return proof !== undefined && this.relays.admit(relayId, proof, binding, socket, bufferedRemainder);
		// The TUI proves the ticket's token on this connection, without sending it; the daemon proves it back.
		if (proof === undefined || !helloProofMatches("relay", ticket.token, binding, proof)) return false;
		this.tickets.delete(relayId);
		clearTimeout(ticket.timer);
		if (this.stopping.signal.aborted) {
			ticket.release();
			return false;
		}
		socket.write(
			encodeControlLine({
				type: "hello_ack",
				ok: true,
				daemonProof: createDaemonProof("relay", ticket.token, binding, proof),
			}),
		);
		if (bufferedRemainder.length > 0) socket.unshift(bufferedRemainder);
		const stream = adaptRelaySocketToIrohStream(socket);
		const { worker } = ticket;
		let owner: RelayLifecycleOwner;
		try {
			owner = this.relays.mint({
				workspaceName: ticket.workspaceName,
				sessionId: ticket.sessionId,
				clientNodeId: "tui",
				connectionId: ticket.connectionId,
				streamId: relayId,
				stream,
				preamble: ticket.preamble,
				// The TUI sees its stream end, and opens again.
				rejectPending: () => stream.close(),
				onSettled: (outcome) => {
					ticket.release();
					this.relayWorkers.delete(owner);
					this.options.sendTo(worker.connectionId, {
						type: "relay_closed",
						relayId: owner.relayId,
						reason: outcome.reason,
					});
					this.options.audit({
						type: "relay_closed",
						workspace: ticket.workspaceName,
						success: outcome.error === undefined,
						...(outcome.error === undefined ? {} : { error: outcome.error }),
						details: {
							relayId: owner.relayId,
							client: "tui",
							workerId: worker.workerId,
							reason: outcome.reason,
							bytesUp: outcome.bytesUp,
							bytesDown: outcome.bytesDown,
							durationMs: outcome.durationMs,
						},
					});
				},
			});
		} catch (error) {
			ticket.release();
			stream.close();
			this.options.audit({
				type: "relay_opened",
				workspace: ticket.workspaceName,
				success: false,
				error: errorMessage(error),
				details: { client: "tui", workerId: worker.workerId, sessionId: ticket.sessionId },
			});
			return true;
		}
		this.relayWorkers.set(owner, worker.workerId);
		const delivered = this.options.sendTo(worker.connectionId, {
			type: "relay_offer",
			clientKind: "local",
			relayId: owner.relayId,
			relayToken: owner.relayToken,
			workspaceName: ticket.workspaceName,
			sessionId: ticket.sessionId,
		});
		// The worker's connection closed meanwhile: the offer closes as an expired one does.
		if (!delivered) void owner.close("error");
		this.options.audit({
			type: "relay_opened",
			workspace: ticket.workspaceName,
			success: true,
			details: {
				relayId: owner.relayId,
				client: "tui",
				workerId: worker.workerId,
				sessionId: ticket.sessionId,
				connectionId: ticket.connectionId,
			},
		});
		return true;
	}

	/** A worker exited: its TUIs' streams close after what it wrote (D19), and their unredeemed ends expire now. */
	workerExited(workerId: string): void {
		for (const [relayId, ticket] of this.tickets) {
			if (ticket.worker.workerId !== workerId) continue;
			this.tickets.delete(relayId);
			clearTimeout(ticket.timer);
			ticket.release();
		}
		for (const [owner, owningWorker] of this.relayWorkers) {
			if (owningWorker === workerId) void owner.workerExited();
		}
	}

	/** The daemon stopped its workers: nothing more opens, and the streams left close. */
	close(): void {
		this.beginStopping();
		for (const [relayId, ticket] of this.tickets) {
			this.tickets.delete(relayId);
			clearTimeout(ticket.timer);
			ticket.release();
		}
		for (const owner of this.relayWorkers.keys()) void owner.close("host_shutdown");
	}

	// ==========================================================================
	// Resolution
	// ==========================================================================

	/** The conversation `request`, of the TUI on `connectionId`, names: read-only, but for `settleDirectory`. */
	private async resolve(request: ConversationOpenRequest, connectionId: string): Promise<ResolvedOpen> {
		const { target, spawn } = request;
		const defaultDirectory = this.options.sessions.sessionDir;
		if (target.kind === "session") {
			const directory = target.sessionDir ?? defaultDirectory;
			const stored = await findStoredSessionLocation(directory, target.sessionId);
			if (stored && isPathUnderWorktreesRoot(this.options.agentDir, stored.cwdKey)) {
				return this.resolveStored(stored, target.cwdOverride, request);
			}
			const cwdOverride =
				stored === undefined
					? target.cwdOverride
					: await this.settleDirectory(stored, target.cwdOverride, request, connectionId);
			const hostingWorkspace = this.options.workers.workspaceHosting(target.sessionId);
			const workspace = this.options.workspaces().find((candidate) => candidate.name === hostingWorkspace);
			if (stored !== undefined && (workspace === undefined || (await this.belongsTo(workspace, stored.cwd)))) {
				return this.resolveStored(stored, cwdOverride, request);
			}
			if (workspace === undefined) throw new TuiOpenError("session_not_found", "No such conversation");
			// A conversation a worker hosts, joined where it runs: one not stored there (a `--no-session` one, or one a
			// move led to), or one that runs in another workspace than its own directory's.
			return {
				placement: { workspace, root: workspace.path },
				sessionId: target.sessionId,
				selection: "resumed",
				inMemory: false,
				// Its worker exited meanwhile: a stored one opens again, in the directory the open names.
				prepare: async (generation) => {
					if (stored === undefined) {
						throw new TuiOpenError("session_not_found", "The conversation is not stored");
					}
					const reopened = await this.resolveStored(stored, cwdOverride, request);
					return reopened.prepare(generation);
				},
			};
		}
		const sessionDir = target.sessionDir ?? defaultDirectory;
		if (target.kind === "new" && target.sessionId !== undefined && spawn.persist && target.sessionDir !== undefined) {
			// Only an explicit store is known before the worker decides project trust and settings.
			const existing = await findStoredSessionLocation(sessionDir, target.sessionId);
			if (existing && isPathUnderWorktreesRoot(this.options.agentDir, existing.cwdKey)) {
				return this.resolveStored(existing, spawn.cwd, request);
			}
			if (existing) {
				if (existing.cwdKey !== (await realPathOrUndefined(spawn.cwd))) {
					throw new TuiOpenError("session_exists", "A conversation with that id is stored for another directory");
				}
				return this.resolveStored(existing, undefined, request);
			}
		}
		const cwd = await realDirectory(spawn.cwd);
		const placement = await this.placement(cwd, request);
		if (target.kind === "new") {
			if (!spawn.persist) {
				if (target.sessionId !== undefined) {
					throw new TuiOpenError("invalid_request", "A conversation without a session file gets its id here");
				}
				const sessionId = uuidv7();
				return {
					placement,
					sessionId,
					selection: "created",
					inMemory: true,
					prepare: async (generation) =>
						this.spec(placement, generation, { sessionId, inMemory: true }, cwd, request),
				};
			}
			// An id the TUI's `--session-dir` has for this directory, or a worker has, resumes that conversation, as
			// `--session-id` does; one it has for another directory names that conversation, which never moves here.
			// Without one, the store is the worker's to choose once it decided the project's trust: the TUI looked
			// the id up there already.
			if (target.sessionId !== undefined && this.options.workers.workspaceHosting(target.sessionId) !== undefined) {
				return this.resolve(
					{ ...request, target: { kind: "session", sessionId: target.sessionId, sessionDir } },
					connectionId,
				);
			}
			const sessionId = target.sessionId ?? uuidv7();
			return {
				placement,
				sessionId,
				selection: "created",
				inMemory: false,
				createdAfterTrust: true,
				prepare: async (generation) =>
					this.spec(
						placement,
						generation,
						{
							sessionId,
							create: true,
							...(target.sessionDir === undefined ? {} : { sessionDir: target.sessionDir }),
						},
						cwd,
						request,
					),
			};
		}
		const source = await findStored(target.source.sessionDir ?? defaultDirectory, target.source.sessionId);
		if (source === undefined) throw new TuiOpenError("session_not_found", "No such conversation to fork");
		if (target.sessionId !== undefined && (await findStored(sessionDir, target.sessionId)) !== undefined) {
			throw new TuiOpenError("session_exists", "A conversation with that id exists");
		}
		const sessionId = target.sessionId ?? uuidv7();
		return {
			placement,
			sessionId,
			selection: "created",
			inMemory: false,
			prepare: (generation) =>
				this.created(placement, generation, cwd, request, sessionId, () =>
					SessionManager.forkFrom(source, cwd, sessionDir, { id: sessionId }),
				),
		};
	}

	/**
	 * The directory a stored conversation whose own is gone opens in: the one the user confirmed before the open
	 * (`named`), or for a `/resume` without one, the TUI's once the user confirms it now. An unused conversation that
	 * runs elsewhere is closed for it first. One that stays open is joined where it runs, whatever this resolves.
	 * Without anything to settle, it resolves `named`.
	 */
	private async settleDirectory(
		stored: SessionLocation,
		named: string | undefined,
		request: ConversationOpenRequest,
		connectionId: string,
	): Promise<string | undefined> {
		const { ref, cwd: storedCwd } = stored;
		if (named === undefined && request.cause?.reason !== "resume") return named;
		if (storedCwd === "" || isPathUnderWorktreesRoot(this.options.agentDir, storedCwd)) return named;
		if ((await realPathOrUndefined(storedCwd)) !== undefined) return named;
		// Where the user continues; a TUI whose own directory is gone has nowhere to.
		const here = await realPathOrUndefined(named ?? request.spawn.cwd);
		if (here === undefined) return named;
		const running = this.options.workers.workingDirectoryOf(ref.sessionId);
		const runsIn = running === undefined ? undefined : await realPathOrUndefined(running);
		if (runsIn !== undefined && (named === undefined || runsIn === here)) return named;
		const closed = await this.options.workers.closeUnused(ref.sessionId, this.stopping.signal);
		if (!closed || named !== undefined) return named;
		const { cwd } = request.spawn;
		const question: HostPromptRequest = {
			kind: "confirm",
			title: "Session cwd not found",
			message: formatMissingSessionCwdPrompt({ sessionRef: ref, sessionCwd: storedCwd, fallbackCwd: cwd }),
		};
		const answer = (await this.ask(connectionId, ref.sessionId, question, this.stopping.signal))?.response;
		if (answer === undefined || !("confirmed" in answer) || !answer.confirmed) {
			throw new TuiOpenError("invalid_cwd", `The conversation's working directory does not exist: ${storedCwd}`);
		}
		// Another TUI may have opened it meanwhile.
		return this.settleDirectory(stored, cwd, request, connectionId);
	}

	/**
	 * Whether a conversation stored for the directory `cwd` runs in `workspace` when it runs in its own directory:
	 * not when that is gone, or in another workspace or none. One of a managed worktree never runs elsewhere.
	 */
	private async belongsTo(workspace: IrohRemoteWorkspace, cwd: string): Promise<boolean> {
		if (isPathUnderWorktreesRoot(this.options.agentDir, cwd)) return true;
		const directory = await realPathOrUndefined(cwd);
		return directory !== undefined && (await this.registeredPlacement(directory))?.workspace.name === workspace.name;
	}

	/** A stored conversation, run in (the real path of) its own working directory or `cwdOverride`. */
	private async resolveStored(
		stored: SessionLocation,
		cwdOverride: string | undefined,
		request: ConversationOpenRequest,
	): Promise<ResolvedOpen> {
		const { ref, cwd: storedCwd, cwdKey } = stored;
		// A managed home is never redirected or auto-registered, even on a reconnect or a same-id retry.
		const managed =
			isPathUnderWorktreesRoot(this.options.agentDir, cwdKey) ||
			isPathUnderWorktreesRoot(this.options.agentDir, storedCwd);
		let cwd: string;
		let placement: Placement;
		if (managed) {
			const owned = (await this.options.sessions.placements()).placeSession(stored);
			const directory = await realDirectory(storedCwd).catch(() => undefined);
			if (
				!owned?.worktree ||
				owned.worktree.checkoutArchive ||
				directory !== cwdKey ||
				(cwdOverride !== undefined && (await realPathOrUndefined(cwdOverride)) !== directory)
			) {
				throw new TuiOpenError("session_unavailable", await unavailableWorktreeMessage(ref));
			}
			cwd = directory;
			placement = owned;
		} else {
			cwd = await realDirectory(cwdOverride ?? storedCwd);
			placement = await this.placement(cwd, request);
		}
		return {
			placement,
			sessionId: ref.sessionId,
			selection: "resumed",
			inMemory: false,
			prepare: async (generation) => this.spec(placement, generation, ref, cwd, request),
		};
	}

	/** Create the conversation's log with `create`, bind it to its worktree, and build its spawn. */
	private async created(
		placement: Placement,
		generation: number,
		cwd: string,
		request: ConversationOpenRequest,
		sessionId: string,
		create: () => Promise<SessionManager>,
	): Promise<WorkerSpawnInput> {
		const manager = await create();
		let ref: SessionReference | undefined;
		try {
			ref = manager.getSessionRef();
		} finally {
			await manager.closePersistence();
		}
		if (ref === undefined || ref.sessionId !== sessionId) throw new Error("The conversation's log has no reference");
		// A session created in a managed worktree stays bound to it across daemon restarts (#83).
		if (placement.worktree !== undefined) {
			await this.options.bindWorktreeSession(placement.workspace.name, placement.worktree.id, ref);
		}
		return this.spec(placement, generation, ref, cwd, request);
	}

	/** What a worker opens a TUI's conversation in `cwd` from (or decides its trust from), with the TUI's options. */
	private spec(
		placement: Placement,
		generation: number,
		session: Extract<WorkerSpawnInput, { origin: "tui" }>["session"],
		cwd: string,
		request: TuiSpawnRequest,
	): WorkerSpawnInput {
		const { spawn } = request;
		return {
			origin: "tui",
			workspace: { name: placement.workspace.name, path: placement.workspace.path, generation },
			session,
			...(request.projectTrust === undefined ? {} : { projectTrust: request.projectTrust }),
			cwd,
			root: placement.root,
			projectCwd: placement.root,
			...(placement.worktree?.baseRef === undefined ? {} : { baseRef: placement.worktree.baseRef }),
			config: normalizeWorkerAgentConfig(spawn.config),
			sessionOptions: spawn.session,
			...(spawn.modelScopePatterns === undefined ? {} : { modelScopePatterns: [...spawn.modelScopePatterns] }),
			clientKey: request.clientKey,
		};
	}

	/**
	 * The spawn of a conversation the TUI's own session change led it to:
	 * its `session_start` has the change's reason, and names the conversation
	 * the TUI left when that one runs in the same workspace.
	 */
	private async withSessionStart(
		input: WorkerSpawnInput,
		request: ConversationOpenRequest,
		resolved: ResolvedOpen,
	): Promise<WorkerSpawnInput> {
		const cause = request.cause;
		if (cause === undefined || input.origin !== "tui") return input;
		const previous = cause.previous === undefined ? undefined : await this.previousSession(cause.previous, resolved);
		return {
			...input,
			sessionStart: { reason: cause.reason, ...(previous === undefined ? {} : { previousSessionRef: previous }) },
		};
	}

	/**
	 * The stored conversation a TUI says it left: found in the session
	 * directory it names (else the default store, where a new conversation
	 * of its was created or a stored one found), and only when its working
	 * directory is in the workspace `resolved` runs in. Anything else is
	 * dropped, so the open tells the TUI nothing about it.
	 */
	private async previousSession(
		previous: { readonly sessionId: string; readonly sessionDir?: string },
		resolved: ResolvedOpen,
	): Promise<SessionReference | undefined> {
		if (previous.sessionId === resolved.sessionId) return undefined;
		if (previous.sessionDir !== undefined && !isAbsolute(previous.sessionDir)) return undefined;
		try {
			// Read from an existing store only: none is created where the TUI points.
			const info = await findStoredSessionLocation(
				previous.sessionDir ?? this.options.sessions.sessionDir,
				previous.sessionId,
			);
			if (info === undefined) return undefined;
			const placement = (await this.options.sessions.placements()).placeSession(info);
			return placement?.workspace.name === resolved.placement.workspace.name ? info.ref : undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * Where a conversation in the real directory `cwd` runs: the managed
	 * worktree containing it, else the innermost registered workspace
	 * containing it, else a workspace registered for it (D17).
	 */
	private async placement(cwd: string, request: TuiSpawnRequest): Promise<Placement> {
		// Even an ephemeral session must not auto-register a checkout this daemon cannot protect.
		if (isOtherRuntimeWorktree(this.options.agentDir, cwd)) {
			throw new TuiOpenError("session_unavailable", "This checkout is managed by the other Volt runtime.");
		}
		const placement = await this.registeredPlacement(cwd);
		// A stored conversation under the managed root can only reopen in a recorded checkout.
		if (request.spawn.persist && !placement?.worktree && isPathUnderWorktreesRoot(this.options.agentDir, cwd)) {
			throw new TuiOpenError("session_unavailable", "The directory is not in a registered worktree checkout");
		}
		return placement ?? this.register(cwd, request);
	}

	/** Where the real directory `cwd` runs among what is registered: `placement` without registering anything. */
	private async registeredPlacement(cwd: string): Promise<Placement | undefined> {
		return (await this.options.sessions.placements()).place(cwd);
	}

	/** The real paths a directory's sensitivity is decided by: the user's home directories, and the agent directory. */
	private async sensitivityContext(
		env: Readonly<Record<string, string>>,
	): Promise<{ readonly homes: readonly string[]; readonly agentDirs: readonly string[] }> {
		const real = async (paths: readonly (string | undefined)[]): Promise<string[]> => {
			const resolved: string[] = [];
			for (const path of paths) {
				if (path === undefined || path.length === 0 || !isAbsolute(path)) continue;
				resolved.push(resolve(path));
				const realPath = await realPathOrUndefined(path);
				if (realPath !== undefined) resolved.push(realPath);
			}
			return resolved;
		};
		return {
			homes: await real([homedir(), process.env.HOME, env.HOME, env.USERPROFILE]),
			agentDirs: await real([this.options.agentDir]),
		};
	}

	/**
	 * Register `cwd` as a workspace named after it, unless one now contains it:
	 * as the open asks (`workspaceRegistration`), else shared, except that a
	 * sensitive directory is never registered without being asked how (D17).
	 */
	private register(cwd: string, request: TuiSpawnRequest): Promise<Placement> {
		const registration = this.registering.then(async (): Promise<Placement> => {
			const containing = (await this.options.sessions.placements()).workspaceContaining(cwd);
			if (containing !== undefined) return containing;
			const workspaces = this.options.workspaces();
			const reason = sensitiveDirectoryReason(cwd, await this.sensitivityContext(request.spawn.env));
			if (reason !== undefined && request.workspaceRegistration === undefined) {
				throw new WorkspaceConfirmationRequired(cwd, reason);
			}
			const visibility = request.workspaceRegistration ?? "shared";
			const taken = new Set(workspaces.map((workspace) => getIrohRemoteWorkspaceNameAlias(workspace.name)));
			const directoryName = basename(cwd);
			const base =
				isIrohRemoteWorkspaceName(directoryName) && directoryName.length <= 200 ? directoryName : "workspace";
			// Insert-only: a name another client registered meanwhile is never replaced, so no authority needs fencing.
			for (let suffix = 1; suffix <= MAX_REGISTRATION_ATTEMPTS; suffix++) {
				const name = suffix === 1 ? base : `${base}-${suffix}`;
				if (taken.has(getIrohRemoteWorkspaceNameAlias(name))) continue;
				if (!(await this.options.registerWorkspace(name, cwd, visibility === "local"))) continue;
				const workspace = this.options.workspaces().find((candidate) => candidate.name === name);
				if (workspace === undefined) break;
				return { workspace, root: cwd };
			}
			throw new TuiOpenError("workspace_unavailable", "The working directory's workspace was not registered");
		});
		this.registering = registration.catch(() => undefined);
		return registration;
	}
}
