import assert from "node:assert";
import { describe, it } from "node:test";
import {
	type AltScreenSearchContent,
	AltScreenSearchIndex,
	type AltScreenSearchPoint,
} from "../src/alt-screen-search.ts";

interface FakeRow {
	key: string;
	lines: string[];
	revision: number;
}

class FakeContent implements AltScreenSearchContent {
	readonly rows: FakeRow[];
	/** Positions whose rows a scan cannot see, to leave them never scanned. */
	hidden: ReadonlySet<number> = new Set();

	constructor(rows: FakeRow[]) {
		this.rows = rows;
	}

	get rowCount(): number {
		return this.rows.length;
	}

	rowKey(position: number): string | undefined {
		return this.hidden.has(position) ? undefined : this.rows[position]?.key;
	}

	rowStart(position: number): number {
		let start = 0;
		for (let index = 0; index < position; index++) start += this.rows[index]?.lines.length ?? 0;
		return start;
	}

	rowRevision(position: number): unknown {
		return this.rows[position]?.revision;
	}

	rowLines(position: number): readonly string[] {
		return this.rows[position]?.lines ?? [];
	}
}

function scanAll(index: AltScreenSearchIndex, content: AltScreenSearchContent): void {
	assert.strictEqual(index.scan(content, 0, 1, Number.POSITIVE_INFINITY), false);
}

/** Two lines each: no match, one match, and three matches with two on one line. */
const PATTERNS = [
	["plain", "plain"],
	["x needle", "plain"],
	["needle needle", "needle"],
] as const;

/** How a row outside the scanned set is left: never scanned, or scanned before its lines changed. */
const UNCOVERED = ["never scanned", "stale without matches", "stale with matches"] as const;

const ROWS = 4;

function* product(size: number, base: number): Generator<number[]> {
	for (let value = 0; value < base ** size; value++) {
		yield Array.from({ length: size }, (_, digit) => Math.floor(value / base ** digit) % base);
	}
}

describe("AltScreenSearchIndex", () => {
	it("resolves to the match a fully scanned index finds, or waits on an uncovered row", () => {
		const origins: AltScreenSearchPoint[] = [];
		for (let position = 0; position < ROWS; position++) {
			for (const line of [0, 1]) for (const col of [0, 3]) origins.push({ position, line, col });
		}
		let waits = 0;
		let matches = 0;
		for (const patterns of product(ROWS, PATTERNS.length)) {
			const content = new FakeContent(
				patterns.map((pattern, position) => ({
					key: `row${position}`,
					lines: [...PATTERNS[pattern]!],
					revision: 1,
				})),
			);
			const full = new AltScreenSearchIndex();
			full.reset("needle");
			scanAll(full, content);
			for (const uncovered of product(ROWS, 2)) {
				for (const kind of UNCOVERED) {
					const partial = new AltScreenSearchIndex();
					partial.reset("needle");
					const stale = uncovered.flatMap((flag, position) => (flag ? [position] : []));
					if (kind === "never scanned") {
						content.hidden = new Set(stale);
						scanAll(partial, content);
						content.hidden = new Set();
					} else {
						const current = stale.map((position) => content.rows[position]!.lines);
						for (const position of stale) {
							content.rows[position]!.lines = [...PATTERNS[kind === "stale with matches" ? 2 : 0]];
							content.rows[position]!.revision = 0;
						}
						scanAll(partial, content);
						stale.forEach((position, at) => {
							content.rows[position]!.lines = current[at]!;
							content.rows[position]!.revision = 1;
						});
					}
					for (const origin of origins) {
						for (const direction of [1, -1] as const) {
							for (const inclusive of [true, false]) {
								const expected = full.resolve(content, origin, direction, inclusive);
								const actual = partial.resolve(content, origin, direction, inclusive);
								const context = JSON.stringify({ patterns, stale, kind, origin, direction, inclusive });
								if (actual.kind === "wait") {
									waits++;
									assert.ok(stale.length > 0, context);
									assert.strictEqual(partial.isCovered(content, actual.position), false, context);
								} else {
									if (actual.kind === "match") matches++;
									assert.deepStrictEqual(actual, expected, context);
								}
							}
						}
					}
				}
			}
		}
		assert.ok(waits > 0 && matches > 0);
	});

	it("waits on rows a wrapped scan has not reached before stepping back across them", () => {
		const content = new FakeContent(
			Array.from({ length: 10 }, (_, position) => ({
				key: `row${position}`,
				lines: [[2, 5, 8].includes(position) ? `needle ${position}` : `row ${position}`],
				revision: 1,
			})),
		);
		const index = new AltScreenSearchIndex();
		index.reset("needle");
		// From row 7, one row per call: 7, 8, 9, then wrapped to 0, 1, 2, 3. Rows 4 to 6 are not scanned.
		for (let call = 0; call < 7; call++) assert.strictEqual(index.scan(content, 7, 1, 0), true);
		assert.deepStrictEqual(
			[...Array(10).keys()].filter((position) => index.isCovered(content, position)),
			[0, 1, 2, 3, 7, 8, 9],
		);

		const fromRow8 = { position: 8, line: 0, col: 0 };
		assert.deepStrictEqual(index.resolve(content, fromRow8, -1, false), { kind: "wait", position: 6 });
		index.scan(content, 6, -1, 0);
		assert.deepStrictEqual(index.resolve(content, fromRow8, -1, false), { kind: "wait", position: 5 });
		index.scan(content, 5, -1, 0);
		assert.deepStrictEqual(index.resolve(content, fromRow8, -1, false), {
			kind: "match",
			ref: { key: "row5\n0:0:0:6", rowKey: "row5", line: 0, col: 0 },
		});
		// Forward from row 2 the gap waits too, rather than jumping to row 8.
		assert.deepStrictEqual(index.resolve(content, { position: 2, line: 0, col: 0 }, 1, false), {
			kind: "wait",
			position: 4,
		});
	});
});
