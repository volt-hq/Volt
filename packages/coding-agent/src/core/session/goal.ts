/**
 * Keeps a goal going ({@link SessionGoal}): starts its first turn, and another
 * each time one settles while the goal is active. Each is an ordinary turn a
 * host message starts, so that stopping, retries, overflow recovery, and
 * compaction work as they do for a prompt. A failed turn only delays the next
 * one. The goal ends when it finishes, makes no progress, or is stopped. A
 * runtime keeps going the goal it started or resumed, and the one its own
 * session left active, once that session's recovered input has run.
 */

import type { AdmissionGate, AgentTool, Conversation } from "@hansjm10/volt-agent-core";
import type { Api, Model, ProviderError, ProviderErrorKind } from "@hansjm10/volt-ai";
import { RPC_GOAL_NOTE_MAX_CHARS } from "@hansjm10/volt-protocol/wire-limits";
import { formatNoModelSelectedMessage } from "../auth-guidance.ts";
import {
	createGoalMessage,
	formatGoalCheckpoint,
	formatGoalEnd,
	GOAL_CONTINUE_TEXT,
	GOAL_CUSTOM_TYPE,
	type GoalState,
	isCheckpointOfObjective,
	stoppedGoal,
} from "../goal.ts";
import { ClientScope } from "../host/client-scope.ts";
import { PLAN_CHECKPOINT_CUSTOM_TYPE, type PlanningState } from "../planning.ts";
import { ellipsize } from "../tools/present-utils.ts";
import type { SessionClientInputs } from "./client-inputs.ts";
import type { SessionPlanning } from "./planning.ts";
import { type SessionPrompting, TurnMessageWithdrawnError } from "./prompting.ts";

/** How soon a goal that cannot start its next turn yet looks again. */
const LOOK_AGAIN_MS = 1_000;
/** The looks a goal waits for running background jobs: five minutes. Counted, so that a sleeping computer adds none. */
const JOB_WAIT_LOOKS = 300;
/** Turns in a row without progress that end a goal as incomplete. */
const IDLE_TURNS_MAX = 5;
/** How long a goal waits after each failed turn in a row before its next one; the last wait repeats. */
const FAILED_TURN_WAITS_MS = [1, 2, 4, 8, 15].map((minutes) => minutes * 60_000);
/** Failures that say nothing about the goal's work: the provider or the connection may recover, however long it takes. */
const UNCOUNTED_FAILURES: ReadonlySet<ProviderErrorKind> = new Set([
	"rate_limit",
	"overloaded",
	"server",
	"network",
	"timeout",
	"quota",
]);

/** The error a turn failed with. */
export type TurnFailure = Pick<ProviderError, "kind" | "message">;

export interface SessionGoalHost {
	readonly admissionGate: AdmissionGate;
	conversation(): Conversation<AgentTool>;
	planning(): SessionPlanning;
	prompting(): SessionPrompting;
	clientInputs(): SessionClientInputs;
	/** Whether a background job runs. */
	hasRunningJobs(): boolean;
	/** Whether the session is disposed or lost its log. */
	isClosed(): boolean;
	/** A structural operation holds the conversation: compaction, tree navigation, or reload. */
	hasSessionOperationBarrier(): boolean;
	/** The model the active branch names. */
	model(): Model<Api> | undefined;
	/** A lease that throws once the session is disposed or lost, or its branch changed. */
	captureGenerationAssertion(): () => void;
	/** {@link SessionGoal.running} changed. */
	activityChanged(): void;
}

/** The goal this runtime keeps going. */
interface GoalRun {
	/** The goal as the last settled turn left it, undefined until it commits. Every commit replaces the object. */
	goal: GoalState | undefined;
	/** Whether the user spoke since the last settlement. */
	userSpoke: boolean;
	/** Turns in a row without progress. */
	idleTurns: number;
	/** The last failure among those turns. */
	idleFailure: string | undefined;
	/** Failed turns in a row. */
	failedTurns: number;
	/** Turns whose end was counted. */
	turns: number;
	/** Looks since the last settlement that started no turn, a second apart. */
	looks: number;
}

function createRun(goal: GoalState | undefined): GoalRun {
	return { goal, userSpoke: false, idleTurns: 0, idleFailure: undefined, failedTurns: 0, turns: 0, looks: 0 };
}

export class SessionGoal {
	private readonly host: SessionGoalHost;
	/** Dropped as soon as the goal stops or ends, so that nothing starts another turn while that commits. */
	private run: GoalRun | undefined;
	/** The next look at whether a turn can start. */
	private timer: NodeJS.Timeout | undefined;
	/** The id of the goal the log left active, until {@link goOn} takes it up. */
	private reopened: string | undefined;

	constructor(host: SessionGoalHost) {
		this.host = host;
	}

	/** Whether this runtime keeps a committed goal going, also while the goal waits between its turns. */
	get running(): boolean {
		return this.run?.goal !== undefined;
	}

	/** The session opened with a goal of its own still active. It waits for {@link goOn}, and keeps nothing open. */
	reopen(goalId: string): void {
		this.reopened = goalId;
	}

	/** The session's recovered input has run: go on with the goal it opened with, unless that stopped meanwhile. */
	goOn(): void {
		const { goal } = this.host.planning().current;
		if (this.host.isClosed() || goal?.status !== "active" || goal.id !== this.reopened) return;
		this.reopened = undefined;
		this.run = createRun(goal);
		this.host.activityChanged();
		this.arm(this.run, 0);
	}

	/** The plan state changed: a goal that is no longer active ends its run at once, also in the middle of a wait. */
	planningChanged(): void {
		if (this.run?.goal !== undefined && this.activeGoal(this.run) === undefined) this.drop();
	}

	/**
	 * Start a goal in place of an earlier one, or resume the last one without an objective. Resolves once the goal
	 * committed, while the claim of its first turn holds the conversation. What refuses it leaves an earlier goal as
	 * it is.
	 */
	async start(objective?: string): Promise<PlanningState> {
		const assertCurrent = this.host.captureGenerationAssertion();
		assertCurrent();
		if (this.run !== undefined && this.run.goal === undefined) throw new Error("A goal is already starting");
		this.assertStartable();
		this.drop();
		const run = createRun(undefined);
		this.run = run;
		const committed = Promise.withResolvers<PlanningState>();
		const turn = (async () => {
			// An earlier turn may have ended without its events delivered yet: its settlement is not one of this goal.
			await this.host.conversation().waitForIdle();
			if (this.run !== run) throw new Error("The goal was stopped before it started");
			assertCurrent();
			this.assertStartable();
			await this.host.prompting().startTurn(async () => {
				const planning = this.host.planning();
				const state = await (objective === undefined ? planning.resumeGoal() : planning.startGoal(objective));
				run.goal = planning.current.goal;
				this.host.activityChanged();
				committed.resolve(state);
				return this.run === run && state.goal
					? createGoalMessage(formatGoalCheckpoint(state.goal), state.goal)
					: undefined;
			});
		})();
		void this.follow(run, turn);
		turn.catch(committed.reject);
		return committed.promise;
	}

	private assertStartable(): void {
		if (this.host.planning().current.goal?.status === "active") {
			throw new Error("A goal is already active; stop it before you start another");
		}
		if (this.host.conversation().busy || this.host.hasSessionOperationBarrier()) {
			throw new Error("A goal starts only while nothing runs; stop the current run or wait for it to finish");
		}
		if (!this.host.model()) throw new Error(formatNoModelSelectedMessage());
	}

	/**
	 * Stop the active goal, only when it is `goalId` if given. No settlement starts another turn from here on; resolves
	 * once the stop commits. Without a goal to stop it waits for nothing.
	 */
	async stop(goalId?: string): Promise<PlanningState> {
		const planning = this.host.planning();
		const starting = this.run !== undefined && this.run.goal === undefined;
		if (!starting && stoppedGoal(planning.current.goal, goalId) === undefined) return planning.planningState;
		this.drop();
		return planning.stopGoal(goalId);
	}

	/** The user spoke in the turn that runs. */
	userSpoke(): void {
		if (this.run) this.run.userSpoke = true;
	}

	/** A turn settled; `failure` is the error its last response ended with, unless an abort ended the turn. */
	settled(failure: TurnFailure | undefined): void {
		if (this.run?.goal !== undefined) this.turnEnded(this.run, failure);
	}

	/** Count a turn of the goal that ended, or that failed to start, and time the look at the next one. */
	private turnEnded(run: GoalRun, failure: TurnFailure | undefined): void {
		const goal = this.activeGoal(run);
		if (goal === undefined) {
			this.drop();
			return;
		}
		if (goal !== run.goal || run.userSpoke) {
			run.idleTurns = 0;
			run.idleFailure = undefined;
		} else if (failure === undefined || !UNCOUNTED_FAILURES.has(failure.kind)) {
			run.idleTurns++;
			run.idleFailure = failure?.message ?? run.idleFailure;
		}
		run.goal = goal;
		run.userSpoke = false;
		run.failedTurns = failure === undefined ? 0 : run.failedTurns + 1;
		run.turns++;
		run.looks = 0;
		// A goal that ends now has nothing to wait for. Without a wait a timer too: input that arrives with the
		// settlement goes first.
		const waits = run.failedTurns > 0 && run.idleTurns < IDLE_TURNS_MAX;
		this.arm(run, waits ? FAILED_TURN_WAITS_MS[Math.min(run.failedTurns, FAILED_TURN_WAITS_MS.length) - 1]! : 0);
	}

	/** The disposal fence: nothing starts another turn. */
	dispose(): void {
		this.drop();
	}

	private drop(): void {
		const { running } = this;
		this.run = undefined;
		this.reopened = undefined;
		clearTimeout(this.timer);
		this.timer = undefined;
		if (running) this.host.activityChanged();
	}

	/** The goal of `run` as it is now, or undefined when it is no longer the active one. */
	private activeGoal(run: GoalRun): GoalState | undefined {
		const { goal } = this.host.planning().current;
		return !this.host.isClosed() && goal?.status === "active" && goal.id === run.goal?.id ? goal : undefined;
	}

	private arm(run: GoalRun, delayMs: number): void {
		clearTimeout(this.timer);
		// Later turns belong to no client, whoever's turn settled last.
		this.timer = ClientScope.exit(() => setTimeout(() => this.look(run), delayMs));
		this.timer.unref();
	}

	private lookAgain(run: GoalRun): void {
		run.looks++;
		this.arm(run, LOOK_AGAIN_MS);
	}

	/** Start the next turn, unless the goal ended or has to wait. */
	private look(run: GoalRun): void {
		this.timer = undefined;
		const goal = this.activeGoal(run);
		if (goal === undefined) {
			this.drop();
			return;
		}
		// Looked at again rather than left to the next settlement: an extension command holds the conversation too, and
		// ends without a turn.
		const conversation = this.host.conversation();
		if (
			conversation.busy ||
			conversation.queueWakes ||
			this.host.hasSessionOperationBarrier() ||
			!this.host.admissionGate.isOpen ||
			this.host.clientInputs().queueAdmissions.size > 0
		) {
			this.lookAgain(run);
			return;
		}
		if (run.idleTurns >= IDLE_TURNS_MAX) {
			void this.end(run);
			return;
		}
		// A job that finishes starts a turn itself; one that is cancelled does not.
		if (this.host.hasRunningJobs() && run.looks < JOB_WAIT_LOOKS) {
			this.lookAgain(run);
			return;
		}
		const turn = this.host.prompting().startTurn(async () => {
			if (this.run !== run) return undefined;
			// The first turn may have been stopped before it delivered the checkpoint, which alone holds the objective.
			const given = conversation.state.context.messages.some(
				(message) =>
					message.role === "custom" &&
					(message.customType === GOAL_CUSTOM_TYPE || message.customType === PLAN_CHECKPOINT_CUSTOM_TYPE) &&
					typeof message.content === "string" &&
					isCheckpointOfObjective(message.content, goal.objective),
			);
			return given ? createGoalMessage(GOAL_CONTINUE_TEXT) : createGoalMessage(formatGoalCheckpoint(goal), goal);
		});
		void this.follow(run, turn);
	}

	/** Wait for a turn the goal started: when no settlement decided what comes next, look again. */
	private async follow(run: GoalRun, turn: Promise<void>): Promise<void> {
		const { revision } = this.host.admissionGate;
		const { turns } = run;
		let failure: TurnFailure | undefined;
		try {
			await turn;
		} catch (error) {
			if (!(error instanceof TurnMessageWithdrawnError)) {
				failure = { kind: "unknown", message: error instanceof Error ? error.message : String(error) };
			}
			// A message that could not be delivered rejects before its turn settles, which counts the same failure.
			if (run.goal !== undefined) await this.host.conversation().waitForIdle();
		}
		if (this.run !== run) return;
		// The goal did not commit, or the session closed.
		if (run.goal === undefined || this.host.isClosed()) this.drop();
		else if (run.turns !== turns) return;
		else if (failure !== undefined && revision === this.host.admissionGate.revision) this.turnEnded(run, failure);
		else this.lookAgain(run);
	}

	/** End a goal without progress as incomplete, and say why. */
	private async end(run: GoalRun): Promise<void> {
		this.drop();
		const failure = run.idleFailure?.trim();
		const reason = ellipsize(
			`no progress in ${IDLE_TURNS_MAX} turns in a row${failure ? `; the last failure: ${failure}` : ""}`,
			RPC_GOAL_NOTE_MAX_CHARS,
		);
		try {
			const { goal } = await this.host.planning().endGoalIncomplete(reason);
			if (goal === undefined || goal.id !== run.goal?.id) return;
			const text = formatGoalEnd(`The goal ended as incomplete: ${reason}${/[.!?\u2026]$/.test(reason) ? "" : "."}`);
			await this.host.prompting().sendCustomMessage(createGoalMessage(text, goal), undefined, false);
		} catch {
			// The session closed or its branch moved, so the goal is no longer this run's to end.
		}
	}
}
