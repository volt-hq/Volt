import { AsyncLocalStorage } from "node:async_hooks";
import type { Terminal } from "@hansjm10/volt-tui";

/** Local process operations that belong to exactly one terminal. */
export interface TerminalView {
	readonly terminal: Terminal;
	readonly env: NodeJS.ProcessEnv;
	readonly disconnected: AbortSignal;
	readonly finished: Promise<void>;
	finish(status: number): void;
	foreground(draft?: string): Promise<boolean>;
}

export const views = new AsyncLocalStorage<TerminalView>();

export function terminalView(): TerminalView | undefined {
	return views.getStore();
}
