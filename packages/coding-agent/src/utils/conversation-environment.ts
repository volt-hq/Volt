import { AsyncLocalStorage } from "node:async_hooks";
import type { WorkerSpawnSpec } from "../daemon/control-protocol.ts";

type TerminalEnvironment = NonNullable<Extract<WorkerSpawnSpec, { origin: "tui" }>["terminalEnv"]>;

// The worker starts without these IDs. Re-enter the opener's scope for every
// relay (including reconnects and phones), regardless of who attached.
const terminal = new AsyncLocalStorage<TerminalEnvironment | undefined>();

export function withConversationEnvironment<T>(spec: WorkerSpawnSpec, run: () => T): T {
	return terminal.run(spec.origin === "tui" && spec.terminalEnv ? Object.freeze(spec.terminalEnv) : undefined, run);
}

/** Stable identity for the group's lifetime, including across relay changes. */
export function terminalEnvironment(): TerminalEnvironment | undefined {
	return terminal.getStore();
}

/** Capture only terminal ownership, never the invoking client's authority or cancellation scope. */
export function bindConversationEnvironment<Args extends unknown[], Result>(
	callback: (...args: Args) => Result,
	owner = terminal.getStore(),
): (...args: Args) => Result {
	return (...args) => terminal.run(owner, callback, ...args);
}

/** A subprocess may inherit the IDs of this conversation only. Never mutate process.env. */
export function conversationEnvironment(): NodeJS.ProcessEnv {
	const ids = terminal.getStore();
	return ids === undefined ? process.env : { ...process.env, ...ids };
}
