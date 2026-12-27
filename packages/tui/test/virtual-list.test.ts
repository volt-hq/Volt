import assert from "node:assert";
import { describe, it } from "node:test";
import { Image } from "../src/components/image.ts";
import { VirtualList, type VirtualListRow } from "../src/components/virtual-list.ts";
import { HeightIndex } from "../src/height-index.ts";
import { renderLayoutFrame } from "../src/layout.ts";
import { createRenderFrame, type RenderFrame } from "../src/render-frame.ts";
import {
	getCellDimensions,
	resetCapabilitiesCache,
	setCapabilities,
	setCellDimensions,
} from "../src/terminal-image.ts";
import type { Component } from "../src/tui.ts";
import { stripTerminalSequences } from "../src/utils.ts";
import { solidPngBase64 } from "./test-png.ts";

/** A row of `lines` lines that wraps to `ceil(text / width)` lines per line when `wrap` is set. */
class TestRow implements Component {
	renders = 0;
	invalidations = 0;
	readonly key: string;
	lines: number;
	wrap: number | undefined;

	constructor(key: string, lines: number, wrap?: number) {
		this.key = key;
		this.lines = lines;
		this.wrap = wrap;
	}

	render(width: number): RenderFrame {
		this.renders++;
		const perLine = this.wrap === undefined ? 1 : Math.max(1, Math.ceil(this.wrap / width));
		return createRenderFrame(Array.from({ length: this.lines * perLine }, (_value, index) => `${this.key}:${index}`));
	}

	invalidate(): void {
		this.invalidations++;
	}
}

function rowsOf(components: readonly TestRow[], live: ReadonlySet<string> = new Set()): VirtualListRow[] {
	return components.map((component) => ({ key: component.key, component, live: live.has(component.key) }));
}

function makeRows(count: number, lines: (index: number) => number, wrap?: number): TestRow[] {
	return Array.from({ length: count }, (_value, index) => new TestRow(`r${index}`, lines(index), wrap));
}

function screen(list: VirtualList, width: number, height: number): string[] {
	return renderLayoutFrame(list, width, height, () => {}).lines.map((line) => stripTerminalSequences(line).trimEnd());
}

async function settle(list: VirtualList, expectedLines: number): Promise<void> {
	for (let attempt = 0; attempt < 1000 && list.lineCount !== expectedLines; attempt++) {
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
	assert.strictEqual(list.lineCount, expectedLines);
}

describe("HeightIndex", () => {
	it("matches naive prefix sums across pushes, updates, and resets", () => {
		let seed = 7;
		const random = (limit: number): number => {
			seed = (seed * 1103515245 + 12345) % 2147483648;
			return seed % limit;
		};
		const index = new HeightIndex();
		const values: number[] = [];
		const check = (): void => {
			let sum = 0;
			for (let position = 0; position < values.length; position++) {
				assert.strictEqual(index.prefix(position), sum);
				for (let line = sum; line < sum + values[position]!; line++) assert.strictEqual(index.find(line), position);
				sum += values[position]!;
			}
			assert.strictEqual(index.total, sum);
		};
		for (let step = 0; step < 200; step++) {
			const action = random(10);
			if (action < 5 || values.length === 0) {
				const height = random(4);
				values.push(height);
				index.push(height);
			} else if (action < 9) {
				const position = random(values.length);
				values[position] = random(5);
				index.set(position, values[position]!);
			} else {
				for (let position = 0; position < values.length; position++) values[position] = random(3);
				index.reset(values);
			}
			check();
		}
		assert.strictEqual(new HeightIndex().find(0), -1);
	});
});

describe("VirtualList", () => {
	it("renders only the rows in view", () => {
		const rows = makeRows(10_000, () => 3);
		const list = new VirtualList(rowsOf(rows), { estimatedRowHeight: 3 });
		assert.deepStrictEqual(screen(list, 20, 4), ["r0:0", "r0:1", "r0:2", "r1:0"]);
		// New rows are measured in bounded batches.
		const rendered = rows.filter((row) => row.renders > 0).length;
		assert.ok(rendered < 300, `rendered ${rendered} rows`);
		assert.strictEqual(rows[5000]!.renders, 0);
		assert.strictEqual(rows[9999]!.renders, 0);

		list.scrollTo(3 * 5000 + 1);
		assert.deepStrictEqual(screen(list, 20, 3), ["r5000:1", "r5000:2", "r5001:0"]);
		assert.strictEqual(list.scrollTop, 15_001);
		list.dispose();
	});

	it("follows the end as rows are appended and grow", () => {
		const rows = makeRows(3, () => 2);
		const list = new VirtualList(rowsOf(rows), { follow: "end" });
		assert.deepStrictEqual(screen(list, 20, 3), ["r1:1", "r2:0", "r2:1"]);
		assert.strictEqual(list.isFollowingEnd, true);

		const tail = new TestRow("r3", 1);
		rows.push(tail);
		list.setRows(rowsOf(rows, new Set(["r3"])));
		assert.deepStrictEqual(screen(list, 20, 3), ["r2:0", "r2:1", "r3:0"]);

		// A live row re-renders every frame, so growth shows without markDirty.
		tail.lines = 3;
		assert.deepStrictEqual(screen(list, 20, 3), ["r3:0", "r3:1", "r3:2"]);
		assert.strictEqual(list.scrollTop, list.lineCount - 3);
		list.dispose();
	});

	it("keeps the view anchored when rows above it change height", () => {
		const rows = makeRows(20, () => 2);
		const list = new VirtualList(rowsOf(rows), { follow: "end" });
		screen(list, 20, 3);
		list.scrollTo(21);
		assert.strictEqual(list.isFollowingEnd, false);
		assert.deepStrictEqual(screen(list, 20, 3), ["r10:1", "r11:0", "r11:1"]);

		rows[2]!.lines = 7;
		list.markDirty("r2");
		rows.unshift(new TestRow("first", 4));
		list.setRows(rowsOf(rows));
		assert.deepStrictEqual(screen(list, 20, 3), ["r10:1", "r11:0", "r11:1"]);
		assert.strictEqual(list.scrollTop, 21 + 5 + 4);
		list.dispose();
	});

	it("moves the anchor to the next remaining row when its row is removed", () => {
		const rows = makeRows(10, () => 2);
		const list = new VirtualList(rowsOf(rows));
		screen(list, 20, 2);
		list.scrollTo(9);
		assert.deepStrictEqual(screen(list, 20, 2), ["r4:1", "r5:0"]);

		list.setRows(rowsOf(rows.filter((row) => row.key !== "r4")));
		assert.deepStrictEqual(screen(list, 20, 2), ["r5:0", "r5:1"]);
		list.dispose();
	});

	it("keeps the end at the bottom when content below the anchor shrinks", () => {
		const rows = makeRows(5, () => 3);
		const list = new VirtualList(rowsOf(rows));
		screen(list, 20, 4);
		list.scrollToEnd();
		assert.deepStrictEqual(screen(list, 20, 4), ["r3:2", "r4:0", "r4:1", "r4:2"]);

		rows[4]!.lines = 1;
		list.markDirty("r4");
		assert.deepStrictEqual(screen(list, 20, 4), ["r3:0", "r3:1", "r3:2", "r4:0"]);
		list.dispose();
	});

	it("re-renders the rows in view on every layout, marked dirty or not", () => {
		const rows = makeRows(10, () => 1);
		const list = new VirtualList(rowsOf(rows));
		assert.deepStrictEqual(screen(list, 20, 3), ["r0:0", "r1:0", "r2:0"]);
		const renders = rows.map((row) => row.renders);

		rows[1]!.lines = 2;
		assert.deepStrictEqual(screen(list, 20, 3), ["r0:0", "r1:0", "r1:1"]);
		assert.strictEqual(list.lineCount, 11);
		assert.deepStrictEqual(
			rows.map((row, index) => row.renders - renders[index]!),
			[1, 1, 0, 0, 0, 0, 0, 0, 0, 0],
		);
		list.dispose();
	});

	it("evicts row frames past frameCacheLines and keeps the cache bounded as rows change", () => {
		const rows = makeRows(20, () => 1);
		const list = new VirtualList(rowsOf(rows), { frameCacheLines: 3 });
		const renders = (): number[] => rows.map((row) => row.renders);
		const rerendered = (before: readonly number[], keys: readonly number[]): number[] =>
			keys.map((index) => rows[index]!.renders - before[index]!);
		const read = (lines: readonly number[]): void => {
			for (const line of lines) list.lineAt(line);
		};

		// The first layout measures every new row in order, so the last three rows hold the cache.
		screen(list, 20, 3);
		let before = renders();
		read([17, 18, 19]);
		assert.deepStrictEqual(renders(), before, "cached frames are reused off screen");

		// Reading another row evicts the least recently used frame, which renders again when read again.
		read([10]);
		before = renders();
		read([18, 19, 10]);
		assert.deepStrictEqual(rerendered(before, [18, 19, 10]), [0, 0, 0]);
		read([17]);
		assert.deepStrictEqual(rerendered(before, [17]), [1]);

		// Replaced, dropped, and removed frames keep the line accounting exact: three single-line frames still fit.
		rows[1]!.lines = 2;
		list.markDirty("r1");
		list.markAllDirty();
		list.setRows(rowsOf(rows.filter((row) => row.key !== "r0")));
		assert.deepStrictEqual(screen(list, 20, 3), ["r1:0", "r1:1", "r2:0"]);
		read([10, 11, 12]);
		before = renders();
		read([10, 11, 12]);
		assert.deepStrictEqual(renders(), before);
		read([13]);
		before = renders();
		read([10]);
		assert.deepStrictEqual(rerendered(before, [10]), [1]);
		list.dispose();
	});

	it("evicts the least recently used row frame", () => {
		const rows = makeRows(20, () => 1);
		const list = new VirtualList(rowsOf(rows), { frameCacheLines: 3 });
		const top = ["r0:0", "r1:0"];
		assert.deepStrictEqual(screen(list, 20, 2), top);
		assert.deepStrictEqual(screen(list, 20, 2), top);

		// r15 fills the cache and the next layout renders r0 and r1 again, so r16 must evict r15 rather than r0.
		assert.strictEqual(list.lineAt(15), "r15:0");
		assert.deepStrictEqual(screen(list, 20, 2), top);
		assert.strictEqual(list.lineAt(16), "r16:0");
		const before = rows.map((row) => row.renders);
		assert.deepStrictEqual(screen(list, 20, 2), top);
		assert.strictEqual(list.lineAt(15), "r15:0");
		assert.deepStrictEqual(
			[0, 1, 15, 16].map((index) => rows[index]!.renders - before[index]!),
			[1, 1, 1, 0],
		);
		list.dispose();
	});

	it("keeps a row frame larger than frameCacheLines while it is the newest", () => {
		const big = new TestRow("big", 6);
		const list = new VirtualList(rowsOf([big]), { frameCacheLines: 4 });
		assert.deepStrictEqual(screen(list, 20, 3), ["big:0", "big:1", "big:2"]);
		assert.strictEqual(list.lineAt(5), "big:5");
		assert.strictEqual(big.renders, 1);
		list.dispose();
	});

	it("does not trust a live row's height from an earlier render at another width", () => {
		const rows = makeRows(30, () => 1);
		const streaming = new TestRow("r5", 1, 40);
		rows[5] = streaming;
		const list = new VirtualList(rowsOf(rows, new Set(["r5"])), { estimatedRowHeight: 1 });
		screen(list, 40, 10);
		screen(list, 20, 10);

		// The row grows while laid out at width 20, then scrolls away before the width changes back.
		streaming.lines = 3;
		screen(list, 20, 10);
		list.scrollTo(20);
		screen(list, 20, 10);
		screen(list, 40, 10);

		assert.strictEqual(list.lineCount, 32);
		assert.deepStrictEqual(
			[5, 6, 7, 8].map((line) => list.lineAt(line)),
			["r5:0", "r5:1", "r5:2", "r6:0"],
		);
		list.dispose();
	});

	it("measures live rows' current height when sized by content", () => {
		const rows = makeRows(4, () => 1);
		const list = new VirtualList(rowsOf(rows, new Set(["r1"])));
		assert.strictEqual(list.measureHeight(20), 4);
		screen(list, 20, 4);

		rows[1]!.lines = 3;
		assert.strictEqual(list.measureHeight(20), 6);
		list.dispose();
	});

	it("re-measures a row whose live flag changes", () => {
		const rows = makeRows(3, () => 1);
		const list = new VirtualList(rowsOf(rows, new Set(["r1"])));
		screen(list, 20, 4);

		list.scrollTo(2);
		rows[1]!.lines = 2;
		list.setRows(rowsOf(rows));
		assert.deepStrictEqual(
			[1, 2, 3].map((line) => list.lineAt(line)),
			["r1:0", "r1:1", "r2:0"],
		);
		assert.strictEqual(list.lineCount, 4);
		list.dispose();
	});

	it("measures rows near the anchor first after a width change and refines the rest when idle", async () => {
		const rows = makeRows(200, () => 1, 40);
		const list = new VirtualList(rowsOf(rows), { follow: "end" });
		screen(list, 40, 3);
		await settle(list, 200);

		let requests = 0;
		const lines = renderLayoutFrame(list, 20, 3, () => requests++).lines.map((line) =>
			stripTerminalSequences(line).trimEnd(),
		);
		assert.deepStrictEqual(lines, ["r198:1", "r199:0", "r199:1"]);
		// Rows far from the anchor keep their previous height until refined.
		assert.ok(list.lineCount < 400);
		assert.strictEqual(rows[0]!.renders, 1);

		await settle(list, 400);
		assert.ok(requests > 0);
		assert.strictEqual(list.scrollTop, 397);
		list.dispose();
	});

	it("re-measures off-screen rows only when marked dirty", async () => {
		const rows = makeRows(50, () => 2);
		const list = new VirtualList(rowsOf(rows));
		screen(list, 20, 2);
		await settle(list, 100);

		rows[30]!.lines = 5;
		screen(list, 20, 2);
		assert.strictEqual(list.lineCount, 100);

		list.markDirty("r30");
		assert.deepStrictEqual(screen(list, 20, 2), ["r0:0", "r0:1"]);
		assert.strictEqual(list.lineCount, 103);
		list.dispose();
	});

	it("measures dirty rows beyond the layout budget in idle batches", async () => {
		const rows = makeRows(600, () => 1);
		// Zero estimates make `settle` wait until the first refinement pass has measured every row.
		const list = new VirtualList(rowsOf(rows), { estimatedRowHeight: 0 });
		screen(list, 20, 2);
		await settle(list, 600);

		for (const row of rows.slice(100, 500)) {
			row.lines = 2;
			list.markDirty(row.key);
		}
		assert.deepStrictEqual(screen(list, 20, 2), ["r0:0", "r1:0"]);
		assert.ok(list.lineCount < 1000);
		await settle(list, 1000);
		list.dispose();
	});

	it("re-measures every row after markAllDirty", async () => {
		const rows = makeRows(30, () => 1);
		const list = new VirtualList(rowsOf(rows));
		screen(list, 20, 2);
		await settle(list, 30);

		for (const row of rows) row.lines = 2;
		list.markAllDirty();
		assert.deepStrictEqual(screen(list, 20, 2), ["r0:0", "r0:1"]);
		await settle(list, 60);
		list.dispose();
	});

	it("exposes content lines without rendering the whole list", async () => {
		const rows = makeRows(100, (index) => (index % 3) + 1);
		const list = new VirtualList(rowsOf(rows));
		screen(list, 20, 5);
		const full = list.render(20).lines;
		await settle(list, full.length);

		for (const line of [0, 1, 57, full.length - 1]) assert.strictEqual(list.lineAt(line), full[line]);
		assert.strictEqual(list.lineAt(full.length), undefined);
		assert.deepStrictEqual(list.renderRange(10, 17).lines, full.slice(10, 17));
		assert.deepStrictEqual(list.renderRange(full.length - 2, full.length + 5).lines, full.slice(-2));
		list.dispose();
	});

	it("corrects estimated heights while reading lines", async () => {
		const rows = makeRows(10, () => 1, 40);
		const list = new VirtualList(rowsOf(rows));
		screen(list, 40, 1);
		await settle(list, 10);
		screen(list, 20, 1);
		assert.ok(list.lineCount < 20);
		assert.strictEqual(list.lineAt(7), "r3:1");
		assert.deepStrictEqual(list.renderRange(4, 9).lines, ["r2:0", "r2:1", "r3:0", "r3:1", "r4:0"]);
		// An open end reads to the last row, not to the estimated line count.
		assert.deepStrictEqual(list.renderRange(12, Number.POSITIVE_INFINITY).lines, [
			"r6:0",
			"r6:1",
			"r7:0",
			"r7:1",
			"r8:0",
			"r8:1",
			"r9:0",
			"r9:1",
		]);
		list.dispose();
	});

	it("tracks follow-end and returns unused scroll delta", () => {
		const list = new VirtualList(rowsOf(makeRows(5, () => 2)), { follow: "end" });
		screen(list, 20, 4);
		assert.strictEqual(list.scrollTop, 6);
		assert.strictEqual(list.scrollBy(-2), 0);
		assert.strictEqual(list.isFollowingEnd, false);
		assert.strictEqual(list.scrollBy(-10), -6);
		assert.strictEqual(list.scrollTop, 0);
		assert.strictEqual(list.scrollBy(100), 94);
		assert.strictEqual(list.isFollowingEnd, true);

		list.scrollTo(6, { disableFollow: true });
		assert.strictEqual(list.isFollowingEnd, false);
		screen(list, 20, 4);
		assert.strictEqual(list.isFollowingEnd, false);
		list.scrollToStart();
		assert.deepStrictEqual(screen(list, 20, 4), ["r0:0", "r0:1", "r1:0", "r1:1"]);
		list.dispose();
	});

	it("scrolls by exact lines through rows that only have estimated heights", () => {
		const rows = makeRows(600, () => 5);
		const list = new VirtualList(rowsOf(rows), { follow: "end" });
		assert.deepStrictEqual(screen(list, 20, 3), ["r599:2", "r599:3", "r599:4"]);
		// The layout budget measures the leading rows, so the rows above the tail still have estimated heights.
		assert.strictEqual(rows[598]!.renders, 0);

		assert.strictEqual(list.scrollBy(-1), 0);
		assert.deepStrictEqual(screen(list, 20, 3), ["r599:1", "r599:2", "r599:3"]);
		assert.strictEqual(list.scrollBy(-3), 0);
		assert.deepStrictEqual(screen(list, 20, 3), ["r598:3", "r598:4", "r599:0"]);
		assert.strictEqual(list.scrollBy(-10), 0);
		assert.deepStrictEqual(screen(list, 20, 3), ["r596:3", "r596:4", "r597:0"]);

		// The unused delta counts exact lines, and reaching the end resumes following it.
		assert.strictEqual(list.scrollBy(100), 86);
		assert.strictEqual(list.isFollowingEnd, true);
		assert.deepStrictEqual(screen(list, 20, 3), ["r599:2", "r599:3", "r599:4"]);
		list.dispose();
	});

	it("scrolls up by exact lines after a width change shrinks the rows above", async () => {
		const rows = makeRows(50, () => 1, 40);
		const list = new VirtualList(rowsOf(rows));
		screen(list, 20, 3);
		await settle(list, 100);
		list.scrollTo(40);
		assert.deepStrictEqual(screen(list, 20, 3), ["r20:0", "r20:1", "r21:0"]);

		// Rows above keep their two-line height from width 20 as an estimate; they are one line at width 40.
		assert.deepStrictEqual(screen(list, 40, 3), ["r20:0", "r21:0", "r22:0"]);
		assert.strictEqual(list.scrollBy(-1), 0);
		assert.deepStrictEqual(screen(list, 40, 3), ["r19:0", "r20:0", "r21:0"]);
		assert.strictEqual(list.scrollBy(-1000), -981);
		assert.deepStrictEqual(screen(list, 40, 3), ["r0:0", "r1:0", "r2:0"]);
		list.dispose();
	});

	it("lets a scroll before the next layout override a pending scrollToEnd", () => {
		const list = new VirtualList(rowsOf(makeRows(10, () => 2)), { follow: "end" });
		screen(list, 20, 4);
		list.scrollToEnd();
		list.scrollBy(-3);
		assert.deepStrictEqual(screen(list, 20, 4), ["r6:1", "r7:0", "r7:1", "r8:0"]);
		assert.strictEqual(list.scrollTop, 13);
		assert.strictEqual(list.isFollowingEnd, false);

		list.scrollToEnd();
		list.scrollTo(5);
		assert.deepStrictEqual(screen(list, 20, 4), ["r2:1", "r3:0", "r3:1", "r4:0"]);
		assert.strictEqual(list.isFollowingEnd, false);
		list.dispose();
	});

	it("paints its scrollbar beside the visible rows", () => {
		const list = new VirtualList(rowsOf(makeRows(10, () => 2)), {
			scrollbar: "always",
			scrollbarStyle: (text) => `[${text}]`,
		});
		const lines = renderLayoutFrame(list, 10, 4, () => {}).lines;
		assert.strictEqual(lines[0], "r0:0     [ ]");
		assert.strictEqual(stripTerminalSequences(lines[3] ?? "").trimEnd(), "r1:1");
		list.dispose();
	});

	it("renders the full frame for callers outside layout", () => {
		const list = new VirtualList(rowsOf(makeRows(3, () => 2)));
		assert.deepStrictEqual(list.render(10).lines, ["r0:0", "r0:1", "r1:0", "r1:1", "r2:0", "r2:1"]);
		list.dispose();
	});

	it("exposes rows by position and key without rendering them", () => {
		const rows = makeRows(5, () => 2);
		const list = new VirtualList(
			rowsOf(rows).map((row) => ({ ...row, prompt: row.key === "r3" })),
			{ estimatedRowHeight: 2 },
		);
		assert.strictEqual(list.rowAt(0)?.start, 0, "rows before the first layout start at 0");
		screen(list, 20, 2);
		const renders = rows.map((row) => row.renders);

		assert.deepStrictEqual(
			[0, 3].map((position) => {
				const row = list.rowAt(position);
				return row && { key: row.key, start: row.start, prompt: row.prompt };
			}),
			[
				{ key: "r0", start: 0, prompt: false },
				{ key: "r3", start: 6, prompt: true },
			],
		);
		assert.strictEqual(list.rowAt(5), undefined);
		assert.strictEqual(list.rowPosition("r4"), 4);
		assert.strictEqual(list.rowPosition("missing"), undefined);
		assert.deepStrictEqual(list.locateLine(7), { position: 3, offset: 1 });
		assert.strictEqual(list.locateLine(10), undefined);
		assert.deepStrictEqual(
			rows.map((row, index) => row.renders - renders[index]!),
			[0, 0, 0, 0, 0],
		);
		assert.deepStrictEqual(list.renderRowAt(2)?.lines, ["r2:0", "r2:1"]);
		list.dispose();
	});

	it("changes a row's revision whenever it renders a different frame object", () => {
		// Returns the same frame object until its content changes, as a component caching its frame does.
		let steadyFrame = createRenderFrame(["steady"]);
		const steady: Component = { render: () => steadyFrame, invalidate: () => {} };
		const rows = makeRows(30, () => 1);
		const list = new VirtualList([{ key: "steady", component: steady }, ...rowsOf(rows)]);
		const revision = (key: string): number | undefined => list.rowAt(list.rowPosition(key) ?? -1)?.revision;
		screen(list, 20, 2);

		const inView = { steady: revision("steady"), r0: revision("r0") };
		screen(list, 20, 2);
		assert.strictEqual(revision("steady"), inView.steady, "a row in view that renders the same frame");
		// Rows in view re-render on every layout: a new frame object takes a new revision, even with the same lines.
		assert.notStrictEqual(revision("r0"), inView.r0, "a row in view that renders a new frame object");

		steadyFrame = createRenderFrame(["changed"]);
		screen(list, 20, 2);
		assert.notStrictEqual(revision("steady"), inView.steady, "a row in view that changed without markDirty");

		const offscreen = revision("r20");
		list.renderRowAt(list.rowPosition("r20")!);
		assert.strictEqual(revision("r20"), offscreen, "an off-screen row read from its cached frame");
		list.markDirty("r20");
		assert.notStrictEqual(revision("r20"), offscreen, "an off-screen row marked dirty");
		list.dispose();
	});

	it("invalidates every row before it reads a frame once the image render generation changed", async () => {
		const cellDimensions = getCellDimensions();
		const rows = makeRows(30, () => 1);
		const list = new VirtualList(rowsOf(rows));
		try {
			screen(list, 20, 2);
			await settle(list, 30);
			// Changed off screen without markDirty: only the generation change re-measures it.
			rows[20]!.lines = 3;
			screen(list, 20, 2);
			assert.strictEqual(list.lineCount, 30);

			setCellDimensions({ widthPx: cellDimensions.widthPx + 1, heightPx: cellDimensions.heightPx });
			assert.deepStrictEqual(screen(list, 20, 2), ["r0:0", "r1:0"]);
			assert.deepStrictEqual(
				rows.map((row) => row.invalidations),
				rows.map(() => 1),
			);
			await settle(list, 32);
			screen(list, 20, 2);
			assert.ok(
				rows.every((row) => row.invalidations === 1),
				"the list invalidates once per change",
			);
		} finally {
			setCellDimensions(cellDimensions);
			list.dispose();
		}
	});

	it("rejects duplicate keys", () => {
		const row = new TestRow("same", 1);
		assert.throws(() => new VirtualList(rowsOf([row, row])), /Duplicate VirtualList row key: same/);
	});

	it("crops an image row that starts above the viewport", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const image = new Image(
				solidPngBase64(20, 30),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2, maxHeightCells: 3, imageId: 1163 },
			);
			const list = new VirtualList([
				{ key: "image", component: image },
				{ key: "text", component: new TestRow("text", 3) },
			]);
			renderLayoutFrame(list, 12, 2, () => {});
			list.scrollTo(1);
			const frame = renderLayoutFrame(list, 12, 2, () => {});
			const placement = frame.images[0];
			assert.ok(placement);
			assert.deepStrictEqual(
				{
					top: placement.top,
					left: placement.left,
					rows: placement.rows,
					hiddenTopRows: placement.hiddenTopRows,
					imageId: placement.imageId,
				},
				{ top: 0, left: 0, rows: 2, hiddenTopRows: 1, imageId: 1163 },
			);
			const seq = placement.renderSequence(placement.hiddenTopRows, placement.rows) ?? "";
			assert.ok(seq.includes("i=1163"));
			assert.ok(seq.includes("y=10,h=20"));
			list.dispose();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});
});
