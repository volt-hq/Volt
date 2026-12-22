/**
 * A single-file extension whose `session_shutdown` handler does not settle
 * while a test holds it. The gate is on `globalThis` (its module may load more
 * than once in a process), so a test holds and opens it for the conversations
 * of a daemon's in-process worker.
 */

import type { ExtensionAPI } from "../../src/core/extensions/types.ts";

export const manifest = {
	id: "held-shutdown",
	displayName: "Held shutdown",
} as const;

const GATE = Symbol.for("volt.test.heldShutdown");
const gated = globalThis as { [GATE]?: Promise<void> };

/** Hold every conversation's `session_shutdown` handler from now on, until the returned function runs. */
export function holdShutdowns(): () => void {
	const { promise, resolve } = Promise.withResolvers<void>();
	gated[GATE] = promise;
	return resolve;
}

export default function heldShutdownExtension(volt: ExtensionAPI): void {
	volt.on("session_shutdown", () => gated[GATE]);
}
