import { diffArrays } from "diff";
import type { LspDiagnostic, LspPosition } from "./client.ts";

/** Above this, every line is treated as part of one edited hunk instead of diffing further. */
const LINE_DIFF_TIMEOUT_MS = 100;

export interface BaselineComparison {
	/** Findings with no match in the pre-mutation baseline, in their original order. */
	introduced: LspDiagnostic[];
	/** Findings matched to a baseline finding. */
	preexisting: number;
	/** Baseline findings with no match after the mutation. */
	resolved: number;
}

/**
 * Old lines map to their new line when unchanged; lines inside an edited
 * region carry the index of the hunk that replaced them instead.
 */
interface LineMap {
	/** Non-negative: new line. Negative: -1 - hunk index. */
	oldToNew: number[];
	/** -1 for unchanged lines, else the hunk index. */
	newHunk: number[];
}

function buildLineMap(before: string, after: string): LineMap {
	const oldLines = before.split("\n");
	const newLines = after.split("\n");
	const changes = diffArrays(oldLines, newLines, { timeout: LINE_DIFF_TIMEOUT_MS });
	if (!changes) return { oldToNew: oldLines.map(() => -1), newHunk: newLines.map(() => 0) };
	const oldToNew: number[] = [];
	const newHunk: number[] = [];
	let hunk = 0;
	let inHunk = false;
	for (const change of changes) {
		const count = change.value.length;
		if (!change.added && !change.removed) {
			if (inHunk) hunk++;
			inHunk = false;
			for (let i = 0; i < count; i++) {
				oldToNew.push(newHunk.length);
				newHunk.push(-1);
			}
		} else {
			// Adjacent removals and additions form one hunk.
			inHunk = true;
			for (let i = 0; i < count; i++) {
				if (change.removed) oldToNew.push(-1 - hunk);
				else newHunk.push(hunk);
			}
		}
	}
	return { oldToNew, newHunk };
}

/** Servers may report one past the last line; such positions follow the last line. */
function lookup(lines: number[], line: number): { value: number; overflow: number } {
	const index = Math.min(line, lines.length - 1);
	return { value: lines[index], overflow: line - index };
}

function oldAnchor(map: LineMap, position: LspPosition): string {
	const { value, overflow } = lookup(map.oldToNew, position.line);
	return value >= 0 ? `L${value + overflow}` : `H${-1 - value}`;
}

function newAnchor(map: LineMap, position: LspPosition): string {
	const { value } = lookup(map.newHunk, position.line);
	return value < 0 ? `L${position.line}` : `H${value}`;
}

function identity(diagnostic: LspDiagnostic): string {
	return JSON.stringify([
		diagnostic.message,
		diagnostic.code ?? null,
		diagnostic.source ?? null,
		diagnostic.severity ?? 1,
	]);
}

function add(pool: Map<string, number[]>, key: string, index: number): void {
	const entries = pool.get(key);
	if (entries) entries.push(index);
	else pool.set(key, [index]);
}

/**
 * Match post-mutation findings against the pre-mutation baseline, one to one.
 *
 * A finding is pre-existing when a baseline finding has the same message,
 * code, source, and severity, and either its range maps exactly through the
 * edit's line changes, or both start in the same place: the same mapped line
 * or the same edited hunk. Shifted lines therefore do not make a finding new.
 */
export function compareWithBaseline(
	baseline: readonly LspDiagnostic[],
	before: string,
	current: readonly LspDiagnostic[],
	after: string,
): BaselineComparison {
	const map = buildLineMap(before, after);
	const exact = (diagnostic: LspDiagnostic, start: string, end: string) =>
		`${identity(diagnostic)}|${start}:${diagnostic.range.start.character}|${end}:${diagnostic.range.end.character}`;
	const unmatchedBaseline = new Set(baseline.keys());
	const unmatchedCurrent = new Set(current.keys());
	const exactPool = new Map<string, number[]>();
	baseline.forEach((diagnostic, index) => {
		const start = oldAnchor(map, diagnostic.range.start);
		const end = oldAnchor(map, diagnostic.range.end);
		if (start.startsWith("L") && end.startsWith("L")) add(exactPool, exact(diagnostic, start, end), index);
	});
	current.forEach((diagnostic, index) => {
		const key = exact(diagnostic, `L${diagnostic.range.start.line}`, `L${diagnostic.range.end.line}`);
		const entries = exactPool.get(key);
		if (!entries?.length) return;
		unmatchedBaseline.delete(entries.pop()!);
		unmatchedCurrent.delete(index);
	});
	const anchorPool = new Map<string, number[]>();
	for (const index of unmatchedBaseline) {
		const diagnostic = baseline[index];
		add(anchorPool, `${identity(diagnostic)}|${oldAnchor(map, diagnostic.range.start)}`, index);
	}
	for (const index of [...unmatchedCurrent]) {
		const diagnostic = current[index];
		const key = `${identity(diagnostic)}|${newAnchor(map, diagnostic.range.start)}`;
		const entries = anchorPool.get(key);
		if (!entries?.length) continue;
		unmatchedBaseline.delete(entries.pop()!);
		unmatchedCurrent.delete(index);
	}
	return {
		introduced: [...unmatchedCurrent].map((index) => current[index]),
		preexisting: current.length - unmatchedCurrent.size,
		resolved: unmatchedBaseline.size,
	};
}
