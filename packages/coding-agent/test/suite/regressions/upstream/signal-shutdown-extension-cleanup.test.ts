// Upstream Pi regression: https://github.com/earendil-works/pi/issues/5080

import { join } from "node:path";
import type { ConversationInfo } from "@hansjm10/volt-protocol";
import chalk from "chalk";
import { afterEach, describe, expect, test, vi } from "vitest";
import { APP_NAME } from "../../../../src/config.ts";
import { InteractiveMode } from "../../../../src/modes/interactive/interactive-mode.ts";

// On SIGTERM/SIGHUP the graceful shutdown must emit `session_shutdown`
// (the conversation's close) BEFORE touching the terminal. Extension teardown such
// as removing a socket does not write to the tty, so it must not be skipped if
// a later terminal-restore write fails on a dead or stalled terminal. The
// interactive quit path (Ctrl+D, /quit) keeps the opposite order to preserve
// the final TUI frame.

type ShutdownThis = {
	isShuttingDown: boolean;
	disposeRuntimeHost: () => Promise<void>;
	leaveWorkViews: () => void;
	flushOutput: (stream: NodeJS.WritableStream) => Promise<void>;
	writeExitError: (text: string) => void;
	unregisterSignalHandlers: () => void;
	/** Closes the conversation, then hands the session back to the daemon. */
	connector: { stopServing: () => void; dispose: () => Promise<void> };
	ui: {
		terminal: { drainInput: (ms: number) => Promise<void> };
		/** Clears the resume command the TUI reported to the terminal (OSC 7577). */
		setProgramResume: (resume: undefined) => void;
	};
	programResumeFinal: boolean;
	/** The settings catalog: the resume hint names its profile. */
	catalogs: { settings: { profile: string } | undefined };
	stop: () => void;
	settingsManager: { rememberActiveProfile: () => void; flush: () => Promise<void> };
	/** The TUI's client connected; where the conversation's log lives comes through it. */
	connected: boolean;
	sessions: { info: () => Promise<ConversationInfo> };
	closeLspTrace: () => Promise<void>;
	cleanupAllScratchDirectories: () => void;
};

type InteractiveModePrototypeWithShutdown = {
	disposeRuntimeHost(this: ShutdownThis): Promise<void>;
	flushOutput(this: ShutdownThis, stream: NodeJS.WritableStream): Promise<void>;
	writeExitError(this: ShutdownThis, text: string): void;
	shutdown(this: ShutdownThis, options?: { fromSignal?: boolean }): Promise<void>;
};

const interactiveModePrototype = InteractiveMode.prototype as unknown;
const originalStdoutIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");

class ProcessExitError extends Error {}

/** Where the conversation's log lives, as the `conversation_info` query answers: stored, or in memory. */
function conversationInfo(options: { persisted?: boolean } = {}): ConversationInfo {
	return {
		id: "test-session",
		cwd: process.cwd(),
		projectTrusted: true,
		sessionDir: join(process.cwd(), "volt-sessions"),
		persisted: options.persisted ?? false,
		defaultSessionDir: true,
	};
}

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

function createContext(order: string[], info = conversationInfo()): ShutdownThis {
	return {
		isShuttingDown: false,
		disposeRuntimeHost: (interactiveModePrototype as InteractiveModePrototypeWithShutdown).disposeRuntimeHost,
		leaveWorkViews: vi.fn(),
		flushOutput: (interactiveModePrototype as InteractiveModePrototypeWithShutdown).flushOutput,
		writeExitError: (interactiveModePrototype as InteractiveModePrototypeWithShutdown).writeExitError,
		unregisterSignalHandlers: vi.fn(),
		connector: {
			stopServing: vi.fn(),
			dispose: vi.fn(async () => {
				order.push("dispose");
			}),
		},
		ui: {
			terminal: {
				drainInput: vi.fn(async () => {
					order.push("drainInput");
				}),
			},
			setProgramResume: vi.fn(() => {
				order.push("clearResume");
			}),
		},
		programResumeFinal: false,
		catalogs: { settings: undefined },
		stop: vi.fn(() => {
			order.push("stop");
		}),
		settingsManager: {
			rememberActiveProfile: vi.fn(),
			flush: vi.fn(async () => {}),
		},
		connected: true,
		sessions: { info: async () => info },
		closeLspTrace: vi.fn(async () => {}),
		cleanupAllScratchDirectories: vi.fn(),
	};
}

async function callShutdown(context: ShutdownThis, options?: { fromSignal?: boolean }): Promise<void> {
	try {
		await (interactiveModePrototype as InteractiveModePrototypeWithShutdown).shutdown.call(context, options);
	} catch (error) {
		if (!(error instanceof ProcessExitError)) throw error;
	}
}

function getStdoutWriteCallback(args: readonly unknown[]): ((error?: Error | null) => void) | undefined {
	for (let index = args.length - 1; index >= 0; index--) {
		const value = args[index];
		if (typeof value === "function") return value as (error?: Error | null) => void;
	}
	return undefined;
}

function completeStdoutWrite(...args: unknown[]): boolean {
	getStdoutWriteCallback(args)?.();
	return true;
}

describe("InteractiveMode.shutdown ordering (#5080)", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		restoreStdoutIsTTY();
	});

	test("signal-triggered shutdown emits session_shutdown before terminal writes", async () => {
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const order: string[] = [];
		const context = createContext(order);

		await callShutdown(context, { fromSignal: true });

		expect(order).toEqual(["dispose", "drainInput", "stop"]);
		expect(context.isShuttingDown).toBe(true);
	});

	test("signal-triggered shutdown waits for stdout to flush before force-exiting", async () => {
		const exit = vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const initialErrorListenerCount = process.stdout.listenerCount("error");
		let completeFlush: (() => void) | undefined;
		vi.spyOn(process.stdout, "write").mockImplementation(((...args: unknown[]) => {
			const callback = getStdoutWriteCallback(args);
			if (args[0] === "") {
				completeFlush = () => callback?.();
				return false;
			}
			callback?.();
			return true;
		}) as typeof process.stdout.write);
		const context = createContext([]);

		const shutdown = callShutdown(context, { fromSignal: true });
		await vi.waitFor(() => expect(completeFlush).toBeTypeOf("function"));
		expect(exit).not.toHaveBeenCalled();

		completeFlush?.();
		await shutdown;
		expect(exit).toHaveBeenCalledWith(0);
		expect(process.stdout.listenerCount("error")).toBe(initialErrorListenerCount);
	});

	test.each(["stdout", "stderr"] as const)("signal-triggered shutdown bounds a stalled %s flush", async (channel) => {
		vi.useFakeTimers();
		const stream = process[channel];
		const context = createContext([]);
		if (channel === "stderr") {
			context.settingsManager.flush = vi.fn().mockRejectedValue(new Error("Disk full"));
			vi.spyOn(process.stdout, "write").mockImplementation(completeStdoutWrite);
		}
		const exit = vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const initialErrorListenerCount = stream.listenerCount("error");
		const initialTimerCount = vi.getTimerCount();
		let flushStarted: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			flushStarted = resolve;
		});
		vi.spyOn(stream, "write").mockImplementation(((...args: unknown[]) => {
			if (args[0] === "") {
				flushStarted?.();
				return false;
			}
			getStdoutWriteCallback(args)?.();
			return true;
		}) as typeof stream.write);

		const shutdown = callShutdown(context, { fromSignal: true });
		await started;
		expect(exit).not.toHaveBeenCalled();
		expect(stream.listenerCount("error")).toBe(initialErrorListenerCount + 1);

		await vi.advanceTimersByTimeAsync(999);
		expect(exit).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await shutdown;

		expect(exit).toHaveBeenCalledExactlyOnceWith(channel === "stderr" ? 1 : 0);
		expect(stream.listenerCount("error")).toBe(initialErrorListenerCount);
		expect(vi.getTimerCount()).toBe(initialTimerCount);
	});

	test("interactive quit stops the TUI before emitting session_shutdown", async () => {
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const order: string[] = [];
		const context = createContext(order);

		await callShutdown(context);

		expect(order).toEqual(["drainInput", "clearResume", "stop", "dispose"]);
	});

	test("interactive quit prints a resume hint for persisted sessions", async () => {
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const stdoutWrite = vi
			.spyOn(process.stdout, "write")
			.mockImplementation(completeStdoutWrite as typeof process.stdout.write);
		setStdoutIsTTY(true);
		const order: string[] = [];
		const context = createContext(order, conversationInfo({ persisted: true }));

		await callShutdown(context);

		expect(order).toEqual(["drainInput", "clearResume", "stop", "dispose"]);
		expect(stdoutWrite).toHaveBeenCalledWith(
			`${chalk.dim("To resume this session:")} ${APP_NAME} --session test-session\n`,
		);
	});

	test("signal-triggered shutdown does not print a resume hint", async () => {
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const stdoutWrite = vi
			.spyOn(process.stdout, "write")
			.mockImplementation(completeStdoutWrite as typeof process.stdout.write);
		setStdoutIsTTY(true);
		const order: string[] = [];
		const context = createContext(order, conversationInfo({ persisted: true }));

		await callShutdown(context, { fromSignal: true });

		for (const call of stdoutWrite.mock.calls) {
			expect(call[0]).not.toContain("To resume this session:");
		}
	});

	test("interactive quit clears the terminal's resume command and names the profile in the hint", async () => {
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const stdoutWrite = vi
			.spyOn(process.stdout, "write")
			.mockImplementation(completeStdoutWrite as typeof process.stdout.write);
		setStdoutIsTTY(true);
		const order: string[] = [];
		const context = createContext(order, conversationInfo({ persisted: true }));
		context.catalogs = { settings: { profile: "work" } };

		await callShutdown(context);

		expect(context.ui.setProgramResume).toHaveBeenCalledWith(undefined);
		expect(context.programResumeFinal).toBe(true);
		expect(stdoutWrite).toHaveBeenCalledWith(
			`${chalk.dim("To resume this session:")} ${APP_NAME} --profile work --session test-session\n`,
		);
	});

	test("signal-triggered shutdown leaves the terminal's resume command", async () => {
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const order: string[] = [];
		const context = createContext(order, conversationInfo({ persisted: true }));

		await callShutdown(context, { fromSignal: true });

		expect(order).not.toContain("clearResume");
		expect(context.ui.setProgramResume).not.toHaveBeenCalled();
	});

	test("re-entrant shutdown is a no-op", async () => {
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const order: string[] = [];
		const context = createContext(order);
		context.isShuttingDown = true;

		await callShutdown(context, { fromSignal: true });

		expect(order).toEqual([]);
		expect(context.connector.dispose).not.toHaveBeenCalled();
	});
});
