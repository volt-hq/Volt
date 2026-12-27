/**
 * A single-file extension that does not finish loading while a test holds it,
 * so the conversation that loads it stays opening. The gate is on `globalThis`
 * (its module may load more than once in a process), so a test holds and opens
 * it for the conversations of a daemon's in-process worker.
 */

export const manifest = {
	id: "held-load",
	displayName: "Held load",
} as const;

interface Gate {
	readonly opened: Promise<void>;
	waiting: number;
}

const GATE = Symbol.for("volt.test.heldLoad");
const gated = globalThis as { [GATE]?: Gate };

/** The loads a test holds. */
export interface HeldLoads {
	/** How many loads wait. */
	readonly waiting: number;
	/** Let the loads that wait, and every later one, finish. */
	release(): void;
	/** Fail the loads that wait with `error`; later ones finish. */
	fail(error: Error): void;
}

/** Hold every conversation's load of this extension from now on. */
export function holdLoads(): HeldLoads {
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	void promise.catch(() => undefined);
	const gate: Gate = { opened: promise, waiting: 0 };
	gated[GATE] = gate;
	const open = (): void => {
		if (gated[GATE] === gate) gated[GATE] = undefined;
	};
	return {
		get waiting() {
			return gate.waiting;
		},
		release() {
			open();
			resolve();
		},
		fail(error) {
			open();
			reject(error);
		},
	};
}

export default async function heldLoadExtension(): Promise<void> {
	const gate = gated[GATE];
	if (gate === undefined) return;
	gate.waiting++;
	try {
		await gate.opened;
	} finally {
		gate.waiting--;
	}
}
