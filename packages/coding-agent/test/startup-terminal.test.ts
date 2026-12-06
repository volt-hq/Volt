import type { HostPromptRequest } from "@hansjm10/volt-protocol";
import type * as VoltTui from "@hansjm10/volt-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { answerStartupHostRequest } from "../src/cli/project-trust.ts";
import { StartupTerminal } from "../src/cli/startup-ui.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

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

describe("StartupTerminal", () => {
	it("resolves the selected value and frees the terminal on dispose", async () => {
		const terminal = createTerminal();
		const answer = terminal.select("Pick", [
			{ label: "First", value: 1 },
			{ label: "Second", value: 2 },
		]);
		(await shown(0)).sendInput(ENTER);
		await expect(answer).resolves.toBe(1);
		await terminal.dispose();
		expect(events).toEqual(["start 0", "stop 0"]);
	});

	it("closes a prompt whose signal aborts, and never shows one whose signal already aborted", async () => {
		const terminal = createTerminal();
		const question = new AbortController();
		const answer = terminal.select("Pick", [{ label: "Only", value: "only" }], { signal: question.signal });
		await shown(0);
		question.abort();
		await expect(answer).resolves.toBeUndefined();

		await expect(terminal.input("Name", undefined, { signal: AbortSignal.abort() })).resolves.toBeUndefined();
		await terminal.dispose();
		expect(events).toEqual(["start 0", "stop 0"]);
	});

	it("closes a prompt once its timeout passes", async () => {
		const terminal = createTerminal();
		await expect(terminal.input("Name", undefined, { timeout: 50 })).resolves.toBeUndefined();
		await terminal.dispose();
		expect(events).toEqual(["start 0", "stop 0"]);
	});

	it("shows a newer prompt in place of the shown one, only once its terminal stopped", async () => {
		const terminal = createTerminal();
		const first = terminal.select("First", [{ label: "A", value: "a" }]);
		await shown(0);
		const second = terminal.select("Second", [{ label: "B", value: "b" }]);
		await expect(first).resolves.toBeUndefined();
		(await shown(1)).sendInput(ENTER);
		await expect(second).resolves.toBe("b");
		await terminal.dispose();
		expect(events).toEqual(["start 0", "stop 0", "start 1", "stop 1"]);
	});

	it("ends the shown prompt on dispose and resolves once the terminal is free", async () => {
		const terminal = createTerminal();
		const answer = terminal.select("Pick", [{ label: "Only", value: "only" }]);
		const ui = await shown(0);
		await terminal.dispose();
		expect(ui.stopped).toBe(true);
		await expect(answer).resolves.toBeUndefined();
		await expect(terminal.select("Later", [{ label: "Only", value: "only" }])).resolves.toBeUndefined();
		expect(terminals).toHaveLength(1);
	});
});

describe("answerStartupHostRequest", () => {
	it("answers a worker's confirm on the terminal", async () => {
		const terminal = createTerminal();
		const request: HostPromptRequest = { kind: "confirm", title: "Trust?", message: "Project" };
		const answer = answerStartupHostRequest(terminal, request, new AbortController().signal);
		(await shown(0)).sendInput(ENTER);
		await expect(answer).resolves.toEqual({ confirmed: false });
		await terminal.dispose();
	});

	it("closes the prompt and answers nothing once the worker stops waiting or the request times out", async () => {
		const terminal = createTerminal();
		const question = new AbortController();
		const request: HostPromptRequest = { kind: "select", title: "Trust?", options: ["Yes", "No"] };
		const answer = answerStartupHostRequest(terminal, request, question.signal);
		const ui = await shown(0);
		question.abort();
		await expect(answer).resolves.toBeUndefined();

		const timed: HostPromptRequest = { kind: "input", title: "Why?", timeoutMs: 50 };
		await expect(answerStartupHostRequest(terminal, timed, new AbortController().signal)).resolves.toBeUndefined();
		await terminal.dispose();
		expect(ui.stopped).toBe(true);
		expect(events).toEqual(["start 0", "stop 0", "start 1", "stop 1"]);
	});
});
