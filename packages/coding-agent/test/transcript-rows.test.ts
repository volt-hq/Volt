import { type Component, createRenderFrame, type RenderFrame } from "@hansjm10/volt-tui";
import { describe, expect, it } from "vitest";
import { TranscriptRows } from "../src/modes/interactive/client/transcript-rows.ts";

class Row implements Component {
	lines: string[];
	renders = 0;

	constructor(...lines: string[]) {
		this.lines = lines;
	}

	render(): RenderFrame {
		this.renders++;
		return createRenderFrame([...this.lines]);
	}

	invalidate(): void {}
}

/** Lay out the list's viewport and read its line count, as fullscreen does. */
function layOut(rows: TranscriptRows, height = 2): number {
	rows.list.layoutViewport(20, height, () => {});
	return rows.list.lineCount;
}

describe("TranscriptRows", () => {
	it("renders the rows without the header in regular mode, and the header first in fullscreen and on exit", () => {
		const rows = new TranscriptRows(new Row("header"));
		const user = new Row("question");
		rows.addChild(user, { prompt: true });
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
