import { AsyncLocalStorage } from "node:async_hooks";

interface TerminalContext {
	readonly env: NodeJS.ProcessEnv;
	readonly values: Map<symbol, unknown>;
}
const scope = new AsyncLocalStorage<TerminalContext>();

/** A renderer, its input callbacks and its asynchronous work share one terminal. */
export function withTerminalContext<T>(env: NodeJS.ProcessEnv, run: () => T): T {
	return scope.run({ env, values: new Map() }, run);
}

export function terminalEnv(): NodeJS.ProcessEnv {
	return scope.getStore()?.env ?? process.env;
}

/** Keep the process default for standalone renderers and a fresh value per hosted view. */
export function terminalLocal<T>(create: () => T): () => T {
	const key = Symbol();
	const fallback = create();
	return () => {
		const values = scope.getStore()?.values;
		if (!values) return fallback;
		if (!values.has(key)) values.set(key, create());
		return values.get(key) as T;
	};
}
