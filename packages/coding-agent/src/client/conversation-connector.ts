/**
 * How a client reaches the conversations of its host (architecture rewrite
 * §10; daemon-hosted conversations §6.3): a connector opens a conversation
 * for the client and hands back the transport to connect on. The TUI is built
 * from one. `InProcessConnector` serves the conversations of a host in the
 * client's own process.
 *
 * A connector's host follows the client's moves by redirect: a structural
 * intent answers `accepted{conversation}`, ends the client's subscription
 * `moved`, and ends its connection; the client opens the target through the
 * connector and connects again, subscribing to it from a snapshot
 * (`connectThrough`). The connector hears why it opens the target (the
 * session change's `session_start` reason, and the conversation left), for a
 * host that starts the target only then. The intents and queries the client
 * sent around the move go out again on the new connection; the host knows
 * the client across its connections (its client key) and answers a retried
 * intent as it answered it. The answer to an intent whose run moved its
 * client before it ended (an extension command's `ctx.newSession()`) is
 * never written on the connection the move ended: the command may wait for
 * the client on the target (its `withSession`), so the move cannot wait for
 * the answer; the intent goes out again on the new connection, and the host
 * answers it from that window.
 *
 * A connector whose host runs elsewhere (`reconnects`, the daemon's workers)
 * resumes its client after a connection that ended unannounced: a worker
 * that exited, a daemon that restarted. The client keeps its transcript and
 * holds what the user sends; `connectThrough` opens the conversation again
 * with backoff, and the client resumes after its position, sending again
 * what was not answered.
 *
 * A move whose target cannot be opened leads the client back to the
 * conversation it left, which is not open either when the host stopped
 * meanwhile (#1814). A connector that reconnects tries the way back again as
 * it does after a lost connection, until the client is there or the host says
 * that the conversation cannot be opened; it does not try the target again.
 *
 * An open can take long: a conversation another process has open is waited
 * for. Until the target of a move is open, the client can give the move up
 * (`onMoving`), which leads it back the same way (#1850). The connector may
 * go on with that open: what it still opens is closed, and nothing it says or
 * asks reaches the client.
 */

import type { BuiltinIntentName, HostPromptRequest, HostResponse } from "@hansjm10/volt-protocol";
import type { RpcTransport } from "../core/protocol/transport/transport.ts";
import type { SettingsManager } from "../core/settings-manager.ts";
import type { WorkspaceRegistration } from "../daemon/control-protocol.ts";
import type { DaemonProbeResult, EnsureDaemonResult, WaitForDaemonExitOptions } from "../daemon/spawn.ts";
import { ProtocolClient, type ProtocolClientDisconnected, type ProtocolClientOptions } from "./protocol-client.ts";

/**
 * A session change of the client's own: the `session_start` reason of the
 * conversation it leads to, and the conversation it left.
 */
export interface SessionChangeCause {
	readonly reason: "new" | "resume" | "fork";
	readonly previousSessionId: string;
}

/** What a connector opens for its client. */
export type ConnectorTarget =
	/** The conversation the connector serves first. */
	| { readonly kind: "startup" }
	/**
	 * A conversation by id, such as the one a move led the client to (with
	 * `cause` when a session change of its own did, and `cwdOverride` when the
	 * user confirmed that folder for a conversation whose own is gone); with
	 * `resume`, the one the client lost its connection to.
	 */
	| {
			readonly kind: "session";
			readonly sessionId: string;
			readonly resume?: true;
			readonly cause?: SessionChangeCause;
			readonly cwdOverride?: string;
	  };

/**
 * The `session_start` reason of the conversation each structural intent
 * moves its client to, as a host that opens the target itself reports it: a
 * new session (seeded with review findings, for the review intents), a
 * stored or imported one, a fork or clone.
 */
const SESSION_CHANGE_REASONS = new Map<string, SessionChangeCause["reason"]>([
	["new_session", "new"],
	["review_open_session", "new"],
	["open_work", "new"],
	["switch_session", "resume"],
	["import_session", "resume"],
	["fork", "fork"],
	["clone", "fork"],
] satisfies ReadonlyArray<readonly [BuiltinIntentName, SessionChangeCause["reason"]]>);

/** What the client hears from the host of the conversations it opens beside the protocol, and what the host asks it. */
export interface ConnectorOpenOptions {
	/** Aborted once the client gave this open up: it takes no conversation from it anymore, and answers nothing it asks. */
	readonly signal?: AbortSignal;
	/** An extension asked to shut down (`ctx.shutdown()`). */
	readonly onShutdownRequested?: () => void;
	/** The conversation the client is on lost its log. */
	readonly onLost?: (error: Error) => void;
	/** What an open waits for, for the client to show; undefined once it waits for nothing. */
	readonly onStatus?: (status: string | undefined) => void;
	/**
	 * The conversation's directory is sensitive (a filesystem root, the home
	 * directory, or one holding Volt's agent directory) and no workspace holds
	 * it: ask the user whether paired devices may reach it (`shared`) or not
	 * (`local`); undefined opens nothing.
	 */
	readonly askWorkspaceRegistration?: (directory: string) => Promise<WorkspaceRegistration | undefined>;
	/**
	 * A question the host opening the conversation asks before it is open:
	 * its project trust prompt, a `project_trust` hook's dialog, or the
	 * daemon's whether to continue one whose folder is gone in the client's.
	 * Show it until the user answers or `signal` aborts (the open ended);
	 * undefined answers nothing.
	 */
	readonly askHostRequest?: (request: HostPromptRequest, signal: AbortSignal) => Promise<HostResponse | undefined>;
	/**
	 * What the client tells its user about a conversation it opened, once its
	 * host said where it runs: that it still runs in another folder than the
	 * one the user continues in.
	 */
	readonly onNotice?: (notice: string) => void;
}

/**
 * The connector cannot open the conversation, and opening it again will not
 * help: it is gone (a `--no-session` conversation whose worker exited), or
 * its host refuses the client (another version, another client's).
 */
export class ConversationUnavailableError extends Error {
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "ConversationUnavailableError";
	}
}

/** A conversation a connector opened for its client. */
export interface OpenedConversation {
	/** The transport to connect the client on: its host attaches the client to `sessionId`. */
	readonly transport: RpcTransport;
	readonly sessionId: string;
	/** The daemon workspace the conversation runs in, when the connector knows it. */
	readonly workspaceName?: string;
	/** What the client tells its user about the open, such as options its host did not apply. */
	readonly notices: readonly string[];
	/**
	 * Told the folder the conversation runs in, once the client asked its host:
	 * one that was open already may run in another than the connector opened it
	 * with, and it opens there again after a lost connection, unless that
	 * folder is gone.
	 */
	readonly runsIn?: (cwd: string) => void;
}

/** How the TUI reaches the conversations of its host. */
/**
 * How a client whose conversations run in the daemon's workers reaches the
 * daemon itself: `/remote` manages it, and `/worktree` asks it for checkouts.
 */
export interface ConnectorDaemon {
	/** The daemon of `agentDir`, started when none runs. */
	ensure(agentDir: string): Promise<EnsureDaemonResult>;
	probe(agentDir: string): Promise<DaemonProbeResult>;
	waitForExit(options: WaitForDaemonExitOptions): Promise<"exited" | "timeout">;
}

/** Internal to the terminal and loopback connector: an embedded host need not use the terminal's settings file. */
export const readInProcessSettings = Symbol("readInProcessSettings");

export interface ConversationConnector {
	[readInProcessSettings]?(
		sessionId: string,
	): Promise<Pick<SettingsManager, "getGlobalSettings" | "getLoadError" | "getActiveProfile">>;
	/**
	 * Whether the client's conversations keep running after it quits (daemon
	 * workers): quitting while a turn runs offers to leave it running.
	 */
	readonly runsInBackground?: boolean;
	/** The daemon whose workers host the client's conversations; none for a host in the client's process. */
	readonly daemon?: ConnectorDaemon;
	/**
	 * Whether the host runs elsewhere and a connection can end unannounced:
	 * the client then resumes on a connection the connector opens again.
	 */
	readonly reconnects?: boolean;
	/**
	 * The host ended the client's connection shutting down: resolves whether
	 * the host itself stops (the client resumes once it is back) rather than
	 * ending the client's connection for it (an extension's `ctx.shutdown()`,
	 * after which the client quits).
	 */
	hostRestarting?(): Promise<boolean>;
	/**
	 * Resolves once the host of the conversation the client opened finished
	 * starting, where it serves conversations before it has: a daemon brings
	 * its phone transport up after it answers its TUIs. `onStatus` hears what
	 * that waits for. It never rejects, and gives up on a host that does not
	 * finish.
	 */
	started?(options?: { readonly onStatus?: (status: string | undefined) => void }): Promise<void>;
	/** Open `target` for the client: the transport its host attaches the client there on. Rejects when it cannot. */
	open(target: ConnectorTarget, options?: ConnectorOpenOptions): Promise<OpenedConversation>;
	/** The client quits, or the conversation it shows lost its log: the connector opens nothing more for it. */
	stopServing(): void;
	/**
	 * Close the conversation the client shows, with its client still attached
	 * so its `session_shutdown` reaches the client (`beforeDispose` runs after
	 * that), then the host. Later calls join the first.
	 */
	dispose(options?: { beforeDispose?: () => void }): Promise<void>;
	/** The daemon workspace of the conversation the client shows, once resolved. */
	daemonWorkspaceName(): string | undefined;
	/** A theme the daemon broadcast to its TUIs. */
	onThemeSnapshot(listener: (themeName: string) => void): () => void;
}

/** An attempt to reach the client's conversation again: after a lost connection, or on the way back from a move. */
export interface ReconnectAttempt {
	/** From 1. */
	readonly attempt: number;
	/** `shutdown`: the host restarts; `lost`: the connection ended unannounced, or the way back failed otherwise. */
	readonly reason: ProtocolClientDisconnected["reason"];
	/** Why the previous attempt failed; none before the first after a lost connection. */
	readonly error?: Error;
}

export interface ConnectThroughOptions
	extends Omit<ProtocolClientOptions, "followMoves" | "resumeAfterLoss">,
		Omit<ConnectorOpenOptions, "signal"> {
	/** Called with the client before it says hello, so the caller observes its changes from the first. */
	readonly onClient?: (client: ProtocolClient) => void;
	/** Called with each conversation the connector opened for the client: the startup one, then each one a move led to. */
	readonly onOpened?: (opened: OpenedConversation) => void;
	/**
	 * The connector opens the target of a move the client can go back from: `giveUp` ends the wait for it and leads the
	 * client back to the conversation it left, without `onMoveFailed`. It works until `onOpened`.
	 */
	readonly onMoving?: (giveUp: () => void) => void;
	/** The connector opens the client's conversation again (a lost connection, a failed way back): each attempt. */
	readonly onReconnecting?: (attempt: ReconnectAttempt) => void;
	/** The client is connected again, after attempts `onReconnecting` heard of. */
	readonly onReconnected?: () => void;
	/** A move's target could not be reached: the client goes back to the conversation it left. */
	readonly onMoveFailed?: (error: Error, target: string) => void;
	/** The client stopped for good: neither a move, its way back, nor a resume could reach its conversation. */
	readonly onStopped?: (error: Error) => void;
}

/** What ends the wait for the target of a move the client gave up. */
const MOVE_GIVEN_UP = new Error("The client gave the move up");

/** How long the client waits before each attempt to reach its conversation again: quick first, at most 5 s. */
function reconnectDelayMs(attempt: number): number {
	return Math.min(5_000, 250 * 2 ** Math.min(attempt - 1, 5));
}

/**
 * Connect a protocol client through `connector`: open the startup
 * conversation and connect, then follow each move by opening its target and
 * connecting again. Resolves once the client caught up with the startup
 * conversation. A move whose target cannot be opened or reached leads the
 * client back to the conversation it left, as giving the move up does
 * (`onMoving`). The client stops when that one
 * cannot be reached either: at the first failure, or, through a connector
 * that reconnects, once opening it again will not help. A stopped client
 * follows no move.
 */
export async function connectThrough(
	connector: ConversationConnector,
	options: ConnectThroughOptions = {},
): Promise<ProtocolClient> {
	const {
		onClient,
		onOpened,
		onMoving,
		onShutdownRequested,
		onLost,
		onStatus,
		askWorkspaceRegistration,
		askHostRequest,
		onNotice,
		onReconnecting,
		onReconnected,
		onMoveFailed,
		onStopped,
		...clientOptions
	} = options;
	const openOptions: ConnectorOpenOptions = {
		...(onShutdownRequested === undefined ? {} : { onShutdownRequested }),
		...(onLost === undefined ? {} : { onLost }),
		...(onStatus === undefined ? {} : { onStatus }),
		...(askWorkspaceRegistration === undefined ? {} : { askWorkspaceRegistration }),
		...(askHostRequest === undefined ? {} : { askHostRequest }),
		...(onNotice === undefined ? {} : { onNotice }),
	};
	const client = new ProtocolClient({
		...clientOptions,
		followMoves: "reconnect",
		...(connector.reconnects === true ? { resumeAfterLoss: true } : {}),
	});
	onClient?.(client);
	const stop = async (error: unknown): Promise<void> => {
		const cause = error instanceof Error ? error : new Error(String(error));
		await client.stop(cause);
		onStopped?.(cause);
	};
	/** Tell the connector in which folder the conversation it opened runs, once the client is connected there. */
	const reportFolder = ({ runsIn, sessionId }: OpenedConversation): void => {
		if (runsIn === undefined) return;
		void client
			.query("conversation_info", undefined, { conversation: sessionId })
			.then(({ cwd }) => runsIn(cwd))
			.catch(() => undefined);
	};
	/** What an open the client can give up tells and asks it: nothing once `signal` aborted. */
	const untilGivenUp = (signal: AbortSignal): ConnectorOpenOptions => ({
		...openOptions,
		signal,
		...(onStatus === undefined
			? {}
			: {
					onStatus: (status) => {
						if (!signal.aborted) onStatus(status);
					},
				}),
		...(askWorkspaceRegistration === undefined
			? {}
			: {
					askWorkspaceRegistration: async (directory) =>
						signal.aborted ? undefined : askWorkspaceRegistration(directory),
				}),
		...(askHostRequest === undefined
			? {}
			: {
					askHostRequest: async (request, ended) => (signal.aborted ? undefined : askHostRequest(request, ended)),
				}),
	});
	/**
	 * Open `target` and connect the client there; resolves whether the client is connected. Rejects with
	 * `MOVE_GIVEN_UP` when `signal` aborts before the target is open.
	 */
	const reach = async (target: ConnectorTarget, still: () => boolean, signal?: AbortSignal): Promise<boolean> => {
		const opening = connector.open(target, signal === undefined ? openOptions : untilGivenUp(signal));
		if (signal !== undefined) {
			const givenUp = new Promise<void>((resolve) =>
				signal.addEventListener("abort", () => resolve(), { once: true }),
			);
			await Promise.race([opening, givenUp]).catch(() => undefined);
			if (signal.aborted) {
				// The open goes on without the client, which may even open the same conversation again meanwhile.
				void opening.then(({ transport }) => transport.close()).catch(() => undefined);
				onStatus?.(undefined);
				throw MOVE_GIVEN_UP;
			}
		}
		const opened = await opening;
		if (!still()) {
			// The client stopped, or moved on, meanwhile.
			await opened.transport.close();
			return false;
		}
		onOpened?.(opened);
		await client.connect(opened.transport);
		reportFolder(opened);
		return true;
	};
	/**
	 * Open the conversation `awaited` names again, with backoff, until the client is connected there, waits for it no
	 * longer (`awaited` names none), or opening it again will not help, which stops the client.
	 */
	const reopen = async (
		reason: ReconnectAttempt["reason"],
		awaited: () => string | undefined,
		failure?: Error,
	): Promise<void> => {
		let error = failure;
		for (let attempt = 1; ; attempt++) {
			const target = awaited();
			if (target === undefined) return;
			onReconnecting?.({ attempt, reason, ...(error === undefined ? {} : { error }) });
			await new Promise((resolve) => setTimeout(resolve, reconnectDelayMs(attempt)));
			if (awaited() === undefined) return;
			try {
				if (await reach({ kind: "session", sessionId: target, resume: true }, () => awaited() === target)) {
					onReconnected?.();
				}
			} catch (cause) {
				if (cause instanceof ConversationUnavailableError) {
					await stop(cause);
					return;
				}
				error = cause instanceof Error ? cause : new Error(String(cause));
			}
		}
	};
	/** The conversation the client showed last: where it goes back to when a move's target cannot be reached. */
	let shown: string | undefined;
	const follow = async (target: string): Promise<void> => {
		const source = shown;
		const moved = client.moveCause;
		const reason = moved === undefined ? undefined : SESSION_CHANGE_REASONS.get(moved.intent);
		const cause: SessionChangeCause | undefined =
			moved === undefined || reason === undefined ? undefined : { reason, previousSessionId: moved.from };
		const attempt = new AbortController();
		if (source !== undefined && source !== target) onMoving?.(() => attempt.abort());
		try {
			await reach(
				{
					kind: "session",
					sessionId: target,
					...(cause === undefined ? {} : { cause }),
					...(moved?.cwdOverride === undefined ? {} : { cwdOverride: moved.cwdOverride }),
				},
				() => client.moving === target,
				attempt.signal,
			);
		} catch (error) {
			// A lost connection to the target resumes there.
			if (client.disconnected || client.moving !== target) return;
			if (source === undefined || source === target) {
				await stop(error);
				return;
			}
			if (error !== MOVE_GIVEN_UP) {
				onMoveFailed?.(error instanceof Error ? error : new Error(String(error)), target);
			}
			client.retarget(source);
			/** The conversation left, while the client goes back there: a lost connection to it resumes there. */
			const awaited = () => (!client.disconnected && client.moving === source ? source : undefined);
			try {
				await reach({ kind: "session", sessionId: source }, () => client.moving === source);
			} catch (backError) {
				if (awaited() === undefined) return;
				if (connector.reconnects !== true || backError instanceof ConversationUnavailableError) {
					await stop(backError);
					return;
				}
				await reopen(
					(await connector.hostRestarting?.()) ? "shutdown" : "lost",
					awaited,
					backError instanceof Error ? backError : new Error(String(backError)),
				);
			}
		}
	};
	/** Resume the client after its lost connection, with backoff, until it is connected or stopped. */
	const resume = async (lost: ProtocolClientDisconnected): Promise<void> => {
		if (lost.reason === "shutdown" && !(await connector.hostRestarting?.())) {
			// The host ended the client's connection for it: the client quits.
			await client.stop(lost.error);
			onShutdownRequested?.();
			return;
		}
		await reopen(lost.reason, () => (client.disconnected ? client.conversation : undefined));
	};
	/** Whether a resume runs: a connection lost again while it runs is resumed by the same loop. */
	let resuming = false;
	client.onChange((change) => {
		if (change?.type === "snapshot") shown = change.conversation;
		else if (change?.type === "ended" && change.reason === "moved") void follow(change.target);
		else if (change?.type === "disconnected" && !resuming) {
			resuming = true;
			void resume(change)
				.catch(() => undefined)
				.finally(() => {
					resuming = false;
				});
		}
	});
	const opened = await connector.open({ kind: "startup" }, openOptions);
	onOpened?.(opened);
	try {
		await client.connect(opened.transport);
	} catch (error) {
		await client.stop();
		throw error;
	}
	reportFolder(opened);
	return client;
}
