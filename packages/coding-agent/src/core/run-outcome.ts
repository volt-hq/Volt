/**
 * How a run or a goal ended, and whether a run left a plan waiting on the
 * user: the rules the TUI (program status, turn-done alert) and the daemon's
 * phone push share, so the terminal and the phone give the same answer about
 * the same turn or goal.
 * Each surface keeps its own transport and wording.
 */

import type { StopReason } from "@hansjm10/volt-ai";
import type { GoalState } from "./goal.ts";
import type { PlanningState } from "./planning.ts";

export type RunOutcome = "completed" | "failed" | "aborted";

/**
 * How a run ended, from its last assistant message's stop reason: `error` is
 * failed, `aborted` is aborted, anything else completed. A run with no
 * assistant message (`undefined`) completed.
 */
export function runOutcome(stopReason: StopReason | undefined): RunOutcome {
	if (stopReason === "error") return "failed";
	if (stopReason === "aborted") return "aborted";
	return "completed";
}

/**
 * Whether a plan waits for the user's approval: its phase is `ready`, in
 * either mode. Switching to Build mode keeps a ready plan ready, and it can
 * still be approved, changed, or handed off from there, so the mode does not
 * decide it.
 */
export function planReady(planning: PlanningState): boolean {
	return planning.plan?.phase === "ready";
}

/** An end the user is told of. */
export type AnnouncedGoalEnd = "complete" | "incomplete";
export type GoalEnd = AnnouncedGoalEnd | "stopped";

/**
 * How goal `goalId`, active before, ended; undefined while it is active. One
 * that was dropped or replaced counts as stopped. Nothing announces a stopped
 * goal: the user did it, as with an aborted run.
 */
export function goalEnd(
	{ goal }: { readonly goal?: Readonly<Pick<GoalState, "id" | "status">> | undefined },
	goalId: string,
): GoalEnd | undefined {
	if (goal?.id !== goalId) return "stopped";
	return goal.status === "active" ? undefined : goal.status;
}
