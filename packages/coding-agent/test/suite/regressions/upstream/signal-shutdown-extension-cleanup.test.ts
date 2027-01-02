// Upstream Pi regression: https://github.com/earendil-works/pi/issues/5080

import chalk from "chalk";
import { afterEach, describe, expect, test, vi } from "vitest";
import { APP_NAME } from "../../../../src/config.ts";
import type { SettingsManager } from "../../../../src/core/settings-manager.ts";
import { createTuiHarness, type TuiHarness, type TuiModeFixture, waitForScreen } from "../../tui-harness.ts";

// On SIGTERM/SIGHUP the graceful shutdown must emit `session_shutdown`
// (the conversation's close) BEFORE touching the terminal. Extension teardown such
// as removing a socket does not write to the tty, so it must not be skipped if
// a later terminal-restore write fails on a dead or stalled terminal. The
// interactive quit path (Ctrl+D, /quit) keeps the opposite order to preserve
// the final TUI frame.

type ModeAccess = {
	settingsManager: SettingsManager;
	shutdown(options?: { fromSignal?: boolean }): Promise<void>;
};

const originalStdoutIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");

class ProcessExitError extends Error {}

const harnesses: TuiHarness[] = [];

function setStdoutIsTTY(value: boolean): void {
	Object.defineProperty(process.stdout, "isTTY", { configurable: true, value });
}

function restoreStdoutIsTTY(): void {
	if (originalStdoutIsTTY) {
		Object.defineProperty(process.stdout, "isTTY", originalStdoutIsTTY);
	} else {
		Reflect.deleteProperty(process.stdout, "isTTY");
	}
}

function getWriteCallback(args: readonly unknown[]): ((error?: Error | null) => void) | undefined {
	for (let index = args.length - 1; index >= 0; index--) {
		const value = args[index];
		if (typeof value === "function") return value as (error?: Error | null) => void;
	}
	return undefined;
}

function completeWrite(...args: unknown[]): boolean {
	getWriteCallback(args)?.();
	return true;
}

async function runShutdown(tui: TuiModeFixture, options?: { fromSignal?: boolean }): Promise<void> {
	try {
		await (tui.mode as unknown as ModeAccess).shutdown(options);
	} catch (error) {
		if (!(error instanceof ProcessExitError)) throw error;
	}
}

async function startFixture(options?: {
	order?: string[];
	programResumeToken?: string;
	profiles?: Record<string, Record<string, never>>;
}): Promise<{ harness: TuiHarness; tui: TuiModeFixture; access: ModeAccess }> {
	const harness = await createTuiHarness({
		...(options?.profiles === undefined ? {} : { globalSettings: { profiles: options.profiles } }),
		extension: (volt) => {
			volt.on("session_shutdown", () => {
				options?.order?.push("session_shutdown");
			});
		},
	});
	harnesses.push(harness);
	const tui = await harness.startMode({
		...(options?.programResumeToken === undefined ? {} : { programResumeToken: options.programResumeToken }),
	});
	if (options?.order) {
		const order = options.order;
		vi.spyOn(tui.terminal, "drainInput").mockImplementation(async () => {
			order.push("drainInput");
		});
		const realStop = tui.terminal.stop.bind(tui.terminal);
		vi.spyOn(tui.terminal, "stop").mockImplementation(() => {
			realStop();
			order.push("stop");
		});
	} else {
		vi.spyOn(tui.terminal, "drainInput").mockImplementation(async () => {});
	}
	return { harness, tui, access: tui.mode as unknown as ModeAccess };
}

describe("InteractiveMode.shutdown ordering (#5080)", () => {
	afterEach(async () => {
		vi.useRealTimers();
		for (const harness of harnesses.splice(0)) await harness.cleanup();
		vi.restoreAllMocks();
		restoreStdoutIsTTY();
	});

	test("signal-triggered shutdown emits session_shutdown before terminal writes", async () => {
		const order: string[] = [];
		const { tui } = await startFixture({ order });
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);

		await runShutdown(tui, { fromSignal: true });

		expect(order).toEqual(["session_shutdown", "drainInput", "stop"]);
	});

	test("signal-triggered shutdown waits for stdout to flush before force-exiting", async () => {
		const baselineErrorListeners = process.stdout.listenerCount("error");
		const { tui } = await startFixture();
		const exit = vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		let completeFlush: (() => void) | undefined;
		vi.spyOn(process.stdout, "write").mockImplementation(((...args: unknown[]) => {
			const callback = getWriteCallback(args);
			if (args[0] === "") {
				completeFlush = () => callback?.();
				return false;
			}
			callback?.();
			return true;
		}) as typeof process.stdout.write);

		const shutdown = runShutdown(tui, { fromSignal: true });
		await vi.waitFor(() => expect(completeFlush).toBeTypeOf("function"));
		expect(exit).not.toHaveBeenCalled();

		completeFlush?.();
		await shutdown;
		expect(exit).toHaveBeenCalledWith(0);
		expect(process.stdout.listenerCount("error")).toBe(baselineErrorListeners);
	});

	test.each(["stdout", "stderr"] as const)("signal-triggered shutdown bounds a stalled %s flush", async (channel) => {
		const stream = process[channel];
		const baselineErrorListeners = stream.listenerCount("error");
		const { tui, access } = await startFixture();
		if (channel === "stderr") {
			vi.spyOn(access.settingsManager, "flush").mockRejectedValue(new Error("Disk full"));
			vi.spyOn(process.stdout, "write").mockImplementation(completeWrite);
		}
		const exit = vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		let flushStarted: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			flushStarted = resolve;
		});
		vi.spyOn(stream, "write").mockImplementation(((...args: unknown[]) => {
			if (args[0] === "") {
				flushStarted?.();
				return false;
			}
			getWriteCallback(args)?.();
			return true;
		}) as typeof stream.write);

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const initialTimerCount = vi.getTimerCount();

		const shutdown = runShutdown(tui, { fromSignal: true });
		await started;
		expect(exit).not.toHaveBeenCalled();
		expect(stream.listenerCount("error")).toBe(baselineErrorListeners + 1);

		await vi.advanceTimersByTimeAsync(999);
		expect(exit).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await shutdown;

		expect(exit).toHaveBeenCalledExactlyOnceWith(channel === "stderr" ? 1 : 0);
		expect(stream.listenerCount("error")).toBe(baselineErrorListeners);
		expect(vi.getTimerCount()).toBe(initialTimerCount);
	});

	test("interactive quit stops the TUI before emitting session_shutdown", async () => {
		const order: string[] = [];
		const { tui } = await startFixture({ order });
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);

		await runShutdown(tui);

		expect(order).toEqual(["drainInput", "stop", "session_shutdown"]);
	});

	test("interactive quit prints a resume hint for persisted sessions", async () => {
		const order: string[] = [];
		const { tui } = await startFixture({ order });
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const stdoutWrite = vi
			.spyOn(process.stdout, "write")
			.mockImplementation(completeWrite as typeof process.stdout.write);
		setStdoutIsTTY(true);
		const sessionId = tui.store.conversation;

		await runShutdown(tui);

		expect(order).toEqual(["drainInput", "stop", "session_shutdown"]);
		expect(stdoutWrite).toHaveBeenCalledWith(
			`${chalk.dim("To resume this session:")} ${APP_NAME} --session ${sessionId}\n`,
		);
	});

	test("signal-triggered shutdown does not print a resume hint", async () => {
		const { tui } = await startFixture();
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const stdoutWrite = vi
			.spyOn(process.stdout, "write")
			.mockImplementation(completeWrite as typeof process.stdout.write);
		setStdoutIsTTY(true);

		await runShutdown(tui, { fromSignal: true });

		for (const call of stdoutWrite.mock.calls) {
			expect(call[0]).not.toContain("To resume this session:");
		}
	});

	test("interactive quit clears the terminal's resume command and names the profile in the hint", async () => {
		const token = "resume-token-5080";
		const { tui } = await startFixture({ programResumeToken: token, profiles: { work: {} } });
		await tui.submit("/profile work");
		await waitForScreen(tui, "Profile: work.");
		await vi.waitFor(() => {
			expect(tui.terminal.programResumeReports.length).toBeGreaterThan(0);
		});

		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const stdoutWrite = vi
			.spyOn(process.stdout, "write")
			.mockImplementation(completeWrite as typeof process.stdout.write);
		setStdoutIsTTY(true);
		const sessionId = tui.store.conversation;

		await runShutdown(tui);
		await tui.terminal.flush();

		expect(tui.terminal.programResumeReports.at(-1)).toMatch(/:clear=1:mac=/);
		expect(stdoutWrite).toHaveBeenCalledWith(
			`${chalk.dim("To resume this session:")} ${APP_NAME} --profile work --session ${sessionId}\n`,
		);
	});

	test("signal-triggered shutdown leaves the terminal's resume command", async () => {
		const token = "resume-token-5080";
		const { tui } = await startFixture({ programResumeToken: token });
		await vi.waitFor(() => {
			expect(tui.terminal.programResumeReports.length).toBeGreaterThan(0);
		});
		const reportsBefore = tui.terminal.programResumeReports.length;

		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);

		await runShutdown(tui, { fromSignal: true });
		await tui.terminal.flush();

		expect(tui.terminal.programResumeReports.length).toBe(reportsBefore);
	});

	test("re-entrant shutdown is a no-op", async () => {
		const { harness, tui } = await startFixture();
		const disposeSpy = vi.spyOn(harness.connector, "dispose");
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);

		await Promise.all([runShutdown(tui, { fromSignal: true }), runShutdown(tui, { fromSignal: true })]);
		await runShutdown(tui, { fromSignal: true });

		expect(disposeSpy).toHaveBeenCalledTimes(1);
		expect(harness.events.filter((event) => event.type === "session_shutdown")).toHaveLength(1);
	});
});
