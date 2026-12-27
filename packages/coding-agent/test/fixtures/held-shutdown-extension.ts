/**
 * A single-file extension whose `session_shutdown` handler does not settle
 * while a test holds it, and which records the session id of each. The gate
 * and the record are on `globalThis` (its module may load more than once in a
 * process), so a test holds and opens the gate, and reads the record, for the
 * conversations of a daemon's in-process worker.
 */

import type { ExtensionAPI } from "../../src/core/extensions/types.ts";

export const manifest = {
	id: "held-shutdown",
	displayName: "Held shutdown",
} as const;

const GATE = Symbol.for("volt.test.heldShutdown");
const RECORD = Symbol.for("volt.test.shutdowns");
const gated = globalThis as { [GATE]?: Promise<void>; [RECORD]?: string[] };

/** Hold every conversation's `session_shutdown` handler from now on, until the returned function runs. */
export function holdShutdowns(): () => void {
	const { promise, resolve } = Promise.withResolvers<void>();
	gated[GATE] = promise;
	return resolve;
}

/** The session id of every `session_shutdown` so far, in order. */
export function shutdownRecord(): string[] {
	gated[RECORD] ??= [];
	return gated[RECORD];
}

export default function heldShutdownExtension(volt: ExtensionAPI): void {
	volt.on("session_shutdown", (_event, ctx) => {
		shutdownRecord().push(ctx.sessionManager.getSessionId());
		return gated[GATE];
	});
}
