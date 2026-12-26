import { extractSegments, sliceByColumn, sliceWithWidth, visibleWidth } from "./utils.ts";

const SEGMENT_RESET = "\x1b[0m\x1b]8;;\x07";

/** Composite layout-box content into a terminal line at a fixed column. */
export function compositeLayoutLine(
	baseLine: string,
	overlayLine: string,
	startCol: number,
	overlayWidth: number,
	totalWidth: number,
): string {
	const afterStart = startCol + overlayWidth;
	const base = extractSegments(baseLine, startCol, afterStart, totalWidth - afterStart, true);
	const overlay = sliceWithWidth(overlayLine, 0, overlayWidth, true);
	const beforePad = Math.max(0, startCol - base.beforeWidth);
	const overlayPad = Math.max(0, overlayWidth - overlay.width);
	const actualBeforeWidth = Math.max(startCol, base.beforeWidth);
	const actualOverlayWidth = Math.max(overlayWidth, overlay.width);
	const afterTarget = Math.max(0, totalWidth - actualBeforeWidth - actualOverlayWidth);
	const afterPad = Math.max(0, afterTarget - base.afterWidth);
	const result =
		base.before +
		" ".repeat(beforePad) +
		SEGMENT_RESET +
		overlay.text +
		" ".repeat(overlayPad) +
		SEGMENT_RESET +
		base.after +
		" ".repeat(afterPad);

	return visibleWidth(result) <= totalWidth ? result : sliceByColumn(result, 0, totalWidth, true);
}

const IMAGE_COMPOSITE_CACHE_SIZE = 8;

interface CachedImageComposite {
	readonly baseLine: string;
	readonly sequence: string;
	readonly startCol: number;
	readonly imageWidth: number;
	readonly totalWidth: number;
	readonly result: string;
}

const imageCompositeCache: CachedImageComposite[] = [];
let imageCompositeCacheNext = 0;

/** Drop retained image composite references (e.g. when clearing terminal image caches). */
export function clearImageCompositeCache(): void {
	imageCompositeCache.length = 0;
	imageCompositeCacheNext = 0;
}

/**
 * Composite a zero-width terminal image escape sequence into a line at a fixed column.
 * Skips ANSI/grapheme width scanning of the image payload and reuses the exact composited
 * string reference across unchanged frames so downstream diff checks stay O(1).
 */
export function compositeImageSequence(
	baseLine: string,
	sequence: string,
	startCol: number,
	imageWidth: number,
	totalWidth: number,
): string {
	for (let i = 0; i < imageCompositeCache.length; i++) {
		const entry = imageCompositeCache[i]!;
		if (
			entry.sequence === sequence &&
			entry.startCol === startCol &&
			entry.imageWidth === imageWidth &&
			entry.totalWidth === totalWidth &&
			entry.baseLine === baseLine
		) {
			return entry.result;
		}
	}

	const safeStart = Math.max(0, startCol);
	const safeWidth = Math.max(0, Math.min(imageWidth, totalWidth - safeStart));
	const afterStart = safeStart + safeWidth;
	const base = extractSegments(baseLine, safeStart, afterStart, Math.max(0, totalWidth - afterStart), true);
	const beforePad = Math.max(0, safeStart - base.beforeWidth);
	const actualBeforeWidth = Math.max(safeStart, base.beforeWidth);
	const afterTarget = Math.max(0, totalWidth - actualBeforeWidth - safeWidth);
	const afterPad = Math.max(0, afterTarget - base.afterWidth);
	const result =
		base.before +
		" ".repeat(beforePad) +
		SEGMENT_RESET +
		sequence +
		" ".repeat(safeWidth) +
		SEGMENT_RESET +
		base.after +
		" ".repeat(afterPad);

	const entry: CachedImageComposite = { baseLine, sequence, startCol, imageWidth, totalWidth, result };
	if (imageCompositeCache.length < IMAGE_COMPOSITE_CACHE_SIZE) {
		imageCompositeCache.push(entry);
	} else {
		imageCompositeCache[imageCompositeCacheNext] = entry;
		imageCompositeCacheNext = (imageCompositeCacheNext + 1) % IMAGE_COMPOSITE_CACHE_SIZE;
	}
	return result;
}
