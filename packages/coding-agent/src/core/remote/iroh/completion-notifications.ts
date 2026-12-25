/**
 * Completion notifications for paired devices: when a run a device's own
 * prompt started settles, a goal the device started or resumed ends, or a
 * review of a conversation it attached to completes (its `review` work
 * finishes `completed`), the host pushes a notification through the device's
 * push target. A goal is one notification however many turns it takes: other
 * input that arrives while it is active pushes nothing. Delivery history is
 * kept per conversation and device, so one device's streams to a conversation
 * share it: an event is pushed at most once, and an event whose push failed
 * is retried when the device reconnects.
 */

import type { AgentMessage, WorkRecord } from "@hansjm10/volt-agent-core";
import { MAX_IROH_REMOTE_NOTIFICATION_TITLE_UTF8_BYTES } from "@hansjm10/volt-protocol/push";
import type { AgentSession } from "../../agent-session.ts";
import type { HostedConversation } from "../../host/hosted-conversation.ts";
import { reviewWorkData } from "../../review-work.ts";
import { type AnnouncedGoalEnd, goalEnd, planReady, type RunOutcome, runOutcome } from "../../run-outcome.ts";
import {
	type IrohRemotePushNotificationDelivery,
	type IrohRemotePushNotificationIntent,
	sanitizeIrohRemoteNotificationMetadata,
	sanitizeIrohRemoteNotificationTarget,
	sanitizeIrohRemoteNotificationText,
	sanitizeIrohRemoteNotificationWorkspace,
	sanitizeIrohRemotePushNotificationIntent,
} from "./push.ts";

export type IrohRemoteNotificationKind = "conversation_completed" | "plan_ready" | "work_finished" | "host_notice";

/** What a completion notification compares before and after a run. */
export interface IrohRemoteCompletionState {
	sessionId: string;
	runId?: string;
	terminalOutcome?: RunOutcome;
	/** Whether a plan waits for approval ({@link planReady}). */
	planReady: boolean;
	planId?: string;
	planTitle?: string;
}

/** Recent delivery history kept per conversation and device. */
const MAX_DELIVERED_EVENT_IDS = 512;
const MAX_PENDING_EVENT_IDS = 512;

export interface CompletionNotificationsOptions {
	/** The host's Iroh node id, bound into every notification. */
	readonly hostNodeId: string;
	/** The device; its streams to a conversation share delivery history. */
	readonly clientNodeId?: string;
	readonly workspaceName?: string;
	/** The device's push delivery; without it nothing is sent. */
	readonly delivery?: IrohRemotePushNotificationDelivery;
}

/** One stream's attachment to its conversation's notifications. */
export interface CompletionNotifications {
	/** The device's own input was accepted: notify when the run it started settles, or the goal it started ends. */
	inputAccepted(startedGoal: boolean): void;
	detach(): void;
}

const anonymousClient = Symbol("anonymous-iroh-notification-client");
type ClientKey = string | typeof anonymousClient;

const reconcilersBySession = new WeakMap<AgentSession, Map<ClientKey, NotificationReconciler>>();

class NotificationReconciler {
	private readonly delivered = new Set<string>();
	private readonly pending = new Map<string, IrohRemotePushNotificationIntent>();
	private readonly conversation: HostedConversation;
	private readonly hostNodeId: string;
	private delivery: IrohRemotePushNotificationDelivery | undefined;
	private workspaceName: string | undefined;
	private queue: Promise<void> = Promise.resolve();

	/**
	 * How far the log was looked at for finished reviews: reviews that
	 * finished before the device first attached are not pushed.
	 */
	private reviewedOrdinal: number;

	constructor(conversation: HostedConversation, hostNodeId: string) {
		this.conversation = conversation;
		this.hostNodeId = hostNodeId;
		const sessionManager = conversation.session.sessionManager;
		this.reviewedOrdinal = sessionManager.getOrdinal();
		sessionManager.subscribeOrdinal((ordinal) => this.reviewsFinished(ordinal));
	}

	attach(options: CompletionNotificationsOptions): void {
		if (options.hostNodeId !== this.hostNodeId) {
			throw new Error("Notification host identity changed for a retained runtime");
		}
		this.workspaceName = options.workspaceName;
		this.delivery = options.delivery;
		void this.flushLater();
	}

	/** Push the reviews that completed in the entries up to `ordinal`. */
	private reviewsFinished(ordinal: number): void {
		const after = this.reviewedOrdinal;
		if (ordinal <= after) return;
		this.reviewedOrdinal = ordinal;
		for (const record of this.conversation.work.list()) {
			if (record.kind !== "review" || (record.finishedOrdinal ?? 0) <= after) continue;
			const notification = reviewCompletion(
				record,
				this.conversation.session.sessionId,
				this.hostNodeId,
				this.workspaceName,
			);
			if (notification) void this.deliver(notification);
		}
	}

	deliver(notification: IrohRemotePushNotificationIntent): Promise<void> {
		this.enqueue(notification);
		return this.flushLater();
	}

	private enqueue(notification: IrohRemotePushNotificationIntent): void {
		const bounded = sanitizeIrohRemotePushNotificationIntent(notification);
		if (!bounded || this.delivered.has(bounded.eventId) || this.pending.has(bounded.eventId)) return;
		while (this.pending.size >= MAX_PENDING_EVENT_IDS) {
			const oldest = this.pending.keys().next().value;
			if (oldest === undefined) break;
			this.pending.delete(oldest);
		}
		this.pending.set(bounded.eventId, bounded);
	}

	private flushLater(): Promise<void> {
		const flush = this.queue.then(() => this.flush());
		this.queue = flush.catch(() => {});
		return flush;
	}

	private async flush(): Promise<void> {
		const delivery = this.delivery;
		if (!delivery) return;
		for (const [eventId, notification] of [...this.pending]) {
			if (this.delivered.has(eventId)) {
				this.pending.delete(eventId);
				continue;
			}
			try {
				const status = await delivery.deliverNotification(notification);
				if (status === "sent" || status === "duplicate") this.markDelivered(eventId);
			} catch {
				// Kept pending: retried when the device reconnects.
			}
		}
	}

	private markDelivered(eventId: string): void {
		this.pending.delete(eventId);
		while (this.delivered.size >= MAX_DELIVERED_EVENT_IDS) {
			const oldest = this.delivered.values().next().value;
			if (oldest === undefined) break;
			this.delivered.delete(oldest);
		}
		this.delivered.add(eventId);
	}
}

/** Attach a stream to its conversation's notifications for its device. */
export function attachCompletionNotifications(
	conversation: HostedConversation,
	options: CompletionNotificationsOptions,
): CompletionNotifications {
	let reconcilers = reconcilersBySession.get(conversation.session);
	if (!reconcilers) {
		reconcilers = new Map();
		reconcilersBySession.set(conversation.session, reconcilers);
	}
	const key = options.clientNodeId ?? anonymousClient;
	let reconciler = reconcilers.get(key);
	if (!reconciler) {
		reconciler = new NotificationReconciler(conversation, options.hostNodeId);
		reconcilers.set(key, reconciler);
	}
	const attached = reconciler;
	attached.attach(options);
	let detached = false;
	return {
		inputAccepted(startedGoal) {
			if (detached) return;
			const session = conversation.session;
			const { goal } = session.getPlanningState();
			if (startedGoal && goal?.status === "active") {
				followGoal(session, goal.id, (ended) => {
					const notification = goalCompletion(ended, completionState(session), options);
					if (notification) void attached.deliver(notification).catch(() => undefined);
				});
			}
			// No turn of a goal pushes, whoever's input it takes.
			if (startedGoal || goal?.status === "active") return;
			const initial = completionState(session);
			// The run continues when the stream detaches; its notification is still pushed.
			void session
				.waitForIdle()
				.then(() => {
					const notification = runCompletion(initial, completionState(session), options);
					if (notification) return attached.deliver(notification);
					return undefined;
				})
				.catch(() => undefined);
		},
		detach() {
			detached = true;
		},
	};
}

/**
 * Call `onEnd` once goal `goalId` ended as complete or incomplete and its last turn settled; never when it was
 * stopped, or when it ended in a turn that was then aborted. The wait goes on after the stream detaches, for as long as
 * the session is open.
 */
function followGoal(session: AgentSession, goalId: string, onEnd: (ended: AnnouncedGoalEnd) => void): void {
	const unsubscribe = session.subscribe(
		(event) => {
			if (event.type !== "planning_state_changed") return;
			const ended = goalEnd(event.planning, goalId);
			if (ended === undefined) return;
			unsubscribe();
			if (ended === "stopped") return;
			// Between turns the last one says nothing about the goal: an extension can abort a turn and leave it active.
			const inTurn = session.operation === "turn";
			void session
				.waitForIdle()
				.then(() => {
					if (!inTurn || terminalOutcome(session.messages) !== "aborted") onEnd(ended);
				})
				.catch(() => undefined);
		},
		{ monitorGitContext: false },
	);
}

export function completionState(session: AgentSession): IrohRemoteCompletionState {
	const planning = session.getPlanningState?.() ?? { mode: "build" as const, plan: null };
	const planId = sanitizeIrohRemoteNotificationMetadata(planning.plan?.id);
	const planTitle =
		planning.plan?.title === undefined
			? undefined
			: sanitizeIrohRemoteNotificationText(planning.plan.title, MAX_IROH_REMOTE_NOTIFICATION_TITLE_UTF8_BYTES);
	return {
		sessionId: session.sessionId,
		runId: session.sessionManager.getLeafId() ?? undefined,
		terminalOutcome: terminalOutcome(session.messages),
		planReady: planReady(planning),
		...(planId === undefined ? {} : { planId }),
		...(planTitle === undefined ? {} : { planTitle }),
	};
}

function terminalOutcome(messages: readonly AgentMessage[]): RunOutcome {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role === "assistant") return runOutcome(message.stopReason);
	}
	return runOutcome(undefined);
}

/** The notification for a run that settled, if the run changed the conversation. */
export function runCompletion(
	initial: IrohRemoteCompletionState | undefined,
	final: IrohRemoteCompletionState,
	options: Pick<CompletionNotificationsOptions, "hostNodeId" | "workspaceName">,
): IrohRemotePushNotificationIntent | undefined {
	if (!final.runId) return undefined;
	if (initial?.sessionId === final.sessionId && initial.runId === final.runId) return undefined;
	const runId = final.runId;
	const outcome = final.terminalOutcome ?? "completed";
	const workspaceName = sanitizeIrohRemoteNotificationWorkspace(options.workspaceName);
	const workspace = workspaceName === undefined ? {} : { workspaceName };
	switch (outcome) {
		case "failed":
			return {
				eventId: `conversation:${final.sessionId}:${runId}:failed`,
				hostNodeId: options.hostNodeId,
				kind: "host_notice",
				title: workspaceName === undefined ? "Volt needs attention" : `Volt needs attention in ${workspaceName}`,
				body: "Open Volt to view the error.",
				sessionId: final.sessionId,
				...workspace,
			};
		case "aborted":
			return undefined;
		case "completed":
			if (final.planReady) {
				if (!final.planId) return undefined;
				return {
					eventId: `plan:${final.sessionId}:${runId}:ready`,
					hostNodeId: options.hostNodeId,
					kind: "plan_ready",
					title: "Your plan is ready",
					body: "Open Volt to review and approve it.",
					sessionId: final.sessionId,
					...workspace,
					planId: final.planId,
				};
			}
			return conversationCompleted(final.sessionId, runId, "Volt finished", "Your conversation is ready.", options);
	}
}

function conversationCompleted(
	sessionId: string,
	runId: string,
	title: string,
	body: string,
	options: Pick<CompletionNotificationsOptions, "hostNodeId" | "workspaceName">,
): IrohRemotePushNotificationIntent {
	const workspaceName = sanitizeIrohRemoteNotificationWorkspace(options.workspaceName);
	return {
		eventId: `conversation:${sessionId}:${runId}:completed`,
		hostNodeId: options.hostNodeId,
		kind: "conversation_completed",
		title: workspaceName === undefined ? title : `${title} in ${workspaceName}`,
		body,
		sessionId,
		...(workspaceName === undefined ? {} : { workspaceName }),
	};
}

/** The notification for a goal that ended on its own. It never says what the goal was: a lock screen shows it. */
function goalCompletion(
	ended: AnnouncedGoalEnd,
	final: IrohRemoteCompletionState,
	options: Pick<CompletionNotificationsOptions, "hostNodeId" | "workspaceName">,
): IrohRemotePushNotificationIntent | undefined {
	if (!final.runId) return undefined;
	const [title, body] =
		ended === "complete"
			? ["Goal complete", "Open Volt to read the report."]
			: ["Goal incomplete", "Open Volt to see what is left."];
	return conversationCompleted(final.sessionId, final.runId, title, body, options);
}

/** The notification for completed review work; none for other work, or work whose id cannot be pushed. */
function reviewCompletion(
	record: WorkRecord,
	sessionId: string,
	hostNodeId: string,
	workspaceName: string | undefined,
): IrohRemotePushNotificationIntent | undefined {
	const data = reviewWorkData(record);
	const workId = sanitizeIrohRemoteNotificationMetadata(record.workId);
	if (!data || !workId) return undefined;
	const target = sanitizeIrohRemoteNotificationTarget(data.target) ?? "Review";
	const findingsCount = data.findingsCount;
	const body =
		data.completionStatus === "incomplete"
			? findingsCount
				? `${target} review is incomplete with ${findingsCount} verified finding${findingsCount === 1 ? "" : "s"}.`
				: `${target} review is incomplete.`
			: findingsCount === 0
				? `${target} completed with no issues found.`
				: `${target} completed with ${findingsCount} finding${findingsCount === 1 ? "" : "s"}.`;
	return {
		eventId: `${workId}:completed`,
		hostNodeId,
		kind: "work_finished",
		title: "Your review is ready",
		body,
		sessionId,
		...(workspaceName === undefined ? {} : { workspaceName }),
		workId,
		workKind: record.kind,
	};
}
