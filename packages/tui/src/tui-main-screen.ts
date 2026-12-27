import * as fs from "node:fs";
import * as path from "node:path";
import {
	concatRenderFrames,
	createRenderFrame,
	type ImagePlacement,
	imagePlacementListsEqual,
	imagePlacementsEqual,
	type RenderFrame,
	sliceRenderFrame,
} from "./render-frame.ts";
import { deleteKittyImage } from "./terminal-image.ts";
import { type TUI, TuiBase, type TuiStopOptions } from "./tui.ts";
import { tuiProfiles } from "./tui-profile.ts";
import { visibleWidth } from "./utils.ts";

function formatPositionedImage(protocol: ImagePlacement["protocol"], left: number, seq: string): string {
	const colMove = left > 0 ? `\x1b[${left}C` : "";
	if (protocol === "kitty" || seq.startsWith("\x1b7")) return `\r${colMove}${seq}`;
	return `\r${colMove}\x1b7${seq}\x1b8`;
}

function isTermuxSession(): boolean {
	return Boolean(process.env["TERMUX_VERSION"]);
}

export interface TuiMainScreenRenderState {
	previousLines: string[];
	previousImages: ImagePlacement[];
	previousWidth: number;
	previousHeight: number;
	cursorRow: number;
	hardwareCursorRow: number;
	maxLinesRendered: number;
	previousViewportTop: number;
	committedFrame: RenderFrame;
	scrollbackKittyImageIds: number[];
}

/** What a scrollback source committed during a render. */
export interface ScrollbackCommit {
	/** Frames to write above the live frame, oldest first. Each is written once and never rendered again. */
	readonly frames: readonly RenderFrame[];
	/**
	 * Scrollback no longer shows what the source holds, or a replay was requested: the renderer clears the screen and
	 * its scrollback, then writes `frames`, which hold the newest committed rows.
	 */
	readonly replay: boolean;
}

/**
 * Content that enters the terminal's scrollback once and stays there, such as finished transcript rows. With a
 * source, the main screen diffs only the live frame (what the root renders) and the committed lines still on screen,
 * so a frame costs the same however long the scrollback grows.
 */
export interface ScrollbackSource {
	/**
	 * The next `takeCommitted` redraws scrollback from scratch: the first render, a resize, a theme change, or a
	 * redraw the user asked for.
	 */
	requestReplay(): void;
	/**
	 * Called after each render: what committed during it, oldest first. A replay renders the newest committed rows at
	 * `width`, up to a cap the source chooses.
	 */
	takeCommitted(width: number): ScrollbackCommit;
}

/** A resize settles this long before the main screen redraws scrollback for it. */
const RESIZE_SETTLE_MS = 120;

/** TUI implementation that renders into the terminal's main screen and scrollback. */
export class TuiMainScreen extends TuiBase implements TUI {
	readonly mode = "regular" as const;
	private previousLines: string[] = [];
	private previousImages: ImagePlacement[] = [];
	private previousKittyImageIds = new Set<number>();
	private previousWidth = 0;
	private previousHeight = 0;
	private cursorRow = 0;
	private hardwareCursorRow = 0;
	private maxLinesRendered = 0;
	private previousViewportTop = 0;
	private preserveScrollbackOnNextRender = false;
	private scrollback: ScrollbackSource | undefined;
	/** Committed lines still in the render document, ahead of the live frame: some may be on screen. */
	private committedFrame: RenderFrame = createRenderFrame([]);
	/** Kitty images written to scrollback: a replay deletes them with the scrollback that showed them. */
	private scrollbackKittyImageIds = new Set<number>();
	private replayRequested = false;
	private repaintRequested = false;
	private resizeSettle: { width: number; height: number; at: number } | undefined;
	private resizeTimer: NodeJS.Timeout | undefined;

	captureRenderState(): TuiMainScreenRenderState {
		return {
			previousLines: [...this.previousLines],
			previousImages: this.previousImages.map((image) => ({ ...image })),
			previousWidth: this.previousWidth,
			previousHeight: this.previousHeight,
			cursorRow: this.cursorRow,
			hardwareCursorRow: this.hardwareCursorRow,
			maxLinesRendered: this.maxLinesRendered,
			previousViewportTop: this.previousViewportTop,
			committedFrame: this.committedFrame,
			scrollbackKittyImageIds: [...this.scrollbackKittyImageIds],
		};
	}

	restoreRenderState(state: TuiMainScreenRenderState): void {
		this.previousLines = [...state.previousLines];
		// Leaving fullscreen clears Kitty images globally, whereas Sixel/iTerm2 rasters survive on the main screen;
		// retain non-Kitty placements so hiding/removing them across a mode switch still erases their rows.
		this.previousImages = state.previousImages
			.filter((image) => image.protocol !== "kitty")
			.map((image) => ({ ...image }));
		this.previousKittyImageIds = new Set();
		this.previousWidth = state.previousWidth;
		this.previousHeight = state.previousHeight;
		this.cursorRow = state.cursorRow;
		this.hardwareCursorRow = state.hardwareCursorRow;
		this.maxLinesRendered = state.maxLinesRendered;
		this.previousViewportTop = state.previousViewportTop;
		this.committedFrame = state.committedFrame;
		this.scrollbackKittyImageIds = new Set(state.scrollbackKittyImageIds);
	}

	/**
	 * Write `source`'s committed content to scrollback once and diff only the live frame. Rendering already shown
	 * replays scrollback on the next render.
	 */
	setScrollback(source: ScrollbackSource | undefined): void {
		if (source === this.scrollback) return;
		this.scrollback = source;
		this.committedFrame = createRenderFrame([]);
		if (this.previousWidth > 0) this.replayScrollback();
	}

	/** Redraw scrollback from the source on the next render: clear the screen and scrollback, then replay. */
	replayScrollback(): void {
		if (!this.scrollback) {
			this.requestRender(true);
			return;
		}
		this.replayRequested = true;
		this.requestRender();
	}

	/** Repaint only the active viewport on the next render without clearing terminal scrollback. */
	resetViewportOnNextRender(): void {
		if (this.scrollback) this.repaintRequested = true;
		else this.preserveScrollbackOnNextRender = true;
	}

	protected override resetRenderState(): void {
		// A forced render repaints the screen; scrollback, written once, stays.
		if (this.scrollback) {
			if (this.previousWidth > 0) this.repaintRequested = true;
			return;
		}
		this.previousLines = [];
		this.previousImages = [];
		this.previousWidth = -1;
		this.previousHeight = -1;
		this.cursorRow = 0;
		this.hardwareCursorRow = 0;
		this.maxLinesRendered = 0;
		this.previousViewportTop = 0;
		this.preserveScrollbackOnNextRender = false;
	}

	protected override beforeTerminalStop(options: TuiStopOptions): void {
		if (this.resizeTimer) clearTimeout(this.resizeTimer);
		this.resizeTimer = undefined;
		if (options.preserveScreen || this.previousLines.length === 0) return;
		// What runs while stopped may write to the screen: a restart replays scrollback below it.
		if (this.scrollback) this.replayRequested = true;
		const targetRow = this.previousLines.length;
		const lineDiff = targetRow - this.hardwareCursorRow;
		if (lineDiff > 0) this.terminal.write(`\x1b[${lineDiff}B`);
		else if (lineDiff < 0) this.terminal.write(`\x1b[${-lineDiff}A`);
		this.terminal.write("\r\n");
	}

	private collectKittyImageIds(images: readonly ImagePlacement[]): Set<number> {
		return new Set(
			images
				.filter((image) => image.protocol === "kitty" && image.imageId !== undefined)
				.map((image) => image.imageId!),
		);
	}

	private deleteKittyImages(ids: Iterable<number>): string {
		let buffer = "";
		for (const id of ids) {
			buffer += deleteKittyImage(id);
		}
		return buffer;
	}

	private groupImagesByTop(images: readonly ImagePlacement[], lineCount: number): Map<number, ImagePlacement[]> {
		const byTop = new Map<number, ImagePlacement[]>();
		for (const image of images) {
			if (image.top < 0 || image.top >= lineCount) continue;
			const bucket = byTop.get(image.top);
			if (bucket) bucket.push(image);
			else byTop.set(image.top, [image]);
		}
		return byTop;
	}

	private computeImageBlockEnd(
		startRow: number,
		maxRow: number,
		imagesByTop: ReadonlyMap<number, readonly ImagePlacement[]>,
	): number {
		let blockEnd = startRow;
		for (let row = startRow; row <= blockEnd; row++) {
			for (const image of imagesByTop.get(row) ?? []) {
				blockEnd = Math.min(maxRow, Math.max(blockEnd, image.top + image.rows - 1));
			}
		}
		return blockEnd;
	}

	private renderRowImages(images: readonly ImagePlacement[], lineCount: number): string {
		let buffer = "";
		for (const image of images) {
			const visibleRows = Math.min(image.rows, lineCount - image.top);
			if (visibleRows <= 0) continue;
			const seq = image.renderSequence(image.hiddenTopRows, visibleRows, { moveCursor: false });
			if (!seq) continue;
			buffer += formatPositionedImage(image.protocol, image.left, seq);
		}
		return buffer;
	}

	private renderImageBlockOverlay(
		startRow: number,
		blockEnd: number,
		lineCount: number,
		imagesByTop: ReadonlyMap<number, readonly ImagePlacement[]>,
	): string {
		const blockRows = blockEnd - startRow + 1;
		let hasNested = false;
		for (let row = startRow + 1; row <= blockEnd; row++) {
			if ((imagesByTop.get(row)?.length ?? 0) > 0) {
				hasNested = true;
				break;
			}
		}
		if (!hasNested) {
			return `${blockRows > 1 ? `\x1b[${blockRows - 1}A` : ""}${this.renderRowImages(imagesByTop.get(startRow) ?? [], lineCount)}${blockRows > 1 ? `\x1b[${blockRows - 1}B` : ""}`;
		}
		let buffer = blockRows > 1 ? `\x1b[${blockRows - 1}A` : "";
		for (let row = startRow; row <= blockEnd; row++) {
			const rowImages = imagesByTop.get(row);
			if (rowImages && rowImages.length > 0) {
				buffer += this.renderRowImages(rowImages, lineCount);
			}
			if (row < blockEnd) buffer += "\x1b[1B";
		}
		return buffer;
	}

	private getSafeTailStart(lineCount: number, maximumRows: number, images: readonly ImagePlacement[]): number {
		let start = Math.max(0, lineCount - Math.max(0, maximumRows));
		while (true) {
			let nextStart = start;
			for (const image of images) {
				const imageEnd = Math.min(lineCount, image.top + image.rows);
				if (image.top < start && start < imageEnd) nextStart = Math.max(nextStart, imageEnd);
			}
			if (nextStart === start) return start;
			start = nextStart;
		}
	}

	/** First row a repaint from `viewportTop` rewrites: past any image block, previous or new, the viewport top cuts. */
	private getRepaintStart(viewportTop: number, newImages: readonly ImagePlacement[]): number {
		let start = viewportTop;
		while (true) {
			let nextStart = start;
			for (const image of [...this.previousImages, ...newImages]) {
				if (image.top < start && start < image.top + image.rows)
					nextStart = Math.max(nextStart, image.top + image.rows);
			}
			if (nextStart === start) return start;
			start = nextStart;
		}
	}

	private expandChangedRangeForImages(
		firstChanged: number,
		lastChanged: number,
		newImages: readonly ImagePlacement[],
		maxLine: number,
	): { firstChanged: number; lastChanged: number } {
		let expandedFirstChanged = firstChanged;
		let expandedLastChanged = lastChanged;
		const expandForImages = (images: readonly ImagePlacement[]): void => {
			for (const image of images) {
				const blockEnd = Math.min(maxLine, image.top + image.rows - 1);
				if (blockEnd < expandedFirstChanged || image.top > expandedLastChanged) continue;
				expandedFirstChanged = Math.min(expandedFirstChanged, image.top);
				expandedLastChanged = Math.max(expandedLastChanged, blockEnd);
			}
		};

		while (true) {
			const prevFirst = expandedFirstChanged;
			const prevLast = expandedLastChanged;
			expandForImages(this.previousImages);
			expandForImages(newImages);
			if (expandedFirstChanged === prevFirst && expandedLastChanged === prevLast) break;
		}
		return { firstChanged: expandedFirstChanged, lastChanged: expandedLastChanged };
	}

	private deleteChangedKittyImages(firstChanged: number, lastChanged: number): string {
		if (firstChanged < 0 || lastChanged < firstChanged) return "";

		const ids = this.previousImages
			.filter(
				(image) =>
					image.protocol === "kitty" &&
					image.imageId !== undefined &&
					image.top <= lastChanged &&
					image.top + image.rows - 1 >= firstChanged,
			)
			.map((image) => image.imageId!);
		return this.deleteKittyImages(ids);
	}

	/**
	 * Hold renders while the terminal resizes, until its size settled: each scrollback replay clears the screen and
	 * redraws the newest rows, so one replays per resize, not per resize event.
	 */
	protected override shouldDeferRender(): boolean {
		if (!this.scrollback) return false;
		const { columns: width, rows: height } = this.terminal;
		const resized =
			this.previousWidth > 0 &&
			(width !== this.previousWidth || (height !== this.previousHeight && !isTermuxSession()));
		if (!resized) {
			this.resizeSettle = undefined;
			return false;
		}
		const now = performance.now();
		if (this.resizeSettle?.width !== width || this.resizeSettle.height !== height) {
			this.resizeSettle = { width, height, at: now };
		}
		const wait = this.resizeSettle.at + RESIZE_SETTLE_MS - now;
		if (wait <= 0) {
			this.resizeSettle = undefined;
			return false;
		}
		if (!this.resizeTimer) {
			this.resizeTimer = setTimeout(() => {
				this.resizeTimer = undefined;
				this.requestRender();
			}, wait);
			this.resizeTimer.unref?.();
		}
		return true;
	}

	/**
	 * Drop committed lines that scrolled above the viewport from the render document: they are terminal scrollback
	 * now, never repainted, so the document stays about a screen of committed lines ahead of the live frame.
	 */
	private trimCommittedLines(): void {
		const drop = Math.min(this.committedFrame.lines.length, this.previousViewportTop, this.previousLines.length);
		if (drop <= 0) return;
		const trimmedPrevious = sliceRenderFrame(createRenderFrame(this.previousLines, this.previousImages), drop);
		this.committedFrame = sliceRenderFrame(this.committedFrame, drop);
		this.previousLines = [...trimmedPrevious.lines];
		this.previousImages = trimmedPrevious.images.map((image) => ({ ...image }));
		this.cursorRow = Math.max(0, this.cursorRow - drop);
		this.hardwareCursorRow = Math.max(0, this.hardwareCursorRow - drop);
		this.maxLinesRendered = Math.max(0, this.maxLinesRendered - drop);
		this.previousViewportTop -= drop;
	}

	protected doRender(): void {
		this.renderDocument();
		if (this.scrollback && !this.stopped) this.trimCommittedLines();
	}

	private renderDocument(): void {
		if (this.stopped) return;
		const width = this.terminal.columns;
		const height = this.terminal.rows;
		const source = this.scrollback;
		const firstRender = this.previousWidth === 0;
		const widthChanged = this.previousWidth !== 0 && this.previousWidth !== width;
		const heightChanged = this.previousHeight !== 0 && this.previousHeight !== height;
		let prevViewportTop = this.previousViewportTop;
		if (height < this.previousHeight) {
			// A shrinking terminal drops the blank rows below a short frame before it scrolls any of the frame away.
			prevViewportTop = Math.max(prevViewportTop, this.previousLines.length - height);
		} else if (heightChanged) {
			prevViewportTop = Math.max(0, prevViewportTop + this.previousHeight - height);
		}
		let viewportTop = prevViewportTop;
		let hardwareCursorRow = this.hardwareCursorRow;
		const computeLineDiff = (targetRow: number): number => {
			const currentScreenRow = hardwareCursorRow - prevViewportTop;
			const targetScreenRow = targetRow - viewportTop;
			return targetScreenRow - currentScreenRow;
		};

		// With a scrollback source, a resize or the first render replays scrollback: the terminal rewrapped what it
		// showed, so the document's rows no longer match the screen's.
		let replay = false;
		if (source) {
			replay = this.replayRequested || firstRender || widthChanged || (heightChanged && !isTermuxSession());
			this.replayRequested = false;
			if (replay) source.requestReplay();
		}

		// Render all components and overlays into an explicit frame.
		let newFrame = this.render(width);
		let staleScrollbackKittyImageIds: number[] = [];
		if (source) {
			// The document: committed lines that may still be on screen, then the live frame.
			const commit = source.takeCommitted(width);
			replay ||= commit.replay;
			if (replay) {
				staleScrollbackKittyImageIds = [...this.scrollbackKittyImageIds];
				this.scrollbackKittyImageIds.clear();
			}
			for (const id of this.collectKittyImageIds(commit.frames.flatMap((frame) => frame.images))) {
				this.scrollbackKittyImageIds.add(id);
			}
			this.committedFrame = concatRenderFrames(replay ? commit.frames : [this.committedFrame, ...commit.frames]);
			newFrame = concatRenderFrames([this.committedFrame, newFrame]);
		}
		if (this.hasOverlayEntries) newFrame = this.compositeOverlays(newFrame, width, height);
		const newImages = newFrame.images.map((image) => ({ ...image }));
		let newLines = [...newFrame.lines];
		this.recordGeneratedLines(newLines.length);

		// Extract cursor position before applying line resets (marker must be found first).
		const cursorPos = this.extractCursorPosition(newLines, height);
		newLines = [...this.applyLineResets(createRenderFrame(newLines, newImages)).lines];

		// Helper to clear and repaint either all logical lines or only the active viewport.
		const fullRender = (clear: boolean, preserveScrollback = false): void => {
			if (source && clear && !preserveScrollback && !replay) {
				// The document holds only the committed lines still on screen: clearing scrollback replays the source.
				this.replayRequested = true;
				this.renderDocument();
				return;
			}
			this.fullRedrawCount += 1;
			let buffer = "\x1b[?2026h"; // Begin synchronized output
			if (clear) {
				if (preserveScrollback) {
					const nextKittyImageIds = this.collectKittyImageIds(newImages);
					const removedKittyImageIds = [...this.previousKittyImageIds].filter(
						(imageId) => !nextKittyImageIds.has(imageId),
					);
					buffer += this.deleteKittyImages(removedKittyImageIds);
					const previousViewportBottom = prevViewportTop + height - 1;
					const retainedVisibleKittyImageIds = new Set(
						this.previousImages
							.filter(
								(image) =>
									image.protocol === "kitty" &&
									image.imageId !== undefined &&
									nextKittyImageIds.has(image.imageId) &&
									image.top <= previousViewportBottom &&
									image.top + image.rows - 1 >= prevViewportTop,
							)
							.map((image) => image.imageId!),
					);
					for (const imageId of retainedVisibleKittyImageIds) {
						buffer += `\x1b_Ga=d,d=i,i=${imageId},q=2\x1b\\`;
					}
				} else {
					buffer += this.deleteKittyImages(this.previousKittyImageIds);
					buffer += this.deleteKittyImages(staleScrollbackKittyImageIds);
				}
				buffer += preserveScrollback ? "\x1b[2J\x1b[H" : "\x1b[2J\x1b[H\x1b[3J";
			}
			const viewportStart = preserveScrollback ? Math.max(0, newLines.length - height) : 0;
			const renderStart = preserveScrollback
				? this.getSafeTailStart(newLines.length, height, newImages)
				: viewportStart;
			if (renderStart > viewportStart) {
				const skippedRows = Math.min(renderStart - viewportStart, Math.max(0, height - 1));
				buffer += "\r\n".repeat(skippedRows);
			}
			const imagesByTop = this.groupImagesByTop(newImages, newLines.length);
			const uploadedKittyKeys = new Map<number, unknown>();
			for (let i = renderStart; i < newLines.length; i++) {
				if (i > renderStart) buffer += "\r\n";
				const line = newLines[i];
				if (line === undefined) continue;
				const rowImages = imagesByTop.get(i);
				if (rowImages && rowImages.length > 0) {
					const blockEnd = this.computeImageBlockEnd(i, newLines.length - 1, imagesByTop);
					const blockRows = blockEnd - i + 1;
					const blockImages: ImagePlacement[] = [];
					for (let r = i; r <= blockEnd; r++) {
						for (const img of imagesByTop.get(r) ?? []) blockImages.push(img);
					}
					const hasITerm2 = blockImages.some((img) => img.protocol === "iterm2");
					if (blockRows > height && hasITerm2) {
						// iTerm2 cannot crop vertically and scrolls naturally when emitted; avoid \x1b7...\x1b8 or trailing
						// newlines over rows covered by an iTerm2 image that would shift or overwrite the image.
						let coveredUntil = i - 1;
						for (let r = i; r <= blockEnd; r++) {
							if (r <= coveredUntil) continue;
							if (r > i) buffer += "\r\n";
							buffer += newLines[r] ?? "";
							for (const img of imagesByTop.get(r) ?? []) {
								const visibleRows = Math.min(img.rows, newLines.length - img.top);
								if (visibleRows <= 0) continue;
								const placementOnly =
									img.protocol === "kitty" &&
									img.imageId !== undefined &&
									uploadedKittyKeys.has(img.imageId) &&
									uploadedKittyKeys.get(img.imageId) === img.contentKey;
								const seq = img.renderSequence(img.hiddenTopRows, visibleRows, {
									placementOnly,
									moveCursor: false,
								});
								if (!seq) continue;
								if (img.protocol === "kitty" && img.imageId !== undefined) {
									uploadedKittyKeys.set(img.imageId, img.contentKey);
								}
								if (img.protocol === "iterm2") {
									const colMove = img.left > 0 ? `\x1b[${img.left}C` : "";
									buffer += `\r${colMove}${seq}`;
									coveredUntil = Math.max(coveredUntil, img.top + visibleRows - 1);
								} else {
									buffer += formatPositionedImage(img.protocol, img.left, seq);
								}
							}
						}
						i = blockEnd;
						continue;
					}
					if (blockRows > height) {
						// Emit tall Kitty/Sixel blocks in viewport-sized vertical slices so cursor-up never clamps.
						const sliceHeight = Math.max(1, height);
						for (let chunkStart = i; chunkStart <= blockEnd; chunkStart += sliceHeight) {
							const chunkEnd = Math.min(blockEnd, chunkStart + sliceHeight - 1);
							const chunkRows = chunkEnd - chunkStart + 1;
							if (chunkStart > i) buffer += "\r\n";
							for (let r = chunkStart; r <= chunkEnd; r++) {
								buffer += r === chunkStart ? `${newLines[r] ?? ""}` : `\r\n${newLines[r] ?? ""}`;
							}
							if (chunkRows > 1) buffer += `\x1b[${chunkRows - 1}A`;
							for (let r = chunkStart; r <= chunkEnd; r++) {
								for (const img of blockImages) {
									if (img.top + img.rows <= chunkStart || Math.max(chunkStart, img.top) !== r) continue;
									const visibleBottom = Math.min(chunkEnd + 1, img.top + img.rows);
									const visibleRows = visibleBottom - r;
									if (visibleRows <= 0) continue;
									const hiddenOffset = r - img.top;
									const placementOnly =
										img.protocol === "kitty" &&
										img.imageId !== undefined &&
										uploadedKittyKeys.has(img.imageId) &&
										uploadedKittyKeys.get(img.imageId) === img.contentKey;
									const seq = img.renderSequence(img.hiddenTopRows + hiddenOffset, visibleRows, {
										placementOnly,
										moveCursor: false,
									});
									if (!seq) continue;
									if (img.protocol === "kitty" && img.imageId !== undefined) {
										uploadedKittyKeys.set(img.imageId, img.contentKey);
									}
									buffer += formatPositionedImage(img.protocol, img.left, seq);
								}
								if (r < chunkEnd) buffer += "\x1b[1B";
							}
						}
						i = blockEnd;
						continue;
					}
					if (blockRows > 1) {
						buffer += line;
						for (let r = i + 1; r <= blockEnd; r++) {
							buffer += `\r\n${newLines[r] ?? ""}`;
						}
						buffer += this.renderImageBlockOverlay(i, blockEnd, newLines.length, imagesByTop);
						i = blockEnd;
						continue;
					}
					buffer += line;
					buffer += this.renderRowImages(rowImages, newLines.length);
					continue;
				}
				buffer += line;
			}
			buffer += "\x1b[?2026l"; // End synchronized output
			this.writeRenderBuffer(buffer);
			this.cursorRow = Math.max(0, newLines.length - 1);
			this.hardwareCursorRow = this.cursorRow;
			// Reset max lines when clearing, otherwise track growth
			if (clear) {
				this.maxLinesRendered = newLines.length;
			} else {
				this.maxLinesRendered = Math.max(this.maxLinesRendered, newLines.length);
			}
			const bufferLength = Math.max(height, newLines.length);
			this.previousViewportTop = Math.max(0, bufferLength - height);
			this.positionHardwareCursor(cursorPos, newLines.length);
			this.previousLines = [...newLines];
			this.previousImages = newImages.map((image) => ({ ...image }));
			this.previousKittyImageIds = this.collectKittyImageIds(newImages);
			this.previousWidth = width;
			this.previousHeight = height;
		};

		const debugRedraw = process.env["VOLT_DEBUG_REDRAW"] === "1";
		const logRedraw = (reason: string): void => {
			if (!debugRedraw) return;
			const logPath = path.join(this.logDirectory, "volt-debug.log");
			const msg = `[${new Date().toISOString()}] fullRender: ${reason} (prev=${this.previousLines.length}, new=${newLines.length}, height=${height})\n`;
			fs.mkdirSync(path.dirname(logPath), { recursive: true });
			fs.appendFileSync(logPath, msg);
		};

		const resetViewport = this.preserveScrollbackOnNextRender;
		this.preserveScrollbackOnNextRender = false;
		const repaint = this.repaintRequested || (source !== undefined && heightChanged);
		this.repaintRequested = false;

		if (replay) {
			logRedraw(firstRender ? "first render with scrollback" : "scrollback replay");
			fullRender(!firstRender);
			return;
		}

		// First render - just output everything without clearing (assumes clean screen)
		if (this.previousLines.length === 0 && !widthChanged && !heightChanged) {
			logRedraw("first render");
			fullRender(false);
			return;
		}

		if (resetViewport && !widthChanged && (!heightChanged || isTermuxSession())) {
			logRedraw("requested viewport reset preserving scrollback");
			fullRender(true, true);
			return;
		}

		// Width changes always need a full re-render because wrapping changes.
		if (widthChanged) {
			logRedraw(`terminal width changed (${this.previousWidth} -> ${width})`);
			fullRender(true);
			return;
		}

		// Height changes normally need a full re-render to keep the visible viewport aligned,
		// but Termux changes height when the software keyboard shows or hides.
		// In that environment, a full redraw causes the entire history to replay on every toggle.
		if (heightChanged && !isTermuxSession()) {
			logRedraw(`terminal height changed (${this.previousHeight} -> ${height})`);
			fullRender(true);
			return;
		}

		// Content shrunk below the working area and no overlays - re-render to clear empty rows
		// (overlays need the padding, so only do this when no overlays are active)
		// Configurable via setClearOnShrink() or VOLT_CLEAR_ON_SHRINK=0 env var
		if (this.getClearOnShrink() && newLines.length < this.maxLinesRendered && !this.hasOverlayEntries) {
			logRedraw(`clearOnShrink (maxLinesRendered=${this.maxLinesRendered})`);
			fullRender(true);
			return;
		}

		// Find first and last changed lines
		let firstChanged = -1;
		let lastChanged = -1;
		const maxLines = Math.max(newLines.length, this.previousLines.length);
		for (let i = 0; i < maxLines; i++) {
			const oldLine = i < this.previousLines.length ? this.previousLines[i] : "";
			const newLine = i < newLines.length ? newLines[i] : "";

			if (oldLine !== newLine) {
				if (firstChanged === -1) {
					firstChanged = i;
				}
				lastChanged = i;
			}
		}
		const appendedLines = newLines.length > this.previousLines.length;
		if (appendedLines) {
			if (firstChanged === -1) {
				firstChanged = this.previousLines.length;
			}
			lastChanged = newLines.length - 1;
		}
		if (!imagePlacementListsEqual(this.previousImages, newImages)) {
			const markImageRange = (image: ImagePlacement): void => {
				const start = Math.max(0, image.top);
				const end = Math.min(maxLines - 1, image.top + image.rows - 1);
				if (end < start) return;
				if (firstChanged === -1 || start < firstChanged) firstChanged = start;
				if (end > lastChanged) lastChanged = end;
			};
			for (const prev of this.previousImages) {
				if (!newImages.some((next) => imagePlacementsEqual(prev, next))) markImageRange(prev);
			}
			for (const next of newImages) {
				if (!this.previousImages.some((prev) => imagePlacementsEqual(prev, next))) markImageRange(next);
			}
		}
		if (firstChanged !== -1) {
			const expandedRange = this.expandChangedRangeForImages(firstChanged, lastChanged, newImages, maxLines - 1);
			firstChanged = expandedRange.firstChanged;
			lastChanged = expandedRange.lastChanged;
		}
		if (repaint) {
			// Repaint every row from the viewport top: the screen, not the scrollback above it, which keeps what it
			// shows. An image block the viewport top cuts keeps its rows as they are.
			const repaintStart = this.getRepaintStart(prevViewportTop, newImages);
			// A live frame that got shorter, as when a dialog taller than the terminal closes or the rows shrink with it,
			// can start above the viewport top: redraw the screen to show all of it. When only committed lines are above,
			// the repaint shows the whole live frame without repeating them. An overlay covers committed lines too, so the
			// screen is redrawn while one shows.
			const committedLines = this.hasOverlayEntries ? 0 : this.committedFrame.lines.length;
			const startsAbove = prevViewportTop > Math.max(committedLines, newLines.length - height);
			// The last render trimmed every committed line above the viewport top, so any above it now are new, such as rows
			// that became final while the dialog showed: a repaint from the viewport top would never write them.
			const skipsCommitted = !heightChanged && prevViewportTop > 0 && this.committedFrame.lines.length > 0;
			if (startsAbove || skipsCommitted || repaintStart >= newLines.length) {
				logRedraw("repaint above the viewport");
				fullRender(true, heightChanged);
				return;
			}
			firstChanged = repaintStart;
			lastChanged = newLines.length - 1;
		}
		const appendStart = appendedLines && firstChanged === this.previousLines.length && firstChanged > 0;

		// No changes - but still need to update hardware cursor position if it moved
		if (firstChanged === -1) {
			this.positionHardwareCursor(cursorPos, newLines.length);
			this.previousViewportTop = prevViewportTop;
			this.previousHeight = height;
			return;
		}

		// All changes are in deleted lines (nothing to render, just clear)
		if (firstChanged >= newLines.length) {
			if (this.previousLines.length > newLines.length) {
				let buffer = "\x1b[?2026h";
				buffer += this.deleteChangedKittyImages(firstChanged, lastChanged);
				// Move to end of new content (clamp to 0 for empty content)
				const targetRow = Math.max(0, newLines.length - 1);
				if (targetRow < prevViewportTop) {
					logRedraw(`deleted lines moved viewport up (${targetRow} < ${prevViewportTop})`);
					fullRender(true);
					return;
				}
				const lineDiff = computeLineDiff(targetRow);
				if (lineDiff > 0) buffer += `\x1b[${lineDiff}B`;
				else if (lineDiff < 0) buffer += `\x1b[${-lineDiff}A`;
				buffer += "\r";
				// Clear extra lines without scrolling
				const extraLines = this.previousLines.length - newLines.length;
				if (extraLines > height) {
					logRedraw(`extraLines > height (${extraLines} > ${height})`);
					fullRender(true);
					return;
				}
				const clearStartOffset = newLines.length === 0 ? 0 : 1;
				if (extraLines > 0 && clearStartOffset > 0) {
					buffer += `\x1b[${clearStartOffset}B`;
				}
				for (let i = 0; i < extraLines; i++) {
					buffer += "\r\x1b[2K";
					if (i < extraLines - 1) buffer += "\x1b[1B";
				}
				const moveBack = Math.max(0, extraLines - 1 + clearStartOffset);
				if (moveBack > 0) {
					buffer += `\x1b[${moveBack}A`;
				}
				buffer += "\x1b[?2026l";
				this.writeRenderBuffer(buffer);
				this.cursorRow = targetRow;
				this.hardwareCursorRow = targetRow;
			}
			this.positionHardwareCursor(cursorPos, newLines.length);
			this.previousLines = [...newLines];
			this.previousImages = newImages.map((image) => ({ ...image }));
			this.previousKittyImageIds = this.collectKittyImageIds(newImages);
			this.previousWidth = width;
			this.previousHeight = height;
			this.previousViewportTop = prevViewportTop;
			return;
		}

		// Rows above the active viewport are terminal scrollback and cannot be edited in place.
		// For stable text-only updates, leave those historical rows alone and repaint only the
		// active portion. Keep skipped rows at their last painted values so they remain dirty
		// if a later resize brings them back into the active viewport.
		let nextPreviousLines = newLines;
		let nextPreviousImages = newImages;
		if (firstChanged < prevViewportTop) {
			const changedRangeContainsImage = [...this.previousImages, ...newImages].some(
				(image) => image.top <= lastChanged && image.top + image.rows - 1 >= firstChanged,
			);
			if (newLines.length !== this.previousLines.length || changedRangeContainsImage) {
				logRedraw(`firstChanged < viewportTop (${firstChanged} < ${prevViewportTop})`);
				fullRender(true);
				return;
			}

			nextPreviousLines = [...this.previousLines.slice(0, prevViewportTop), ...newLines.slice(prevViewportTop)];
			nextPreviousImages = [
				...this.previousImages.filter((image) => image.top < prevViewportTop),
				...newImages.filter((image) => image.top >= prevViewportTop),
			];
			firstChanged = prevViewportTop;
			if (firstChanged > lastChanged) {
				this.positionHardwareCursor(cursorPos, newLines.length);
				this.previousLines = nextPreviousLines;
				this.previousImages = nextPreviousImages;
				this.previousKittyImageIds = this.collectKittyImageIds(newImages);
				this.previousWidth = width;
				this.previousHeight = height;
				this.previousViewportTop = prevViewportTop;
				return;
			}
		}

		// Render from first changed line to end
		// Build buffer with all updates wrapped in synchronized output
		let buffer = "\x1b[?2026h"; // Begin synchronized output
		buffer += this.deleteChangedKittyImages(firstChanged, lastChanged);
		const prevViewportBottom = prevViewportTop + height - 1;
		const moveTargetRow = appendStart ? firstChanged - 1 : firstChanged;
		if (moveTargetRow > prevViewportBottom) {
			const currentScreenRow = Math.max(0, Math.min(height - 1, hardwareCursorRow - prevViewportTop));
			const moveToBottom = height - 1 - currentScreenRow;
			if (moveToBottom > 0) {
				buffer += `\x1b[${moveToBottom}B`;
			}
			const scroll = moveTargetRow - prevViewportBottom;
			buffer += "\r\n".repeat(scroll);
			prevViewportTop += scroll;
			viewportTop += scroll;
			hardwareCursorRow = moveTargetRow;
		}

		// Move cursor to first changed line (use hardwareCursorRow for actual position)
		const lineDiff = computeLineDiff(moveTargetRow);
		if (lineDiff > 0) {
			buffer += `\x1b[${lineDiff}B`; // Move down
		} else if (lineDiff < 0) {
			buffer += `\x1b[${-lineDiff}A`; // Move up
		}

		buffer += appendStart ? "\r\n" : "\r"; // Move to column 0

		// Only render changed lines (firstChanged to lastChanged), not all lines to end
		// This reduces flicker when only a single line changes (e.g., spinner animation)
		const renderEnd = Math.min(lastChanged, newLines.length - 1);
		const imagesByTop = this.groupImagesByTop(newImages, newLines.length);
		const assertLineWidth = (line: string, rowIndex: number): void => {
			if (visibleWidth(line) <= width) return;
			// Log all lines to crash file for debugging
			const crashLogPath = path.join(this.logDirectory, "volt-crash.log");
			const crashData = [
				`Crash at ${new Date().toISOString()}`,
				`Terminal width: ${width}`,
				`Line ${rowIndex} visible width: ${visibleWidth(line)}`,
				"",
				"=== All rendered lines ===",
				...newLines.map((l, idx) => `[${idx}] (w=${visibleWidth(l)}) ${l}`),
				"",
			].join("\n");
			fs.mkdirSync(path.dirname(crashLogPath), { recursive: true });
			fs.writeFileSync(crashLogPath, crashData);

			// Clean up terminal state before throwing
			this.stop();

			const errorMsg = [
				`Rendered line ${rowIndex} exceeds terminal width (${visibleWidth(line)} > ${width}).`,
				"",
				"This is likely caused by a custom TUI component not truncating its output.",
				"Use visibleWidth() to measure and truncateToWidth() to truncate lines.",
				"",
				`Debug log written to: ${crashLogPath}`,
			].join("\n");
			throw new Error(errorMsg);
		};
		for (let i = firstChanged; i <= renderEnd; i++) {
			if (i > firstChanged) buffer += "\r\n";
			const line = newLines[i];
			if (line === undefined) continue;
			const rowImages = imagesByTop.get(i);
			if (rowImages && rowImages.length > 0) {
				const blockEnd = this.computeImageBlockEnd(i, renderEnd, imagesByTop);
				const blockRows = blockEnd - i + 1;
				if (blockRows > 1) {
					const imageStartScreenRow = i - viewportTop;
					if (imageStartScreenRow < 0 || imageStartScreenRow + blockRows > height) {
						logRedraw(`image pre-clear would scroll (${imageStartScreenRow} + ${blockRows} > ${height})`);
						fullRender(true);
						return;
					}

					for (let r = i; r <= blockEnd; r++) {
						const rowLine = newLines[r] ?? "";
						assertLineWidth(rowLine, r);
						buffer += r === i ? `\x1b[2K${rowLine}` : `\r\n\x1b[2K${rowLine}`;
					}
					buffer += this.renderImageBlockOverlay(i, blockEnd, newLines.length, imagesByTop);
					i = blockEnd;
					continue;
				}
				assertLineWidth(line, i);
				buffer += `\x1b[2K${line}${this.renderRowImages(rowImages, newLines.length)}`;
				continue;
			}

			assertLineWidth(line, i);
			buffer += `\x1b[2K${line}`;
		}

		// Track where cursor ended up after rendering
		let finalCursorRow = renderEnd;

		// If we had more lines before, clear them and move cursor back
		if (this.previousLines.length > newLines.length) {
			// Move to end of new content first if we stopped before it
			if (renderEnd < newLines.length - 1) {
				const moveDown = newLines.length - 1 - renderEnd;
				buffer += `\x1b[${moveDown}B`;
				finalCursorRow = newLines.length - 1;
			}
			const extraLines = this.previousLines.length - newLines.length;
			for (let i = newLines.length; i < this.previousLines.length; i++) {
				buffer += "\r\n\x1b[2K";
			}
			// Move cursor back to end of new content
			buffer += `\x1b[${extraLines}A`;
		}

		buffer += "\x1b[?2026l"; // End synchronized output

		if (process.env["VOLT_TUI_DEBUG"] === "1") {
			const debugDir = "/tmp/tui";
			fs.mkdirSync(debugDir, { recursive: true });
			const debugPath = path.join(debugDir, `render-${Date.now()}-${Math.random().toString(36).slice(2)}.log`);
			const debugData = [
				`firstChanged: ${firstChanged}`,
				`viewportTop: ${viewportTop}`,
				`cursorRow: ${this.cursorRow}`,
				`height: ${height}`,
				`lineDiff: ${lineDiff}`,
				`hardwareCursorRow: ${hardwareCursorRow}`,
				`renderEnd: ${renderEnd}`,
				`finalCursorRow: ${finalCursorRow}`,
				`cursorPos: ${JSON.stringify(cursorPos)}`,
				`newLines.length: ${newLines.length}`,
				`previousLines.length: ${this.previousLines.length}`,
				"",
				"=== newLines ===",
				JSON.stringify(newLines, null, 2),
				"",
				"=== previousLines ===",
				JSON.stringify(this.previousLines, null, 2),
				"",
				"=== buffer ===",
				JSON.stringify(buffer),
			].join("\n");
			fs.writeFileSync(debugPath, debugData);
		}

		// Write entire buffer at once
		this.writeRenderBuffer(buffer);

		// Track cursor position for next render
		// cursorRow tracks end of content (for viewport calculation)
		// hardwareCursorRow tracks actual terminal cursor position (for movement)
		this.cursorRow = Math.max(0, newLines.length - 1);
		this.hardwareCursorRow = finalCursorRow;
		// Track terminal's working area (grows but doesn't shrink unless cleared)
		this.maxLinesRendered = Math.max(this.maxLinesRendered, newLines.length);
		this.previousViewportTop = Math.max(prevViewportTop, finalCursorRow - height + 1);

		// Position hardware cursor for IME
		this.positionHardwareCursor(cursorPos, newLines.length);

		this.previousLines = nextPreviousLines;
		this.previousImages = nextPreviousImages;
		this.previousKittyImageIds = this.collectKittyImageIds(newImages);
		this.previousWidth = width;
		this.previousHeight = height;
	}

	/**
	 * Position the hardware cursor for IME candidate window.
	 * @param cursorPos The cursor position extracted from rendered output, or null
	 * @param totalLines Total number of rendered lines
	 */
	private positionHardwareCursor(cursorPos: { row: number; col: number } | null, totalLines: number): void {
		if (totalLines <= 0) {
			this.writeCursorVisibility(false);
			return;
		}

		// Terminals anchor height changes at the physical cursor. Without a marker, keep
		// the hidden cursor at content bottom to match the viewport bookkeeping invariant.
		const targetRow = cursorPos ? Math.max(0, Math.min(cursorPos.row, totalLines - 1)) : totalLines - 1;
		const rowDelta = targetRow - this.hardwareCursorRow;
		let buffer = "";
		if (rowDelta > 0) buffer += `\x1b[${rowDelta}B`;
		else if (rowDelta < 0) buffer += `\x1b[${-rowDelta}A`;
		if (cursorPos) buffer += `\x1b[${Math.max(0, cursorPos.col) + 1}G`;

		if (buffer) this.writeRenderBuffer(buffer);
		this.hardwareCursorRow = targetRow;
		this.writeCursorVisibility(cursorPos !== null && this.getShowHardwareCursor());
	}

	private writeCursorVisibility(visible: boolean): void {
		const profile = tuiProfiles.get(this.terminal);
		const start = profile ? performance.now() : 0;
		if (visible) this.terminal.showCursor();
		else this.terminal.hideCursor();
		profile?.wrote(start);
	}
}
