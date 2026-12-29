import { performance } from "node:perf_hooks";
import {
	AltScreenSearchComponent,
	AltScreenSearchIndex,
	type AltScreenSearchMatchRef,
	type AltScreenSearchPoint,
	type IndexedSearchMatch,
} from "./alt-screen-search.ts";
import { AltScreenFlashContainer } from "./components/alt-screen-flash.ts";
import { ScrollView } from "./components/scroll-view.ts";
import { getKeybindings } from "./keybindings.ts";
import { isKeyRelease } from "./keys.ts";
import {
	getScrollerBox,
	hitTestBox,
	type LayoutBox,
	type LayoutFrame,
	type LayoutRect,
	renderLayoutFrame,
	type ScrollbarGeometry,
} from "./layout.ts";
import type { Scrollable } from "./layout-node.ts";
import { compositeLayoutLine, type FrameLinks } from "./line-compositor.ts";
import {
	createRenderFrame,
	type ImagePlacement,
	imagePlacementListsEqual,
	mapRenderFrameLines,
	type RenderFrame,
	sliceRenderFrame,
} from "./render-frame.ts";
import { deferredKeyboardProtocols, type Terminal } from "./terminal.ts";
import {
	deleteAllKittyImages,
	deleteAllKittyPlacements,
	deleteKittyImage,
	getCapabilities,
	type ImageProtocol,
	setCapabilities,
	type TerminalCapabilities,
} from "./terminal-image.ts";
import {
	type Component,
	CURSOR_MARKER,
	type MouseEvent,
	type OverlayHandle,
	type OverlayOptions,
	TuiBase,
	type TuiStopOptions,
	VIEWPORT_TUI,
	type ViewportTUI,
} from "./tui.ts";
import { tuiProfiles } from "./tui-profile.ts";
import {
	type CellDecoration,
	decorateCells,
	extractSegments,
	getGraphemeCellRange,
	getWordSegmenter,
	sliceByColumn,
	stripTerminalSequences,
	visibleWidth,
} from "./utils.ts";

const ENTER_ALT_SCREEN = "\x1b[?1049h";
const EXIT_ALT_SCREEN = "\x1b[?1049l";
const DISABLE_AUTOWRAP = "\x1b[?7l";
const ENABLE_AUTOWRAP = "\x1b[?7h";
const ENABLE_BUTTON_MOTION_MOUSE = "\x1b[?1000h\x1b[?1002h\x1b[?1004h\x1b[?1006h";
const ENABLE_ALL_MOTION_MOUSE = "\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1004h\x1b[?1006h";
const DISABLE_MOUSE = "\x1b[?1006l\x1b[?1004l\x1b[?1003l\x1b[?1002l\x1b[?1000l";
const BEGIN_SYNCHRONIZED_OUTPUT = "\x1b[?2026h";
const END_SYNCHRONIZED_OUTPUT = "\x1b[?2026l";
const OSC133_ZONE_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;
const OSC133_PROMPT_START = /^\x1b\]133;A(?:\x07|\x1b\\)/;
const PAGE_SCROLL_OVERLAP = 4;
const MAX_CACHED_OFFSCREEN_KITTY_IMAGES = 16;
const MAX_CACHED_OFFSCREEN_KITTY_TRANSMISSION_BYTES = 32 * 1024 * 1024;
const MAX_CACHED_OFFSCREEN_KITTY_DECODED_BYTES = 64 * 1024 * 1024;
const DOUBLE_CLICK_INTERVAL_MS = 500;
/** Time one frame may spend scanning transcript rows for a search; the rest continues in later frames. */
const SEARCH_BATCH_MS = 8;
const wordSegmenter = getWordSegmenter();

/** The rows [top, end) of a full-width viewport at the time it was painted. */
interface ScrollRegion {
	readonly scroller: Scrollable;
	readonly top: number;
	readonly end: number;
	readonly scrollTop: number;
}

function scrollRegion(layout: LayoutFrame, previous: ScrollRegion | undefined) {
	const scroller = layout.primaryScroller;
	if (!scroller) return undefined;
	const box = getScrollerBox(layout, scroller);
	if (!box) return undefined;
	const { rect, clip } = box;
	if (rect.x !== 0 || rect.width !== layout.width || rect.height < 2) return undefined;
	if (clip.width !== rect.width || clip.height !== rect.height) return undefined;

	const top = rect.y;
	const end = top + rect.height;
	const scrollTop = box.scrollTop ?? 0;
	const delta =
		previous?.scroller === scroller && previous.top === top && previous.end === end
			? scrollTop - previous.scrollTop
			: 0;
	return {
		scroller,
		top,
		end,
		scrollTop,
		delta: Number.isInteger(delta) && Math.abs(delta) < rect.height ? delta : 0,
	};
}

function eraseRow(row: number): string {
	return `\x1b[${row + 1};1H\x1b[2K`;
}

/** Compare only the bytes that differ between the two ways of painting the same final rows. */
function cheaperScroll(
	region: ScrollRegion & { delta: number },
	previous: RenderFrame,
	next: RenderFrame,
	statusFor: (line: string) => string | undefined,
) {
	if (previous.images.length || next.images.length) {
		return undefined;
	}
	const { top, end, delta } = region;
	// DECSTBM uses one-based inclusive margins. Reset them before any absolute row or cursor positioning.
	const commands = `\x1b[${top + 1};${end}r\x1b[${top + 1};1H\x1b[${Math.abs(delta)}${delta > 0 ? "S" : "T"}\x1b[r`;
	const shifted: (string | undefined)[] = [...previous.lines];
	let savedBytes = 0;
	let ordinaryStatus: string | undefined;
	let shiftedStatus: string | undefined;
	for (let row = 0; row < next.lines.length; row++) {
		if (row >= top && row < end) {
			const source = row + delta;
			// Always repaint exposed rows, even blank ones, regardless of the terminal's erase attributes.
			shifted[row] = source >= top && source < end ? previous.lines[source] : undefined;
		}
		const line = next.lines[row]!;
		const unchanged = line === previous.lines[row];
		const reused = line === shifted[row];
		// A prompt in any painted row, even outside the region, adds one report to the whole write.
		if (!unchanged) ordinaryStatus ??= statusFor(line);
		if (!reused) shiftedStatus ??= statusFor(line);
		if (unchanged === reused) continue;
		const bytes = eraseRow(row).length + Buffer.byteLength(line);
		savedBytes += reused ? bytes : -bytes;
	}
	savedBytes += Buffer.byteLength(ordinaryStatus ?? "") - Buffer.byteLength(shiftedStatus ?? "");
	return savedBytes > commands.length ? { commands, shifted } : undefined;
}

/** A scroller's content as rows: a list's rows, or a scroll view's whole content as one row. */
interface ScrollContent {
	readonly lineCount: number;
	readonly rowCount: number;
	rowKey(position: number): string | undefined;
	rowPosition(key: string): number | undefined;
	/** First content line of a row, as `scrollTop` counts lines. */
	rowStart(position: number): number;
	/** Changes whenever the row's lines may have changed. */
	rowRevision(position: number): unknown;
	rowLines(position: number): readonly string[];
	locate(line: number): { position: number; offset: number } | undefined;
}

const SCROLL_VIEW_ROW_KEY = "";

function getScrollContent(box: LayoutBox): ScrollContent | undefined {
	const list = box.list;
	if (list) {
		return {
			get lineCount() {
				return list.lineCount;
			},
			get rowCount() {
				return list.rowCount;
			},
			rowKey: (position) => list.rowAt(position)?.key,
			rowPosition: (key) => list.rowPosition(key),
			rowStart: (position) => list.rowAt(position)?.start ?? 0,
			rowRevision: (position) => list.rowAt(position)?.revision,
			rowLines: (position) => list.renderRowAt(position)?.lines ?? [],
			locate: (line) => list.locateLine(line),
		};
	}
	const lines = box.scrollContentLines;
	if (!box.scrollView || !lines) return undefined;
	return {
		lineCount: lines.length,
		rowCount: 1,
		rowKey: (position) => (position === 0 ? SCROLL_VIEW_ROW_KEY : undefined),
		rowPosition: (key) => (key === SCROLL_VIEW_ROW_KEY ? 0 : undefined),
		rowStart: () => 0,
		rowRevision: () => lines,
		rowLines: () => lines,
		locate: (line) =>
			Number.isFinite(line) && line >= 0 && line < lines.length
				? { position: 0, offset: Math.floor(line) }
				: undefined,
	};
}

interface CachedKittyImage {
	contentKey: unknown;
	transmissionBytes: number;
	decodedBytes: number;
}

/**
 * Strip trailing unstyled padding spaces inserted before a right-side scrollbar.
 * Trailing spaces are only unstyled when no escape sequence precedes them or when an SGR full reset
 * (`\x1b[0m` / `\x1b[m`) precedes them (optionally followed by OSC 8 hyperlink closes).
 */
function normalizeImagePrefix(prefix: string): string {
	if (!prefix.includes("\x1b")) return prefix.trimEnd();
	const match = /^(.*?)(?:\x1b\[0?m(?:\x1b\]8;;(?:\x07|\x1b\\))*)+ +$/.exec(prefix);
	return match ? match[1]! : prefix;
}

function formatPositionedImage(protocol: ImagePlacement["protocol"], left: number, seq: string): string {
	const colMove = left > 0 ? `\x1b[${left}C` : "";
	if (protocol === "kitty" || seq.startsWith("\x1b7")) return `\r${colMove}${seq}`;
	return `\r${colMove}\x1b7${seq}\x1b8`;
}

/**
 * A selection end. A point in a scroller's content names its content row by key and a line within that row, so it
 * stays on the same text when rows above it change height.
 */
interface SelectionPoint {
	/** The scroller whose content holds the point; none for a point on the screen. */
	scroller?: Scrollable;
	/** Content row holding the point; empty for a point on the screen. */
	key: string;
	/** Line within the content row, or the screen row. */
	line: number;
	col: number;
	/** The source line as painted, even if the list has changed since. */
	source?: string;
	/** Whether this point lies between terminal cells rather than on a cell. */
	boundary?: boolean;
}

/** A selection point with its content line (or screen row) as of the current layout. */
interface ResolvedPoint extends SelectionPoint {
	row: number;
}

interface SelectionRange {
	start: SelectionPoint;
	end: SelectionPoint;
}

interface SelectionBounds {
	start: ResolvedPoint;
	end: ResolvedPoint;
}

type SelectionGranularity = "character" | "word" | "line";

interface ClickTarget {
	timestamp: number;
	count: number;
	key: string;
	line: number;
	scroller: Scrollable | undefined;
	wordStart: number;
	wordEnd: number;
}

interface SgrMouseEvent {
	button: number;
	x: number;
	y: number;
	release: boolean;
}

interface WheelEvent {
	direction: -1 | 1;
	x: number;
	y: number;
}

interface ScrollbarDrag {
	scroller: Scrollable;
	grabOffset: number;
}

interface PopupTarget {
	component: Component;
	popup: NonNullable<OverlayOptions["popup"]>;
	bounds: LayoutRect | undefined;
}

interface MouseRecipient {
	component: Component;
	x: number;
	y: number;
}

interface ScrollbarTarget {
	scroller: Scrollable;
	geometry: ScrollbarGeometry;
}

type SearchSelectionMode = "query" | "retain" | "next" | "previous";

interface ActiveSearch {
	component: AltScreenSearchComponent;
	overlay: OverlayHandle | undefined;
	query: string;
	/** Matches in content order, with lines relative to each keyed row. */
	matches: IndexedSearchMatch[];
	selectedIndex: number;
	/** The current match, kept while the match itself is gone so navigation can continue from where it was. */
	selection: AltScreenSearchMatchRef | undefined;
	/** Where the query started: the content row in view and the line within it. */
	anchor: { key: string; line: number } | undefined;
	selectionMode: SearchSelectionMode;
	/** Rows scanned so far for the query; a row whose revision changed is scanned again. */
	index: AltScreenSearchIndex;
	/** What `index` was scanned in: a new scroller, width, or query scans afresh. */
	scanScroller: Scrollable | undefined;
	scanWidth: number;
	scanQuery: string;
	/** Rows are still waiting to be scanned. */
	pending: boolean;
}

export interface TuiAltScreenOptions {
	/** Number of logical lines moved for each mouse-wheel event. Defaults to 3. */
	wheelScrollLines?: number;
	/** Capture mouse events for viewport scrolling and application-owned text selection. */
	mouse?: boolean;
	/** Style a non-current transcript search match. */
	searchMatchStyle?: (text: string) => string;
	/** Style the current transcript search match. */
	searchCurrentMatchStyle?: (text: string) => string;
	/** Open an OSC 8 hyperlink activated with a primary-button click. */
	openUrl?: (url: string) => void;
	/** Handle an unmodified secondary-button press for clipboard paste. Currently enabled on Windows only. */
	onRightClickPaste?: () => void;
	/**
	 * Copy selected text to the system clipboard. Return `true` on success; the caller flashes
	 * an error otherwise. When omitted, the selection is copied via an OSC 52 write.
	 */
	copySelection?: (text: string) => Promise<boolean>;
}

/** Alternate-screen TUI with a scrollable, application-owned viewport. */
export class TuiAltScreen extends TuiBase implements ViewportTUI {
	readonly mode = "fullscreen" as const;
	readonly [VIEWPORT_TUI] = true as const;
	private previousScreen: string[] = [];
	private previousImages: RenderFrame["images"] = [];
	private previousScreenWidth = 0;
	private previousScreenHeight = 0;
	private canShiftRows = false;
	private previousRegion: ScrollRegion | undefined;
	private layoutRoot: Component | undefined;
	private currentLayout: LayoutFrame | undefined;
	private layoutGeneration = 0;
	private readonly implicitDocument: Component;
	private readonly implicitScrollView: ScrollView;
	private readonly flashes: AltScreenFlashContainer;
	/** Once entry starts, stop owes an exit. Only a failed write, not a nested repaint, retries entry. */
	private altScreen: "inactive" | "pending" | "entering" | "retry" | "active" = "inactive";
	private mouseSequence = "";
	private imageProtocol: ImageProtocol = null;
	private savedCapabilities: TerminalCapabilities | undefined;
	private terminalSession = 0;
	private uploadedKittyImages = new Map<number, CachedKittyImage>();
	/** Selected fragments outside the committed window, keyed by list row and line within it. */
	private readonly dragRows = new Map<string, { height: number; lines: Map<number, string> }>();
	private selectionAnchor: SelectionPoint | undefined;
	private selectionFocus: SelectionPoint | undefined;
	private selectionGranularity: SelectionGranularity = "character";
	private selectionInitialRange: SelectionRange | undefined;
	private lastClick: ClickTarget | undefined;
	private selectionDragPointer: { x: number; y: number } | undefined;
	private selectionAutoScrollDirection: -1 | 0 | 1 = 0;
	private selectionAutoScrollTimer: NodeJS.Timeout | undefined;
	private selectionPressActive = false;
	private popupPress: Component | undefined;
	private pointerGeneration = 0;
	private scrollbarDrag: ScrollbarDrag | undefined;
	private scrollbarHover: Scrollable | undefined;
	private wheelPointer: WheelEvent | undefined;
	private activeSearch: ActiveSearch | undefined;
	private pressedUrl: string | undefined;
	private selectionDragged = false;
	private readonly wheelScrollLines: number;
	private readonly mouseEnabled: boolean;
	private readonly searchMatchStyle: (text: string) => string;
	private readonly searchCurrentMatchStyle: (text: string) => string;
	private readonly openUrl: ((url: string) => void) | undefined;
	private readonly onRightClickPaste: (() => void) | undefined;
	private readonly copySelection: ((text: string) => Promise<boolean>) | undefined;
	private previousTerminalFocusChange: ((focused: boolean) => void) | undefined;
	private readonly terminalFocusChangeHandler = (focused: boolean): void => {
		if (!focused) this.cancelPointerInteraction("gesture");
		this.previousTerminalFocusChange?.call(this.terminal, focused);
	};

	constructor(
		terminal: Terminal,
		showHardwareCursor?: boolean,
		logDirectory?: string,
		options: TuiAltScreenOptions = {},
	) {
		super(terminal, showHardwareCursor, logDirectory);
		this.implicitDocument = {
			render: (width) => super.render(width),
			invalidate: () => {
				for (const child of this.children) child.invalidate();
			},
		};
		this.implicitScrollView = new ScrollView(this.implicitDocument, { follow: "end", primary: true });
		this.flashes = new AltScreenFlashContainer(() => this.requestRender());
		this.wheelScrollLines = Math.max(1, Math.floor(options.wheelScrollLines ?? 3));
		this.mouseEnabled = options.mouse ?? true;
		this.searchMatchStyle = options.searchMatchStyle ?? ((text) => `\x1b[4m${text}\x1b[24m`);
		this.searchCurrentMatchStyle = options.searchCurrentMatchStyle ?? ((text) => `\x1b[1;7m${text}\x1b[22;27m`);
		this.openUrl = options.openUrl;
		this.onRightClickPaste = options.onRightClickPaste;
		this.copySelection = options.copySelection;
		this.addInputListener((data) => this.handleViewportInput(data));
	}

	get viewportTop(): number {
		return this.getPrimaryScroller().scrollTop;
	}

	get isFollowingOutput(): boolean {
		return this.getPrimaryScroller().isFollowingEnd;
	}

	setLayoutRoot(component: Component | undefined): void {
		if (this.layoutRoot === component) return;
		this.cancelPointerInteraction("layout");
		this.layoutGeneration++;
		this.layoutRoot = component;
		this.previousRegion = undefined;
		this.currentLayout = undefined;
		this.requestRender();
	}

	override render(width: number): RenderFrame {
		return this.layoutRoot?.render(width) ?? super.render(width);
	}

	protected override getMountedRoots(): readonly Component[] {
		return this.layoutRoot ? [this.layoutRoot] : this.children;
	}

	private getPrimaryScroller(layout = this.currentLayout): Scrollable {
		return layout?.primaryScroller ?? this.implicitScrollView;
	}

	/** The box a scroller was laid out in and its content, as of `layout`. */
	private getContent(
		scroller: Scrollable,
		layout = this.currentLayout,
	): { box: LayoutBox; content: ScrollContent } | undefined {
		if (!layout) return undefined;
		const box = getScrollerBox(layout, scroller);
		const content = box ? getScrollContent(box) : undefined;
		return box && content ? { box, content } : undefined;
	}

	protected override beforeTerminalStart(): void {
		this.previousTerminalFocusChange = this.terminal.onFocusChange;
		this.terminal.onFocusChange = this.terminalFocusChangeHandler;
		this.stopSelectionAutoScroll();
		this.selectionPressActive = false;
		this.stopScrollbarHover();
		this.stopScrollbarDrag();
		this.flashes.dispose();
		this.terminalSession++;
		this.altScreen = "pending";
		deferredKeyboardProtocols.set(this.terminal, {});
		const capabilities = getCapabilities();
		this.imageProtocol = capabilities.images;
		this.uploadedKittyImages.clear();
		if (capabilities.images === "iterm2") {
			this.savedCapabilities = capabilities;
			setCapabilities({ ...capabilities, images: null });
			this.invalidate();
		}
		this.selectionAnchor = undefined;
		this.selectionFocus = undefined;
		this.selectionGranularity = "character";
		this.selectionInitialRange = undefined;
		this.lastClick = undefined;
		this.pressedUrl = undefined;
		this.selectionDragged = false;
		this.resetRenderState();
	}

	protected override afterTerminalStart(): void {
		const { TERM = "", TERM_PROGRAM, TMUX, ZELLIJ, STY } = process.env;
		const term = TERM.toLowerCase();
		const multiplexed =
			TMUX !== undefined ||
			ZELLIJ !== undefined ||
			STY !== undefined ||
			term.startsWith("tmux") ||
			term.startsWith("screen");
		this.canShiftRows =
			!multiplexed && TERM_PROGRAM !== "tmux" && /^(?:xterm|kitty|ghostty|wezterm|foot|alacritty)(?:-|$)/.test(term);
		if (!this.mouseEnabled) return;
		// Multiplexers can lag when every pointer movement is forwarded. Button-motion
		// tracking preserves clicks, wheel events, selections, and scrollbar dragging.
		this.mouseSequence = multiplexed ? ENABLE_BUTTON_MOTION_MOUSE : ENABLE_ALL_MOTION_MOUSE;
	}

	protected override beforeTerminalStop(_options: TuiStopOptions): void {
		this.closeSearch();
		this.cancelPointerInteraction("gesture");
		this.currentLayout = undefined;
		this.layoutGeneration++;
		this.flashes.dispose();
		if (this.terminal.onFocusChange === this.terminalFocusChangeHandler) {
			if (this.previousTerminalFocusChange) {
				this.terminal.onFocusChange = this.previousTerminalFocusChange;
			} else {
				delete this.terminal.onFocusChange;
			}
		}
		this.previousTerminalFocusChange = undefined;
		deferredKeyboardProtocols.delete(this.terminal);
		if (this.altScreen === "inactive" || this.altScreen === "pending") return;
		this.terminal.write(
			`${BEGIN_SYNCHRONIZED_OUTPUT}${this.deleteKittyImages()}${this.mouseEnabled ? DISABLE_MOUSE : ""}${ENABLE_AUTOWRAP}${END_SYNCHRONIZED_OUTPUT}`,
		);
		this.uploadedKittyImages.clear();
	}

	protected override afterTerminalStop(options: TuiStopOptions): void {
		if (this.altScreen === "inactive") return;
		const entered = this.altScreen !== "pending";
		this.altScreen = "inactive";

		if (options.exitTranscript && !options.preserveScreen) {
			this.writeExitTranscript(options.exitTranscript, entered);
			return;
		}

		// The document goes to the main screen: render it with the capabilities the alternate screen overrode.
		const capabilityRestore = this.restoreSavedCapabilities();
		let exitContent: string | undefined;
		let transcriptError: unknown;
		let transcriptFailed = false;
		if (!options.preserveScreen) {
			try {
				const width = Math.max(1, this.terminal.columns);
				const documentFrame = this.render(width);
				exitContent = this.formatExitFrame(documentFrame, width);
			} catch (error) {
				transcriptError = error;
				transcriptFailed = true;
			}
		}

		let outputError: unknown;
		let outputFailed = false;
		try {
			let buffer = entered ? `${BEGIN_SYNCHRONIZED_OUTPUT}${EXIT_ALT_SCREEN}` : "";
			if (exitContent !== undefined) {
				buffer += `${DISABLE_AUTOWRAP}${exitContent}\x1b[0m${ENABLE_AUTOWRAP}`;
				if (exitContent.length === 0) buffer += "\r\n";
			}
			if (entered) buffer += `\x1b[?25h${END_SYNCHRONIZED_OUTPUT}`;
			if (entered || exitContent) this.terminal.write(buffer);
		} catch (error) {
			outputError = error;
			outputFailed = true;
		}

		if (transcriptFailed) throw transcriptError;
		if (outputFailed) throw outputError;
		if (capabilityRestore?.failed) throw capabilityRestore.error;
	}

	/**
	 * Restore the capabilities the alternate screen overrode, then invalidate cached frames rendered without them,
	 * such as image fallbacks. Returns the error to rethrow once the terminal is restored.
	 */
	private restoreSavedCapabilities(): { failed: true; error: unknown } | undefined {
		const savedCapabilities = this.savedCapabilities;
		if (!savedCapabilities) return undefined;
		this.savedCapabilities = undefined;
		try {
			setCapabilities(savedCapabilities);
			this.invalidate();
		} catch (error) {
			return { failed: true, error };
		}
		return undefined;
	}

	/** Serialize a frame (including out-of-band images) for sequential main-screen output after leaving alt mode. */
	private formatExitFrame(frame: RenderFrame, width: number): string {
		const cleaned = mapRenderFrameLines(frame, (line) =>
			line.replace(OSC133_ZONE_PREFIX, "").replaceAll(CURSOR_MARKER, ""),
		);
		const normalized = this.applyLineResets(cleaned, width);
		const lines = normalized.lines;
		const imagesByTop = new Map<number, ImagePlacement[]>();
		for (const image of normalized.images) {
			if (image.top < 0 || image.top >= lines.length) continue;
			const bucket = imagesByTop.get(image.top);
			if (bucket) bucket.push(image);
			else imagesByTop.set(image.top, [image]);
		}

		const terminalRows = Math.max(1, this.terminal.rows);
		const uploadedKittyKeys = new Map<number, unknown>();
		let buffer = "";
		for (let i = 0; i < lines.length; i++) {
			const rowImages = imagesByTop.get(i);
			if (rowImages && rowImages.length > 0) {
				let blockEnd = i;
				for (let r = i; r <= blockEnd; r++) {
					for (const img of imagesByTop.get(r) ?? []) {
						blockEnd = Math.min(lines.length - 1, Math.max(blockEnd, img.top + img.rows - 1));
					}
				}
				const blockRows = blockEnd - i + 1;
				const blockImages: ImagePlacement[] = [];
				for (let r = i; r <= blockEnd; r++) {
					for (const img of imagesByTop.get(r) ?? []) blockImages.push(img);
				}
				const hasITerm2 = blockImages.some((img) => img.protocol === "iterm2");
				if (blockRows > terminalRows && hasITerm2) {
					// iTerm2 cannot crop vertically and scrolls naturally on emit; do not save/restore cursor
					// or emit \x1b[2K erases over rows covered by an iTerm2 image.
					let coveredUntil = i - 1;
					for (let r = i; r <= blockEnd; r++) {
						if (r <= coveredUntil) continue;
						buffer += `\r\x1b[2K${lines[r] ?? ""}`;
						for (const img of imagesByTop.get(r) ?? []) {
							const visibleRows = Math.min(img.rows, lines.length - img.top);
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
						buffer += "\r\n";
					}
					i = blockEnd;
					continue;
				}
				// Emit the block in vertical slices <= terminalRows so cursor-up never clamps off-screen.
				for (let chunkStart = i; chunkStart <= blockEnd; chunkStart += terminalRows) {
					const chunkEnd = Math.min(blockEnd, chunkStart + terminalRows - 1);
					const chunkRows = chunkEnd - chunkStart + 1;
					for (let r = chunkStart; r <= chunkEnd; r++) {
						buffer += `${r > chunkStart ? "\r\n" : ""}\r\x1b[2K${lines[r] ?? ""}`;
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
					buffer += "\r\n";
				}
				i = blockEnd;
				continue;
			}
			buffer += `\r\x1b[2K${lines[i] ?? ""}\r\n`;
		}
		return buffer;
	}

	/** Leave the alternate screen, then write the transcript's frames to the main screen one write per frame. */
	private writeExitTranscript(transcript: (width: number) => Iterable<RenderFrame>, entered: boolean): void {
		let transcriptError: unknown;
		let transcriptFailed = false;
		let outputError: unknown;
		let outputFailed = false;
		let capabilityRestore: { failed: true; error: unknown } | undefined;
		try {
			try {
				const exit = entered ? `${BEGIN_SYNCHRONIZED_OUTPUT}${EXIT_ALT_SCREEN}${END_SYNCHRONIZED_OUTPUT}` : "";
				this.terminal.write(exit + DISABLE_AUTOWRAP);
			} finally {
				// The transcript goes to the main screen: render it with the capabilities the alternate screen overrode.
				capabilityRestore = this.restoreSavedCapabilities();
			}
			const width = Math.max(1, this.terminal.columns);
			try {
				for (const frame of transcript(width)) {
					const buffer = this.formatExitFrame(frame, width);
					if (buffer) this.terminal.write(buffer);
				}
			} catch (error) {
				transcriptError = error;
				transcriptFailed = true;
			}
			this.terminal.write(`\x1b[0m${ENABLE_AUTOWRAP}\x1b[?25h`);
		} catch (error) {
			outputError = error;
			outputFailed = true;
		}

		if (transcriptFailed) throw transcriptError;
		if (outputFailed) throw outputError;
		if (capabilityRestore?.failed) throw capabilityRestore.error;
	}

	protected override onTerminalCapabilitiesChanged(): void {
		this.imageProtocol = getCapabilities().images;
		this.uploadedKittyImages.clear();
	}

	private deleteKittyImages(): string {
		return this.imageProtocol === "kitty" || this.uploadedKittyImages.size > 0 ? deleteAllKittyImages() : "";
	}

	private prepareKittyPlacements(
		images: readonly ImagePlacement[],
		height: number,
	): {
		uploads: Map<number, CachedKittyImage>;
		evictedImageDeletion: string;
	} {
		const visibleImageIds = new Set<number>();
		// Encoding may invalidate the frame. Only submitted commands change the terminal cache.
		const uploads = new Map(this.uploadedKittyImages);
		for (const image of images) {
			if (
				image.protocol !== "kitty" ||
				image.imageId === undefined ||
				image.top >= height ||
				image.top + image.rows <= 0
			) {
				continue;
			}
			visibleImageIds.add(image.imageId);
		}

		let cachedOffscreenImageCount = 0;
		let cachedOffscreenTransmissionBytes = 0;
		let cachedOffscreenDecodedBytes = 0;
		for (const [imageId, cachedImage] of uploads) {
			if (visibleImageIds.has(imageId)) continue;
			cachedOffscreenImageCount += 1;
			cachedOffscreenTransmissionBytes += cachedImage.transmissionBytes;
			cachedOffscreenDecodedBytes += cachedImage.decodedBytes;
		}

		let evictedImageDeletion = "";
		for (const [imageId, cachedImage] of uploads) {
			if (
				cachedOffscreenImageCount <= MAX_CACHED_OFFSCREEN_KITTY_IMAGES &&
				cachedOffscreenTransmissionBytes <= MAX_CACHED_OFFSCREEN_KITTY_TRANSMISSION_BYTES &&
				cachedOffscreenDecodedBytes <= MAX_CACHED_OFFSCREEN_KITTY_DECODED_BYTES
			) {
				break;
			}
			if (visibleImageIds.has(imageId)) continue;
			evictedImageDeletion += deleteKittyImage(imageId);
			uploads.delete(imageId);
			cachedOffscreenImageCount -= 1;
			cachedOffscreenTransmissionBytes -= cachedImage.transmissionBytes;
			cachedOffscreenDecodedBytes -= cachedImage.decodedBytes;
		}
		return { uploads, evictedImageDeletion };
	}

	protected override invalidateScreenSize(): void {
		// A resize can discard rows even if the dimensions change back before the next paint.
		// Retain the primary scroller for navigation, but don't target cells until repaint.
		this.layoutGeneration++;
		this.cancelPointerInteraction("layout");
		this.previousScreenWidth = 0;
		this.previousScreenHeight = 0;
	}

	protected override resetRenderState(): void {
		this.previousScreen = [];
		this.previousImages = [];
		this.previousScreenWidth = 0;
		this.previousScreenHeight = 0;
		this.previousRegion = undefined;
	}

	scrollBy(lines: number): void {
		tuiProfiles.get(this.terminal)?.scroll();
		this.getPrimaryScroller().scrollBy(lines);
		this.requestRender();
	}

	scrollToTop(): void {
		tuiProfiles.get(this.terminal)?.scroll();
		this.getPrimaryScroller().scrollToStart();
		this.requestRender();
	}

	scrollToBottom(): void {
		tuiProfiles.get(this.terminal)?.scroll();
		this.getPrimaryScroller().scrollToEnd();
		this.requestRender();
	}

	private scrollToPrompt(direction: -1 | 1): void {
		if (!this.currentLayout) return;
		const profile = tuiProfiles.get(this.terminal);
		const start = profile ? performance.now() : 0;
		const scroller = this.getPrimaryScroller();
		const box = getScrollerBox(this.currentLayout, scroller);
		const list = box?.list;
		if (list) {
			// A list marks the rows that start a prompt.
			const located = list.locateLine(scroller.scrollTop);
			if (!located) return;
			const first =
				direction < 0 ? (located.offset > 0 ? located.position : located.position - 1) : located.position + 1;
			for (let position = first; position >= 0 && position < list.rowCount; position += direction) {
				const row = list.rowAt(position);
				if (!row?.prompt) continue;
				profile?.scroll(start);
				scroller.scrollTo(row.start);
				this.requestRender();
				return;
			}
			return;
		}

		const lines = box?.scrollContentLines;
		if (!lines) return;
		for (let row = scroller.scrollTop + direction; row >= 0 && row < lines.length; row += direction) {
			if (!OSC133_PROMPT_START.test(lines[row] ?? "")) continue;
			profile?.scroll(start);
			scroller.scrollTo(row);
			this.requestRender();
			return;
		}
	}

	/** The content row in view and the line within it, as a search anchor. */
	private getViewAnchor(): { key: string; line: number } | undefined {
		const scroller = this.getPrimaryScroller();
		const content = this.getContent(scroller)?.content;
		const located = content?.locate(scroller.scrollTop);
		const key = located ? content?.rowKey(located.position) : undefined;
		return located && key !== undefined ? { key, line: located.offset } : undefined;
	}

	private openSearch(): void {
		if (this.activeSearch) {
			this.activeSearch.overlay?.focus();
			return;
		}
		const component = new AltScreenSearchComponent((query) => this.updateSearchQuery(query));
		const search: ActiveSearch = {
			component,
			overlay: undefined,
			query: "",
			matches: [],
			selectedIndex: -1,
			selection: undefined,
			anchor: this.getViewAnchor(),
			selectionMode: "query",
			index: new AltScreenSearchIndex(),
			scanScroller: undefined,
			scanWidth: 0,
			scanQuery: "",
			pending: false,
		};
		this.activeSearch = search;
		search.overlay = this.showOverlay(component, {
			anchor: "top-right",
			width: "40%",
			minWidth: 24,
			margin: 1,
		});
	}

	private closeSearch(): void {
		const search = this.activeSearch;
		if (!search) return;
		this.activeSearch = undefined;
		search.overlay?.hide();
		this.requestRender();
	}

	private updateSearchQuery(query: string): void {
		const search = this.activeSearch;
		if (!search || query === search.query) return;
		const selection = search.selection;
		search.anchor = selection === undefined ? this.getViewAnchor() : { key: selection.rowKey, line: selection.line };
		search.query = query;
		search.selectionMode = "query";
		search.component.setResult(-1, 0);
		this.requestRender();
	}

	private navigateSearch(direction: -1 | 1): void {
		const search = this.activeSearch;
		if (!search?.query) return;
		search.selectionMode = direction < 0 ? "previous" : "next";
		this.requestRender();
	}

	private clearSearchResults(search: ActiveSearch): void {
		search.matches = [];
		search.selectedIndex = -1;
		search.selection = undefined;
		search.selectionMode = "retain";
		search.index.reset(search.query);
		search.scanScroller = undefined;
		search.pending = false;
		search.component.setResult(-1, 0);
	}

	/** Where the query started: the anchor row and line, or the line at the top of the view once that row is gone. */
	private getSearchStart(search: ActiveSearch, content: ScrollContent, scroller: Scrollable): AltScreenSearchPoint {
		const anchor = search.anchor;
		const position = anchor === undefined ? undefined : content.rowPosition(anchor.key);
		if (anchor !== undefined && position !== undefined) return { position, line: anchor.line, col: 0 };
		const located = content.locate(scroller.scrollTop);
		return { position: located?.position ?? 0, line: located?.offset ?? 0, col: 0 };
	}

	/** Where the current match is, while its row is still in the content. */
	private getSearchSelectionPoint(search: ActiveSearch, content: ScrollContent): AltScreenSearchPoint | undefined {
		const selection = search.selection;
		const position = selection === undefined ? undefined : content.rowPosition(selection.rowKey);
		return selection !== undefined && position !== undefined
			? { position, line: selection.line, col: selection.col }
			: undefined;
	}

	private refreshSearch(layout: LayoutFrame): boolean {
		const search = this.activeSearch;
		if (!search) return false;
		const scroller = this.getPrimaryScroller(layout);
		const found = this.getContent(scroller, layout);
		if (!found || !search.query.trim()) {
			this.clearSearchResults(search);
			return false;
		}
		const { box, content } = found;
		if (
			search.scanScroller !== scroller ||
			search.scanWidth !== box.rect.width ||
			search.scanQuery !== search.query
		) {
			search.index.reset(search.query);
			search.scanScroller = scroller;
			search.scanWidth = box.rect.width;
			search.scanQuery = search.query;
		}

		// A pending query or navigation is a walk to the nearest match: the query from where it started, a step from
		// the current match, or from where the query started when there is none.
		const index = search.index;
		const mode = search.selectionMode;
		const start = this.getSearchStart(search, content, scroller);
		let request: { origin: AltScreenSearchPoint; direction: -1 | 1; inclusive: boolean } | undefined;
		if (mode === "query") {
			request = { origin: start, direction: 1, inclusive: true };
		} else if (mode === "next" || mode === "previous") {
			const selected = this.getSearchSelectionPoint(search, content);
			request = {
				origin: selected ?? start,
				direction: mode === "next" ? 1 : -1,
				inclusive: mode === "next" && selected === undefined,
			};
		}

		// Scan first the rows the walk waits on; otherwise keep scanning on from where the query started.
		const blocked = request && index.resolve(content, request.origin, request.direction, request.inclusive);
		search.pending =
			request && blocked?.kind === "wait"
				? index.scan(content, blocked.position, request.direction, SEARCH_BATCH_MS)
				: index.scan(content, start.position, 1, SEARCH_BATCH_MS);
		if (search.pending) this.requestRender();

		const matches = index.collect(content);
		const indexOf = (key: string | undefined): number =>
			key === undefined ? -1 : matches.findIndex(({ ref }) => ref.key === key);
		const resolution = request && index.resolve(content, request.origin, request.direction, request.inclusive);
		let selectedIndex = -1;
		if (resolution?.kind === "match") {
			selectedIndex = indexOf(resolution.ref.key);
		} else if (resolution?.kind === "wait") {
			// A waiting step keeps showing the match it steps from; a waiting query has no match yet.
			if (mode !== "query") selectedIndex = indexOf(search.selection?.key);
		} else if (resolution === undefined && matches.length > 0) {
			// Retain the current match, or take the nearest one after it once it is gone.
			selectedIndex = indexOf(search.selection?.key);
			const point = selectedIndex < 0 ? this.getSearchSelectionPoint(search, content) : undefined;
			const nearest = point && index.resolve(content, point, 1, true);
			if (nearest?.kind === "match") selectedIndex = indexOf(nearest.ref.key);
			else if (selectedIndex < 0) selectedIndex = Math.min(Math.max(0, search.selectedIndex), matches.length - 1);
		}
		const resolved = resolution?.kind !== "wait";

		search.matches = matches;
		search.selectedIndex = selectedIndex;
		if (resolved) {
			search.selection = matches[selectedIndex]?.ref;
			search.selectionMode = "retain";
		}
		search.component.setResult(selectedIndex, matches.length, search.pending);
		if (mode === "retain" || !resolved) return false;

		const selected = matches[selectedIndex];
		const firstSegment = selected?.segments[0];
		const lastSegment = selected?.segments[selected.segments.length - 1];
		if (!firstSegment || !lastSegment || scroller.viewportHeight <= 0) return false;
		// Navigation targets the live list. Painting instead projects through the frozen row origins.
		const position = content.rowPosition(selected.ref.rowKey);
		if (position === undefined) return false;
		const startRow = content.rowStart(position);
		const before = scroller.scrollTop;
		const visibleBottom = before + scroller.viewportHeight - 1;
		let target = before;
		if (startRow + firstSegment.row < before || startRow + lastSegment.row > visibleBottom) {
			target = startRow + firstSegment.row - Math.floor(scroller.viewportHeight / 3);
		}
		scroller.scrollTo(target, { disableFollow: true });
		return scroller.scrollTop !== before;
	}

	/** Show a transient message in the alternate-screen flash stack. */
	flash(message: string, durationMs?: number): void {
		this.flashes.flash(message, durationMs);
	}

	private shouldDeferViewportInputToOverlay(): boolean {
		return this.isOverlayFocused() && this.activeSearch?.overlay?.isFocused() !== true;
	}

	private cancelPointerInteraction(reason: "layout" | "gesture"): void {
		this.pointerGeneration++;
		this.wheelPointer = undefined;
		// Popup suppression belongs to the press, not to the geometry it dismissed.
		if (reason === "gesture") this.popupPress = undefined;
		this.dragRows.clear();
		const hadActiveSelection = this.selectionPressActive;
		const hadNonEmptyActiveSelection = hadActiveSelection && this.getSelectionBounds() !== undefined;
		this.selectionPressActive = false;
		this.stopSelectionAutoScroll();
		this.stopScrollbarHover();
		this.stopScrollbarDrag();
		this.pressedUrl = undefined;
		this.selectionDragged = false;
		if (hadActiveSelection) {
			this.selectionAnchor = undefined;
			this.selectionFocus = undefined;
			this.selectionGranularity = "character";
			this.selectionInitialRange = undefined;
			if (hadNonEmptyActiveSelection) this.requestRender();
		}
		this.lastClick = undefined;
	}

	private handleViewportInput(data: string): { consume?: boolean } | undefined {
		const event = this.parseWheelEvent(data) ?? this.parseSgrMouseEvent(data);
		if (event) {
			const popup = this.focusedPopup(this.currentLayout?.root.popupBounds);
			const route = this.resolvePointer(event, popup, this.hasOverlay());
			if ("button" in event) {
				this.wheelPointer = undefined;
				if (event.release || !(event.button & 32)) this.popupPress = undefined;
			}
			if (route.kind === "popup") {
				this.dispatchPopupMouse(event, route.target, route.x, route.y, route.inside);
			} else if (route.kind === "wheel") {
				if (this.shouldDeferViewportInputToOverlay()) return undefined;
				this.routeWheel(route.event, route.scrollers);
			} else if (route.kind === "paste") {
				try {
					this.onRightClickPaste?.();
				} catch {
					// Clipboard paste is best-effort.
				}
			} else if (route.kind === "mouse") {
				const handled = this.handleScrollbarMouseEvent(route.event, route.thumbPress, route.dragGeometry);
				if (!this.scrollbarDrag) this.setScrollbarHover(route.thumb?.scroller);
				if (!handled && !this.dispatchMouseEvent(route.event, route.recipients) && route.point) {
					this.handleSelectionMouseEvent(route.event, route.point, route.link?.url);
				}
			}
			return { consume: true };
		}
		if (this.isMouseSequence(data)) return { consume: true };

		const keybindings = getKeybindings();
		const isRelease = isKeyRelease(data);
		if (keybindings.matches(data, "tui.altScreen.search")) {
			if (!isRelease) this.openSearch();
			return { consume: true };
		}
		if (this.activeSearch?.overlay?.isFocused()) {
			if (keybindings.matches(data, "tui.altScreen.searchNext")) {
				if (!isRelease) this.navigateSearch(1);
				return { consume: true };
			}
			if (keybindings.matches(data, "tui.altScreen.searchPrevious")) {
				if (!isRelease) this.navigateSearch(-1);
				return { consume: true };
			}
			if (keybindings.matches(data, "tui.altScreen.searchClose")) {
				if (!isRelease) this.closeSearch();
				return { consume: true };
			}
		}
		if (this.shouldDeferViewportInputToOverlay()) return undefined;
		// An explicit layout without a primary scroll view owns its paging and navigation keys.
		if (this.layoutRoot !== undefined && this.currentLayout?.primaryScroller === undefined) return undefined;
		if (keybindings.matches(data, "tui.altScreen.pageUp")) {
			if (!isRelease) {
				this.scrollBy(-Math.max(1, this.getPrimaryScroller().viewportHeight - PAGE_SCROLL_OVERLAP));
			}
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.pageDown")) {
			if (!isRelease) {
				this.scrollBy(Math.max(1, this.getPrimaryScroller().viewportHeight - PAGE_SCROLL_OVERLAP));
			}
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.halfPageUp")) {
			if (!isRelease) this.scrollBy(-Math.max(1, Math.floor(this.getPrimaryScroller().viewportHeight / 2)));
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.halfPageDown")) {
			if (!isRelease) this.scrollBy(Math.max(1, Math.floor(this.getPrimaryScroller().viewportHeight / 2)));
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.lineUp")) {
			if (!isRelease) this.scrollBy(-1);
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.lineDown")) {
			if (!isRelease) this.scrollBy(1);
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.previousPrompt")) {
			if (!isRelease) this.scrollToPrompt(-1);
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.nextPrompt")) {
			if (!isRelease) this.scrollToPrompt(1);
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.top")) {
			if (!isRelease) this.scrollToTop();
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.bottom")) {
			if (!isRelease) this.scrollToBottom();
			return { consume: true };
		}
		return undefined;
	}

	private parseWheelEvent(data: string): WheelEvent | undefined {
		const sgr = /^\x1b\[<(\d+);(\d+);(\d+)[Mm]$/.exec(data);
		if (sgr) {
			const buttonValue = sgr[1];
			const xValue = sgr[2];
			const yValue = sgr[3];
			if (buttonValue === undefined || xValue === undefined || yValue === undefined) return undefined;
			const button = Number.parseInt(buttonValue, 10);
			if ((button & 64) === 0) return undefined;
			const direction = button & 3;
			if (direction !== 0 && direction !== 1) return undefined;
			return {
				direction: direction === 0 ? -1 : 1,
				x: Number.parseInt(xValue, 10) - 1,
				y: Number.parseInt(yValue, 10) - 1,
			};
		}
		if (data.length === 6 && data.startsWith("\x1b[M")) {
			const button = data.charCodeAt(3) - 32;
			if ((button & 64) === 0) return undefined;
			const direction = button & 3;
			if (direction !== 0 && direction !== 1) return undefined;
			return {
				direction: direction === 0 ? -1 : 1,
				x: data.charCodeAt(4) - 33,
				y: data.charCodeAt(5) - 33,
			};
		}
		return undefined;
	}

	private routeWheel(event: WheelEvent, scrollers: readonly Scrollable[]): void {
		tuiProfiles.get(this.terminal)?.scroll();
		let remaining = event.direction * this.wheelScrollLines;
		const seen = new Set<Scrollable>();
		for (const scroller of scrollers) {
			seen.add(scroller);
			remaining = scroller.scrollBy(remaining);
			if (remaining === 0) break;
			if (scroller.overscroll === "contain") {
				remaining = 0;
				break;
			}
		}
		const primary = this.getPrimaryScroller();
		if (remaining !== 0 && !seen.has(primary)) primary.scrollBy(remaining);
		// Scrolling can reveal an auto thumb. Keep it active only if painted under the wheel.
		this.wheelPointer = event;
		this.requestRender();
	}

	private parseSgrMouseEvent(data: string): SgrMouseEvent | undefined {
		const match = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(data);
		if (!match) return undefined;
		const button = match[1];
		const x = match[2];
		const y = match[3];
		const terminator = match[4];
		if (button === undefined || x === undefined || y === undefined || terminator === undefined) return undefined;
		return {
			button: Number.parseInt(button, 10),
			x: Number.parseInt(x, 10) - 1,
			y: Number.parseInt(y, 10) - 1,
			release: terminator === "m",
		};
	}

	/** Resolve candidates from one committed layout. Only dispatch can decide whether a handler consumes the event. */
	private resolvePointer(event: SgrMouseEvent | WheelEvent, popup: PopupTarget | undefined, overlay: boolean) {
		const layout = this.previousScreenWidth ? this.currentLayout : undefined;
		const { x, y } = event;
		if (!this.selectionPressActive && !this.scrollbarDrag) {
			if (
				"button" in event &&
				this.popupPress &&
				this.popupPress !== popup?.component &&
				(event.release || event.button & 32)
			) {
				return { kind: "consume" } as const;
			}
			if (popup) {
				const bounds = popup.bounds;
				if (!layout || !bounds) return { kind: "consume" } as const;
				const localX = x - bounds.x;
				const localY = y - bounds.y;
				const inside = localX >= 0 && localX < bounds.width && localY >= 0 && localY < bounds.height;
				return { kind: "popup", target: popup, x: localX, y: localY, inside } as const;
			}
		}
		if (
			"button" in event &&
			this.onRightClickPaste &&
			process.platform === "win32" &&
			!event.release &&
			event.button === 2
		) {
			return { kind: "paste" } as const;
		}
		if (!layout) return { kind: "consume" } as const;
		const hits = hitTestBox(layout.root, x, y);
		if ("direction" in event) {
			const scrollers = hits.map((box) => box.scrollView ?? box.list).filter((s) => s !== undefined);
			return { kind: "wheel", event, scrollers } as const;
		}
		const thumb = overlay ? undefined : this.thumbAt(hits, x, y);
		const down = !event.release && !(event.button & 32);
		const left = (event.button & 3) === 0;
		const captured = this.scrollbarDrag || this.selectionPressActive;
		const dragGeometry = this.scrollbarDrag && getScrollerBox(layout, this.scrollbarDrag.scroller)?.scrollbar;
		const recipients: MouseRecipient[] = [];
		const thumbPress = down && left && !captured ? thumb : undefined;
		if (!overlay && !captured && !thumbPress && event.button < 64) {
			// Other hits can belong to covered siblings. Only bubble along the deepest hit's parent chain.
			for (let box: LayoutBox | undefined = hits[0]; box; box = box.parent) {
				const offset = box.list ? 0 : (box.lineOffset ?? 0);
				recipients.push({ component: box.component, x: x - box.rect.x, y: y - box.rect.y + offset });
			}
		}
		let point: SelectionPoint | undefined;
		if (!this.scrollbarDrag && !thumbPress && (left || (event.release && (event.button & 3) === 3))) {
			if (down) {
				const box = overlay ? undefined : hits.find((hit) => hit.scrollView || hit.list);
				point = this.getSelectionPoint(event, box?.scrollView ?? box?.list);
			} else if (this.selectionPressActive) {
				point = this.getSelectionPoint(event, this.selectionAnchor?.scroller);
			}
		}
		const link = down && point ? layout.root.links.at(y, x) : undefined;
		return { kind: "mouse", event, thumb, thumbPress, dragGeometry, recipients, point, link } as const;
	}

	private thumbAt(hits: readonly LayoutBox[], x: number, y: number): ScrollbarTarget | undefined {
		for (const box of hits) {
			const geometry = box.scrollbar;
			const scroller = box.scrollView ?? box.list;
			if (
				scroller &&
				geometry &&
				x === geometry.column &&
				y >= geometry.thumbTop &&
				y < geometry.thumbTop + geometry.thumbHeight
			) {
				return { scroller, geometry };
			}
		}
		return undefined;
	}

	private setScrollbarHover(scroller: Scrollable | undefined): void {
		if (scroller === this.scrollbarHover) return;
		this.scrollbarHover?.setScrollbarActive(false);
		this.scrollbarHover = scroller;
		this.scrollbarHover?.setScrollbarActive(true);
	}

	private stopScrollbarHover(): void {
		this.setScrollbarHover(undefined);
	}

	private handleScrollbarMouseEvent(
		event: SgrMouseEvent,
		target: ScrollbarTarget | undefined,
		geometry: ScrollbarGeometry | undefined,
	): boolean {
		if (this.scrollbarDrag) {
			if (event.release) {
				this.stopScrollbarDrag();
				return true;
			}
			const profile = tuiProfiles.get(this.terminal);
			const start = profile ? performance.now() : 0;
			if (geometry) {
				const maxThumbOffset = geometry.trackHeight - geometry.thumbHeight;
				const thumbOffset = Math.max(
					0,
					Math.min(maxThumbOffset, event.y - geometry.trackTop - this.scrollbarDrag.grabOffset),
				);
				const scrollTop =
					maxThumbOffset === 0 ? 0 : Math.round((thumbOffset / maxThumbOffset) * geometry.maxScrollTop);
				if (profile && scrollTop !== this.scrollbarDrag.scroller.scrollTop) profile.scroll(start);
				this.scrollbarDrag.scroller.scrollTo(scrollTop);
			}
			return true;
		}

		if (!target) return false;
		this.clearSelection();
		this.setScrollbarHover(target.scroller);
		this.scrollbarDrag = {
			scroller: target.scroller,
			grabOffset: event.y - target.geometry.thumbTop,
		};
		return true;
	}

	private stopScrollbarDrag(): void {
		this.scrollbarDrag = undefined;
	}

	/** A focused popup owns even the outside press that closes it, including the subsequent release. */
	private dispatchPopupMouse(
		event: SgrMouseEvent | WheelEvent,
		target: PopupTarget,
		x: number,
		y: number,
		inside: boolean,
	): void {
		const { popup, component } = target;
		if ("direction" in event) {
			if (inside) {
				popup.onWheel?.(event.direction);
				this.requestRender();
			}
		} else if (event.button < 64) {
			const mouse = this.mouseFields(event);
			if (mouse.kind === "down") {
				this.clearSelection();
				this.popupPress = component;
				if (!inside) popup.onDismiss();
			}
			if (inside) component.handleMouse?.({ ...mouse, x, y });
			if (mouse.kind !== "move") this.requestRender();
		}
	}

	private mouseFields(event: SgrMouseEvent): Omit<MouseEvent, "x" | "y"> {
		return {
			kind: event.release ? "up" : (event.button & 32) !== 0 ? "move" : "down",
			button: (["left", "middle", "right", "none"] as const)[event.button & 3]!,
			screenX: event.x,
			screenY: event.y,
			shift: (event.button & 4) !== 0,
			alt: (event.button & 8) !== 0,
			ctrl: (event.button & 16) !== 0,
		};
	}

	/** Offer a mouse event to the component under the pointer, then to its parents, until one handles it. */
	private dispatchMouseEvent(event: SgrMouseEvent, recipients: readonly MouseRecipient[]): boolean {
		const shared = this.mouseFields(event);
		const layout = this.currentLayout;
		const generation = this.pointerGeneration;
		const previousAnchor = this.selectionAnchor;
		for (const { component, x, y } of recipients) {
			if (!component.handleMouse) continue;
			if (component.handleMouse({ ...shared, x, y }) === true) {
				// Opening a popup still clears the old selection, but a reentrant press owns its own drag.
				if (shared.kind === "down" && this.selectionAnchor === previousAnchor) this.clearSelection();
				if (shared.kind !== "move") this.requestRender();
				return true;
			}
			// Only a declined event needs a current route to bubble or start a selection.
			if (
				generation !== this.pointerGeneration ||
				layout !== this.currentLayout ||
				!this.previousScreenWidth ||
				this.selectionPressActive ||
				this.scrollbarDrag ||
				this.popupPress ||
				this.hasOverlay()
			) {
				return true;
			}
		}
		return false;
	}

	private clearSelection(): void {
		this.dragRows.clear();
		this.stopSelectionAutoScroll();
		this.selectionPressActive = false;
		this.selectionAnchor = undefined;
		this.selectionFocus = undefined;
		this.selectionGranularity = "character";
		this.selectionInitialRange = undefined;
		this.lastClick = undefined;
		this.pressedUrl = undefined;
		this.selectionDragged = false;
	}

	private getScrollSelectionPoint(
		scroller: Scrollable,
		x: number,
		y: number,
		layout = this.currentLayout,
	): SelectionPoint | undefined {
		const box = layout && getScrollerBox(layout, scroller);
		if (!box || !box.clip.height || !box.clip.width) return undefined;
		const row = Math.max(box.clip.y, Math.min(box.clip.y + box.clip.height - 1, y));
		const local = row - box.rect.y;
		const lastRow = box.rect.y + (box.lines?.length ?? 0) - (box.lineOffset ?? 0) - 1;
		const visible = box.visibleLines?.get(Math.min(row, lastRow));
		if (box.list && !visible) return undefined;
		const lines = box.scrollContentLines ?? [];
		const line = visible?.offset ?? Math.max(0, Math.min(lines.length - 1, (box.scrollTop ?? 0) + local));
		return {
			scroller,
			key: visible?.key ?? SCROLL_VIEW_ROW_KEY,
			line,
			source: visible?.source ?? lines[line] ?? "",
			col: Math.max(0, Math.min(box.rect.width - 1, x - box.rect.x)),
		};
	}

	private getSelectionPoint(event: SgrMouseEvent, scroller?: Scrollable): SelectionPoint {
		if (scroller) {
			const point = this.getScrollSelectionPoint(scroller, event.x, event.y);
			if (point) return point;
		}
		return {
			key: "",
			line: Math.max(0, Math.min(this.terminal.rows - 1, event.y)),
			col: Math.max(0, Math.min(this.terminal.columns - 1, event.x)),
		};
	}

	/** Resolve both highlight and copy against the same layout. A missing list key cannot be replaced. */
	private resolvePoint(point: SelectionPoint, layout = this.currentLayout): ResolvedPoint | undefined {
		if (!point.scroller) return { ...point, row: point.line };
		const box = layout && getScrollerBox(layout, point.scroller);
		if (!box) return undefined;
		if (!box.list) {
			const lines = box.scrollContentLines;
			if (!lines?.length) return undefined;
			if (point.line < lines.length) return { ...point, row: point.line };
			// A ScrollView has a single, unkeyed document. Clip a removed suffix at its new end.
			const line = lines.length - 1;
			const source = lines[line]!;
			return { ...point, line, row: line, source, col: visibleWidth(source), boundary: true };
		}
		const painted = box.visibleRowStarts?.get(point.key);
		if (painted !== undefined) return { ...point, row: painted + point.line };

		// Project from the nearest surviving edge of the painted window. A pending fold can
		// remove its first row without removing either endpoint of the selection.
		const position = box.list.rowPosition(point.key);
		if (position === undefined || !box.visibleRowStarts) return undefined;
		let origin: number | undefined;
		let paintedStart = 0;
		for (const [key, row] of box.visibleRowStarts) {
			const candidate = box.list.rowPosition(key);
			if (candidate === undefined) continue;
			origin = candidate;
			paintedStart = row;
			if (candidate > position) break;
		}
		if (origin === undefined) return undefined;
		const start = box.list.rowAt(position)!.start - box.list.rowAt(origin)!.start + paintedStart;
		return { ...point, row: start + point.line };
	}

	private isSamePoint(a: SelectionPoint, b: SelectionPoint): boolean {
		return a.scroller === b.scroller && a.key === b.key && a.line === b.line && a.col === b.col;
	}

	private getSelectionSourceLine(point: SelectionPoint): string {
		return point.source ?? this.previousScreen[point.line] ?? "";
	}

	private getWordSelection(point: SelectionPoint): SelectionRange | undefined {
		const line = stripTerminalSequences(this.getSelectionSourceLine(point));
		let start = 0;
		for (const segment of wordSegmenter.segment(line)) {
			const end = start + visibleWidth(segment.segment);
			if (point.col >= start && point.col < end) {
				return {
					start: { ...point, col: start },
					end: { ...point, col: end, boundary: true },
				};
			}
			start = end;
		}
		return undefined;
	}

	private getLineSelection(point: SelectionPoint): SelectionRange {
		return {
			start: { ...point, col: 0 },
			end: { ...point, col: visibleWidth(this.getSelectionSourceLine(point)), boundary: true },
		};
	}

	private extendedSelection(point: SelectionPoint, layout = this.currentLayout): SelectionRange | undefined {
		if (!this.selectionAnchor) return undefined;
		if (this.selectionGranularity === "character" || !this.selectionInitialRange) {
			return { start: this.selectionAnchor, end: point };
		}
		const range = this.selectionGranularity === "word" ? this.getWordSelection(point) : this.getLineSelection(point);
		if (!range) return;
		const initial = this.selectionInitialRange;
		const target = this.resolvePoint(range.start, layout);
		const initialStart = this.resolvePoint(initial.start, layout);
		const targetBeforeInitial =
			target !== undefined &&
			initialStart !== undefined &&
			(target.row < initialStart.row || (target.row === initialStart.row && target.col < initialStart.col));
		return targetBeforeInitial ? { start: initial.end, end: range.start } : { start: initial.start, end: range.end };
	}

	private setSelectionRange(range: SelectionRange | undefined): void {
		if (!range) return;
		this.selectionAnchor = range.start;
		this.selectionFocus = range.end;
	}

	private getClickCount(point: SelectionPoint, word: SelectionRange | undefined): number {
		const now = Date.now();
		const previous = this.lastClick;
		const count =
			word &&
			previous &&
			now - previous.timestamp <= DOUBLE_CLICK_INTERVAL_MS &&
			previous.key === point.key &&
			previous.line === point.line &&
			previous.scroller === point.scroller &&
			previous.wordStart === word.start.col &&
			previous.wordEnd === word.end.col
				? (previous.count % 3) + 1
				: 1;
		this.lastClick = word
			? {
					timestamp: now,
					count,
					key: point.key,
					line: point.line,
					scroller: point.scroller,
					wordStart: word.start.col,
					wordEnd: word.end.col,
				}
			: undefined;
		return count;
	}

	private updateSelectionAutoScroll(event: SgrMouseEvent): void {
		const scroller = this.selectionAnchor?.scroller;
		if (!scroller || !this.currentLayout) {
			this.stopSelectionAutoScroll();
			return;
		}
		const box = getScrollerBox(this.currentLayout, scroller);
		if (!box || box.rect.height <= 0 || box.clip.height <= 0) {
			this.stopSelectionAutoScroll();
			return;
		}
		const visibleTop = Math.max(0, box.rect.y, box.clip.y);
		const visibleBottom = Math.min(
			this.terminal.rows - 1,
			box.rect.y + box.rect.height - 1,
			box.clip.y + box.clip.height - 1,
		);
		this.selectionDragPointer = { x: event.x, y: event.y };
		this.selectionAutoScrollDirection = event.y <= visibleTop ? -1 : event.y >= visibleBottom ? 1 : 0;
		if (this.selectionAutoScrollDirection === 0) {
			this.stopSelectionAutoScroll();
			return;
		}
		if (this.selectionAutoScrollTimer) return;
		this.selectionAutoScrollTimer = setInterval(() => this.autoScrollSelection(), 50);
		this.selectionAutoScrollTimer.unref();
	}

	private autoScrollSelection(): void {
		const scroller = this.selectionAnchor?.scroller;
		const pointer = this.selectionDragPointer;
		const direction = this.selectionAutoScrollDirection;
		if (!scroller || !pointer || direction === 0) {
			this.stopSelectionAutoScroll();
			return;
		}
		const profile = tuiProfiles.get(this.terminal);
		const start = profile ? performance.now() : 0;
		const remaining = scroller.scrollBy(direction);
		if (remaining === direction) {
			// The previous successful step may still be waiting for its viewport to paint.
			this.stopSelectionTimer();
			return;
		}
		profile?.scroll(start);
		// Extend to the newly visible edge when the next viewport is laid out.
		this.requestRender();
	}

	private stopSelectionTimer(): void {
		if (this.selectionAutoScrollTimer) {
			clearInterval(this.selectionAutoScrollTimer);
			this.selectionAutoScrollTimer = undefined;
		}
		this.selectionAutoScrollDirection = 0;
	}

	private stopSelectionAutoScroll(): void {
		this.stopSelectionTimer();
		this.selectionDragPointer = undefined;
	}

	private handleSelectionMouseEvent(event: SgrMouseEvent, point: SelectionPoint, url: string | undefined): void {
		if (event.release) {
			if (!this.selectionPressActive) return;
			this.selectionPressActive = false;
			this.stopSelectionAutoScroll();
			if (!this.selectionAnchor) return;
			this.setSelectionRange(this.extendedSelection(point));
			const clickedUrl =
				!this.selectionDragged && this.isSamePoint(this.selectionAnchor, point) ? this.pressedUrl : undefined;
			this.pressedUrl = undefined;
			if (clickedUrl && this.openUrl) {
				this.dragRows.clear();
				this.selectionAnchor = undefined;
				this.selectionFocus = undefined;
				try {
					this.openUrl(clickedUrl);
				} catch {
					// URL activation is best-effort.
				}
				this.requestRender();
				return;
			}
			const text = this.selectedText();
			this.dragRows.clear();
			if (text) void this.copySelectionToClipboard(text);
			this.requestRender();
			return;
		}
		if ((event.button & 32) !== 0) {
			if (!this.selectionPressActive || !this.selectionAnchor) return;
			this.selectionDragged = true;
			this.lastClick = undefined;
			this.pressedUrl = undefined;
			this.setSelectionRange(this.extendedSelection(point));
			this.updateSelectionAutoScroll(event);
			this.requestRender();
			return;
		}
		this.stopSelectionAutoScroll();
		this.dragRows.clear();
		this.selectionPressActive = true;
		const anchor = point;
		const word = this.getWordSelection(anchor);
		const clickCount = this.getClickCount(anchor, word);
		const range = clickCount === 2 ? word : clickCount === 3 ? this.getLineSelection(anchor) : undefined;
		this.selectionGranularity = range ? (clickCount === 2 ? "word" : "line") : "character";
		this.selectionInitialRange = range;
		this.selectionAnchor = range?.start ?? anchor;
		this.selectionFocus = range?.end ?? anchor;
		this.selectionDragged = false;
		this.pressedUrl = range ? undefined : url;
		this.requestRender();
	}

	private getSelectionBounds(layout = this.currentLayout, candidate?: SelectionRange): SelectionBounds | undefined {
		const start = candidate?.start ?? this.selectionAnchor;
		const end = candidate?.end ?? this.selectionFocus;
		if (!start || !end || start.scroller !== end.scroller) return undefined;
		const anchor = this.resolvePoint(start, layout);
		const focus = this.resolvePoint(end, layout);
		if (!anchor || !focus) return undefined;
		if (anchor.row === focus.row && anchor.col === focus.col) return undefined;
		const anchorBeforeFocus = anchor.row < focus.row || (anchor.row === focus.row && anchor.col < focus.col);
		return anchorBeforeFocus ? { start: anchor, end: focus } : { start: focus, end: anchor };
	}

	/** Columns of `line` the selection covers; `first` and `last` say whether it is the selection's first or last line. */
	private getSelectionColumns(
		line: string,
		selection: { start: SelectionPoint; end: SelectionPoint },
		first: boolean,
		last: boolean,
		minColumn = 0,
		maxColumn = visibleWidth(line),
	): { start: number; end: number } {
		const lineWidth = visibleWidth(line);
		let start = Math.max(0, minColumn);
		let end = Math.min(lineWidth, maxColumn);
		if (first) {
			start = getGraphemeCellRange(line, selection.start.col)?.start ?? Math.min(selection.start.col, lineWidth);
		}
		if (last) {
			end = selection.end.boundary
				? Math.min(selection.end.col, lineWidth)
				: (getGraphemeCellRange(line, selection.end.col)?.end ?? Math.min(selection.end.col + 1, lineWidth));
		}
		return { start: Math.max(minColumn, start), end: Math.min(maxColumn, end) };
	}

	/** Keep only string references, never row components or whole viewport frames. */
	private captureDragLines(box: LayoutBox): void {
		if (!box.visibleLines || !box.lines) return;
		for (const [row, { key, offset, source }] of box.visibleLines) {
			let retained = this.dragRows.get(key);
			if (!retained) {
				retained = { height: 0, lines: new Map() };
				this.dragRows.set(key, retained);
			}
			retained.lines.set(offset, source);
			// A viewport frame includes the full last row, including its clipped tail.
			const index = row - box.rect.y + (box.lineOffset ?? 0);
			retained.height = offset + (box.visibleLines.has(row + 1) ? 1 : box.lines.length - index);
		}
	}

	/** At commit only, retain selected fragments that just left the view. */
	private retainDragLines(next: LayoutFrame): void {
		const anchor = this.selectionAnchor;
		const focus = this.selectionFocus;
		if (!this.selectionPressActive || !anchor?.scroller || !focus || !this.currentLayout) return;
		const previous = getScrollerBox(this.currentLayout, anchor.scroller);
		if (!previous?.visibleLines) return;
		const box = getScrollerBox(next, anchor.scroller);
		const list = box?.list;
		const anchorPosition = list?.rowPosition(anchor.key);
		const focusPosition = list?.rowPosition(focus.key);
		if (!box || !list || anchorPosition === undefined || focusPosition === undefined) {
			this.clearSelection();
			return;
		}
		const selection = this.getSelectionBounds(next);
		if (!selection) {
			this.dragRows.clear();
			return;
		}
		const start = Math.min(anchorPosition, focusPosition);
		const end = Math.max(anchorPosition, focusPosition);
		// The endpoints define the range. A fold can remove interior rows without ending the drag.
		this.captureDragLines(previous);
		for (const [key, retained] of this.dragRows) {
			const position = list.rowPosition(key);
			if (position === undefined || position < start || position > end) {
				this.dragRows.delete(key);
				continue;
			}
			const origin = box.visibleRowStarts?.get(key);
			for (const offset of retained.lines.keys()) {
				const row = origin === undefined ? undefined : box.rect.y + origin + offset - (box.scrollTop ?? 0);
				if (
					(position === start && offset < selection.start.line) ||
					(position === end && offset > selection.end.line) ||
					(row !== undefined && box.visibleLines?.get(row)?.key === key)
				) {
					retained.lines.delete(offset);
				}
			}
			if (!retained.lines.size) this.dragRows.delete(key);
		}
	}

	private selectedText(): string | undefined {
		const selection = this.getSelectionBounds();
		if (!selection) return;
		const lines: string[] = [];
		const copyLine = (line: string, first: boolean, last: boolean): void => {
			const columns = this.getSelectionColumns(line, selection, first, last);
			lines.push(
				stripTerminalSequences(
					sliceByColumn(line, columns.start, Math.max(0, columns.end - columns.start), true),
				).trimEnd(),
			);
		};
		if (selection.start.scroller) {
			const found = this.getContent(selection.start.scroller);
			if (!found) return;
			const { box, content } = found;
			const top = box.rect.y - (box.scrollTop ?? 0);
			// A wholly painted selection needs neither the live key index nor a row render.
			if (
				box.visibleLines?.get(top + selection.start.row)?.key === selection.start.key &&
				box.visibleLines.get(top + selection.end.row)?.key === selection.end.key
			) {
				for (let row = selection.start.row; row <= selection.end.row; row++) {
					const painted = box.visibleLines.get(top + row);
					if (!painted) return;
					copyLine(painted.source, row === selection.start.row, row === selection.end.row);
				}
				return lines.join("\n");
			}
			// At release the current window supersedes earlier paints of the same lines.
			this.captureDragLines(box);
			const startPosition = content.rowPosition(selection.start.key);
			const endPosition = content.rowPosition(selection.end.key);
			if (startPosition === undefined || endPosition === undefined || startPosition > endPosition) return;
			for (let position = startPosition; position <= endPosition; position++) {
				const key = content.rowKey(position);
				if (key === undefined) return;
				const retained = this.dragRows.get(key);
				let gap: readonly string[] | undefined;
				const from = position === startPosition ? selection.start.line : 0;
				let to = selection.end.line;
				if (position !== endPosition) {
					// Only the current window fixes row boundaries. Offscreen rows can grow or shrink.
					let height = box.visibleRowStarts?.has(key) ? retained?.height : box.cachedRowHeight?.(position);
					if (height === undefined) {
						gap = content.rowLines(position);
						height = gap.length;
					}
					to = height - 1;
					// A shorter row can still have a selected, previously painted suffix.
					if (retained) {
						for (const offset of retained.lines.keys()) to = Math.max(to, offset);
					}
				}
				for (let line = from; line <= to; line++) {
					const first = position === startPosition && line === from;
					const last = position === endPosition && line === to;
					let source = retained?.lines.get(line);
					if (source === undefined) {
						gap ??= content.rowLines(position);
						source = gap[line];
					}
					// An unseen line may have disappeared, even before retained lines in this row.
					if (source === undefined) {
						if (first || last) return;
						continue;
					}
					copyLine(source, first, last);
				}
			}
		} else {
			for (let row = selection.start.row; row <= selection.end.row; row++) {
				copyLine(this.previousScreen[row] ?? "", row === selection.start.row, row === selection.end.row);
			}
		}
		return lines.join("\n");
	}

	private async copySelectionToClipboard(text: string): Promise<void> {
		// Prefer an injected clipboard implementation (native clipboard + platform tools with a
		// verified success path) when the host app provides one. A bare OSC 52 write can show
		// "Copied!" while leaving the system clipboard untouched (e.g. macOS Terminal.app, tmux
		// without OSC 52 clipboard passthrough), so only report success when it actually copies.
		if (this.copySelection) {
			const ok = await this.copySelection(text);
			this.flash(ok ? "Copied!" : "Copy failed");
			return;
		}
		this.terminal.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`);
		this.flash("Copied!");
	}

	private applySearchHighlights(frame: RenderFrame, layout: LayoutFrame): RenderFrame {
		const search = this.activeSearch;
		if (!search || search.selectedIndex < 0 || search.matches.length === 0) return frame;
		const screen = frame.lines;
		const scroller = this.getPrimaryScroller(layout);
		const box = getScrollerBox(layout, scroller);
		if (!box) return frame;

		const rangesByRow = new Map<number, CellDecoration[]>();
		const scrollbarColumn = box.scrollbar?.column;
		const minRow = Math.max(0, box.rect.y, box.clip.y);
		const maxRow = Math.min(screen.length, box.rect.y + box.rect.height, box.clip.y + box.clip.height);
		const minColumn = Math.max(0, box.rect.x, box.clip.x);
		const maxColumn = Math.min(
			this.terminal.columns,
			box.rect.x + box.rect.width,
			box.clip.x + box.clip.width,
			scrollbarColumn ?? Number.POSITIVE_INFINITY,
		);
		for (let matchIndex = 0; matchIndex < search.matches.length; matchIndex++) {
			const match = search.matches[matchIndex]!;
			const origin = box.list ? box.visibleRowStarts?.get(match.ref.rowKey) : 0;
			if (origin === undefined) continue;
			for (const segment of match.segments) {
				const row = box.rect.y + origin + segment.row - (box.scrollTop ?? 0);
				if (row < minRow || row >= maxRow) continue;
				if (box.list && box.visibleLines?.get(row)?.key !== match.ref.rowKey) continue;
				const startCol = Math.max(minColumn, box.rect.x + segment.startCol);
				const endCol = Math.min(maxColumn, box.rect.x + segment.endCol);
				if (endCol <= startCol) continue;
				const ranges = rangesByRow.get(row) ?? [];
				ranges.push({
					start: startCol,
					end: endCol,
					style: matchIndex === search.selectedIndex ? this.searchCurrentMatchStyle : this.searchMatchStyle,
				});
				rangesByRow.set(row, ranges);
			}
		}

		const result = [...screen];
		for (const [row, ranges] of rangesByRow) {
			result[row] = decorateCells(result[row] ?? "", ranges);
		}
		return createRenderFrame(
			result,
			frame.images.map((image) => ({ ...image })),
		);
	}

	private applySelection(frame: RenderFrame, layout: LayoutFrame, candidate?: SelectionRange): RenderFrame {
		const selection = this.getSelectionBounds(layout, candidate);
		if (!selection) return frame;
		const screen = frame.lines;
		let screenSelection = selection;
		let minRow = 0;
		let maxRow = screen.length - 1;
		let minColumn = 0;
		let maxColumn = this.terminal.columns;
		const scroller = selection.start.scroller;
		if (scroller) {
			if (!layout) return frame;
			const box = getScrollerBox(layout, scroller);
			if (!box) return frame;
			minRow = Math.max(0, box.rect.y, box.clip.y);
			maxRow = Math.min(screen.length - 1, box.rect.y + box.rect.height - 1, box.clip.y + box.clip.height - 1);
			minColumn = Math.max(0, box.rect.x, box.clip.x);
			maxColumn = Math.min(this.terminal.columns, box.rect.x + box.rect.width, box.clip.x + box.clip.width);
			screenSelection = {
				start: {
					...selection.start,
					row: box.rect.y + selection.start.row - (box.scrollTop ?? 0),
					col: box.rect.x + selection.start.col,
				},
				end: {
					...selection.end,
					row: box.rect.y + selection.end.row - (box.scrollTop ?? 0),
					col: box.rect.x + selection.end.col,
				},
			};
		}
		const result = screen.map((line, row) => {
			if (row < minRow || row > maxRow || row < screenSelection.start.row || row > screenSelection.end.row) {
				return line;
			}
			const columns = this.getSelectionColumns(
				line,
				screenSelection,
				row === screenSelection.start.row,
				row === screenSelection.end.row,
				minColumn,
				maxColumn,
			);
			if (columns.end <= columns.start) return line;
			return decorateCells(line, [{ ...columns, style: "selection" }]);
		});
		return createRenderFrame(
			result,
			frame.images.map((image) => ({ ...image })),
		);
	}

	private isMouseSequence(data: string): boolean {
		return /^\x1b\[<\d+;\d+;\d+[Mm]$/.test(data) || (data.length === 6 && data.startsWith("\x1b[M"));
	}

	private compositeFlashes(frame: RenderFrame, width: number, height: number, links: FrameLinks): RenderFrame {
		const renderedFlashes = this.flashes.render(width);
		const flashFrame = sliceRenderFrame(renderedFlashes, Math.max(0, renderedFlashes.lines.length - height));
		if (flashFrame.lines.length === 0) return frame;
		const result = [...frame.lines];
		while (result.length < height) result.push("");
		for (let row = 0; row < flashFrame.lines.length; row++) {
			const line = flashFrame.lines[row]!;
			const flashWidth = visibleWidth(line);
			if (flashWidth === 0) continue;
			result[row] = compositeLayoutLine(result[row] ?? "", line, width - flashWidth, flashWidth, width, links, row);
		}
		return createRenderFrame(
			result,
			frame.images.map((image) => ({ ...image })),
		);
	}

	private analyzeImageRowChanges(
		screen: readonly string[],
		baseline: readonly string[],
		images: readonly ImagePlacement[],
		width: number,
		height: number,
	): { needsRedraw: boolean; partialRows: Map<number, { col: number; suffix: string }> } {
		const partialRows = new Map<number, { col: number; suffix: string }>();
		const rowMaxRight = new Map<number, number>();
		for (const image of images) {
			if (image.protocol !== "sixel" && image.protocol !== "kitty") continue;
			const startRow = Math.max(0, image.top);
			const endRow = Math.min(height, image.top + image.rows);
			const rightCol = Math.min(width, image.left + image.columns);
			for (let row = startRow; row < endRow; row++) {
				const existing = rowMaxRight.get(row) ?? 0;
				if (rightCol > existing) rowMaxRight.set(row, rightCol);
			}
		}
		if (rowMaxRight.size === 0) return { needsRedraw: false, partialRows };

		for (const [row, rightCol] of rowMaxRight) {
			const nextLine = screen[row] ?? "";
			const prevLine = baseline[row] ?? "";
			if (nextLine === prevLine) continue;
			if (rightCol >= width) return { needsRedraw: true, partialRows: new Map() };
			const remainingWidth = width - rightCol;
			const prevSeg = extractSegments(prevLine, rightCol, rightCol, remainingWidth, true);
			const nextSeg = extractSegments(nextLine, rightCol, rightCol, remainingWidth, true);
			if (
				prevSeg.beforeWidth + prevSeg.afterWidth !== visibleWidth(prevLine) ||
				nextSeg.beforeWidth + nextSeg.afterWidth !== visibleWidth(nextLine) ||
				normalizeImagePrefix(prevSeg.before) !== normalizeImagePrefix(nextSeg.before)
			) {
				return { needsRedraw: true, partialRows: new Map() };
			}
			partialRows.set(row, { col: rightCol, suffix: nextSeg.after });
		}
		return { needsRedraw: false, partialRows };
	}

	protected override doRender(): void {
		if (this.stopped || this.altScreen === "inactive") return;
		const width = Math.max(1, this.terminal.columns);
		const height = Math.max(1, this.terminal.rows);
		const session = this.terminalSession;
		const generation = this.layoutGeneration;
		const root = this.layoutRoot ?? this.implicitScrollView;
		let nextLayout = renderLayoutFrame(root, width, height, () => this.requestRender());
		if (this.refreshSearch(nextLayout)) {
			nextLayout = renderLayoutFrame(root, width, height, () => this.requestRender());
		}
		let screenFrame = mapRenderFrameLines(createRenderFrame(nextLayout.lines, nextLayout.images), (line) =>
			line.replace(OSC133_ZONE_PREFIX, ""),
		);
		screenFrame = this.applySearchHighlights(screenFrame, nextLayout);
		screenFrame = this.compositeOverlays(screenFrame, width, height, nextLayout.root);
		if (screenFrame.lines.length > height) {
			const start = screenFrame.lines.length - height;
			screenFrame = sliceRenderFrame(screenFrame, start);
			nextLayout.root.links.cropTop(start);
		}
		const drag = this.selectionDragPointer;
		let extension: SelectionRange | undefined;
		if (drag && this.selectionAnchor?.scroller) {
			const point = this.getScrollSelectionPoint(this.selectionAnchor.scroller, drag.x, drag.y, nextLayout);
			if (point) extension = this.extendedSelection(point, nextLayout);
		}
		screenFrame = this.applySelection(screenFrame, nextLayout, extension);
		screenFrame = this.compositeFlashes(screenFrame, width, height, nextLayout.root.links);
		this.recordGeneratedLines(screenFrame.lines.length);

		const cursorLines = [...screenFrame.lines];
		const cursorPos = this.extractCursorPosition(cursorLines, height);
		screenFrame = this.applyLineResets(createRenderFrame(cursorLines, screenFrame.images), width);
		const screen = [...screenFrame.lines];

		const fullRedraw =
			this.previousScreen.length === 0 || this.previousScreenWidth !== width || this.previousScreenHeight !== height;
		const region = this.canShiftRows
			? scrollRegion(nextLayout, fullRedraw ? undefined : this.previousRegion)
			: undefined;
		const previousFrame = createRenderFrame(this.previousScreen, this.previousImages);
		const imagesChanged = !imagePlacementListsEqual(this.previousImages, screenFrame.images);
		const imageRowAnalysis =
			!fullRedraw && !imagesChanged
				? this.analyzeImageRowChanges(screen, this.previousScreen, screenFrame.images, width, height)
				: { needsRedraw: false, partialRows: new Map<number, { col: number; suffix: string }>() };
		const imagesNeedRedraw = imagesChanged || imageRowAnalysis.needsRedraw;
		const redrawImages = fullRedraw || imagesNeedRedraw;

		const hasKitty =
			this.imageProtocol === "kitty" ||
			this.uploadedKittyImages.size > 0 ||
			screenFrame.images.some((image) => image.protocol === "kitty") ||
			this.previousImages.some((image) => image.protocol === "kitty");
		const hasRasterClearProtocol =
			this.imageProtocol === "sixel" ||
			this.imageProtocol === "iterm2" ||
			screenFrame.images.some((image) => image.protocol === "sixel" || image.protocol === "iterm2") ||
			this.previousImages.some((image) => image.protocol === "sixel" || image.protocol === "iterm2");

		const hadUploadedKittyImages = this.uploadedKittyImages.size > 0;
		const preparedKitty =
			redrawImages && hasKitty ? this.prepareKittyPlacements(screenFrame.images, height) : undefined;

		let buffer = BEGIN_SYNCHRONIZED_OUTPUT;
		// Even terminals that ignore synchronized output should receive entry and the prepared frame together.
		const entering = this.altScreen === "pending" || this.altScreen === "retry";
		if (entering) buffer += ENTER_ALT_SCREEN + DISABLE_AUTOWRAP;
		const screenCleared = fullRedraw || (imagesNeedRedraw && hasRasterClearProtocol);
		if (fullRedraw) {
			this.fullRedrawCount += 1;
			const clearImages = hasKitty
				? hadUploadedKittyImages
					? deleteAllKittyPlacements()
					: deleteAllKittyImages()
				: "";
			buffer += `${clearImages}\x1b[2J`;
		} else if (imagesNeedRedraw) {
			if (hasRasterClearProtocol) buffer += "\x1b[2J";
			if (hasKitty) buffer += deleteAllKittyPlacements();
		}
		if (preparedKitty) buffer += preparedKitty.evictedImageDeletion;

		const shift =
			!redrawImages && region?.delta
				? cheaperScroll(region, previousFrame, screenFrame, (line) => this.renderStatusSequence(line))
				: undefined;
		if (shift) buffer += shift.commands;
		const baseline = shift?.shifted ?? this.previousScreen;

		for (let row = 0; row < height; row++) {
			const line = screen[row] ?? "";
			if (!screenCleared && line === baseline[row]) continue;
			const partial = !redrawImages ? imageRowAnalysis.partialRows.get(row) : undefined;
			if (partial) {
				buffer += `\x1b[${row + 1};${partial.col + 1}H\x1b[0m\x1b[0K${partial.suffix}${partial.suffix ? "\x1b[0m\x1b]8;;\x07" : ""}`;
				continue;
			}
			buffer += `${eraseRow(row)}${line}`;
		}

		if (redrawImages) {
			const uploads = preparedKitty?.uploads;
			for (const image of screenFrame.images) {
				if (image.top >= height || image.top + image.rows <= 0) continue;
				const clipTop = Math.max(0, -image.top);
				const visibleTop = image.top + clipTop;
				const visibleRows = Math.min(height, image.top + image.rows) - visibleTop;
				if (visibleRows <= 0) continue;
				const kittyId = image.protocol === "kitty" ? image.imageId : undefined;
				const cached = kittyId === undefined ? undefined : uploads?.get(kittyId);
				const placementOnly = cached !== undefined && cached.contentKey === image.contentKey;
				const seq = image.renderSequence(image.hiddenTopRows + clipTop, visibleRows, {
					placementOnly,
					moveCursor: false,
				});
				if (!seq) continue;
				if (kittyId !== undefined && uploads) {
					uploads.delete(kittyId);
					uploads.set(kittyId, {
						contentKey: image.contentKey,
						transmissionBytes: image.transmissionBytes ?? 0,
						decodedBytes: image.decodedBytes ?? 0,
					});
				}
				buffer += `\x1b[${visibleTop + 1};${image.left + 1}H${seq}`;
			}
		}

		if (cursorPos) {
			buffer += `\x1b[${cursorPos.row + 1};${Math.min(width, cursorPos.col) + 1}H`;
			buffer += this.getShowHardwareCursor() ? "\x1b[?25h" : "\x1b[?25l";
		} else {
			buffer += "\x1b[?25l";
		}
		buffer += END_SYNCHRONIZED_OUTPUT;
		// A component or image callback may have stopped the TUI while preparing this frame.
		if (this.stopped || generation !== this.layoutGeneration) return;
		// A synchronous output hook can stop the session inside write, before it returns.
		// Once we hand off entry, teardown owes the terminal an exit even on a partial write.
		if (entering) this.altScreen = "entering";
		try {
			this.writeRenderBuffer(buffer);
			if (this.stopped || session !== this.terminalSession) return;
			if (preparedKitty) this.uploadedKittyImages = preparedKitty.uploads;
			if (entering) {
				this.altScreen = "active";
				const deferred = deferredKeyboardProtocols.get(this.terminal);
				deferredKeyboardProtocols.delete(this.terminal);
				deferred?.negotiate?.();
				if (this.stopped || session !== this.terminalSession) return;
				// On Windows, raw mode and VT input setup can disable mouse forwarding. Enable it last.
				if (this.mouseSequence) this.terminal.write(this.mouseSequence);
			}
		} catch (error) {
			if (session === this.terminalSession) {
				if (entering && this.altScreen === "entering") this.altScreen = "retry";
				this.resetRenderState();
				this.uploadedKittyImages.clear();
			}
			throw error;
		}

		if (this.stopped || session !== this.terminalSession) return;
		if (generation !== this.layoutGeneration) {
			// Submitted bytes invalidated the old diff baseline, but this layout cannot own input.
			this.resetRenderState();
			return;
		}
		this.previousScreen = screen;
		this.previousImages = screenFrame.images.map((image) => ({ ...image }));
		this.previousScreenWidth = width;
		this.previousScreenHeight = height;
		this.previousRegion = region;
		if (drag && drag === this.selectionDragPointer) {
			this.setSelectionRange(extension);
			if (!this.selectionAutoScrollTimer) this.selectionDragPointer = undefined;
		}
		this.retainDragLines(nextLayout);
		this.currentLayout = nextLayout;
		if (this.wheelPointer) {
			const { x, y } = this.wheelPointer;
			const thumb = this.hasOverlay() ? undefined : this.thumbAt(hitTestBox(nextLayout.root, x, y), x, y);
			this.setScrollbarHover(thumb?.scroller);
			this.wheelPointer = undefined;
		}
	}
}
