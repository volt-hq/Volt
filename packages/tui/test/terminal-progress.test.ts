import assert from "node:assert";
import { describe, it } from "node:test";
import { type Component, type TerminalProgress, terminalProgressSequence } from "../src/index.ts";
import { createRenderFrame } from "../src/render-frame.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const INDETERMINATE = "\x1b]9;4;3\x07";
const PAUSED = "\x1b]9;4;4;100\x07";
const ERROR = "\x1b]9;4;2;100\x07";
const CLEAR = "\x1b]9;4;0;\x07";

/** A virtual terminal that also keeps the OSC 9;4 reports written to it, in order. */
function recordingTerminal(): { terminal: VirtualTerminal; reports: string[] } {
	const terminal = new VirtualTerminal(40, 8);
	const reports: string[] = [];
	const write = terminal.write.bind(terminal);
	terminal.write = (data: string) => {
		for (const match of data.matchAll(/\x1b\]9;4;[^\x07]*\x07/g)) reports.push(match[0]);
		write(data);
	};
	return { terminal, reports };
}

/** A started TUI on a recording terminal. */
async function startedTui(): Promise<{ tui: TuiMainScreen; terminal: VirtualTerminal; reports: string[] }> {
	const { terminal, reports } = recordingTerminal();
	const tui = new TuiMainScreen(terminal);
	tui.addChild(lines("hello"));
	tui.start();
	await terminal.waitForRender();
	return { tui, terminal, reports };
}

function lines(...text: string[]): Component {
	return {
		render() {
			return createRenderFrame(text);
		},
		invalidate() {},
	};
}

describe("terminalProgressSequence", () => {
	const cases: Array<[TerminalProgress | undefined, string]> = [
		["indeterminate", INDETERMINATE],
		["paused", PAUSED],
		["error", ERROR],
		[undefined, CLEAR],
	];
	for (const [progress, expected] of cases) {
		it(`writes ${JSON.stringify(expected)} for ${progress ?? "a clear"}`, () => {
			assert.strictEqual(terminalProgressSequence(progress), expected);
		});
	}
});

describe("TUI terminal progress", () => {
	it("writes the state only while started, and only when it changes", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const { terminal, reports } = recordingTerminal();
		const tui = new TuiMainScreen(terminal);
		tui.addChild(lines("hello"));

		tui.setTerminalProgress("indeterminate");
		assert.deepStrictEqual(reports, []);

		tui.start();
		await terminal.waitForRender();
		assert.deepStrictEqual(reports, [INDETERMINATE]);

		tui.setTerminalProgress("indeterminate");
		tui.setTerminalProgress("paused");
		tui.setTerminalProgress("paused");
		tui.setTerminalProgress("error");
		assert.deepStrictEqual(reports.slice(1), [PAUSED, ERROR]);
		assert.strictEqual(await terminal.terminalProgress(), "error");
		tui.stop();
	});

	it("clears only a state it showed", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const { tui, terminal, reports } = await startedTui();

		tui.setTerminalProgress(undefined);
		assert.deepStrictEqual(reports, []);

		tui.setTerminalProgress("paused");
		tui.setTerminalProgress(undefined);
		tui.setTerminalProgress(undefined);
		assert.deepStrictEqual(reports, [PAUSED, CLEAR]);
		assert.strictEqual(await terminal.terminalProgress(), undefined);

		tui.stop();
		assert.deepStrictEqual(reports, [PAUSED, CLEAR], "stopping with nothing shown writes no clear");
	});

	it("rewrites the shown state every second, and follows a change", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const { tui, reports } = await startedTui();

		tui.setTerminalProgress("indeterminate");
		t.mock.timers.tick(999);
		assert.deepStrictEqual(reports, [INDETERMINATE]);
		t.mock.timers.tick(1);
		assert.deepStrictEqual(reports, [INDETERMINATE, INDETERMINATE]);

		tui.setTerminalProgress("paused");
		t.mock.timers.tick(1000);
		t.mock.timers.tick(1000);
		assert.deepStrictEqual(reports, [INDETERMINATE, INDETERMINATE, PAUSED, PAUSED, PAUSED]);
		tui.stop();
	});

	it("stops rewriting once the state clears and once the TUI stops", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const { tui, reports } = await startedTui();

		tui.setTerminalProgress("error");
		t.mock.timers.tick(1000);
		tui.setTerminalProgress(undefined);
		t.mock.timers.tick(5000);
		assert.deepStrictEqual(reports, [ERROR, ERROR, CLEAR]);

		tui.setTerminalProgress("indeterminate");
		t.mock.timers.tick(1000);
		tui.stop();
		t.mock.timers.tick(5000);
		assert.deepStrictEqual(reports.slice(3), [INDETERMINATE, INDETERMINATE, CLEAR]);
	});

	it("clears the state on stop and shows it again on start", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const { tui, terminal, reports } = await startedTui();

		tui.setTerminalProgress("paused");
		tui.stop();
		assert.deepStrictEqual(reports, [PAUSED, CLEAR]);
		assert.strictEqual(await terminal.terminalProgress(), undefined);

		// A state set while stopped is shown on the next start, and kept alive from there.
		tui.setTerminalProgress("error");
		assert.strictEqual(reports.length, 2);
		tui.start();
		await terminal.waitForRender();
		t.mock.timers.tick(1000);
		assert.deepStrictEqual(reports.slice(2), [ERROR, ERROR]);

		tui.stop();
		tui.start();
		await terminal.waitForRender();
		assert.deepStrictEqual(reports.slice(4), [CLEAR, ERROR]);
		assert.strictEqual(await terminal.terminalProgress(), "error");
		tui.stop();
	});
});
