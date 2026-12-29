import {
	type CellDecoration,
	extractSegments,
	getActiveOsc8Close,
	type LinkSpan,
	osc8Spans,
	sliceByColumn,
	sliceWithWidth,
	visibleWidth,
} from "./utils.ts";

const SEGMENT_RESET = "\x1b[0m\x1b]8;;\x07";

type CellRange = Pick<CellDecoration, "start" | "end">;

interface RowSpans {
	links: LinkSpan[];
	protected: CellRange[];
}

/** Sparse, frame-local targets and higher-priority styles. Both follow the same structural cuts. */
export class FrameLinks {
	private rows = new Map<number, RowSpans>();

	cropTop(start: number): void {
		const visible = new Map<number, RowSpans>();
		for (const [row, spans] of this.rows) {
			if (row >= start) visible.set(row - start, spans);
		}
		this.rows = visible;
	}

	set(row: number, line: string, width: number): void {
		const spans = osc8Spans(line, width);
		if (spans.length) this.rows.set(row, { links: spans, protected: [] });
		else this.rows.delete(row);
	}

	protect(row: number, { start, end }: CellRange): void {
		const spans = this.rows.get(row) ?? { links: [], protected: [] };
		spans.protected.push({ start, end });
		this.rows.set(row, spans);
	}

	/** Search and selection win over hover, regardless of which SGR codes their styles emit. */
	hoverRanges(row: number, runs: readonly CellRange[]): CellDecoration[] {
		const masks = this.rows.get(row)?.protected.toSorted((a, b) => a.start - b.start) ?? [];
		const ranges: CellDecoration[] = [];
		for (const { start, end } of runs) {
			let column = start;
			for (const mask of masks) {
				if (mask.start >= end) break;
				if (mask.start > column) ranges.push({ start: column, end: mask.start, style: "hover" });
				column = Math.max(column, mask.end);
			}
			if (column < end) ranges.push({ start: column, end, style: "hover" });
		}
		return ranges;
	}

	at(row: number, column: number): LinkSpan["link"] | undefined {
		return this.rows.get(row)?.links.find((span) => column >= span.start && column < span.end)?.link;
	}

	/** Cuts can leave multiple exposed runs of the same opening, in composition rather than column order. */
	runs(row: number, link: LinkSpan["link"]): readonly LinkSpan[] {
		return (
			this.rows
				.get(row)
				?.links.filter((span) => span.link === link)
				.sort((a, b) => a.start - b.start) ?? []
		);
	}

	composite(row: number, cut: ReturnType<typeof extractSegments>, overlay: string, x: number, width: number): void {
		const base = this.rows.get(row);
		if (!base && !overlay.includes("\x1b]8;")) return;
		const spans: RowSpans = { links: osc8Spans(overlay, width, x), protected: [] };
		if (base) {
			// An empty suffix after a wide glyph is padding, even past the nominal cut.
			const afterEnd = cut.afterColumn + cut.afterWidth;
			const retain = <T extends CellRange>(source: T[], into: T[]): void => {
				for (const span of source) {
					if (span.start < cut.beforeWidth) into.push({ ...span, end: Math.min(cut.beforeWidth, span.end) });
					const start = Math.max(cut.afterColumn, span.start);
					const end = Math.min(afterEnd, span.end);
					if (start < end) into.push({ ...span, start, end });
				}
			};
			retain(base.links, spans.links);
			retain(base.protected, spans.protected);
		}
		if (spans.links.length || spans.protected.length) this.rows.set(row, spans);
		else this.rows.delete(row);
	}
}

function padSegment(text: string, padding: number): string {
	return padding > 0 ? text + getActiveOsc8Close(text) + " ".repeat(padding) : text;
}

/** Composite layout-box content into a terminal line at a fixed column. */
export function compositeLayoutLine(
	baseLine: string,
	overlayLine: string,
	startCol: number,
	overlayWidth: number,
	totalWidth: number,
	links?: FrameLinks,
	row = 0,
): string {
	if (startCol >= totalWidth) return baseLine;
	overlayWidth = Math.min(overlayWidth, totalWidth - startCol);
	const afterStart = startCol + overlayWidth;
	const base = extractSegments(baseLine, startCol, afterStart, totalWidth - afterStart, true);
	const overlay = sliceWithWidth(overlayLine, 0, overlayWidth, true);
	const beforePad = Math.max(0, startCol - base.beforeWidth);
	const overlayPad = Math.max(0, overlayWidth - overlay.width);
	links?.composite(row, base, overlay.text, startCol, overlay.width);
	// If the cut crossed a wide glyph, leave its uncovered cell blank rather than shifting the suffix.
	const result =
		padSegment(base.before, beforePad) +
		SEGMENT_RESET +
		padSegment(overlay.text, overlayPad) +
		SEGMENT_RESET +
		" ".repeat(base.afterColumn - afterStart) +
		padSegment(base.after, totalWidth - base.afterColumn - base.afterWidth);

	return visibleWidth(result) <= totalWidth ? result : sliceByColumn(result, 0, totalWidth, true);
}
