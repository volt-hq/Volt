import {
	extractSegments,
	getActiveOsc8Close,
	type LinkSpan,
	osc8Spans,
	sliceByColumn,
	sliceWithWidth,
	visibleWidth,
} from "./utils.ts";

const SEGMENT_RESET = "\x1b[0m\x1b]8;;\x07";

/** Sparse, frame-local targets. Structural cuts keep the original link object on both sides. */
export class FrameLinks {
	private rows = new Map<number, LinkSpan[]>();

	cropTop(start: number): void {
		const visible = new Map<number, LinkSpan[]>();
		for (const [row, spans] of this.rows) {
			if (row >= start) visible.set(row - start, spans);
		}
		this.rows = visible;
	}

	set(row: number, line: string, width: number): void {
		const spans = osc8Spans(line, width);
		if (spans.length) this.rows.set(row, spans);
		else this.rows.delete(row);
	}

	at(row: number, column: number): LinkSpan["link"] | undefined {
		return this.rows.get(row)?.find((span) => column >= span.start && column < span.end)?.link;
	}

	composite(row: number, cut: ReturnType<typeof extractSegments>, overlay: string, x: number, width: number): void {
		const base = this.rows.get(row);
		if (!base && !overlay.includes("\x1b]8;")) return;
		const spans = osc8Spans(overlay, width, x);
		// An empty suffix after a wide glyph is padding, even past the nominal cut.
		const afterEnd = cut.afterColumn + cut.afterWidth;
		for (const span of base ?? []) {
			if (span.start < cut.beforeWidth) spans.push({ ...span, end: Math.min(cut.beforeWidth, span.end) });
			const start = Math.max(cut.afterColumn, span.start);
			const end = Math.min(afterEnd, span.end);
			if (start < end) spans.push({ ...span, start, end });
		}
		if (spans.length) this.rows.set(row, spans);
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
