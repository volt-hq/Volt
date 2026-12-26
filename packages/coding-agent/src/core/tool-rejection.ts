/**
 * Tool calls the agent can correct. A tool that refuses a call as the agent
 * wrote it (text too long, a stale revision, steps out of order) throws
 * `ToolRejectionError`: nothing happened, and the message says what to change.
 * The agent reads the message as the call's error result and tries again, so
 * the refusal is the agent's to act on, not the user's. Clients therefore do
 * not show a rejected call until the tool has rejected several in a row, which
 * is when the agent is not correcting itself.
 *
 * Any other error a tool throws is a failure the agent cannot fix by
 * rewriting the call, and clients show it as before.
 */

/** Thrown by a tool's `execute` to refuse a call the agent can correct and retry; `message` tells the agent how. */
export class ToolRejectionError extends Error {
	/** Marks a rejection for `isToolRejectionError`. */
	readonly toolRejection = true;

	constructor(message: string) {
		super(message);
		this.name = "ToolRejectionError";
	}
}

/**
 * Whether `error` is a `ToolRejectionError`. An extension may load its own
 * copy of this module, whose class is not this one, so the error's mark
 * decides, not its class.
 */
export function isToolRejectionError(error: unknown): error is ToolRejectionError {
	return error instanceof Error && (error as { toolRejection?: unknown }).toolRejection === true;
}

/** The `details` of a rejected call's error result: how many calls in a row the tool has now rejected, this one included. */
export interface ToolRejectionDetails {
	rejection: { consecutive: number };
}

/** The consecutive rejection from which clients show a rejected call. */
export const TOOL_REJECTIONS_SHOWN_FROM = 3;

/**
 * The rejection a call's result details record, when they are exactly a rejection's. The `path` the session adds to
 * the details of every `read`, `write`, and `edit` call does not count.
 */
export function toolRejectionOf(details: unknown): ToolRejectionDetails["rejection"] | undefined {
	if (typeof details !== "object" || details === null || Array.isArray(details)) return undefined;
	const keys = Object.keys(details).filter((key) => key !== "path");
	const rejection = (details as { rejection?: unknown }).rejection;
	if (keys.length !== 1 || typeof rejection !== "object" || rejection === null) return undefined;
	const consecutive = (rejection as { consecutive?: unknown }).consecutive;
	return Number.isSafeInteger(consecutive) && (consecutive as number) >= 1
		? { consecutive: consecutive as number }
		: undefined;
}

/** Whether clients leave out a call that ended with `details` as an error: a rejection the agent may still correct. */
export function isCorrectableRejection(details: unknown): boolean {
	const rejection = toolRejectionOf(details);
	return rejection !== undefined && rejection.consecutive < TOOL_REJECTIONS_SHOWN_FROM;
}
