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
