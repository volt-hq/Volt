/**
 * A single-file extension that records each `session_start` and
 * `session_shutdown` it hears, with its session, in order. The records are on
 * `globalThis` (its module may load more than once in a process), so a test
 * reads what a daemon's in-process workers heard.
 */

import type { ExtensionAPI } from "../../src/core/extensions/types.ts";

export const manifest = {
	id: "session-lifetime-recorder",
	displayName: "Session lifetime recorder",
} as const;

const STATE = Symbol.for("volt.test.sessionLifetimes");
type Lifetimes = Map<string, Array<"start" | "shutdown">>;

/** What the extension heard of each session, by its id. */
export function sessionLifetimes(): Lifetimes {
	const global = globalThis as { [STATE]?: Lifetimes };
	global[STATE] ??= new Map();
	return global[STATE];
}

export default function sessionLifetimeExtension(volt: ExtensionAPI): void {
	const record = (sessionId: string, event: "start" | "shutdown"): void => {
		sessionLifetimes().set(sessionId, [...(sessionLifetimes().get(sessionId) ?? []), event]);
	};
	volt.on("session_start", (_event, ctx) => record(ctx.sessionManager.getSessionId(), "start"));
	volt.on("session_shutdown", (_event, ctx) => record(ctx.sessionManager.getSessionId(), "shutdown"));
}
