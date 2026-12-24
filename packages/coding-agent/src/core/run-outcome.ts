/**
 * How a run ended and whether it left a plan waiting on the user: the rules
 * the TUI (program status, turn-done alert) and the daemon's phone push share,
 * so the terminal and the phone give the same answer about the same turn.
 * Each surface keeps its own transport and wording.
 */

import type { StopReason } from "@hansjm10/volt-ai";
import { goalActive } from "./goal.ts";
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

/**
 * Whether another turn follows by itself, at once or after a wait: a goal is
 * active. Its turns are steps of one run, so nothing is done yet when one of
 * them ends.
 */
export function goalContinues(planning: PlanningState): boolean {
	return goalActive(planning);
}
