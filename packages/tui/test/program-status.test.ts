import assert from "node:assert";
import { describe, it } from "node:test";
import { type Component, type ProgramStatus, programStatusSequence } from "../src/index.ts";
import { createRenderFrame } from "../src/render-frame.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const PROMPT_MARK = "\x1b]133;A\x07";

function report(body: string): string {
	return `\x1b]7501;${body}\x07`;
}

/** A virtual terminal that also keeps the OSC 7501 reports written to it, in order. */
function recordingTerminal(): { terminal: VirtualTerminal; reports: string[] } {
	const terminal = new VirtualTerminal(40, 8);
	const reports: string[] = [];
	const write = terminal.write.bind(terminal);
	terminal.write = (data: string) => {
		for (const match of data.matchAll(/\x1b\]7501;[^\x07]*\x07/g)) reports.push(match[0]);
		write(data);
	};
	return { terminal, reports };
}

function lines(...text: string[]): Component & { text: string[] } {
	return {
		text,
		render() {
			return createRenderFrame(this.text);
		},
		invalidate() {},
	};
}

describe("programStatusSequence", () => {
	const cases: Array<[ProgramStatus | undefined, string]> = [
		[{ state: "idle" }, report("state=idle")],
		[{ state: "working", app: "volt" }, report("state=working:app=volt")],
		[{ state: "done", app: "volt" }, report("state=done:app=volt")],
		[{ state: "error", app: "volt" }, report("state=error:app=volt")],
		[{ state: "blocked", kind: "permission", app: "volt" }, report("state=blocked:kind=permission:app=volt")],
		[{ state: "blocked", kind: "question", app: "volt" }, report("state=blocked:kind=question:app=volt")],
		[{ state: "blocked", kind: "auth" }, report("state=blocked:kind=auth")],
		[undefined, report("state=clear")],
	];
	for (const [status, expected] of cases) {
		it(`writes ${JSON.stringify(expected)}`, () => {
			assert.strictEqual(programStatusSequence(status), expected);
		});
	}

	it("leaves out an app the protocol does not allow", () => {
		assert.strictEqual(programStatusSequence({ state: "idle", app: "my app" }), report("state=idle"));
		assert.strictEqual(programStatusSequence({ state: "idle", app: "a:b" }), report("state=idle"));
		assert.strictEqual(programStatusSequence({ state: "idle", app: "x".repeat(33) }), report("state=idle"));
		assert.strictEqual(programStatusSequence({ state: "idle", app: "" }), report("state=idle"));
	});
});

describe("TUI program status", () => {
	it("writes the status only while started, and only when it changes", async () => {
		const { terminal, reports } = recordingTerminal();
		const tui = new TuiMainScreen(terminal);
		tui.addChild(lines("hello"));

		tui.setProgramStatus({ state: "idle", app: "volt" });
		assert.deepStrictEqual(reports, []);

		tui.start();
		await terminal.waitForRender();
		assert.deepStrictEqual(reports, [report("state=idle:app=volt")]);

		tui.setProgramStatus({ state: "idle", app: "volt" });
		tui.setProgramStatus({ state: "working", app: "volt" });
		tui.setProgramStatus({ state: "working", app: "volt" });
		assert.deepStrictEqual(reports.slice(1), [report("state=working:app=volt")]);
		assert.deepStrictEqual(await terminal.programStatus(), { state: "working", app: "volt" });
		tui.stop();
	});

	it("writes nothing while stopped and restates the status on start", async () => {
		const { terminal, reports } = recordingTerminal();
		const tui = new TuiMainScreen(terminal);
		tui.addChild(lines("hello"));
		tui.setProgramStatus({ state: "working", app: "volt" });
		tui.start();
		await terminal.waitForRender();

		tui.stop();
		const stopped = reports.length;
		tui.setProgramStatus({ state: "blocked", kind: "question", app: "volt" });
		assert.strictEqual(reports.length, stopped);

		tui.start();
		await terminal.waitForRender();
		assert.deepStrictEqual(reports.slice(stopped), [report("state=blocked:kind=question:app=volt")]);

		// The same status again after a stop and start: a shell prompt may have dropped it meanwhile.
		tui.stop();
		tui.start();
		await terminal.waitForRender();
		assert.deepStrictEqual(reports.slice(stopped + 1), [report("state=blocked:kind=question:app=volt")]);
		tui.stop();
	});

	it("clears only a status it sent", async () => {
		const { terminal, reports } = recordingTerminal();
		const tui = new TuiMainScreen(terminal);
		tui.addChild(lines("hello"));
		tui.start();
		await terminal.waitForRender();

		tui.setProgramStatus(undefined);
		assert.deepStrictEqual(reports, []);

		tui.setProgramStatus({ state: "done", app: "volt" });
		tui.setProgramStatus(undefined);
		tui.setProgramStatus(undefined);
		assert.deepStrictEqual(reports, [report("state=done:app=volt"), report("state=clear")]);
		assert.strictEqual(await terminal.programStatus(), undefined);
		tui.stop();

		// A clear set while stopped is written on the next start.
		tui.setProgramStatus({ state: "error", app: "volt" });
		tui.start();
		await terminal.waitForRender();
		tui.stop();
		tui.setProgramStatus(undefined);
		const stopped = reports.length;
		tui.start();
		await terminal.waitForRender();
		assert.deepStrictEqual(reports.slice(stopped), [report("state=clear")]);
		tui.stop();
	});

	it("restates the status in a frame that draws an OSC 133 prompt mark", async () => {
		const { terminal, reports } = recordingTerminal();
		const tui = new TuiMainScreen(terminal);
		const content = lines("first");
		tui.addChild(content);
		tui.setProgramStatus({ state: "working", app: "volt" });
		tui.start();
		await terminal.waitForRender();
		assert.deepStrictEqual(reports, [report("state=working:app=volt")]);

		content.text = ["first", "second"];
		tui.requestRender();
		await terminal.waitForRender();
		assert.strictEqual(reports.length, 1, "a frame without a prompt mark writes no status");

		content.text = ["first", "second", `${PROMPT_MARK}a message`];
		tui.requestRender();
		await terminal.waitForRender();
		assert.deepStrictEqual(reports.slice(1), [report("state=working:app=volt")]);
		assert.deepStrictEqual(await terminal.programStatus(), { state: "working", app: "volt" });
		assert.deepStrictEqual(terminal.programStatusEvents.at(-2), { type: "prompt" }, "the status follows the mark");
		tui.stop();
	});

	it("adds nothing to a frame with a prompt mark while no status is set", async () => {
		const { terminal, reports } = recordingTerminal();
		const tui = new TuiMainScreen(terminal);
		tui.addChild(lines(`${PROMPT_MARK}a message`));
		tui.start();
		await terminal.waitForRender();
		assert.deepStrictEqual(reports, []);
		tui.stop();
	});
});
