import { AsyncLocalStorage } from "node:async_hooks";
import type { Terminal } from "@hansjm10/volt-tui";

/** How a program that had the terminal to itself ended. */
export type ForegroundOutcome = "failed" | "succeeded" | "not started";

/** Local process operations that belong to exactly one terminal. */
export interface TerminalView {
	readonly terminal: Terminal;
	readonly env: NodeJS.ProcessEnv;
	readonly disconnected: AbortSignal;
	readonly finished: Promise<void>;
	finish(status: number): void;
	/** Give the terminal to a program and its arguments, or suspend Volt when there are none. */
	foreground(launch?: readonly string[]): Promise<ForegroundOutcome>;
}

export const views = new AsyncLocalStorage<TerminalView>();

export function terminalView(): TerminalView | undefined {
	return views.getStore();
}
