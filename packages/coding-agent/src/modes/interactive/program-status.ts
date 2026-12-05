/**
 * The TUI's program status (OSC 7501): what the terminal shows of Volt while
 * the user looks elsewhere. It follows the TUI's store and the host requests
 * the TUI shows; the TUI writes it through `TUI.setProgramStatus`, and its
 * OSC 9;4 progress state (`terminalProgressOf`) through `TUI.setTerminalProgress`.
 */

import type { StopReason } from "@hansjm10/volt-ai";
import type { HostRequest, WorkOutcome } from "@hansjm10/volt-protocol";
import type { ProgramStatus, ProgramStatusBlockedKind, TerminalProgress } from "@hansjm10/volt-tui";
import { runOutcome } from "../../core/run-outcome.ts";

/** The `app` every report carries. */
export const PROGRAM_STATUS_APP = "volt";

/** How the last run of the shown conversation ended, while nothing ran since: an interrupted run leaves none. */
export type ProgramStatusOutcome = "done" | "error";

/** The conversation the TUI shows: whether a run, compaction, or work is active, and how the last run ended. */
export interface ProgramStatusShown {
	readonly working: boolean;
	readonly outcome: ProgramStatusOutcome | undefined;
}

export interface ProgramStatusInput {
	/** The kinds of the host requests that wait on the user. */
	readonly blocked: Iterable<ProgramStatusBlockedKind>;
	/** The shown conversation; undefined before the first one shows, while the client moves, and while it reconnects. */
	readonly shown: ProgramStatusShown | undefined;
	/** The status last computed while a conversation showed. */
	readonly held: ProgramStatus | undefined;
}

const BLOCKED_PRECEDENCE: readonly ProgramStatusBlockedKind[] = ["permission", "auth", "question"];

/**
 * The status to report: blocked while a host request waits on the user (an
 * approval before a sign-in, a sign-in before a question), else, while a
 * conversation shows, working, then how its last run ended, then idle; while
 * none shows, what was reported last stands.
 */
export function programStatus(input: ProgramStatusInput): ProgramStatus | undefined {
	const blocked = new Set(input.blocked);
	const kind = BLOCKED_PRECEDENCE.find((candidate) => blocked.has(candidate));
	if (kind !== undefined) return { state: "blocked", kind, app: PROGRAM_STATUS_APP };
	if (input.shown === undefined) return input.held;
	if (input.shown.working) return { state: "working", app: PROGRAM_STATUS_APP };
	return { state: input.shown.outcome ?? "idle", app: PROGRAM_STATUS_APP };
}

/**
 * The OSC 9;4 progress state of `status`: paused while blocked on the user,
 * indeterminate while working, error after a failed run; nothing while idle
 * or done, or with no status.
 */
export function terminalProgressOf(status: ProgramStatus | undefined): TerminalProgress | undefined {
	switch (status?.state) {
		case "blocked":
			return "paused";
		case "working":
			return "indeterminate";
		case "error":
			return "error";
		default:
			return undefined;
	}
}

/** How a run ended ({@link runOutcome}), from its last assistant message's stop reason: an interrupted run leaves no outcome. */
export function programStatusOutcome(stopReason: StopReason | undefined): ProgramStatusOutcome | undefined {
	switch (runOutcome(stopReason)) {
		case "completed":
			return "done";
		case "failed":
			return "error";
		case "aborted":
			return undefined;
	}
}

/**
 * How work (a review, job, or subagent) ended, as a run's outcome: cancelled
 * work leaves none, like an interrupted run.
 */
export function workRunOutcome(outcome: WorkOutcome): ProgramStatusOutcome | undefined {
	if (outcome === "cancelled") return undefined;
	return outcome === "completed" ? "done" : "error";
}

/**
 * What a host request the TUI shows blocks on: approval for `approval` and
 * `confirm`; a sign-in for `provider_auth` and for an `input` asked while
 * the TUI signs in (`signingIn`); an answer for the other questions. MCP
 * authorization and `editor_text`, which the TUI does not show, block on
 * nothing.
 */
export function blockedKindOf(request: HostRequest, signingIn: boolean): ProgramStatusBlockedKind | undefined {
	switch (request.kind) {
		case "approval":
		case "confirm":
			return "permission";
		case "provider_auth":
			return "auth";
		case "input":
			return signingIn ? "auth" : "question";
		case "select":
		case "editor":
		case "form":
		case "dialog":
		case "user_input":
			return "question";
		default:
			return undefined;
	}
}
