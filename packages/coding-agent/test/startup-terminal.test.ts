import type { HostResponse } from "@hansjm10/volt-protocol";
import type * as VoltTui from "@hansjm10/volt-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { StartupTerminal } from "../src/cli/startup-ui.ts";
import { answerHostPrompt } from "../src/client/host-prompt.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { HOST_PROMPT_CASES } from "./utilities/host-prompt-cases.ts";

interface RecordingTerminal extends VirtualTerminal {
	readonly index: number;
	started: boolean;
	stopped: boolean;
}

/** Every terminal a startup prompt takes, in order, and when each started and stopped. */
const { terminals, events } = vi.hoisted(() => ({ terminals: [] as RecordingTerminal[], events: [] as string[] }));

vi.mock("@hansjm10/volt-tui", async (importOriginal) => ({
	...(await importOriginal<typeof VoltTui>()),
	ProcessTerminal: class extends VirtualTerminal implements RecordingTerminal {
		readonly index = terminals.length;
		started = false;
		stopped = false;

		constructor() {
			super();
			terminals.push(this);
		}

		override start(onInput: (data: string) => void, onResize: () => void): void {
			this.started = true;
			events.push(`start ${this.index}`);
			super.start(onInput, onResize);
		}

		override stop(): void {
			this.stopped = true;
			events.push(`stop ${this.index}`);
			super.stop();
		}
	},
}));

const ENTER = "\r";
const ESCAPE = "\x1b";

function createTerminal(): StartupTerminal {
	return new StartupTerminal(SettingsManager.inMemory());
}

/** Wait until the `index`th terminal shows a prompt. */
async function shown(index: number): Promise<RecordingTerminal> {
	await vi.waitFor(() => expect(terminals[index]?.started).toBe(true));
	return terminals[index] as RecordingTerminal;
}

afterEach(() => {
	terminals.length = 0;
	events.length = 0;
});

const DISMISSED = { kind: "dismissed" };

describe("StartupTerminal", () => {
	it("resolves the label picked, a cancel, and frees the terminal on dispose", async () => {
		const terminal = createTerminal();
		const answer = terminal.select("Pick", ["First", "Second"]);
		(await shown(0)).sendInput(ENTER);
		await expect(answer).resolves.toEqual({ kind: "answered", value: "First" });
		const cancelled = terminal.input("Name");
		(await shown(1)).sendInput(ESCAPE);
		await expect(cancelled).resolves.toEqual({ kind: "cancelled" });
		await terminal.dispose();
		expect(events).toEqual(["start 0", "stop 0", "start 1", "stop 1"]);
	});

	it("dismisses a prompt whose signal aborts, and never shows one whose signal already aborted", async () => {
		const terminal = createTerminal();
		const question = new AbortController();
		const answer = terminal.select("Pick", ["Only"], { signal: question.signal });
		await shown(0);
		question.abort();
		await expect(answer).resolves.toEqual(DISMISSED);

		await expect(terminal.input("Name", undefined, { signal: AbortSignal.abort() })).resolves.toEqual(DISMISSED);
		await terminal.dispose();
		expect(events).toEqual(["start 0", "stop 0"]);
	});

	it("cancels a prompt once its timeout passes", async () => {
		const terminal = createTerminal();
		await expect(terminal.input("Name", undefined, { timeout: 50 })).resolves.toEqual({ kind: "cancelled" });
		await terminal.dispose();
		expect(events).toEqual(["start 0", "stop 0"]);
	});

	it("shows a newer prompt in place of the shown one, only once its terminal stopped", async () => {
		const terminal = createTerminal();
		const first = terminal.select("First", ["A"]);
		const firstUi = await shown(0);
		const drain = vi.spyOn(firstUi, "drainInput");
		const second = terminal.select("Second", ["B"]);
		expect(drain).toHaveBeenCalledOnce();
		await expect(first).resolves.toEqual(DISMISSED);
		(await shown(1)).sendInput(ENTER);
		await expect(second).resolves.toEqual({ kind: "answered", value: "B" });
		await terminal.dispose();
		expect(events).toEqual(["start 0", "stop 0", "start 1", "stop 1"]);
	});

	it("ends the shown prompt on dispose and resolves once the terminal is free", async () => {
		const terminal = createTerminal();
		const answer = terminal.select("Pick", ["Only"]);
		const ui = await shown(0);
		await terminal.dispose();
		expect(ui.stopped).toBe(true);
		await expect(answer).resolves.toEqual(DISMISSED);
		await expect(terminal.select("Later", ["Only"])).resolves.toEqual(DISMISSED);
		expect(terminals).toHaveLength(1);
	});
});

describe("host prompts on the startup terminal", () => {
	it("returns Yes before the worker deadline but waits for cleanup before reuse or disposal", async () => {
		const terminal = createTerminal();
		const release = Promise.withResolvers<void>();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
		try {
			const deadline = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 1000));
			const answer = answerHostPrompt(terminal, {
				kind: "confirm",
				title: "Trust?",
				message: "Project",
				timeoutMs: 1000,
			});
			const response = Promise.race([answer, deadline]);
			await vi.advanceTimersByTimeAsync(990);
			const ui = terminals[0]!;
			expect(ui.started).toBe(true);
			const drain = vi.spyOn(ui, "drainInput").mockReturnValue(release.promise);
			ui.sendInput("\x1b[B");
			ui.sendInput(ENTER);
			expect(drain).toHaveBeenCalledOnce();
			await vi.advanceTimersByTimeAsync(10);
			await expect(response).resolves.toEqual({ confirmed: true });

			const next = terminal.input("Name");
			await vi.advanceTimersByTimeAsync(0);
			expect(events).toEqual(["start 0"]);
			const disposed = vi.fn();
			const done = terminal.dispose().then(disposed);
			await vi.advanceTimersByTimeAsync(0);
			expect(disposed).not.toHaveBeenCalled();
			release.resolve();
			await vi.advanceTimersByTimeAsync(25);
			await done;
			await expect(next).resolves.toEqual(DISMISSED);
			expect(events).toEqual(["start 0", "stop 0"]);
		} finally {
			vi.useRealTimers();
			release.resolve();
			await terminal.dispose();
		}
	});

	it("preserves a drain failure for reuse and disposal without retracting the answer", async () => {
		const terminal = createTerminal();
		const answer = terminal.select("Pick", ["First"]);
		const ui = await shown(0);
		const error = new Error("drain failed");
		vi.spyOn(ui, "drainInput").mockRejectedValue(error);
		ui.sendInput(ENTER);
		await expect(answer).resolves.toEqual({ kind: "answered", value: "First" });
		await new Promise<void>((resolve) => setImmediate(resolve));
		await expect(terminal.input("Next")).rejects.toBe(error);
		await expect(terminal.dispose()).rejects.toBe(error);
		expect(events).toEqual(["start 0", "stop 0"]);
	});

	it("answers each prompt as the TUI answers it (test/suite/tui-open-questions.test.ts)", async () => {
		const terminal = createTerminal();
		const answers: Array<HostResponse | undefined> = [];
		for (const [index, prompt] of HOST_PROMPT_CASES.entries()) {
			const question = new AbortController();
			const answer = answerHostPrompt(terminal, prompt.request, question.signal);
			const ui = await shown(index);
			if (prompt.abort === true) question.abort();
			for (const key of prompt.keys) ui.sendInput(key);
			answers.push(await answer);
		}
		await terminal.dispose();
		expect(answers).toEqual(HOST_PROMPT_CASES.map((prompt) => prompt.expected));
		expect(terminals.every((ui) => ui.stopped)).toBe(true);
	}, 30_000);
});
