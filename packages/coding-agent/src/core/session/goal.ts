/**
 * Keeps a goal going ({@link SessionGoal}): starts its first turn, and another
 * each time one settles while the goal is active. Each is an ordinary turn a
 * host message starts, so that stopping, retries, overflow recovery, and
 * compaction work as they do for a prompt. The goal ends when it finishes,
 * makes no progress, or is stopped. Only a goal this runtime started or resumed
 * itself is kept going.
 */

import type { AdmissionGate, AgentTool, Conversation } from "@hansjm10/volt-agent-core";
import type { Api, Model } from "@hansjm10/volt-ai";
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
}

/** The goal this runtime keeps going. */
interface GoalRun {
	/** The goal as the last settled turn left it, undefined until it commits. Every commit replaces the object. */
	goal: GoalState | undefined;
	/** Whether the user spoke since the last settlement. */
	userSpoke: boolean;
	/** Turns in a row without progress. */
	idleTurns: number;
	/** Looks since the last settlement that started no turn, a second apart. */
	looks: number;
}

export class SessionGoal {
	private readonly host: SessionGoalHost;
	/** Dropped as soon as the goal stops or ends, so that nothing starts another turn while that commits. */
	private run: GoalRun | undefined;
	/** The next look at whether a turn can start. */
	private timer: NodeJS.Timeout | undefined;

	constructor(host: SessionGoalHost) {
		this.host = host;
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
		const run: GoalRun = { goal: undefined, userSpoke: false, idleTurns: 0, looks: 0 };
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
				committed.resolve(state);
				return this.run === run && state.goal ? createGoalMessage(formatGoalCheckpoint(state.goal)) : undefined;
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
	settled(failure: string | undefined): void {
		const { run } = this;
		if (run?.goal === undefined) return;
		const goal = this.activeGoal(run);
		if (goal === undefined) {
			this.drop();
			return;
		}
		if (failure !== undefined) {
			void this.fail(run, failure);
			return;
		}
		run.idleTurns = goal !== run.goal || run.userSpoke ? 0 : run.idleTurns + 1;
		run.goal = goal;
		run.userSpoke = false;
		run.looks = 0;
		// A timer without a wait too: input that arrives with the settlement goes first.
		this.arm(run, 0);
	}

	/** The disposal fence: nothing starts another turn. */
	dispose(): void {
		this.drop();
	}

	private drop(): void {
		this.run = undefined;
		clearTimeout(this.timer);
		this.timer = undefined;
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
			const reason = `no progress in ${IDLE_TURNS_MAX} turns in a row`;
			void this.end(run, `The goal ended as incomplete: ${reason}.`, (planning) =>
				planning.endGoalIncomplete(reason),
			);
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
			return given ? createGoalMessage(GOAL_CONTINUE_TEXT, false) : createGoalMessage(formatGoalCheckpoint(goal));
		});
		void this.follow(run, turn);
	}

	/** Wait for a turn the goal started: when no settlement decided what comes next, look again. */
	private async follow(run: GoalRun, turn: Promise<void>): Promise<void> {
		const { revision } = this.host.admissionGate;
		let failure: string | undefined;
		try {
			await turn;
		} catch (error) {
			if (!(error instanceof TurnMessageWithdrawnError)) {
				failure = error instanceof Error ? error.message : String(error);
			}
		}
		if (this.run !== run) return;
		// The goal did not commit, or the session closed.
		if (run.goal === undefined || this.host.isClosed()) this.drop();
		else if (failure !== undefined && revision === this.host.admissionGate.revision) await this.fail(run, failure);
		else if (this.timer === undefined) this.lookAgain(run);
	}

	/** Stop a goal whose turn failed. */
	private fail(run: GoalRun, failure: string): Promise<void> {
		const reason = ellipsize(failure.trim(), RPC_GOAL_NOTE_MAX_CHARS);
		return this.end(run, `The goal stopped because its turn failed: ${reason}`, (planning) =>
			planning.stopGoal(run.goal?.id),
		);
	}

	/** End the run, commit what becomes of its goal, and show `what` happened. */
	private async end(
		run: GoalRun,
		what: string,
		commit: (planning: SessionPlanning) => Promise<PlanningState>,
	): Promise<void> {
		this.drop();
		if (this.activeGoal(run) === undefined) return;
		try {
			const { goal } = await commit(this.host.planning());
			if (goal?.id !== run.goal?.id) return;
			await this.host.prompting().sendCustomMessage(createGoalMessage(formatGoalEnd(what)), undefined, false);
		} catch {
			// The session closed or its branch moved, so the goal is no longer this run's to end.
		}
	}
}
