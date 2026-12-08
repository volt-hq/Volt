import assert from "node:assert";
import { describe, it } from "node:test";
import { type Component, type ScrollbackCommit, type ScrollbackSource, TuiMainScreen } from "../src/index.ts";
import { createRenderFrame, type RenderFrame } from "../src/render-frame.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

/** Committed lines, written once, above live lines it renders; a replay returns the newest `cap` committed lines. */
class TestScrollback implements Component, ScrollbackSource {
	live: string[] = [];
	cap = Number.POSITIVE_INFINITY;
	replays = 0;
	private readonly committed: string[] = [];
	private pending: string[] = [];
	private replaying = false;

	commit(...lines: string[]): void {
		this.committed.push(...lines);
		this.pending.push(...lines);
	}

	/** The transcript changed otherwise than by appending: replace what is committed and replay it. */
	replace(...lines: string[]): void {
		this.committed.splice(0, this.committed.length, ...lines);
		this.pending = [];
		this.replaying = true;
	}

	requestReplay(): void {
		this.replays++;
		this.replaying = true;
	}

	takeCommitted(_width: number): ScrollbackCommit {
		if (this.replaying) {
			this.replaying = false;
			this.pending = [];
			const newest = this.committed.slice(-this.cap);
			const omitted = newest.length < this.committed.length ? ["(earlier lines omitted)"] : [];
			return { frames: [createRenderFrame([...omitted, ...newest])], replay: true };
		}
		const frames: RenderFrame[] = this.pending.length > 0 ? [createRenderFrame(this.pending)] : [];
		this.pending = [];
		return { frames, replay: false };
	}

	render(_width: number): RenderFrame {
		return createRenderFrame(this.live);
	}

	invalidate(): void {}
}

class LoggingVirtualTerminal extends VirtualTerminal {
	private writes: string[] = [];

	override write(data: string): void {
		this.writes.push(data);
		super.write(data);
	}

	getWrites(): string {
		return this.writes.join("");
	}

	clearWrites(): void {
		this.writes = [];
	}
}

function setup(columns = 40, rows = 10) {
	const terminal = new LoggingVirtualTerminal(columns, rows);
	const tui = new TuiMainScreen(terminal);
	const source = new TestScrollback();
	tui.setScrollback(source);
	tui.addChild(source);
	return { terminal, tui, source };
}

function count(lines: readonly string[], text: string): number {
	return lines.filter((line) => line.trimEnd() === text).length;
}

/** Wait past the resize settle time. */
async function waitForResize(terminal: VirtualTerminal): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 200));
	await terminal.waitForRender();
}

describe("TuiMainScreen scrollback", () => {
	it("writes committed lines once above the live frame and diffs only what changes after", async () => {
		const { terminal, tui, source } = setup();
		source.live = ["editor"];
		tui.start();
		try {
			await terminal.waitForRender();
			for (let index = 1; index <= 30; index++) {
				source.commit(`row-${index}`);
				tui.requestRender();
				await terminal.waitForRender();
			}
			terminal.clearWrites();

			source.live = ["editor: typing"];
			tui.requestRender();
			await terminal.waitForRender();

			const writes = terminal.getWrites();
			assert.ok(writes.includes("editor: typing"));
			assert.ok(!writes.includes("row-"), "committed rows are not written again");
			const buffer = terminal.getScrollBuffer();
			for (let index = 1; index <= 30; index++) assert.strictEqual(count(buffer, `row-${index}`), 1);
			assert.strictEqual(
				terminal
					.getViewport()
					.filter((line) => line.trim())
					.at(-1),
				"editor: typing",
			);
		} finally {
			tui.stop();
		}
	});

	it("keeps the render document about a screen of committed lines however long scrollback grows", async () => {
		const { terminal, tui, source } = setup(40, 10);
		source.live = ["live-1", "live-2"];
		tui.start();
		try {
			await terminal.waitForRender();
			for (let index = 1; index <= 200; index++) source.commit(`row-${index}`);
			tui.requestRender();
			await terminal.waitForRender();

			const state = tui.captureRenderState();
			assert.ok(state.previousLines.length <= 10, `document holds ${state.previousLines.length} lines`);
			assert.ok(state.committedFrame.lines.length <= 10);
			assert.deepStrictEqual(
				terminal
					.getViewport()
					.map((line) => line.trimEnd())
					.slice(-3),
				["row-200", "live-1", "live-2"],
			);
		} finally {
			tui.stop();
		}
	});

	it("starts by replaying scrollback without clearing what the terminal shows", async () => {
		const { terminal, tui, source } = setup();
		terminal.write("SHELL_SENTINEL\r\n");
		source.commit("row-1", "row-2");
		source.live = ["editor"];
		tui.start();
		try {
			await terminal.waitForRender();
			assert.strictEqual(source.replays, 1);
			assert.ok(!terminal.getWrites().includes("\x1b[3J"));
			const buffer = terminal.getScrollBuffer().map((line) => line.trimEnd());
			assert.deepStrictEqual(buffer.slice(0, 4), ["SHELL_SENTINEL", "row-1", "row-2", "editor"]);
		} finally {
			tui.stop();
		}
	});

	it("replays scrollback once after a resize settles, up to the source's cap", async () => {
		const { terminal, tui, source } = setup(40, 10);
		source.cap = 5;
		source.live = ["editor"];
		tui.start();
		try {
			await terminal.waitForRender();
			for (let index = 1; index <= 20; index++) source.commit(`row-${index}`);
			tui.requestRender();
			await terminal.waitForRender();
			const replaysBefore = source.replays;
			terminal.clearWrites();

			terminal.resize(50, 10);
			await terminal.waitForRender();
			terminal.resize(60, 12);
			await terminal.waitForRender();
			assert.strictEqual(source.replays, replaysBefore, "no replay while the terminal resizes");
			await waitForResize(terminal);

			assert.strictEqual(source.replays, replaysBefore + 1);
			assert.ok(terminal.getWrites().includes("\x1b[3J"));
			const buffer = terminal
				.getScrollBuffer()
				.map((line) => line.trimEnd())
				.filter((line) => line);
			assert.deepStrictEqual(buffer, [
				"(earlier lines omitted)",
				"row-16",
				"row-17",
				"row-18",
				"row-19",
				"row-20",
				"editor",
			]);
		} finally {
			tui.stop();
		}
	});

	it("repaints only the screen on a forced render, leaving scrollback as written", async () => {
		const { terminal, tui, source } = setup(40, 10);
		source.live = ["editor"];
		tui.start();
		try {
			await terminal.waitForRender();
			for (let index = 1; index <= 20; index++) source.commit(`row-${index}`);
			tui.requestRender();
			await terminal.waitForRender();
			const replaysBefore = source.replays;
			terminal.clearWrites();

			source.live = ["selector"];
			tui.requestRender(true);
			await terminal.waitForRender();

			const writes = terminal.getWrites();
			assert.strictEqual(source.replays, replaysBefore);
			assert.ok(!writes.includes("\x1b[3J"));
			assert.ok(!writes.includes("\x1b[2J"));
			const buffer = terminal.getScrollBuffer();
			for (let index = 1; index <= 20; index++) assert.strictEqual(count(buffer, `row-${index}`), 1);
			assert.strictEqual(
				terminal
					.getViewport()
					.filter((line) => line.trim())
					.at(-1),
				"selector",
			);
		} finally {
			tui.stop();
		}
	});

	it("clears and replays when the source says scrollback no longer matches", async () => {
		const { terminal, tui, source } = setup(40, 10);
		source.live = ["editor"];
		tui.start();
		try {
			await terminal.waitForRender();
			source.commit("old-1", "old-2");
			tui.requestRender();
			await terminal.waitForRender();

			source.replace("new-1");
			tui.requestRender();
			await terminal.waitForRender();

			const buffer = terminal
				.getScrollBuffer()
				.map((line) => line.trimEnd())
				.filter((line) => line);
			assert.deepStrictEqual(buffer, ["new-1", "editor"]);
		} finally {
			tui.stop();
		}
	});

	it("composites an overlay over committed lines on screen and restores them when it closes", async () => {
		const { terminal, tui, source } = setup(40, 10);
		source.live = ["editor"];
		tui.start();
		try {
			await terminal.waitForRender();
			for (let index = 1; index <= 20; index++) source.commit(`row-${index}`);
			tui.requestRender();
			await terminal.waitForRender();
			const before = terminal.getViewport();

			tui.showOverlay(
				{ render: () => createRenderFrame(["OVERLAY"]), invalidate: () => {} },
				{ anchor: "top-left" },
			);
			await terminal.waitForRender();
			assert.ok(terminal.getViewport()[0]?.startsWith("OVERLAY"));

			tui.hideOverlay();
			await terminal.waitForRender();
			assert.deepStrictEqual(terminal.getViewport(), before);
			const buffer = terminal.getScrollBuffer();
			for (let index = 1; index <= 20; index++) assert.strictEqual(count(buffer, `row-${index}`), 1);
		} finally {
			tui.stop();
		}
	});

	it("replays scrollback after a stop and restart", async () => {
		const { terminal, tui, source } = setup(40, 10);
		source.live = ["editor"];
		tui.start();
		await terminal.waitForRender();
		source.commit("row-1");
		tui.requestRender();
		await terminal.waitForRender();
		const replaysBefore = source.replays;

		tui.stop();
		terminal.write("shell output\r\n");
		tui.start();
		try {
			await terminal.waitForRender();
			assert.strictEqual(source.replays, replaysBefore + 1);
			assert.deepStrictEqual(
				terminal
					.getScrollBuffer()
					.map((line) => line.trimEnd())
					.filter((line) => line),
				["row-1", "editor"],
			);
		} finally {
			tui.stop();
		}
	});
});
