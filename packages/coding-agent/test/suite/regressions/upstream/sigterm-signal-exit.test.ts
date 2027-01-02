// Upstream Pi regression: https://github.com/earendil-works/pi/issues/5724

import { afterEach, describe, expect, test, vi } from "vitest";
import { createTuiHarness, type TuiHarness } from "../../tui-harness.ts";

// `proper-lockfile` installs `signal-exit`, whose signal listener re-sends
// SIGTERM/SIGHUP when it observes no other process listeners during the same
// signal dispatch. InteractiveMode must therefore keep its signal handlers
// registered until async terminal cleanup has completed.

type ModeAccess = {
	registerSignalHandlers(): void;
	unregisterSignalHandlers(): void;
	shutdown(options?: { fromSignal?: boolean }): Promise<void>;
};

class ProcessExitError extends Error {}

const harnesses: TuiHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	vi.restoreAllMocks();
});

describe("InteractiveMode SIGTERM shutdown with signal-exit (#5724)", () => {
	test("keeps signal handlers registered while signal-triggered cleanup is pending", async () => {
		const harness = await createTuiHarness();
		harnesses.push(harness);
		const tui = await harness.startMode();
		const access = tui.mode as unknown as ModeAccess;

		const baselineSigterm = process.listenerCount("SIGTERM");
		access.registerSignalHandlers();
		expect(process.listenerCount("SIGTERM")).toBe(baselineSigterm + 1);

		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);

		const order: string[] = [];
		const gate = Promise.withResolvers<void>();
		const realDispose = harness.connector.dispose.bind(harness.connector);
		vi.spyOn(harness.connector, "dispose").mockImplementation(async (options) => {
			order.push("dispose");
			await gate.promise;
			await realDispose(options);
		});
		vi.spyOn(tui.terminal, "drainInput").mockImplementation(async () => {
			order.push("drainInput");
		});
		const realStop = tui.terminal.stop.bind(tui.terminal);
		vi.spyOn(tui.terminal, "stop").mockImplementation(() => {
			realStop();
			order.push("stop");
		});

		try {
			const shutdownPromise = access.shutdown({ fromSignal: true }).catch((error) => {
				if (!(error instanceof ProcessExitError)) throw error;
			});
			await vi.waitFor(() => {
				expect(order).toEqual(["dispose"]);
			});

			expect(process.listenerCount("SIGTERM")).toBe(baselineSigterm + 1);

			gate.resolve();
			await shutdownPromise;

			expect(order).toEqual(["dispose", "drainInput", "stop"]);
			expect(process.listenerCount("SIGTERM")).toBe(baselineSigterm);
		} finally {
			access.unregisterSignalHandlers();
		}
	});
});
