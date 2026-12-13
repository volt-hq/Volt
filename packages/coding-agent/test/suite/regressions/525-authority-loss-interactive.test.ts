import { afterEach, describe, expect, it, vi } from "vitest";
import { loseLog } from "../../lost-conversation-lock.ts";
import { createTuiHarness, type TuiHarness } from "../tui-harness.ts";

type FatalOptions = { unsentDraft?: string };
type TestAccess = {
	editor: { setText(text: string): void };
	registerSignalHandlers(): void;
	unregisterSignalHandlers(): void;
	endLostConversation(): Promise<void>;
	shutdown(options: { fromSignal: boolean }): Promise<void>;
	handleFatalRuntimeError: (prefix: string, error: unknown, options?: FatalOptions) => Promise<void>;
};

const FATAL_PREFIX = "Volt stopped this session because its saved state could not be confirmed";
const harnesses: TuiHarness[] = [];
const cleanups: Array<() => void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	vi.restoreAllMocks();
});

/** InteractiveMode as a client of a real host, with the fatal exit kept from the real process.exit. */
async function fixture() {
	const harness = await createTuiHarness({
		globalSettings: { theme: "dark", lsp: { enabled: false }, quietStartup: true, compaction: { enabled: false } },
	});
	harnesses.push(harness);
	const tui = await harness.startMode({ columns: 140, rows: 30 });
	const access = tui.mode as unknown as TestAccess;
	const handleFatalRuntimeError = vi.fn(async (_prefix: string, _error: unknown, _options?: FatalOptions) => {});
	access.handleFatalRuntimeError = handleFatalRuntimeError;
	const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
	return { harness, access, handleFatalRuntimeError, exit };
}

describe("regression #525: interactive mode ends a conversation whose session lost its log", () => {
	it("closes the conversation and exits with a fatal error suggesting /resume, handing back the draft", async () => {
		const { harness, access, handleFatalRuntimeError, exit } = await fixture();
		const close = vi.spyOn(harness.host, "close");
		access.editor.setText("unsent draft");

		// The subscription ends `lost`: the session could not confirm a commit.
		await loseLog(harness.startup.session.sessionWriter);

		await vi.waitFor(() => expect(handleFatalRuntimeError).toHaveBeenCalledTimes(1), { timeout: 5_000 });
		const [prefix, error, options] = handleFatalRuntimeError.mock.calls[0]!;
		expect(prefix).toBe(FATAL_PREFIX);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain("/resume");
		expect(options).toEqual({ unsentDraft: "unsent draft" });
		// Closing the conversation releases the session's lock before the TUI exits.
		expect(close).toHaveBeenCalled();
		expect(close.mock.invocationCallOrder[0]).toBeLessThan(handleFatalRuntimeError.mock.invocationCallOrder[0]!);
		expect(harness.startup.closed).toBe(true);
		expect(exit).not.toHaveBeenCalled();

		// Ending again does nothing.
		await access.endLostConversation();
		expect(handleFatalRuntimeError).toHaveBeenCalledTimes(1);
	});

	it.each(["throw", "reject"])(
		"prints recovery instructions and the draft when the drain fails (%s)",
		async (failure) => {
			const harness = await createTuiHarness();
			harnesses.push(harness);
			const { mode, terminal } = await harness.startMode();
			const access = mode as unknown as TestAccess;
			access.editor.setText("unsent draft");
			const drain = vi.spyOn(terminal, "drainInput").mockImplementationOnce(() => {
				const error = new Error("drain failed");
				if (failure === "throw") throw error;
				return Promise.reject(error);
			});
			const stop = vi.spyOn(terminal, "stop");
			const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
			const exited = new Error("exit intercepted");
			const exit = vi.spyOn(process, "exit").mockImplementation(() => {
				throw exited;
			});

			await expect(access.endLostConversation()).rejects.toBe(exited);
			expect(drain).toHaveBeenCalledOnce();
			expect(stop).toHaveBeenCalledOnce();
			const output = stderr.mock.calls.map(([chunk]) => chunk).join("");
			expect(output).toContain(FATAL_PREFIX);
			expect(output).toContain("/resume");
			expect(output).toContain("\nunsent draft\n");
			expect(exit).toHaveBeenCalledExactlyOnceWith(1);
		},
	);

	it.each([true, false])(
		"hands the lost-session error and draft to shutdown during disposal (signal=%s)",
		async (fromSignal) => {
			const harness = await createTuiHarness();
			harnesses.push(harness);
			const { mode, terminal } = await harness.startMode();
			const access = mode as unknown as TestAccess;
			const disposal = Promise.withResolvers<void>();
			const drained = Promise.withResolvers<void>();
			const dispose = vi.spyOn(harness.connector, "dispose").mockReturnValue(disposal.promise);
			const drain = vi.spyOn(terminal, "drainInput").mockReturnValue(drained.promise);
			const stop = vi.spyOn(terminal, "stop");
			const exited = new Error("exit intercepted");
			const exit = vi.spyOn(process, "exit").mockImplementation(() => {
				throw exited;
			});
			const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
			access.editor.setText("original unsent draft");
			const lost = access.endLostConversation();
			access.editor.setText("");
			const signal = access.shutdown({ fromSignal });
			const finished = Promise.allSettled([lost, signal]);
			try {
				if (fromSignal) await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(2));
				disposal.resolve();
				await vi.waitFor(() => expect(drain).toHaveBeenCalledOnce());
				expect(stop).not.toHaveBeenCalled();
				expect(exit).not.toHaveBeenCalled();
				drained.resolve();
				await finished;
				await expect(signal).rejects.toBe(exited);
				await expect(lost).resolves.toBeUndefined();
				expect(stop).toHaveBeenCalledOnce();
				expect(exit).toHaveBeenCalledExactlyOnceWith(1);
				const output = stderr.mock.calls.map(([chunk]) => chunk).join("");
				expect(output).toContain(FATAL_PREFIX);
				expect(output).toContain("/resume");
				expect(output.split("\noriginal unsent draft\n")).toHaveLength(2);
			} finally {
				disposal.resolve();
				drained.resolve();
				await finished;
				dispose.mockRestore();
			}
		},
	);

	it("crashes on a plain uncaught exception", async () => {
		const { access, exit } = await fixture();
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		access.registerSignalHandlers();
		cleanups.push(() => access.unregisterSignalHandlers());
		const onUncaughtException = process.listeners("uncaughtException")[0] as (error: Error) => void;
		const crash = new Error("plain crash");

		onUncaughtException(crash);

		expect(exit).toHaveBeenCalledWith(1);
		expect(consoleError).toHaveBeenCalledWith(crash);
	});
});
