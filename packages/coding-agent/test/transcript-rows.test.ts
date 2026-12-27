import {
	type Component,
	createRenderFrame,
	getCellDimensions,
	type RenderFrame,
	setCellDimensions,
} from "@hansjm10/volt-tui";
import { describe, expect, it } from "vitest";
import { TranscriptRows } from "../src/modes/interactive/client/transcript-rows.ts";

class Row implements Component {
	lines: string[];
	renders = 0;
	invalidations = 0;

	constructor(...lines: string[]) {
		this.lines = lines;
	}

	render(): RenderFrame {
		this.renders++;
		return createRenderFrame([...this.lines]);
	}

	invalidate(): void {
		this.invalidations++;
	}
}

/** A row that caches its frame until invalidated, as tool cards do. */
class CachedRow extends Row {
	private cached: RenderFrame | undefined;

	override render(): RenderFrame {
		this.cached ??= super.render();
		return this.cached;
	}

	override invalidate(): void {
		super.invalidate();
		this.cached = undefined;
	}
}

/** A row of `text` wrapped at the render width, as a message is. */
class WrappedRow implements Component {
	text: string;

	constructor(text: string) {
		this.text = text;
	}

	render(width: number): RenderFrame {
		const lines: string[] = [];
		for (let start = 0; start < this.text.length; start += width) lines.push(this.text.slice(start, start + width));
		return createRenderFrame(lines);
	}

	invalidate(): void {}
}

/** Regular mode's frame: the live lines in `budget`, then the lines committed to scrollback during it. */
function frame(
	rows: TranscriptRows,
	budget: number,
	width = 20,
): { live: string[]; committed: string[]; replay: boolean } {
	const live = [...rows.renderLive(width, budget).lines];
	const commit = rows.takeCommitted(width);
	return { live, committed: commit.frames.flatMap((committed) => committed.lines), replay: commit.replay };
}

/** Lay out the list's viewport and read its line count, as fullscreen does. */
function layOut(rows: TranscriptRows, height = 2): number {
	rows.list.layoutViewport(20, height, () => {});
	return rows.list.lineCount;
}

/** The lines fullscreen shows in a viewport of `height`. */
function view(rows: TranscriptRows, height: number): string[] {
	const { frame, lineOffset } = rows.list.layoutViewport(20, height, () => {});
	return frame.lines.slice(lineOffset, lineOffset + height);
}

describe("TranscriptRows", () => {
	it("renders the rows without the header in regular mode, and the header first in fullscreen and on exit", () => {
		const rows = new TranscriptRows(new Row("header"));
		const user = new Row("question");
		rows.addChild(user, { prompt: true, key: "question" });
		rows.addChild(new Row("answer"));

		expect(rows.render(20).lines).toEqual(["question", "answer"]);
		expect(rows.children).toHaveLength(2);
		expect(rows.list.render(20).lines).toEqual(["header", "question", "answer"]);
		expect([...rows.frames(20)].map((frame) => frame.lines)).toEqual([["header"], ["question"], ["answer"]]);
		expect([0, 1, 2].map((position) => rows.list.rowAt(position)?.prompt)).toEqual([false, true, false]);
	});

	it("measures a row that changed off screen again once it is marked dirty", () => {
		const rows = new TranscriptRows(new Row());
		const changing = new Row("one");
		rows.addChild(changing);
		for (let index = 0; index < 5; index++) rows.addChild(new Row(`row ${index}`));
		rows.list.scrollToEnd();
		expect(layOut(rows)).toBe(6);

		changing.lines = ["one", "two", "three"];
		expect(layOut(rows)).toBe(6);
		rows.markDirty(changing);
		expect(layOut(rows)).toBe(8);
	});

	it("keeps the scroll position on a keyed row drawn again after clear", () => {
		const rows = new TranscriptRows(new Row("header"));
		const draw = (): void => {
			for (let index = 0; index < 10; index++) rows.addChild(new Row(`row ${index}`, "more"), { key: `${index}` });
		};
		draw();
		layOut(rows, 3);
		rows.list.scrollTo(11);
		expect(view(rows, 3)).toEqual(["row 5", "more", "row 6"]);

		rows.clear();
		draw();
		expect(view(rows, 3)).toEqual(["row 5", "more", "row 6"]);
		expect(rows.list.scrollTop).toBe(11);
	});

	it("keeps the scroll position on a row identified after it was added", () => {
		const rows = new TranscriptRows(new Row("header"));
		const draw = (message: Row, key?: string): void => {
			for (let index = 0; index < 4; index++) rows.addChild(new Row(`before ${index}`), { key: `before ${index}` });
			rows.addChild(message, key === undefined ? undefined : { key });
			for (let index = 0; index < 4; index++) rows.addChild(new Row(`after ${index}`), { key: `after ${index}` });
		};
		const streamed = new Row("streamed", "message");
		draw(streamed);
		layOut(rows, 2);
		rows.list.scrollTo(6);
		expect(view(rows, 2)).toEqual(["message", "after 0"]);

		rows.identify(streamed, "committed");
		rows.clear();
		draw(new Row("committed", "message"), "committed");
		expect(view(rows, 2)).toEqual(["message", "after 0"]);
	});

	it("renders every row afresh once the image render generation changed, without invalidate", () => {
		const cellDimensions = getCellDimensions();
		const header = new CachedRow("header");
		const rows = new TranscriptRows(header);
		const row = new CachedRow("before");
		rows.addChild(row, { key: "row" });
		try {
			expect(rows.render(20).lines).toEqual(["before"]);
			expect([...rows.frames(20)].map((frame) => frame.lines)).toEqual([["header"], ["before"]]);
			row.lines = ["after"];
			header.lines = ["header after"];
			expect(rows.render(20).lines).toEqual(["before"]);

			// As when the terminal's image support changes while the rows are not mounted to take `invalidate`.
			setCellDimensions({ widthPx: cellDimensions.widthPx + 1, heightPx: cellDimensions.heightPx });
			expect([...rows.frames(20)].map((frame) => frame.lines)).toEqual([["header after"], ["after"]]);
			expect(rows.render(20).lines).toEqual(["after"]);
			expect(rows.list.render(20).lines).toEqual(["header after", "after"]);
			expect([header.invalidations, row.invalidations]).toEqual([1, 1]);
		} finally {
			setCellDimensions(cellDimensions);
		}
	});

	it("ignores a key another row holds", () => {
		const rows = new TranscriptRows(new Row());
		rows.addChild(new Row("first"), { key: "same" });
		rows.addChild(new Row("second"), { key: "same" });
		expect(layOut(rows, 5)).toBe(2);
		expect(rows.list.render(20).lines).toEqual(["first", "second"]);
	});

	it("takes added and removed rows at the next layout", () => {
		const rows = new TranscriptRows(new Row());
		const first = new Row("first");
		rows.addChild(first);
		rows.addChild(new Row("second"));
		expect(layOut(rows, 5)).toBe(2);

		rows.removeChild(first);
		expect(rows.list.rowCount).toBe(3);
		expect(layOut(rows, 5)).toBe(1);
		rows.clear();
		expect(rows.children).toEqual([]);
		expect(layOut(rows, 5)).toBe(0);
	});
});

describe("TranscriptRows scrollback", () => {
	it("commits final rows to scrollback once, header first, and keeps the last row live", () => {
		const rows = new TranscriptRows(new Row("header"));
		const question = new Row("question");
		rows.addChild(question, { key: "question" });
		expect(frame(rows, 10)).toEqual({ live: ["question"], committed: ["header"], replay: false });
		expect(rows.hasScrollback).toBe(true);

		const answer = new Row("answer");
		rows.addChild(answer, { key: "answer" });
		expect(frame(rows, 10)).toEqual({ live: ["answer"], committed: ["question"], replay: false });
		expect(frame(rows, 10)).toEqual({ live: ["answer"], committed: [], replay: false });
		const renders = question.renders;
		frame(rows, 10);
		expect(question.renders).toBe(renders);
	});

	it("keeps a row that can still change, and every row below it, live until it is final", () => {
		const rows = new TranscriptRows(new Row());
		let running = true;
		rows.addChild(new Row("tool: running"), { key: "tool", final: () => !running });
		rows.addChild(new Row("notice"));
		rows.addChild(new Row("last"));
		expect(frame(rows, 10).live).toEqual(["tool: running", "notice", "last"]);

		running = false;
		expect(frame(rows, 10)).toEqual({ live: ["last"], committed: ["tool: running", "notice"], replay: false });
	});

	it("commits rows that no longer fit whether or not they are final, and the settled lines of a taller last row", () => {
		const rows = new TranscriptRows(new Row());
		rows.addChild(new Row("tool"), { final: () => false });
		const streaming = new Row("line 1", "line 2", "line 3");
		rows.addChild(streaming, { final: () => false, settled: () => streaming.lines.length - 1 });
		expect(frame(rows, 2)).toEqual({ live: ["line 2", "line 3"], committed: ["tool", "line 1"], replay: false });

		streaming.lines = ["line 1", "line 2", "line 3", "line 4"];
		expect(frame(rows, 2)).toEqual({ live: ["line 3", "line 4"], committed: ["line 2"], replay: false });
		expect(frame(rows, 3)).toEqual({ live: ["line 3", "line 4"], committed: [], replay: false });

		// A row that shrank within the lines in scrollback shows whole again.
		streaming.lines = ["rewritten"];
		expect(frame(rows, 3).live).toEqual(["rewritten"]);
	});

	it("cuts the row at the commit point afresh after it changed above its lines in scrollback, keeping scrollback", () => {
		const rows = new TranscriptRows(new Row());
		const tool = new Row("tool", "out 1", "out 2");
		rows.addChild(tool, { key: "tool", final: () => false, settled: () => tool.lines.length });
		expect(frame(rows, 1)).toEqual({ live: ["out 2"], committed: ["tool", "out 1"], replay: false });

		// Expanded, as a toggle does: the row shows whole again rather than cut at the old line count.
		tool.lines = ["tool", "head", "out 1", "out 2"];
		rows.recutCommitPoint();
		expect(frame(rows, 5)).toEqual({ live: ["tool", "head", "out 1", "out 2"], committed: [], replay: false });
		expect(frame(rows, 1)).toEqual({ live: ["out 2"], committed: ["tool", "head", "out 1"], replay: false });

		tool.lines = [...tool.lines, "out 3"];
		expect(frame(rows, 1)).toEqual({ live: ["out 3"], committed: ["out 2"], replay: false });
	});

	it("keeps a row that can still change live when all of it is in scrollback, so lines it gains show", () => {
		const rows = new TranscriptRows(new Row());
		const streaming = new Row("chunk 1");
		rows.addChild(streaming, { final: () => false });
		rows.addChild(new Row());
		expect(frame(rows, 0)).toEqual({ live: [], committed: ["chunk 1"], replay: false });

		streaming.lines = ["chunk 1", "chunk 2"];
		expect(frame(rows, 1)).toEqual({ live: ["chunk 2"], committed: [], replay: false });
	});

	it("replays scrollback when the row cut at the commit point renders at another width", () => {
		const rows = new TranscriptRows(new Row());
		const streaming = new WrappedRow("abcdefghijklmnopqrstuvwx");
		rows.addChild(streaming, {
			final: () => false,
			settled: (width) => Math.floor(streaming.text.length / width),
		});
		const take = (width: number, budget: number) => frame(rows, budget, width);
		expect(take(8, 1)).toEqual({ live: ["qrstuvwx"], committed: ["abcdefgh", "ijklmnop"], replay: false });

		// Narrower: the lines in scrollback cover less of the row than before, so none repeat live.
		expect(take(4, 1)).toEqual({
			live: ["uvwx"],
			committed: ["abcd", "efgh", "ijkl", "mnop", "qrst"],
			replay: true,
		});

		// Wider: the lines in scrollback cover more of the row than before, so none go missing.
		expect(take(12, 1)).toEqual({ live: ["mnopqrstuvwx"], committed: ["abcdefghijkl"], replay: true });

		// At an unchanged width, the row keeps committing its first lines without a replay.
		streaming.text += "yz";
		expect(take(12, 1)).toEqual({ live: ["yz"], committed: ["mnopqrstuvwx"], replay: false });
	});

	it("causes no replay at another width when nothing of the last row is in scrollback", () => {
		const rows = new TranscriptRows(new Row());
		rows.addChild(new WrappedRow("abcdefghijklmnopqrstuvwx"), { final: () => false });
		expect(frame(rows, 1, 8)).toEqual({ live: ["qrstuvwx"], committed: [], replay: false });
		expect(frame(rows, 1, 4)).toEqual({ live: ["uvwx"], committed: [], replay: false });
		expect(frame(rows, 1, 12)).toEqual({ live: ["mnopqrstuvwx"], committed: [], replay: false });
	});

	it("holds back what a changing last row has not settled until it settles, is final, or another row follows", () => {
		const draw = () => {
			const rows = new TranscriptRows(new Row());
			const row = new Row("[running]", "out 1", "out 2", "out 3");
			const state = { final: false, settled: 0 };
			rows.addChild(row, { final: () => state.final, settled: () => state.settled });
			expect(frame(rows, 2)).toEqual({ live: ["out 2", "out 3"], committed: [], replay: false });
			return { rows, row, state };
		};

		const settling = draw();
		settling.state.settled = 1;
		expect(frame(settling.rows, 2)).toEqual({ live: ["out 2", "out 3"], committed: ["[running]"], replay: false });
		// More of the row settled than has to leave the screen: only what does not fit is written.
		settling.state.settled = 4;
		expect(frame(settling.rows, 2)).toEqual({ live: ["out 2", "out 3"], committed: ["out 1"], replay: false });

		const ending = draw();
		ending.row.lines[0] = "[done]";
		ending.state.final = true;
		expect(frame(ending.rows, 2)).toEqual({
			live: ["out 2", "out 3"],
			committed: ["[done]", "out 1"],
			replay: false,
		});

		const followed = draw();
		followed.rows.addChild(new Row("next"));
		expect(frame(followed.rows, 2)).toEqual({
			live: ["out 3", "next"],
			committed: ["[running]", "out 1", "out 2"],
			replay: false,
		});
	});

	it.each([
		["with settled lines", 1],
		["without settled lines", Number.POSITIVE_INFINITY],
	])(
		"keeps every line of a growing last row %s when the room goes to no row, to one, and back",
		(_name, unsettled) => {
			const rows = new TranscriptRows(new Row());
			const streaming = new Row();
			let final = false;
			rows.addChild(streaming, {
				final: () => final,
				settled: () => Math.max(0, streaming.lines.length - unsettled),
			});
			const scrollback: string[] = [];
			let live: string[] = [];
			const draw = (budget: number): void => {
				const drawn = frame(rows, budget);
				expect(drawn.replay).toBe(false);
				scrollback.push(...drawn.committed);
				live = drawn.live;
				expect(live).toEqual(streaming.lines.slice(streaming.lines.length - live.length));
			};
			for (const [step, budget] of [4, 0, 1, 4, 0, 0, 1, 1, 4, 4].entries()) {
				// The line being written changes until the next one starts.
				if (step > 0) streaming.lines[streaming.lines.length - 1] = `line ${step}`;
				streaming.lines.push("li");
				draw(budget);
				expect(scrollback).toEqual(streaming.lines.slice(0, scrollback.length));
			}
			expect(scrollback.length > 0).toBe(unsettled === 1);
			final = true;
			draw(4);
			expect([...scrollback, ...live]).toEqual(streaming.lines);
		},
	);

	it.each([
		["in the middle", ["text 1", "IMAGE", "", "", "text 2", "text 3"], 1],
		["at the end", ["text 1", "text 2", "IMAGE", "", ""], 2],
	])("writes an image %s of a changing last row whole or not at all", (_place, lines, top) => {
		const sequence = "IMAGE";
		const placement = {
			top,
			left: 0,
			columns: 2,
			rows: 3,
			hiddenTopRows: 0,
			contentKey: "kitty-test",
			renderSequence: () => sequence,
		};
		const image = createRenderFrame(lines, [{ ...placement, protocol: "kitty" }]);
		const row = { render: () => image, invalidate: () => {} };
		for (let budget = 0; budget <= lines.length; budget++) {
			for (let settled = 0; settled <= lines.length; settled++) {
				const rows = new TranscriptRows(new Row());
				rows.addChild(row, { final: () => false, settled: () => settled });
				const live = rows.renderLive(20, budget);
				const { frames } = rows.takeCommitted(20);
				for (const drawn of [live, ...frames]) {
					const start = drawn.lines.indexOf(sequence);
					expect(drawn.images.map(({ top, rows }) => ({ top, rows }))).toEqual(
						start === -1 ? [] : [{ top: start, rows: 3 }],
					);
					if (start !== -1) expect(drawn.lines.length).toBeGreaterThanOrEqual(start + 3);
				}
				// What is written is the start of the row, and never a line that still shows.
				const committed = frames.flatMap((drawn) => drawn.lines);
				expect(committed).toEqual(lines.slice(0, committed.length));
				expect(committed.length + live.lines.length).toBeLessThanOrEqual(lines.length);
			}
		}
	});

	it("replays the newest committed rows up to the cap, under a notice when older rows were left out", () => {
		const rows = new TranscriptRows(
			new Row("header"),
			{},
			{
				replayLines: () => 3,
				replayNotice: () => createRenderFrame(["(see /transcript)"]),
			},
		);
		for (let index = 1; index <= 5; index++) rows.addChild(new Row(`row ${index}`), { key: `${index}` });
		rows.addChild(new Row("live"));
		frame(rows, 10);

		rows.requestReplay();
		expect(frame(rows, 10)).toEqual({
			live: ["live"],
			committed: ["(see /transcript)", "row 3", "row 4", "row 5"],
			replay: true,
		});
		expect(frame(rows, 10).replay).toBe(false);
	});

	it("writes at most the replay cap of the newest committed lines in one take, under the notice", () => {
		const rows = new TranscriptRows(
			new Row(),
			{},
			{
				replayLines: () => 3,
				replayNotice: () => createRenderFrame(["(see /transcript)"]),
			},
		);
		for (let index = 1; index <= 4; index++) rows.addChild(new Row(`row ${index}`, "more"), { key: `${index}` });
		rows.addChild(new Row("live"));
		expect(frame(rows, 10)).toEqual({
			live: ["live"],
			committed: ["(see /transcript)", "more", "row 4", "more"],
			replay: false,
		});
	});

	it("keeps scrollback when the rows are drawn afresh under the same keys, with or without notices among them", () => {
		const rows = new TranscriptRows(new Row());
		const draw = (): void => {
			rows.addChild(new Row("question"), { key: "question" });
			rows.addChild(new Row("answer"), { key: "answer" });
		};
		rows.addChild(new Row("notice"));
		draw();
		rows.addChild(new Row("live"));
		expect(frame(rows, 10).committed).toEqual(["notice", "question", "answer"]);

		rows.clear();
		draw();
		rows.addChild(new Row("live again"));
		expect(frame(rows, 10)).toEqual({ live: ["live again"], committed: [], replay: false });
	});

	it("replays scrollback when committed rows come after one that is not, or the transcript restarts", () => {
		const rows = new TranscriptRows(new Row("header"));
		rows.addChild(new Row("a"), { key: "a" });
		rows.addChild(new Row("b"), { key: "b" });
		frame(rows, 10);

		rows.clear();
		rows.addChild(new Row("inserted"), { key: "inserted" });
		rows.addChild(new Row("a"), { key: "a" });
		rows.addChild(new Row("b"), { key: "b" });
		expect(frame(rows, 10)).toEqual({ live: ["b"], committed: ["header", "inserted", "a"], replay: true });

		rows.restartScrollback();
		rows.clear();
		rows.addChild(new Row("other log"), { key: "other" });
		rows.addChild(new Row("tail"), { key: "tail" });
		expect(frame(rows, 10)).toEqual({ live: ["tail"], committed: ["header", "other log"], replay: true });
	});

	it("takes the rows after a count, in order, and leaves scrollback alone when none of them is in it", () => {
		const rows = new TranscriptRows(new Row("header"));
		for (const line of ["one", "two", "three"]) rows.addChild(new Row(line));
		expect(frame(rows, 10).committed).toEqual(["header", "one", "two"]);
		const [three] = rows.takeAfter(2);
		expect(rows.render(20).lines).toEqual(["one", "two"]);
		expect(rows.takeAfter(2)).toEqual([]);

		rows.addChild(new Row("between"));
		rows.addChild(three!);
		expect(frame(rows, 10)).toEqual({ live: ["three"], committed: ["between"], replay: false });
	});

	it("replays scrollback once without the taken rows, wherever they were in it, whole or in part", () => {
		const rows = new TranscriptRows(new Row("header"));
		for (const line of ["said", "more"]) rows.addChild(new Row(line));
		expect(frame(rows, 10).committed).toEqual(["header", "said"]);
		const taken = rows.takeAfter(0);
		expect(taken).toHaveLength(2);
		for (const row of [new Row("history"), ...taken]) rows.addChild(row);
		expect(frame(rows, 10)).toEqual({
			live: ["more"],
			committed: ["header", "history", "said"],
			replay: true,
		});
		expect(frame(rows, 10)).toEqual({ live: ["more"], committed: [], replay: false });

		// Only the first lines of a row that does not fit are in scrollback.
		const tall = new TranscriptRows(new Row("header"));
		tall.addChild(new Row("a", "b", "c", "d"));
		expect(frame(tall, 2)).toEqual({ live: ["c", "d"], committed: ["header", "a", "b"], replay: false });
		const cut = tall.takeAfter(0);
		for (const row of [new Row("history"), ...cut]) tall.addChild(row);
		expect(frame(tall, 10)).toEqual({ live: ["a", "b", "c", "d"], committed: ["header", "history"], replay: true });
	});

	it("folds rows in fullscreen's list only: a summary in their place and replaced rows under their own keys", () => {
		const rows = new TranscriptRows(new Row("header"));
		const call = new Row("call");
		const reply = new Row("thinking", "reply");
		rows.addChild(new Row("prompt"), { key: "prompt", prompt: true });
		rows.addChild(call, { key: "call" });
		rows.addChild(new Row("notice"), { key: "notice" });
		rows.addChild(reply, { key: "reply" });
		rows.setFolds([{ summary: new Row("summary"), hidden: [call], replaced: new Map([[reply, new Row("reply")]]) }]);

		expect(rows.list.render(20).lines).toEqual(["header", "prompt", "summary", "notice", "reply"]);
		expect(rows.render(20).lines).toEqual(["prompt", "call", "notice", "thinking", "reply"]);
		expect([...rows.frames(20)].flatMap((shown) => shown.lines)).toContain("call");
		expect(frame(rows, 20)).toEqual({
			live: ["thinking", "reply"],
			committed: ["header", "prompt", "call", "notice"],
			replay: false,
		});

		rows.setFolds([]);
		expect(rows.list.render(20).lines).toEqual(["header", "prompt", "call", "notice", "thinking", "reply"]);
	});

	it("keeps fullscreen's view on the reply when the rows in view fold", () => {
		const rows = new TranscriptRows(new Row("header"));
		const calls = Array.from({ length: 6 }, (_, index) => new Row(`call ${index}`));
		const reply = new Row("thinking", "reply");
		rows.addChild(new Row("prompt"), { key: "prompt", prompt: true });
		for (const [index, call] of calls.entries()) rows.addChild(call, { key: `call-${index}` });
		rows.addChild(reply, { key: "reply" });
		for (let index = 0; index < 6; index++) rows.addChild(new Row(`after ${index}`), { key: `after-${index}` });
		layOut(rows);
		rows.list.scrollTo(4);
		expect(view(rows, 2)).toEqual(["call 2", "call 3"]);

		rows.setFolds([{ summary: new Row("summary"), hidden: calls, replaced: new Map([[reply, new Row("reply")]]) }]);
		expect(view(rows, 2)).toEqual(["reply", "after 0"]);
	});

	it("keeps the header live while headerFinal returns false, then commits once final", () => {
		let final = false;
		const header = new Row("header-0");
		const rows = new TranscriptRows(header, {}, { headerFinal: () => final });
		rows.addChild(new Row("startup-banner"));

		expect(frame(rows, 10)).toEqual({ live: ["header-0", "startup-banner"], committed: [], replay: false });
		expect(rows.hasScrollback).toBe(false);

		header.lines = ["header-1"];
		expect(frame(rows, 10)).toEqual({ live: ["header-1", "startup-banner"], committed: [], replay: false });

		final = true;
		header.lines = ["header-settled"];
		expect(frame(rows, 10)).toEqual({ live: ["startup-banner"], committed: ["header-settled"], replay: false });
		expect(rows.hasScrollback).toBe(true);
	});
});
