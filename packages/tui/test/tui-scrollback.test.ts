import assert from "node:assert";
import { after, before, describe, it } from "node:test";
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

describe("TuiMainScreen scrollback when the Termux keyboard changes the rows", () => {
	let termuxVersion: string | undefined;

	before(() => {
		termuxVersion = process.env["TERMUX_VERSION"];
		process.env["TERMUX_VERSION"] = "1";
	});

	after(() => {
		if (termuxVersion === undefined) delete process.env["TERMUX_VERSION"];
		else process.env["TERMUX_VERSION"] = termuxVersion;
	});

	/** `length` distinct lines: `name-1`, `name-2`, and so on. */
	function numbered(name: string, length: number): string[] {
		return Array.from({ length }, (_, index) => `${name}-${index + 1}`);
	}

	/** Lines as they read on a screen of `rows` rows: blank below the last one. */
	function padded(lines: readonly string[], rows: number): string[] {
		return [...lines, ...Array.from({ length: rows - lines.length }, () => "")];
	}

	/**
	 * Show `live` on 40 rows, below a line the shell wrote and any `committed` rows, then run `change`: scrollback is
	 * neither cleared nor replayed, and the shell's line is still there once.
	 */
	async function keepsScrollback(
		content: { live: string[]; committed?: string[] },
		change: (context: ReturnType<typeof setup>) => Promise<void>,
	): Promise<void> {
		const context = setup(40, 40);
		const { terminal, tui, source } = context;
		terminal.write("SHELL_SENTINEL\r\n");
		source.live = content.live;
		source.commit(...(content.committed ?? []));
		tui.start();
		try {
			await terminal.waitForRender();
			const replaysBefore = source.replays;
			terminal.clearWrites();

			await change(context);

			assert.ok(!terminal.getWrites().includes("\x1b[3J"), "scrollback is not cleared");
			assert.strictEqual(source.replays, replaysBefore, "scrollback is not replayed");
			assert.strictEqual(count(terminal.getScrollBuffer(), "SHELL_SENTINEL"), 1);
		} finally {
			tui.stop();
		}
	}

	it("keeps scrollback when a frame shorter than the screen changes after a shrink", async () => {
		await keepsScrollback({ live: numbered("live", 24) }, async ({ terminal, tui, source }) => {
			terminal.resize(40, 30);
			await terminal.waitForRender();
			source.live.splice(1, 0, "inserted");
			tui.requestRender();
			await terminal.waitForRender();

			assert.deepStrictEqual(
				terminal.getScrollBuffer().filter((line) => line),
				["SHELL_SENTINEL", "live-1", "inserted", ...numbered("live", 24).slice(1)],
			);
		});
	});

	it("shows the newest lines when a line above the new viewport arrives with the shrink", async () => {
		await keepsScrollback({ live: numbered("live", 24) }, async ({ terminal, source }) => {
			source.live.splice(1, 0, "inserted");
			terminal.resize(40, 20);
			await terminal.waitForRender();

			assert.deepStrictEqual(terminal.getViewport(), numbered("live", 24).slice(-20));
		});
	});

	it("shows the same screen again when the rows shrink and return", async () => {
		await keepsScrollback({ live: numbered("live", 24) }, async ({ terminal }) => {
			const viewportBefore = terminal.getViewport();
			for (const rows of [20, 40]) {
				terminal.resize(40, rows);
				await terminal.waitForRender();
			}

			assert.deepStrictEqual(terminal.getViewport(), viewportBefore);
			const buffer = terminal.getScrollBuffer();
			for (const line of numbered("live", 24)) assert.strictEqual(count(buffer, line), 1, line);
		});
	});

	it("keeps scrollback when a long conversation's rows shrink a second time", async () => {
		const committed = numbered("row", 60);
		await keepsScrollback({ live: numbered("live", 3), committed }, async ({ terminal, tui, source }) => {
			for (const rows of [20, 40, 20]) {
				terminal.resize(40, rows);
				await terminal.waitForRender();
			}
			source.live.splice(1, 0, "inserted");
			tui.requestRender();
			await terminal.waitForRender();

			assert.deepStrictEqual(terminal.getViewport().slice(-4), ["live-1", "inserted", "live-2", "live-3"]);
			const buffer = terminal.getScrollBuffer();
			for (const line of committed) assert.strictEqual(count(buffer, line), 1, line);
		});
	});

	it("keeps committed rows once when the live frame loses a line with the shrink and is still on screen", async () => {
		const committed = numbered("row", 37);
		await keepsScrollback({ live: numbered("live", 3), committed }, async ({ terminal, source }) => {
			source.live = numbered("live", 2);
			terminal.resize(40, 20);
			await terminal.waitForRender();

			const buffer = terminal.getScrollBuffer();
			for (const line of committed) assert.strictEqual(count(buffer, line), 1, line);
			assert.deepStrictEqual(terminal.getViewport(), padded([...committed.slice(20), ...source.live], 20));
		});
	});

	it("keeps an overlay and the committed lines under it on screen when the rows shrink", async () => {
		const committed = numbered("row", 25);
		const live = numbered("live", 3);
		await keepsScrollback({ live, committed }, async ({ terminal, tui }) => {
			tui.showOverlay(
				{ render: () => createRenderFrame(["OVERLAY"]), invalidate: () => {} },
				{ anchor: "top-left" },
			);
			await terminal.waitForRender();
			terminal.resize(40, 20);
			await terminal.waitForRender();
			const firstRow = terminal.getViewport()[0];
			assert.ok(firstRow?.startsWith("OVERLAY"), `the first row is ${firstRow}`);

			tui.hideOverlay();
			await terminal.waitForRender();
			assert.deepStrictEqual(terminal.getViewport(), [...committed.slice(8), ...live]);
		});
	});

	for (const { lines, rows } of [
		{ lines: 24, rows: 24 },
		{ lines: 8, rows: 20 },
	]) {
		it(`shows the whole frame when it goes from 40 to ${lines} lines as the rows go from 40 to ${rows}`, async () => {
			await keepsScrollback({ live: numbered("tall", 40) }, async ({ terminal, source }) => {
				source.live = numbered("short", lines);
				terminal.resize(40, rows);
				await terminal.waitForRender();

				assert.deepStrictEqual(terminal.getViewport(), padded(source.live, rows));
			});
		});
	}
});

describe("TuiMainScreen scrollback when a dialog closes", () => {
	/** The live frame below the conversation: status rows, the editor box around `text`, and the footer. */
	function editorFrame(text: string): string[] {
		return ["status-1", "status-2", "status-3", "editor top", `> ${text}`, "editor bottom", "footer-1", "footer-2"];
	}

	function conversation(turns: number): string[] {
		return Array.from({ length: turns }, (_, turn) => [`ask-${turn}`, `reply-${turn}`, `result-${turn}`]).flat();
	}

	function written(lines: readonly string[]): string[] {
		return lines.map((line) => line.trimEnd()).filter((line) => line);
	}

	/**
	 * Show `committed` above the editor, then a dialog of `dialogRows` rows in place of the live frame. `close` runs with
	 * the editor back in the live frame and its forced render still to do.
	 */
	async function closeDialog(
		size: { columns: number; rows: number },
		committed: readonly string[],
		dialogRows: number,
		close: (context: ReturnType<typeof setup>) => Promise<void>,
	): Promise<void> {
		const context = setup(size.columns, size.rows);
		const { terminal, tui, source } = context;
		source.live = editorFrame("draft");
		source.commit(...committed);
		tui.start();
		try {
			tui.renderNow();
			source.live = Array.from({ length: dialogRows }, (_, index) => `dialog-${index + 1}`);
			tui.renderNow(true);
			await terminal.flush();
			assert.strictEqual(written(terminal.getViewport()).at(-1), `dialog-${dialogRows}`);

			source.live = editorFrame("draft");
			await close(context);
		} finally {
			tui.stop();
		}
	}

	for (const size of [
		{ columns: 80, rows: 16 },
		{ columns: 80, rows: 24 },
		{ columns: 120, rows: 40 },
	]) {
		for (const turns of [2, 20]) {
			it(`shows the whole editor and footer after a dialog of any height closes at ${size.columns}x${size.rows} with ${turns} turns`, async () => {
				for (let dialogRows = size.rows - 5; dialogRows <= size.rows + 16; dialogRows++) {
					await closeDialog(size, conversation(turns), dialogRows, async ({ terminal, tui, source }) => {
						tui.renderNow(true);
						await terminal.flush();
						assert.deepStrictEqual(
							written(terminal.getViewport()).slice(-8),
							editorFrame("draft"),
							`after a dialog of ${dialogRows} rows`,
						);

						source.live = editorFrame("draft, typed on");
						tui.renderNow();
						await terminal.flush();
						assert.deepStrictEqual(
							written(terminal.getViewport()).slice(-8),
							editorFrame("draft, typed on"),
							`typing after a dialog of ${dialogRows} rows`,
						);
					});
				}
			});
		}
	}

	for (const taller of [5, 6, 7, 10]) {
		const size = { columns: 80, rows: 24 };

		it(`holds the conversation once after a dialog ${taller} rows taller than the terminal closes`, async () => {
			for (const turns of [2, 20]) {
				const committed = conversation(turns);
				await closeDialog(size, committed, size.rows + taller, async ({ terminal, tui }) => {
					tui.renderNow(true);
					await terminal.flush();
					assert.deepStrictEqual(written(terminal.getScrollBuffer()), [...committed, ...editorFrame("draft")]);
				});
			}
		});

		it(`keeps rows that commit as a dialog ${taller} rows taller than the terminal closes`, async () => {
			const committed = conversation(20);
			// Enough rows that the last screen of the document starts below the old viewport top.
			const late = Array.from({ length: 30 }, (_, index) => `late-${index + 1}`);
			await closeDialog(size, committed, size.rows + taller, async ({ terminal, tui, source }) => {
				source.commit(...late);
				tui.renderNow(true);
				await terminal.flush();
				assert.deepStrictEqual(written(terminal.getScrollBuffer()), [
					...committed,
					...late,
					...editorFrame("draft"),
				]);
			});
		});
	}

	it("leaves scrollback alone after a dialog that fits the terminal closes", async () => {
		const size = { columns: 80, rows: 24 };
		for (const turns of [2, 20]) {
			const committed = conversation(turns);
			for (const dialogRows of [12, 19, 23, 24]) {
				await closeDialog(size, committed, dialogRows, async ({ terminal, tui, source }) => {
					const replaysBefore = source.replays;
					terminal.clearWrites();
					tui.renderNow(true);
					await terminal.flush();

					const writes = terminal.getWrites();
					assert.ok(!writes.includes("\x1b[3J"), `scrollback is not cleared after ${dialogRows} rows`);
					assert.ok(!writes.includes("\x1b[2J"), `the screen is not cleared after ${dialogRows} rows`);
					assert.strictEqual(source.replays, replaysBefore, `no replay after ${dialogRows} rows`);
					const buffer = terminal.getScrollBuffer();
					for (const line of committed) assert.strictEqual(count(buffer, line), 1, line);
				});
			}
		}
	});
});
