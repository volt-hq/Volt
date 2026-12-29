import assert from "node:assert/strict";
import { it } from "node:test";
import { VirtualList, type VirtualListRow } from "../src/components/virtual-list.ts";
import { createRenderFrame } from "../src/render-frame.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { visibleWidth } from "../src/utils.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

class NoFlashTuiAltScreen extends TuiAltScreen {
	override flash(): void {
		// Omit transient inverse-video "Copied!" badges so every inverse cell in the terminal reflects selection alone.
	}
}

function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let z = Math.imul(state ^ (state >>> 15), 1 | state);
		z ^= z + Math.imul(z ^ (z >>> 7), 61 | z);
		return ((z ^ (z >>> 14)) >>> 0) / 4294967296;
	};
}

interface ModelRow {
	key: string;
	lines: string[];
}

const SAMPLE_LINES = ["alpha beta", "界wide世ok", "\x1b[32mstyled\x1b[0m word", "x", "one two three", "a界b好c"];

function randomRowLines(rng: () => number, allowEmpty: boolean): string[] {
	const count = allowEmpty && rng() < 0.12 ? 0 : 1 + Math.floor(rng() * 4);
	return Array.from({ length: count }, () => SAMPLE_LINES[Math.floor(rng() * SAMPLE_LINES.length)]!);
}

function buildListRows(rows: readonly ModelRow[]): VirtualListRow[] {
	return rows.map((row) => ({
		key: row.key,
		component: {
			render: () => createRenderFrame(row.lines),
			invalidate() {},
		},
	}));
}

/** Settle any scheduled TUI render and xterm parser write. */
async function settleScheduledRender(tui: TuiAltScreen, terminal: VirtualTerminal): Promise<void> {
	tui.renderNow();
	await terminal.flush();
}

/** Extract the inverse-highlighted text currently visible in `terminal`, or `undefined` if no cell is highlighted. */
function readHighlightedViewportText(terminal: VirtualTerminal): string | undefined {
	const viewport = terminal.getViewport();
	const lines: string[] = [];
	let firstRow = -1;
	let lastRow = -1;
	const rowSlices: Array<{ hasInverse: boolean; text: string }> = [];

	for (let y = 0; y < terminal.rows; y++) {
		const raw = viewport[y] ?? "";
		let col = 0;
		let selected = "";
		let hasInverse = false;
		for (const ch of raw) {
			const w = visibleWidth(ch);
			if (w === 0) {
				if (hasInverse) selected += ch;
				continue;
			}
			const inv = terminal.getCellStyle(col, y).inverse;
			if (w === 2 && col + 1 < terminal.columns) {
				// Invariant: wide graphemes must never have split half-cell selection highlighting.
				assert.equal(
					terminal.getCellStyle(col + 1, y).inverse,
					inv,
					`split wide grapheme highlight at (${col}, ${y}) on "${raw}"`,
				);
			}
			if (inv) {
				hasInverse = true;
				selected += ch;
			}
			col += w;
		}
		for (let c = col; c < terminal.columns; c++) {
			if (terminal.getCellStyle(c, y).inverse) hasInverse = true;
		}
		if (hasInverse) {
			if (firstRow === -1) firstRow = y;
			lastRow = y;
		}
		rowSlices.push({ hasInverse, text: selected.trimEnd() });
	}

	if (firstRow === -1) return undefined;
	for (let y = firstRow; y <= lastRow; y++) {
		lines.push(rowSlices[y]!.text);
	}
	const joined = lines.join("\n");
	return joined.length > 0 ? joined : undefined;
}

function assertNoInverseCells(terminal: VirtualTerminal, context: string): void {
	for (let y = 0; y < terminal.rows; y++) {
		for (let x = 0; x < terminal.columns; x++) {
			assert.equal(terminal.getCellStyle(x, y).inverse, false, `unexpected inverse at (${x},${y}): ${context}`);
		}
	}
}

it("upholds highlight, clipboard, grapheme, resize, and key-lifecycle invariants across randomized transitions", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });

	const height = 4;

	for (let seed = 1; seed <= 100; seed++) {
		const rng = mulberry32(seed);
		let width = 16;
		const terminal = new VirtualTerminal(width, height);
		const copies: string[] = [];
		let nextId = 0;
		const retiredCompletedKeys = new Set<string>();
		const modelRows: ModelRow[] = Array.from({ length: 8 }, () => ({
			key: `k${nextId++}`,
			lines: randomRowLines(rng, false),
		}));

		const list = new VirtualList(buildListRows(modelRows), { frameCacheLines: 2, idleBatchMs: 0 });
		const tui = new NoFlashTuiAltScreen(terminal, false, undefined, {
			copySelection: async (text) => {
				copies.push(text);
				return true;
			},
		});
		tui.setLayoutRoot(list);
		tui.start();
		await settleScheduledRender(tui, terminal);

		let dragging = false;
		let anchorKey: string | undefined;
		let focusKey: string | undefined;
		let activeAutoScrollY: number | undefined;
		let unpaintedHistoryClean = true;

		const exactVisibleKeyAtRow = (y: number, clampToLastPainted: boolean): string | undefined => {
			list.measureHeight(width);
			const targetLine = list.scrollTop + y;
			let offset = 0;
			let lastNonEmptyKey: string | undefined;
			for (const row of modelRows) {
				if (row.lines.length > 0) lastNonEmptyKey = row.key;
				if (targetLine >= offset && targetLine < offset + row.lines.length) return row.key;
				offset += row.lines.length;
			}
			return clampToLastPainted ? lastNonEmptyKey : undefined;
		};

		const syncAutoScrollExtension = (): void => {
			if (dragging && activeAutoScrollY !== undefined) {
				focusKey = exactVisibleKeyAtRow(activeAutoScrollY, true);
			}
		};

		const clearTrackedSelection = (): void => {
			dragging = false;
			anchorKey = undefined;
			focusKey = undefined;
			activeAutoScrollY = undefined;
		};

		const invalidateIfEndpointMissing = (): void => {
			if (!anchorKey || !focusKey) return;
			const aExists = modelRows.some((r) => r.key === anchorKey);
			const fExists = modelRows.some((r) => r.key === focusKey);
			if (!aExists || !fExists) clearTrackedSelection();
		};

		try {
			for (let step = 0; step < 30; step++) {
				const action = rng();
				const x = 1 + Math.floor(rng() * width);
				const y = Math.floor(rng() * height);
				const sgrY = y + 1;

				if (action < 0.2) {
					if (dragging) {
						terminal.sendInput(`\x1b[<0;${x};${sgrY}m`);
						dragging = false;
						activeAutoScrollY = undefined;
						focusKey = exactVisibleKeyAtRow(y, true);
						await settleScheduledRender(tui, terminal);
						invalidateIfEndpointMissing();
					}
					const clicks = 1 + Math.floor(rng() * 3);
					for (let c = 0; c < clicks; c++) {
						terminal.sendInput(`\x1b[<0;${x};${sgrY}M`);
						if (c < clicks - 1) {
							terminal.sendInput(`\x1b[<0;${x};${sgrY}m`);
							await settleScheduledRender(tui, terminal);
						}
					}
					const hitKey = exactVisibleKeyAtRow(y, true);
					if (hitKey) {
						dragging = true;
						anchorKey = hitKey;
						focusKey = hitKey;
						activeAutoScrollY = undefined;
						unpaintedHistoryClean = true;
						retiredCompletedKeys.delete(hitKey);
					} else {
						clearTrackedSelection();
					}
					await settleScheduledRender(tui, terminal);
				} else if (action < 0.42) {
					terminal.sendInput(`\x1b[<32;${x};${sgrY}M`);
					if (dragging) {
						focusKey = exactVisibleKeyAtRow(y, true);
						activeAutoScrollY = y === 0 || y === height - 1 ? y : undefined;
					}
					await settleScheduledRender(tui, terminal);
					if (dragging && activeAutoScrollY !== undefined && rng() < 0.5) {
						t.mock.timers.tick(50);
						await settleScheduledRender(tui, terminal);
						syncAutoScrollExtension();
					}
				} else if (action < 0.58) {
					const pendingBeforeRelease = dragging && rng() < 0.25 && modelRows.length > 1;
					if (pendingBeforeRelease) {
						focusKey = exactVisibleKeyAtRow(y, true);
						activeAutoScrollY = undefined;
						const lease = tui.suspendRendering();
						const idx = Math.floor(rng() * modelRows.length);
						modelRows[idx] = { key: modelRows[idx]!.key, lines: randomRowLines(rng, true) };
						list.setRows(buildListRows(modelRows));
						const copyCountBefore = copies.length;
						terminal.sendInput(`\x1b[<0;${x};${sgrY}m`);
						dragging = false;
						lease.release();
						await settleScheduledRender(tui, terminal);
						invalidateIfEndpointMissing();
						assert.ok(copies.length >= copyCountBefore);
					} else {
						let expectedVisibleCopy: string | undefined;
						let checkExactEquivalence = false;
						if (dragging && anchorKey && focusKey) {
							terminal.sendInput(`\x1b[<32;${x};${sgrY}M`);
							focusKey = exactVisibleKeyAtRow(y, true);
							activeAutoScrollY = y === 0 || y === height - 1 ? y : undefined;
							await settleScheduledRender(tui, terminal);
							syncAutoScrollExtension();

							list.measureHeight(width);
							const aIdx = anchorKey ? modelRows.findIndex((r) => r.key === anchorKey) : -1;
							const fIdx = focusKey ? modelRows.findIndex((r) => r.key === focusKey) : -1;
							if (unpaintedHistoryClean && aIdx >= 0 && fIdx >= 0) {
								const minIdx = Math.min(aIdx, fIdx);
								const maxIdx = Math.max(aIdx, fIdx);
								let prefix = 0;
								for (let i = 0; i < minIdx; i++) prefix += modelRows[i]!.lines.length;
								let span = 0;
								for (let i = minIdx; i <= maxIdx; i++) span += modelRows[i]!.lines.length;
								if (prefix >= list.scrollTop && prefix + span <= list.scrollTop + height) {
									checkExactEquivalence = true;
									expectedVisibleCopy = readHighlightedViewportText(terminal);
								}
							}
						}
						const beforeCount = copies.length;
						terminal.sendInput(`\x1b[<0;${x};${sgrY}m`);
						const wasDragging = dragging;
						if (dragging) focusKey = exactVisibleKeyAtRow(y, true);
						dragging = false;
						activeAutoScrollY = undefined;
						await settleScheduledRender(tui, terminal);
						invalidateIfEndpointMissing();
						if (wasDragging && checkExactEquivalence) {
							const actualCopy = copies.length > beforeCount ? copies[copies.length - 1] : undefined;
							// Pressing past EOL on the first line (or ending on a 0-width empty line) legitimately copies a
							// boundary newline while having 0 character cells on that boundary line to invert on screen.
							const trimEmptyBoundaryLines = (s: string | undefined): string | undefined => {
								const stripped = s?.replace(/^\n|\n$/g, "");
								return stripped && stripped.length > 0 ? stripped : undefined;
							};
							assert.equal(
								trimEmptyBoundaryLines(actualCopy),
								trimEmptyBoundaryLines(expectedVisibleCopy),
								`seed=${seed} step=${step}: clipboard ${JSON.stringify(actualCopy)} !== highlighted ${JSON.stringify(expectedVisibleCopy)}`,
							);
						}
					}
				} else if (action < 0.72) {
					const delta = Math.floor(rng() * 7) - 3;
					list.scrollBy(delta);
					unpaintedHistoryClean = false;
					await settleScheduledRender(tui, terminal);
					syncAutoScrollExtension();
				} else if (action < 0.86) {
					if (modelRows.length > 0) {
						const idx = Math.floor(rng() * modelRows.length);
						modelRows[idx] = { key: modelRows[idx]!.key, lines: randomRowLines(rng, true) };
						list.setRows(buildListRows(modelRows));
						if (rng() < 0.5) list.markDirty(modelRows[idx]!.key);
						unpaintedHistoryClean = false;
						await settleScheduledRender(tui, terminal);
						syncAutoScrollExtension();
					}
				} else if (action < 0.94) {
					if (modelRows.length > 3 && rng() < 0.6) {
						const start = Math.floor(rng() * (modelRows.length - 2));
						const removed = modelRows.splice(start, 2, {
							key: `fold-${nextId++}`,
							lines: ["folded summary"],
						});
						list.setRows(buildListRows(modelRows));
						unpaintedHistoryClean = false;
						await settleScheduledRender(tui, terminal);
						syncAutoScrollExtension();
						invalidateIfEndpointMissing();
						if (!dragging) {
							for (const r of removed) retiredCompletedKeys.add(r.key);
						}
					} else if (retiredCompletedKeys.size > 0 && !dragging) {
						const recycledKey = retiredCompletedKeys.values().next().value!;
						retiredCompletedKeys.delete(recycledKey);
						modelRows.unshift({ key: recycledKey, lines: ["recycled row"] });
						list.setRows(buildListRows(modelRows));
						list.scrollToStart();
						await settleScheduledRender(tui, terminal);
						if (exactVisibleKeyAtRow(0, false) === recycledKey) {
							for (let col = 0; col < width; col++) {
								assert.equal(
									terminal.getCellStyle(col, 0).inverse,
									false,
									`seed=${seed} step=${step}: recycled key ${recycledKey} resurrected ghost highlight`,
								);
							}
						}
					}
				} else if (action < 0.98) {
					width = width === 16 ? 22 : 16;
					terminal.resize(width, height);
					clearTrackedSelection();
					await settleScheduledRender(tui, terminal);
					assertNoInverseCells(terminal, `seed=${seed} step=${step} after width resize`);
				} else {
					terminal.setFocus(false);
					terminal.setFocus(true);
					await settleScheduledRender(tui, terminal);
					if (dragging) {
						clearTrackedSelection();
						assertNoInverseCells(terminal, `seed=${seed} step=${step} after blur`);
					}
				}

				// 1. Always verify wide-grapheme highlight integrity on every frame.
				readHighlightedViewportText(terminal);

				// 2. Always verify row-ownership non-spillover: no row strictly outside `[min(anchor,focus) .. max(anchor,focus)]`
				//    may ever have an inverse cell.
				if (anchorKey && focusKey) {
					const aIdx = modelRows.findIndex((r) => r.key === anchorKey);
					const fIdx = modelRows.findIndex((r) => r.key === focusKey);
					if (aIdx >= 0 && fIdx >= 0) {
						const minIdx = Math.min(aIdx, fIdx);
						const maxIdx = Math.max(aIdx, fIdx);
						for (let sy = 0; sy < height; sy++) {
							const rowKey = exactVisibleKeyAtRow(sy, false);
							if (!rowKey) continue;
							const idx = modelRows.findIndex((r) => r.key === rowKey);
							if (idx >= minIdx && idx <= maxIdx) continue;
							for (let sx = 0; sx < width; sx++) {
								assert.equal(
									terminal.getCellStyle(sx, sy).inverse,
									false,
									`seed=${seed} step=${step}: highlight spilled onto unrelated row ${rowKey} (idx ${idx} outside [${minIdx}..${maxIdx}])`,
								);
							}
						}
					}
				} else {
					assertNoInverseCells(terminal, `seed=${seed} step=${step} with no valid selection`);
				}
			}
		} finally {
			tui.stop({ preserveScreen: true });
			list.dispose();
		}
	}
});
