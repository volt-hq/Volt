/**
 * A conversation worker's control connection to its daemon (role `worker`):
 * the requests a worker makes of the daemon, the events the daemon sends it,
 * and the loss of the connection, which the worker treats as the daemon's
 * loss. The connection never reconnects.
 */

import type { Duplex } from "node:stream";
import type { ControlRelayFrame, ControlRelayOutcome, HostPromptRequest, HostResponse } from "@hansjm10/volt-protocol";
import type { WorkerWorktreeCleanup } from "@hansjm10/volt-protocol/daemon-control";
import { VERSION } from "../../config.ts";
import type { CodeHostLinkedPullRequest } from "../../core/code-host/types.ts";
import type { ReviewFindingsChatRun, ReviewFindingsChatSlot } from "../../core/host/review-handoff.ts";
import type {
	IrohRemotePushNotificationDeliveryStatus,
	IrohRemotePushNotificationIntent,
} from "../../core/remote/iroh/push.ts";
import type { SessionReference } from "../../core/session-manager.ts";
import {
	ControlRequestTooLargeError,
	createDaemonClient,
	type DaemonClient,
	type DistributiveOmit,
} from "../control-client.ts";
import {
	type ControlEvent,
	type ControlRequest,
	type ControlResponse,
	ControlValidators,
	type ControlWorktreeStatus,
	type ProjectTrustDecision,
	type RelayPreamble,
	type WorkerAuthorityLoss,
	type WorkerHostKind,
	type WorkerRelayAuthority,
	type WorkerSpawnSpec,
	type WorkerStopReason,
} from "../control-protocol.ts";
import type { SessionWorktreeCreateOptions } from "../session-worktree.ts";

/** A `worker_stop` the daemon sent: answer it once with `stopResult`. */
export interface WorkerStopEvent {
	readonly stopId: string;
	readonly reason: WorkerStopReason;
	readonly force: boolean;
}

/** A `worker_close` the daemon sent for a top-level conversation's group: answer it once with `closeResult`. */
export interface WorkerCloseEvent {
	readonly closeId: string;
	readonly sessionId: string;
	readonly reason: WorkerStopReason;
	readonly force: boolean;
}

/** Why a conversation could not open, when the daemon tells it apart from other failures. */
export type WorkerOpenFailureOutcome = NonNullable<Extract<ControlRequest, { type: "worker_open_failed" }>["outcome"]>;

/** A relay the daemon offered the worker for a client of a conversation it hosts. */
export type WorkerRelayOffer = Extract<ControlEvent, { type: "relay_offer" }>;

export interface WorkerDaemonClientOptions {
	readonly socketPath: string;
	readonly workerId: string;
	readonly workerToken: string;
	onStop(stop: WorkerStopEvent): void;
	/** Another top-level conversation the daemon routed to the worker, after the first. */
	onOpen(spec: WorkerSpawnSpec): void;
	onClose(close: WorkerCloseEvent): void;
	onRelayOffer(offer: WorkerRelayOffer): void;
	/** A relayed client lost its authority: its stream ends with that fatal code. */
	onRelayAuthority(relayId: string, loss: WorkerAuthorityLoss): void;
	/** The connection to the daemon dropped. */
	onLost(): void;
}

/** A request the daemon refused. */
export class WorkerRequestError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "WorkerRequestError";
		this.code = code;
	}
}

export class WorkerDaemonClient {
	private readonly client: DaemonClient;
	private readonly spawn = Promise.withResolvers<WorkerSpawnSpec>();
	private readonly workerId: string;
	/** The first conversation arrived: later ones are routed opens. */
	private spawned = false;
	private connected = false;
	private lost = false;

	constructor(options: WorkerDaemonClientOptions) {
		this.workerId = options.workerId;
		void this.spawn.promise.catch(() => undefined);
		this.client = createDaemonClient({
			socketPath: options.socketPath,
			version: VERSION,
			worker: { workerId: options.workerId, workerToken: options.workerToken },
			reconnect: false,
			onEvent: (event: ControlEvent) => {
				if (event.type === "worker_open") {
					if (event.spec.workerId !== this.workerId) {
						this.spawn.reject(new Error("The daemon sent another worker's conversation"));
					} else if (!this.spawned) {
						this.spawned = true;
						this.spawn.resolve(event.spec);
					} else {
						options.onOpen(event.spec);
					}
				} else if (event.type === "worker_stop") {
					options.onStop({ stopId: event.stopId, reason: event.reason, force: event.force });
				} else if (event.type === "worker_close") {
					options.onClose({
						closeId: event.closeId,
						sessionId: event.sessionId,
						reason: event.reason,
						force: event.force,
					});
				} else if (event.type === "relay_offer") {
					options.onRelayOffer(event);
				} else if (event.type === "relay_authority") {
					options.onRelayAuthority(event.relayId, event.loss);
				}
			},
			onConnectionStateChange: (state) => {
				if (state !== "gone" || this.lost) return;
				this.lost = true;
				this.spawn.reject(new Error("The daemon connection closed"));
				if (this.connected) options.onLost();
			},
		});
	}

	/** Connect with the worker's hello; the daemon admits it once, with the token its spawn issued. */
	async connect(): Promise<void> {
		await this.client.connect();
		this.connected = true;
	}

	/** The first conversation the daemon sent, the one it spawned the worker for; rejects after `timeoutMs`. */
	async spawnSpec(timeoutMs: number): Promise<WorkerSpawnSpec> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				this.spawn.promise,
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error("The daemon sent no conversation to open")), timeoutMs);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}

	private async request(request: DistributiveOmit<ControlRequest, "id">): Promise<ControlResponse> {
		const response = await this.client.request(request);
		if (response.type === "error") throw new WorkerRequestError(response.code, response.message);
		return response;
	}

	/**
	 * Report an open conversation. Supply the actual log reference for a stored move or a top-level log
	 * the worker created. Omit it for existing top-level logs, in-memory moves and child or sibling claims.
	 */
	ready(sessionId: string, sessionRef?: SessionReference): Promise<ControlResponse> {
		return this.request({ type: "worker_ready", sessionId, ...(sessionRef === undefined ? {} : { sessionRef }) });
	}

	/** The project trust a trust preflight decided, and the store it leads to. */
	trustPreflighted(
		sessionId: string,
		store: { readonly sessionDir: string; readonly projectTrust?: ProjectTrustDecision },
	): Promise<ControlResponse> {
		return this.request({
			type: "worker_trust_preflighted",
			sessionId,
			sessionDir: store.sessionDir,
			...(store.projectTrust === undefined ? {} : { projectTrust: store.projectTrust }),
		});
	}

	openFailed(
		sessionId: string,
		message: string,
		outcome?: WorkerOpenFailureOutcome,
		requiresProcess = false,
	): Promise<ControlResponse> {
		return this.request({
			type: "worker_open_failed",
			...(requiresProcess && { requiresProcess: true as const }),
			sessionId,
			message: Array.from(message).slice(0, 1024).join(""),
			...(outcome === undefined ? {} : { outcome }),
		});
	}

	/** The hosted conversations that are active now. */
	activity(activeSessionIds: readonly string[], processRequired: readonly string[] = []): Promise<ControlResponse> {
		return this.request({
			type: "worker_activity",
			activeSessionIds: [...activeSessionIds],
			...(processRequired.length && { processRequired: [...processRequired] }),
		});
	}

	/**
	 * Claim `sessionId` (`inMemory`: a conversation in no store) before
	 * opening it; rejects with code `claimed` when another worker hosts it.
	 */
	hosts(sessionId: string, kind: WorkerHostKind, parentSessionId: string, inMemory = false): Promise<ControlResponse> {
		return this.request({
			type: "worker_hosts",
			sessionId,
			kind,
			parentSessionId,
			...(inMemory ? { inMemory: true as const } : {}),
		});
	}

	released(sessionId: string): Promise<ControlResponse> {
		return this.request({ type: "worker_released", sessionId });
	}

	stopResult(stopId: string, outcome: "stopped" | "refused_active"): Promise<ControlResponse> {
		return this.request({ type: "worker_stop_result", stopId, outcome });
	}

	closeResult(closeId: string, outcome: "closed" | "refused_active"): Promise<ControlResponse> {
		return this.request({ type: "worker_close_result", closeId, outcome });
	}

	/**
	 * The worker exits next, for `reason`: ask the daemon to end the processes still descended from it first
	 * (`worker_exit`). Whether it ended them; undefined when the connection is gone, or the daemon did not answer
	 * within `timeoutMs` (a busy daemon never holds up an exit).
	 */
	async exit(
		reason: "stopped" | "failed",
		error: string | undefined,
		timeoutMs: number,
	): Promise<boolean | undefined> {
		if (this.lost) return undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const response = await Promise.race([
				this.request({
					type: "worker_exit",
					reason,
					...(error === undefined ? {} : { error: Array.from(error).slice(0, 1024).join("") }),
				}),
				new Promise<undefined>((resolve) => {
					timer = setTimeout(() => resolve(undefined), timeoutMs);
				}),
			]);
			return response?.type === "worker_exit_result" ? response.descendantsEnded : undefined;
		} catch {
			return undefined;
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * Ask the TUI whose open of `sessionId` this worker serves: what it
	 * answered (no `response` when it closed the question without one), or
	 * undefined when it cannot be asked (it left; the daemon stops).
	 */
	async hostRequest(
		sessionId: string,
		request: HostPromptRequest,
	): Promise<{ readonly response?: HostResponse } | undefined> {
		try {
			const answer = await this.request({ type: "worker_host_request", sessionId, request });
			if (answer.type !== "worker_host_response") return undefined;
			return answer.response === undefined ? {} : { response: answer.response };
		} catch {
			return undefined;
		}
	}

	/** Redeem a relay offer: its preamble, and the client's stream after it. */
	openRelay(offer: WorkerRelayOffer): Promise<{ preamble: RelayPreamble; stream: Duplex }> {
		return this.client.openRelay({ relayId: offer.relayId, relayToken: offer.relayToken });
	}

	/** Run a relayed phone's daemon-backed intent or query with the relay's grant. */
	async forward(relayId: string, frame: ControlRelayFrame): Promise<ControlRelayOutcome | undefined> {
		try {
			const response = await this.request({ type: "worker_forward", relayId, frame });
			return response.type === "worker_forward_result" ? response.frame : undefined;
		} catch (error) {
			// The frame or its answer does not fit a control line: the phone is told, and the connection stays.
			if (
				error instanceof ControlRequestTooLargeError ||
				(error instanceof WorkerRequestError && error.code === "too_large")
			) {
				const reason = { code: "invalid_input" as const, message: "Too large to relay to the host" };
				return frame.type === "query"
					? { type: "query_error", queryId: frame.queryId, reason }
					: { type: "rejected", intentId: frame.intentId, reason };
			}
			return undefined;
		}
	}

	/** Push `notification` to the phone `clientNodeId`, which the hosted conversation `sessionId` served; its relay may have closed. */
	async deliverNotification(
		target: { readonly sessionId: string; readonly clientNodeId: string },
		notification: IrohRemotePushNotificationIntent,
	): Promise<IrohRemotePushNotificationDeliveryStatus> {
		// The daemon admits only canonical intents; anything else fails without a round trip.
		if (!ControlValidators.notification.Check(notification)) return "failed";
		try {
			const response = await this.request({
				type: "worker_notification_delivery",
				sessionId: target.sessionId,
				clientNodeId: target.clientNodeId,
				notification,
			});
			return response.type === "relay_push_delivery_result" ? response.status : "failed";
		} catch {
			return "failed";
		}
	}

	/** The relay's authority as the daemon reads it now; a failure to ask reads as revoked. */
	async authority(relayId: string): Promise<WorkerRelayAuthority> {
		try {
			const response = await this.request({ type: "worker_authority", relayId });
			return response.type === "worker_authority_result" ? response.authority : "revoked";
		} catch {
			return "revoked";
		}
	}

	/**
	 * The relay's phone's findings chat for review run `run`: the chat the daemon linked, a reservation this
	 * worker creates the chat under and commits or releases, or `busy` while another open holds the reservation. A
	 * chat linked to the conversation `replaces` is reserved anew.
	 */
	async openFindingsChat(
		relayId: string,
		run: ReviewFindingsChatRun,
		replaces?: string,
	): Promise<ReviewFindingsChatSlot> {
		let response: ControlResponse;
		try {
			response = await this.request({
				type: "worker_findings_chat_open",
				relayId,
				runId: run.runId,
				source: { sessionId: run.source.sessionId, sessionGeneration: run.source.sessionGeneration },
				...(replaces === undefined ? {} : { replaces }),
			});
		} catch (error) {
			if (error instanceof WorkerRequestError && error.code === "busy") return { state: "busy" };
			throw error;
		}
		if (response.type !== "worker_findings_chat") throw new Error(`Unexpected ${response.type}`);
		const chat = response.chat;
		if (chat.state === "linked") {
			return {
				state: "linked",
				chat: { sessionId: chat.sessionId, sessionGeneration: chat.sessionGeneration },
			};
		}
		const leaseId = chat.leaseId;
		return {
			state: "reserved",
			sessionId: chat.sessionId,
			commit: async (sessionGeneration) => {
				await this.request({ type: "worker_findings_chat_commit", leaseId, sessionGeneration });
			},
			release: async () => {
				await this.request({ type: "worker_findings_chat_release", leaseId });
			},
		};
	}

	/** The pull request the daemon linked `sessionId` to while it is on that change's branch; none when it cannot say. */
	async changePullRequest(sessionId: string): Promise<CodeHostLinkedPullRequest | undefined> {
		try {
			const response = await this.request({ type: "worker_change_pull_request", sessionId });
			return response.type === "worker_change_pull_request_result" ? response.pullRequest : undefined;
		} catch {
			return undefined;
		}
	}

	moved(from: string, to: string): Promise<ControlResponse> {
		return this.request({ type: "worker_moved", from, to });
	}

	lastSession(relayId: string, sessionId: string): Promise<ControlResponse> {
		return this.request({ type: "worker_last_session", relayId, sessionId });
	}

	/** Whether `sessionId` is a stored session of the relay's workspace; a failure to ask reads as not. */
	async sessionOwned(relayId: string, sessionId: string): Promise<boolean> {
		try {
			return (await this.request({ type: "worker_session_owned", relayId, sessionId })).type === "ok";
		} catch {
			return false;
		}
	}

	/** Report a hosted conversation's checkout (null: stop observing the previous checkout). */
	changeObserve(
		workspaceName: string,
		sessionId: string,
		gitContext: Extract<ControlRequest, { type: "change_observe" }>["gitContext"],
	): Promise<ControlResponse> {
		return this.request({ type: "change_observe", workspaceName, sessionId, gitContext });
	}

	/**
	 * Have the daemon restore the archived managed checkout `path` of a session
	 * of the worker's workspace; it stays pinned until the returned release
	 * runs, or the connection ends.
	 */
	async restoreWorktree(sessionRef: SessionReference, path: string): Promise<() => Promise<void>> {
		const response = await this.request({ type: "worker_worktree_restore", path, sessionRef });
		if (response.type !== "worker_worktree_pinned") throw new Error(`Unexpected ${response.type}`);
		const pinId = response.pinId;
		return async () => {
			await this.request({ type: "worker_worktree_release", pinId }).catch(() => undefined);
		};
	}

	/** Create a managed worktree of the repository a conversation in `cwd` works in, for its extensions. */
	async createWorktree(cwd: string, options: SessionWorktreeCreateOptions): Promise<ControlWorktreeStatus> {
		const response = await this.request({
			type: "worker_worktree_create",
			cwd,
			...(options.name === undefined ? {} : { worktreeName: options.name }),
			...(options.branch === undefined ? {} : { branch: options.branch }),
			...(options.baseRef === undefined ? {} : { baseRef: options.baseRef }),
			...(options.reuseBranch === true ? { reuseBranch: true } : {}),
			...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
		});
		if (response.type !== "worktree_result") throw new Error(`Unexpected ${response.type}`);
		return response.worktree;
	}

	/** Remove a managed worktree, requiring its creator for tool cleanup, keeping its branch. */
	async removeWorktree(cwd: string, id: string, cleanup?: WorkerWorktreeCleanup): Promise<void> {
		const response = await this.request({ type: "worker_worktree_remove", cwd, worktreeId: id, cleanup });
		if (response.type !== "ok") throw new Error(`Unexpected ${response.type}`);
	}

	/** The repository's managed worktrees, restricted to the creator for tool cleanup. */
	async listWorktrees(cwd: string, cleanup?: WorkerWorktreeCleanup): Promise<ControlWorktreeStatus[]> {
		const response = await this.request({ type: "worker_worktree_list", cwd, cleanup });
		if (response.type !== "worktrees_result") throw new Error(`Unexpected ${response.type}`);
		return response.worktrees;
	}

	close(): Promise<void> {
		this.lost = true;
		return this.client.close();
	}
}
