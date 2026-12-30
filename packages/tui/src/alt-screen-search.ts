import { Input } from "./components/input.ts";
import { type InlineButton, withInlineButtons } from "./inline-buttons.ts";
import { concatRenderFrames, createRenderFrame, type RenderFrame } from "./render-frame.ts";
import type { Component, Focusable } from "./tui.ts";
import { getGraphemeSegmenter, stripTerminalSequences, truncateToWidth, visibleWidth } from "./utils.ts";

const segmenter = getGraphemeSegmenter();

interface SearchSourceSpan {
	row: number;
	startCol: number;
	endCol: number;
}

export interface AltScreenSearchSegment {
	row: number;
	startCol: number;
	endCol: number;
}

export interface AltScreenSearchMatch {
	segments: AltScreenSearchSegment[];
}

function appendMappedText(
	text: string,
	span: SearchSourceSpan | undefined,
	corpus: { text: string; source: Array<SearchSourceSpan | undefined> },
): void {
	corpus.text += text;
	for (let index = 0; index < text.length; index++) corpus.source.push(span);
}

function buildSearchCorpus(lines: readonly string[]): {
	text: string;
	source: Array<SearchSourceSpan | undefined>;
} {
	const corpus: { text: string; source: Array<SearchSourceSpan | undefined> } = { text: "", source: [] };
	let pendingSeparator = false;

	for (let row = 0; row < lines.length; row++) {
		const line = stripTerminalSequences(lines[row] ?? "");
		let column = 0;
		for (const grapheme of segmenter.segment(line)) {
			const text = grapheme.segment;
			const width = visibleWidth(text);
			if (/^\s+$/u.test(text)) {
				if (corpus.text.length > 0) pendingSeparator = true;
				column += width;
				continue;
			}
			if (pendingSeparator) {
				appendMappedText(" ", undefined, corpus);
				pendingSeparator = false;
			}
			appendMappedText(text, { row, startCol: column, endCol: column + width }, corpus);
			column += width;
		}
		if (corpus.text.length > 0) pendingSeparator = true;
	}

	return corpus;
}

function normalizeQuery(query: string): string {
	return query.replace(/\s+/gu, " ").trim();
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function findAltScreenSearchMatches(lines: readonly string[], query: string): AltScreenSearchMatch[] {
	const normalizedQuery = normalizeQuery(query);
	if (!normalizedQuery) return [];

	const corpus = buildSearchCorpus(lines);
	const expression = new RegExp(escapeRegExp(normalizedQuery), "giu");
	const matches: AltScreenSearchMatch[] = [];

	for (const match of corpus.text.matchAll(expression)) {
		const start = match.index;
		const end = start + match[0].length;
		const segments: AltScreenSearchSegment[] = [];
		for (let index = start; index < end; index++) {
			const span = corpus.source[index];
			if (!span) continue;
			const previous = segments[segments.length - 1];
			if (previous && previous.row === span.row && span.startCol <= previous.endCol) {
				previous.endCol = Math.max(previous.endCol, span.endCol);
			} else {
				segments.push({ ...span });
			}
		}
		if (segments.length > 0) matches.push({ segments });
	}

	return matches;
}

function getAltScreenSearchMatchKey(match: AltScreenSearchMatch): string {
	const first = match.segments[0];
	const last = match.segments[match.segments.length - 1];
	return first && last ? `${first.row}:${first.startCol}:${last.row}:${last.endCol}` : "";
}

/** Searchable content: rows in content order, each with a stable key and a revision that changes with its lines. */
export interface AltScreenSearchContent {
	readonly rowCount: number;
	rowKey(position: number): string | undefined;
	/** Changes whenever the row's lines may have changed. */
	rowRevision(position: number): unknown;
	rowLines(position: number): readonly string[];
}

/** A place in searchable content: a row, and a line and column within that row's own lines. */
export interface AltScreenSearchPoint {
	position: number;
	line: number;
	col: number;
}

/** Identity of one match: a stable key, and its row's key and start within that row's own lines. */
export interface AltScreenSearchMatchRef {
	key: string;
	rowKey: string;
	line: number;
	col: number;
}

export interface IndexedSearchMatch extends AltScreenSearchMatch {
	ref: AltScreenSearchMatchRef;
}

/**
 * The nearest match in a walk: a match in a covered row, the first row on the way that must be scanned before the
 * answer is known, or no match anywhere.
 */
export type AltScreenSearchResolution =
	| { kind: "match"; ref: AltScreenSearchMatchRef }
	| { kind: "wait"; position: number }
	| { kind: "none" };

function wrapPosition(position: number, count: number): number {
	return ((position % count) + count) % count;
}

function getMatchRef(rowKey: string, match: AltScreenSearchMatch): AltScreenSearchMatchRef {
	const first = match.segments[0];
	return {
		key: `${rowKey}\n${getAltScreenSearchMatchKey(match)}`,
		rowKey,
		line: first?.row ?? 0,
		col: first?.startCol ?? 0,
	};
}

/**
 * Matches for one query, kept per content row with the revision the row was scanned at. A row is covered only when it
 * was scanned at its current revision; finding the nearest match never steps over a row that is not covered.
 */
export class AltScreenSearchIndex {
	private readonly rows = new Map<string, { revision: unknown; matches: AltScreenSearchMatch[] }>();
	private query = "";

	/** Forget every scanned row and search for `query` from now on. */
	reset(query: string): void {
		this.rows.clear();
		this.query = query;
	}

	/** Whether the row at `position` was scanned at its current revision. A row without a key has nothing to search. */
	isCovered(content: AltScreenSearchContent, position: number): boolean {
		const key = content.rowKey(position);
		if (key === undefined) return true;
		const row = this.rows.get(key);
		return row !== undefined && row.revision === content.rowRevision(position);
	}

	/**
	 * Scan rows that are not covered, walking from `start` in `direction` and wrapping around, until `budgetMs` has
	 * passed. At least one row is scanned per call so the search always progresses. Returns whether uncovered rows remain.
	 */
	scan(content: AltScreenSearchContent, start: number, direction: -1 | 1, budgetMs: number): boolean {
		const deadline = performance.now() + budgetMs;
		const count = content.rowCount;
		let scanned = false;
		for (let step = 0; step < count; step++) {
			const position = wrapPosition(start + direction * step, count);
			const key = content.rowKey(position);
			if (key === undefined || this.isCovered(content, position)) continue;
			if (scanned && performance.now() >= deadline) return true;
			// Read the lines first: rendering them can move the row to a new revision.
			const lines = content.rowLines(position);
			this.rows.set(key, {
				revision: content.rowRevision(position),
				matches: findAltScreenSearchMatches(lines, this.query),
			});
			scanned = true;
		}
		return false;
	}

	/** Keep segment lines local to their row: scanning other rows can change their absolute positions. */
	collect(content: AltScreenSearchContent): IndexedSearchMatch[] {
		const matches: IndexedSearchMatch[] = [];
		const present = new Set<string>();
		for (let position = 0; position < content.rowCount; position++) {
			const key = content.rowKey(position);
			if (key === undefined) continue;
			present.add(key);
			const row = this.rows.get(key);
			if (!row || row.matches.length === 0) continue;
			for (const match of row.matches) {
				matches.push({ segments: match.segments, ref: getMatchRef(key, match) });
			}
		}
		if (present.size < this.rows.size) {
			for (const key of this.rows.keys()) if (!present.has(key)) this.rows.delete(key);
		}
		return matches;
	}

	/**
	 * Walk from `origin` in `direction` to the nearest match, wrapping around once; `inclusive` counts a match that starts
	 * exactly at `origin`. Stops with `wait` at the first row on the way that is not covered, since a nearer match may be
	 * there, so the answer is always the one a fully scanned index would give.
	 */
	resolve(
		content: AltScreenSearchContent,
		origin: AltScreenSearchPoint,
		direction: -1 | 1,
		inclusive: boolean,
	): AltScreenSearchResolution {
		const count = content.rowCount;
		if (count === 0) return { kind: "none" };
		const start = wrapPosition(origin.position, count);
		const ahead = (match: AltScreenSearchMatch): boolean => {
			const first = match.segments[0];
			const order = ((first?.row ?? 0) - origin.line || (first?.startCol ?? 0) - origin.col) * direction;
			return order > 0 || (inclusive && order === 0);
		};
		for (let step = 0; step <= count; step++) {
			const position = wrapPosition(start + direction * step, count);
			if (!this.isCovered(content, position)) return { kind: "wait", position };
			const key = content.rowKey(position);
			const matches = key === undefined ? undefined : this.rows.get(key)?.matches;
			if (key === undefined || !matches) continue;
			// The origin row is visited twice: first for its matches ahead of the origin, then, after wrapping, the rest.
			const candidates =
				step === 0 ? matches.filter(ahead) : step === count ? matches.filter((m) => !ahead(m)) : matches;
			const match = direction > 0 ? candidates[0] : candidates[candidates.length - 1];
			if (match) return { kind: "match", ref: getMatchRef(key, match) };
		}
		return { kind: "none" };
	}
}

export interface AltScreenSearchControls {
	readonly onPrevious?: () => void;
	readonly onNext?: () => void;
	readonly onClose?: () => void;
}

export class AltScreenSearchComponent implements Component, Focusable {
	private readonly input = new Input();
	private readonly onQueryChange: (query: string) => void;
	private readonly controls: AltScreenSearchControls | undefined;
	private resultCount = 0;
	private resultIndex = -1;
	private resultPending = false;
	private _focused = false;

	constructor(onQueryChange: (query: string) => void, controls?: AltScreenSearchControls) {
		this.onQueryChange = onQueryChange;
		this.controls = controls;
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.input.focused = value;
	}

	/** Show the selected match and the match count; `pending` while the transcript is still being searched. */
	setResult(index: number, count: number, pending = false): void {
		this.resultIndex = index;
		this.resultCount = count;
		this.resultPending = pending;
	}

	handleInput(data: string): void {
		const previous = this.input.getValue();
		this.input.handleInput(data);
		const query = this.input.getValue();
		if (query !== previous) this.onQueryChange(query);
	}

	invalidate(): void {
		this.input.invalidate();
	}

	render(width: number): RenderFrame {
		const safeWidth = Math.max(1, width);
		const label = " Find transcript";
		const query = this.input.getValue();
		const more = this.resultPending ? "+" : "";
		const status = !query
			? ""
			: this.resultCount === 0
				? this.resultPending
					? "Searching "
					: "No matches "
				: `${this.resultIndex + 1}/${this.resultCount}${more} `;
		const labelWidth = visibleWidth(label);
		const statusWidth = visibleWidth(status);
		const gap = " ".repeat(Math.max(1, safeWidth - labelWidth - statusWidth));
		const title = truncateToWidth(`${label}${gap}${status}`, safeWidth, "");
		const padding = " ".repeat(Math.max(0, safeWidth - visibleWidth(title)));
		const titleFrame = createRenderFrame([`\x1b[7m${title}${padding}\x1b[27m`]);
		const controlItems: Array<{ text: string; onPress: () => void }> = [];
		if (query.length > 0 && this.controls?.onPrevious) {
			controlItems.push({ text: "↑ prev", onPress: this.controls.onPrevious });
		}
		if (query.length > 0 && this.controls?.onNext) {
			controlItems.push({ text: "↓ next", onPress: this.controls.onNext });
		}
		if (this.controls?.onClose) {
			controlItems.push({ text: query.length > 0 ? "×" : "× close", onPress: this.controls.onClose });
		}
		if (controlItems.length === 0) {
			return concatRenderFrames([titleFrame, this.input.render(safeWidth)]);
		}
		const sep = " · ";
		const rawControls = ` ${controlItems.map((item) => item.text).join(sep)}`;
		const controlsLine = truncateToWidth(rawControls, safeWidth, "");
		const controlsPadding = " ".repeat(Math.max(0, safeWidth - visibleWidth(controlsLine)));
		const buttons: InlineButton[] = [];
		let x = 1;
		for (const item of controlItems) {
			if (x >= safeWidth) break;
			const itemWidth = visibleWidth(item.text);
			const spanWidth = Math.min(itemWidth, safeWidth - x);
			if (spanWidth > 0) buttons.push({ x, y: 0, width: spanWidth, onPress: item.onPress });
			x += itemWidth + sep.length;
		}
		const rawControlsFrame = createRenderFrame([`\x1b[2m${controlsLine}${controlsPadding}\x1b[22m`]);
		const controlsFrame = buttons.length > 0 ? withInlineButtons(rawControlsFrame, buttons) : rawControlsFrame;
		return concatRenderFrames([titleFrame, this.input.render(safeWidth), controlsFrame]);
	}
}
