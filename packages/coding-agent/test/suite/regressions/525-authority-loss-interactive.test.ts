import { afterEach, describe, expect, it, vi } from "vitest";
import { loseLog } from "../../lost-conversation-lock.ts";
import { createTuiHarness, type TuiHarness } from "../tui-harness.ts";

type TestAccess = {
	editor: { setText(text: string): void };
	registerSignalHandlers(): void;
	unregisterSignalHandlers(): void;
	endLostConversation(): Promise<void>;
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
	const stderrChunks: string[] = [];
	vi.spyOn(process.stderr, "write").mockImplementation(((
		chunk: string | Uint8Array,
		encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
		cb?: (err?: Error | null) => void,
	) => {
		stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
		const done = typeof encodingOrCb === "function" ? encodingOrCb : cb;
		done?.(null);
		return true;
	}) as typeof process.stderr.write);
	const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
	return { harness, access, exit, stderr: () => stderrChunks.join("") };
}

describe("regression #525: interactive mode ends a conversation whose session lost its log", () => {
	it("closes the conversation and exits with a fatal error suggesting /resume, handing back the draft", async () => {
		const { harness, access, exit, stderr } = await fixture();
		const close = vi.spyOn(harness.host, "close");
		access.editor.setText("unsent draft");

		// The subscription ends `lost`: the session could not confirm a commit.
		await loseLog(harness.startup.session.sessionWriter);

		await vi.waitFor(() => expect(exit).toHaveBeenCalledTimes(1), { timeout: 5_000 });
		expect(exit).toHaveBeenCalledWith(1);
		const output = stderr();
		expect(output).toContain(FATAL_PREFIX);
		expect(output).toContain("/resume");
		expect(output).toContain("Unsent input (not submitted before volt exited):\nunsent draft");
		// Closing the conversation releases the session's lock before the TUI exits.
		expect(close).toHaveBeenCalled();
		expect(close.mock.invocationCallOrder[0]).toBeLessThan(exit.mock.invocationCallOrder[0]!);
		expect(harness.startup.closed).toBe(true);

		// Ending again does nothing.
		await access.endLostConversation();
		expect(exit).toHaveBeenCalledTimes(1);
	});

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
