/**
 * Keeps an active goal going ({@link SessionGoal}): it starts the goal's first
 * turn, and another each time one settles while the goal is still active. Every
 * turn is an ordinary one, started by a host message, so stopping, retries, and
 * compaction work as they do for a prompt. After a failed turn the next one
 * waits, so an outage or a usage limit delays the goal instead of ending it; a
 * goal whose turns change nothing ends as incomplete.
 */

import type { AgentTool, Conversation } from "@hansjm10/volt-agent-core";
import { isCoreLogEntry } from "@hansjm10/volt-agent-core";
import type { AssistantMessage, ProviderErrorKind } from "@hansjm10/volt-ai";
import { createGoalMessage, type GoalMessage, type GoalState, goalActive } from "../goal.ts";
import type { SessionPlanning } from "./planning.ts";

/** How long a goal waits for background jobs before its next turn; a job that finishes wakes a turn sooner. */
export const GOAL_JOB_WAIT_MS = 5 * 60_000;
/** The wait after a failed turn; it doubles with each further failure up to the longest. */
export const GOAL_FAILURE_WAIT_MS = 60_000;
export const GOAL_FAILURE_WAIT_MAX_MS = 15 * 60_000;
/** Turns in a row that may leave the goal unchanged before it ends as incomplete. */
export const GOAL_IDLE_TURNS_MAX = 5;
/** Failures that pass without anyone doing something: outages, and limits that reset. */
const PASSING_FAILURES: ReadonlySet<ProviderErrorKind> = new Set([
	"rate_limit",
	"overloaded",
	"server",
	"network",
	"timeout",
	"quota",
]);
/** How soon a due turn checks again whether the conversation is free. */
const BUSY_RETRY_MS = 1_000;

export interface SessionGoalHost {
	planning(): SessionPlanning;
	conversation(): Conversation<AgentTool>;
	sessionId(): string;
	/** Whether the session was disposed or lost its log. */
	isClosed(): boolean;
	/** Whether a turn or another operation holds the conversation. */
	isBusy(): boolean;
	/** Whether the session starts new operations now; a stop or a reload suspends that for a while. */
	admitsOperations(): boolean;
	hasQueuedInput(): boolean;
	hasRunningJobs(): boolean;
	/** Throws when no model is selected. */
	assertModel(): void;
	/** Keep the computer from sleeping, or let it sleep again. */
	keepAwake(awake: boolean): void;
	/** Deliver a host message; with `triggerTurn` it starts a turn and settles with it. */
	sendCustomMessage(message: GoalMessage, options?: { triggerTurn: true }): Promise<void>;
}

export class SessionGoal {
	private readonly host: SessionGoalHost;
	/** The next turn, while the goal waits for it. */
	private timer: NodeJS.Timeout | undefined;
	/** The branch's newest entry when the last turn settled. */
	private seenEntryId: string | undefined;
	/** The goal as the last turn left it. */
	private seenGoal: string | undefined;
	/** Turns in a row that left the goal unchanged. */
	private idleTurns = 0;
	/** Turns in a row that failed. */
	private failures = 0;
	/** Whether the goal holds the computer awake. */
	private awake = false;
	private opened = false;

	constructor(host: SessionGoalHost) {
		this.host = host;
	}

	/** Start a goal, or resume the session's goal without an objective. Resolves once its turn is on its way. */
	async start(objective?: string): Promise<GoalState> {
		// Checked first: a goal that cannot start a turn must not replace another.
		if (this.host.isBusy()) throw new Error("Stop the current run before starting a goal");
		this.host.assertModel();
		const goal = await this.host.planning().startGoal(objective);
		this.begin(goal);
		this.turn(createGoalMessage(goal, objective?.trim() ? "start" : "resume"));
		return goal;
	}

	/**
	 * The session opened and its recovered input ran: go on with a goal its
	 * last host left active. A copy of another session's goal, as a fork has,
	 * stops instead, so that two sessions never work on it at once.
	 */
	async onOpened(): Promise<void> {
		if (this.opened) return;
		this.opened = true;
		const { goal } = this.host.planning().current;
		if (goal?.status !== "active") return;
		if (this.running()) {
			this.begin(goal);
			this.sync();
			this.schedule(0);
		} else if (!this.host.isClosed()) {
			await this.host.planning().stopGoal();
		}
	}

	/** Follow the planning state: a goal that stopped or ended drops its next turn and lets the computer sleep. */
	sync(): void {
		const awake = this.running() !== undefined;
		if (!awake) this.cancel();
		if (awake === this.awake) return;
		this.awake = awake;
		this.host.keepAwake(awake);
	}

	/** Forget the turns before this one. */
	private begin(goal: GoalState): void {
		this.cancel();
		this.seenEntryId = this.host.conversation().state.branch.at(-1);
		this.seenGoal = JSON.stringify(goal);
		this.idleTurns = 0;
		this.failures = 0;
	}

	/** A turn settled: while the goal is active, another one follows, at once or after a wait. */
	onTurnSettled(): void {
		this.cancel();
		const goal = this.running();
		if (!goal) return;
		const { last, userSpoke } = this.readTurn();
		// A turn stopped by something other than the user, such as a stopping host, leaves the goal to resume later.
		if (last?.stopReason === "aborted") return;
		const current = JSON.stringify(goal);
		const progressed = current !== this.seenGoal || userSpoke;
		this.seenGoal = current;

		const failure =
			last?.stopReason === "error" ? (last.error ?? { kind: "unknown", message: "unknown" }) : undefined;
		this.failures = failure ? this.failures + 1 : 0;
		if (progressed) this.idleTurns = 0;
		else if (!failure || !PASSING_FAILURES.has(failure.kind)) this.idleTurns += 1;
		if (this.idleTurns >= GOAL_IDLE_TURNS_MAX) {
			void this.end(
				goal,
				`${GOAL_IDLE_TURNS_MAX} turns in a row made no progress${failure ? `; the last one failed: ${failure.message}` : ""}`,
			);
			return;
		}
		this.schedule(
			failure
				? Math.min(GOAL_FAILURE_WAIT_MS * 2 ** (this.failures - 1), GOAL_FAILURE_WAIT_MAX_MS)
				: this.host.hasRunningJobs()
					? GOAL_JOB_WAIT_MS
					: 0,
		);
	}

	/** End `goal` as incomplete and show why. */
	private async end(goal: GoalState, reason: string): Promise<void> {
		try {
			const ended = await this.host.planning().endGoal(goal.id, reason);
			if (ended) await this.host.sendCustomMessage(createGoalMessage(ended, "end"));
		} catch {
			// The session closed or lost its log; the goal is still active in it and resumes when it is reopened.
		}
	}

	/** Drop the turn the goal waits for. */
	private cancel(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
	}

	/** The active goal, when this session is the one that runs it. */
	private running(): GoalState | undefined {
		if (this.host.isClosed()) return undefined;
		const planning = this.host.planning().current;
		return goalActive(planning) && planning.goal.sessionId === this.host.sessionId() ? planning.goal : undefined;
	}

	/** What the turn that just settled added to the branch. */
	private readTurn(): { last: AssistantMessage | undefined; userSpoke: boolean } {
		const { branch, tree } = this.host.conversation().state;
		let last: AssistantMessage | undefined;
		let userSpoke = false;
		for (let index = branch.length - 1; index >= 0 && branch[index] !== this.seenEntryId; index--) {
			const entry = tree.byId.get(branch[index]!);
			if (!entry || !isCoreLogEntry(entry) || entry.type !== "message") continue;
			const { message } = entry.payload;
			if (message.role === "assistant") last ??= message;
			else if (message.role === "user") userSpoke = true;
		}
		this.seenEntryId = branch.at(-1);
		return { last, userSpoke };
	}

	private schedule(delayMs: number): void {
		this.cancel();
		// A timer even without a delay: input that arrives with the settlement goes first.
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.continue();
		}, delayMs);
		this.timer.unref();
	}

	private continue(): void {
		const goal = this.running();
		if (!goal) return;
		// Checked again soon: a turn that started meanwhile decides anew once it settles, but input that claimed the
		// conversation may also end without a turn, as a command an extension handles does.
		if (this.host.isBusy() || !this.host.admitsOperations() || this.host.hasQueuedInput()) {
			this.schedule(BUSY_RETRY_MS);
			return;
		}
		this.turn(createGoalMessage(goal, "continue"));
	}

	private turn(message: GoalMessage): void {
		// A turn that ran settles; the message fails only when no turn could deliver it.
		this.host.sendCustomMessage(message, { triggerTurn: true }).catch(() => {
			if (this.timer === undefined && this.running() && !this.host.isBusy()) this.schedule(GOAL_FAILURE_WAIT_MS);
		});
	}
}
