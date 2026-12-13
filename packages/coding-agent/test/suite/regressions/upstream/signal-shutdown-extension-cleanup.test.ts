// Upstream Pi regression: https://github.com/earendil-works/pi/issues/5080

import type { ConversationInfo } from "@hansjm10/volt-protocol";
import { flushTuiProfiles, TuiMainScreen } from "@hansjm10/volt-tui";
import chalk from "chalk";
import { afterEach, describe, expect, test, vi } from "vitest";
import { VirtualTerminal } from "../../../../../tui/test/virtual-terminal.ts";
import { APP_NAME } from "../../../../src/config.ts";
import { InteractiveMode } from "../../../../src/modes/interactive/interactive-mode.ts";
import { TerminalLifecycle } from "../../../../src/modes/interactive/terminal-handoff.ts";
import { createHarness } from "../../harness.ts";

// On SIGTERM/SIGHUP the graceful shutdown must emit `session_shutdown`
// (the conversation's close) BEFORE touching the terminal. Extension teardown such
// as removing a socket does not write to the tty, so it must not be skipped if
// a later terminal-restore write fails on a dead or stalled terminal. The
// interactive quit path (Ctrl+D, /quit) keeps the opposite order to preserve
// the final TUI frame.

type ShutdownThis = {
	terminalLifecycle: TerminalLifecycle;
	renderer: { quiesceForShutdown: () => void };
	disposeRuntimeHost: () => Promise<void>;
	flushStdout: () => Promise<void>;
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
	flushStdout(this: ShutdownThis): Promise<void>;
	shutdown(this: ShutdownThis, options?: { fromSignal?: boolean }): Promise<void>;
};

const interactiveModePrototype = InteractiveMode.prototype as unknown;
const originalStdoutIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");

class ProcessExitError extends Error {}

/** Where the conversation's log lives, as the `conversation_info` query answers: stored, or in memory. */
function conversationInfo(options: { persisted?: boolean } = {}): ConversationInfo {
	return {
		id: "test-session",
		cwd: "/tmp/project",
		projectTrusted: true,
		sessionDir: "/tmp/volt-sessions",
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
		terminalLifecycle: new TerminalLifecycle(() => {
			throw new Error("unexpected handoff");
		}),
		renderer: { quiesceForShutdown: vi.fn() },
		disposeRuntimeHost: (interactiveModePrototype as InteractiveModePrototypeWithShutdown).disposeRuntimeHost,
		flushStdout: (interactiveModePrototype as InteractiveModePrototypeWithShutdown).flushStdout,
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
		expect(context.terminalLifecycle.closing).toBe(true);
	});

	test("keeps a profiled renderer silent while trace and host cleanup are blocked", async () => {
		const harness = await createHarness();
		vi.stubEnv("VOLT_TUI_PROFILE", "1");
		vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
		const terminal = new VirtualTerminal();
		const renderer = new TuiMainScreen(terminal, false, harness.tempDir);
		const order: string[] = [];
		const context = createContext(order);
		context.renderer = renderer;
		const trace = Promise.withResolvers<void>();
		const disposing = Promise.withResolvers<void>();
		const dispose = Promise.withResolvers<void>();
		context.closeLspTrace = () => trace.promise;
		context.connector.dispose = async () => {
			disposing.resolve();
			await dispose.promise;
			order.push("dispose");
		};
		const exit = vi.spyOn(process, "exit").mockImplementation(() => {
			throw new ProcessExitError();
		});
		vi.spyOn(process.stdout, "write").mockImplementation(completeStdoutWrite as typeof process.stdout.write);
		try {
			renderer.start();
			const write = vi.spyOn(terminal, "write");
			const pending = callShutdown(context, { fromSignal: true });
			await vi.advanceTimersByTimeAsync(500);
			expect(write).not.toHaveBeenCalled();
			expect(order).toEqual([]);
			trace.resolve();
			await disposing.promise;
			await vi.advanceTimersByTimeAsync(500);
			expect(write).not.toHaveBeenCalled();
			expect(order).toEqual([]);
			expect(exit).not.toHaveBeenCalled();
			dispose.resolve();
			await pending;
			expect(order).toEqual(["dispose", "drainInput", "stop"]);
			expect(exit).toHaveBeenCalledExactlyOnceWith(0);
		} finally {
			trace.resolve();
			dispose.resolve();
			renderer.stop();
			vi.useRealTimers();
			vi.unstubAllEnvs();
			await flushTuiProfiles();
			await harness.cleanup();
		}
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

	test("signal-triggered shutdown bounds a stalled stdout flush", async () => {
		vi.useFakeTimers();
		const exit = vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const initialErrorListenerCount = process.stdout.listenerCount("error");
		const initialTimerCount = vi.getTimerCount();
		let flushStarted: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			flushStarted = resolve;
		});
		vi.spyOn(process.stdout, "write").mockImplementation(((...args: unknown[]) => {
			if (args[0] === "") {
				flushStarted?.();
				return false;
			}
			getStdoutWriteCallback(args)?.();
			return true;
		}) as typeof process.stdout.write);
		const context = createContext([]);

		const shutdown = callShutdown(context, { fromSignal: true });
		await started;
		expect(exit).not.toHaveBeenCalled();
		expect(process.stdout.listenerCount("error")).toBe(initialErrorListenerCount + 1);

		await vi.advanceTimersByTimeAsync(999);
		expect(exit).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await shutdown;

		expect(exit).toHaveBeenCalledWith(0);
		expect(process.stdout.listenerCount("error")).toBe(initialErrorListenerCount);
		expect(vi.getTimerCount()).toBe(initialTimerCount);
	});

	test("interactive quit stops the TUI before emitting session_shutdown", async () => {
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const order: string[] = [];
		const context = createContext(order);

		const shutdown = callShutdown(context);
		// Revoke input in this turn, before even the first asynchronous cleanup.
		expect(order).toEqual(["drainInput"]);
		await shutdown;

		expect(order).toEqual(["drainInput", "clearResume", "stop", "dispose"]);
	});

	test.each(["throw", "reject"])("finishes shutdown when the terminal drain fails (%s)", async (failure) => {
		const exit = vi.spyOn(process, "exit").mockImplementation(() => {
			throw new ProcessExitError();
		});
		for (const fromSignal of [false, true]) {
			const order: string[] = [];
			const context = createContext(order);
			context.ui.terminal.drainInput = () => {
				order.push("drainInput");
				const error = new Error("keyboard restore failed");
				if (failure === "throw") throw error;
				return Promise.reject(error);
			};
			const shutdown = callShutdown(context, { fromSignal });
			expect(order).toEqual(fromSignal ? [] : ["drainInput"]);
			await shutdown;
			expect(order).toEqual(
				fromSignal ? ["dispose", "drainInput", "stop"] : ["drainInput", "clearResume", "stop", "dispose"],
			);
			expect(context.settingsManager.flush).toHaveBeenCalledOnce();
			expect(exit).toHaveBeenCalledExactlyOnceWith(0);
			exit.mockClear();
		}
	});

	test("still disposes the host if stop retries the failed keyboard restore and it throws again", async () => {
		const exit = vi.spyOn(process, "exit").mockImplementation(() => {
			throw new ProcessExitError();
		});
		const order: string[] = [];
		const context = createContext(order);
		const fail = () => {
			throw new Error("keyboard restore failed");
		};
		context.ui.terminal.drainInput = fail;
		context.stop = fail;
		await callShutdown(context);
		expect(context.connector.dispose).toHaveBeenCalledOnce();
		expect(context.settingsManager.flush).toHaveBeenCalledOnce();
		expect(exit).toHaveBeenCalledExactlyOnceWith(1);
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
		context.terminalLifecycle.beginShutdown();

		await callShutdown(context, { fromSignal: true });

		expect(order).toEqual([]);
		expect(context.connector.dispose).not.toHaveBeenCalled();
	});
});
