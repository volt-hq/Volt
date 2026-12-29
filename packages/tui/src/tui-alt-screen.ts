import { performance } from "node:perf_hooks";
import {
	AltScreenSearchComponent,
	AltScreenSearchIndex,
	type AltScreenSearchMatch,
	type AltScreenSearchMatchRef,
	type AltScreenSearchPoint,
} from "./alt-screen-search.ts";
import { AltScreenFlashContainer } from "./components/alt-screen-flash.ts";
import { buttonAt } from "./components/inline-buttons.ts";
import { ScrollView } from "./components/scroll-view.ts";
import { getKeybindings } from "./keybindings.ts";
import { isKeyRelease } from "./keys.ts";
import {
	getScrollbarGeometry,
	getScrollerBox,
	getScrollersAt,
	hitTestBox,
	type LayoutBox,
	type LayoutFrame,
	type LayoutRect,
	renderLayoutFrame,
	type ScrollbarGeometry,
} from "./layout.ts";
import type { Scrollable } from "./layout-node.ts";
import {
	createRenderFrame,
	type ImagePlacement,
	imagePlacementListsEqual,
	mapRenderFrameLines,
	type RenderFrame,
	sliceRenderFrame,
} from "./render-frame.ts";
import { deferredKeyboardProtocols, type Terminal } from "./terminal.ts";
import { terminalEnv } from "./terminal-context.ts";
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
	compositeTuiLine,
	type MouseEvent,
	type OverlayHandle,
	TuiBase,
	type TuiStopOptions,
	VIEWPORT_TUI,
	type ViewportTUI,
} from "./tui.ts";
import { tuiProfiles } from "./tui-profile.ts";
import {
	extractAnsiCode,
	extractSegments,
	getGraphemeCellRange,
	getOsc8LinkAtColumn,
	getWordSegmenter,
	sliceByColumn,
	stripTerminalSequences,
	underlineColumns,
	visibleWidth,
} from "./utils.ts";

const ENTER_ALT_SCREEN = "\x1b[?1049h";
const EXIT_ALT_SCREEN = "\x1b[?1049l";
const DISABLE_AUTOWRAP = "\x1b[?7l";
const ENABLE_AUTOWRAP = "\x1b[?7h";
const ENABLE_BUTTON_MOTION_MOUSE = "\x1b[?1000h\x1b[?1002h\x1b[?1004h\x1b[?1006h";
const ENABLE_ALL_MOTION_MOUSE = "\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1004h\x1b[?1006h";
const DISABLE_MOUSE = "\x1b[?1006l\x1b[?1004l\x1b[?1003l\x1b[?1002l\x1b[?1000l";
const RESET_POINTER = "\x1b]22;\x1b\\";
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

	// The previous layout references the same mutable scroller, not its old position.
	const top = rect.y;
	const end = top + rect.height;
	const scrollTop = scroller.scrollTop;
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

interface HoverTarget {
	row: number;
	start: number;
	end: number;
	underline: boolean;
}

function popupCell(bounds: LayoutRect, screenX: number, screenY: number) {
	const x = screenX - bounds.x;
	const y = screenY - bounds.y;
	return x >= 0 && x < bounds.width && y >= 0 && y < bounds.height ? { x, y } : undefined;
}

interface ScrollbarDrag {
	scroller: Scrollable;
	grabOffset: number;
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
	/** Every match found so far, in content order, with content-line rows as of the current layout. */
	matches: AltScreenSearchMatch[];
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

interface SearchHighlightRange {
	startCol: number;
	endCol: number;
	current: boolean;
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
	private readonly implicitDocument: Component;
	private readonly implicitScrollView: ScrollView;
	private readonly flashes: AltScreenFlashContainer;
	private altScreen: "inactive" | "pending" | "active" = "inactive";
	private mouseSequence = "";
	private handSequence = "";
	private pointer: { x: number; y: number } | undefined;
	private paintedHover: HoverTarget | undefined;
	private imageProtocol: ImageProtocol = null;
	private savedCapabilities: TerminalCapabilities | undefined;
	private readonly uploadedKittyImages = new Map<number, CachedKittyImage>();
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
	private scrollbarDrag: ScrollbarDrag | undefined;
	private scrollbarHover: Scrollable | undefined;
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
		if (!focused) this.cancelPointerInteraction();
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
		const {
			TERM = "",
			TERM_PROGRAM,
			TMUX,
			ZELLIJ,
			STY,
			ITERM_SESSION_ID,
			KITTY_WINDOW_ID,
			GHOSTTY_RESOURCES_DIR,
		} = terminalEnv();
		const term = TERM.toLowerCase();
		const multiplexed =
			TERM_PROGRAM === "tmux" ||
			TMUX !== undefined ||
			ZELLIJ !== undefined ||
			STY !== undefined ||
			term.startsWith("tmux") ||
			term.startsWith("screen");
		this.canShiftRows = !multiplexed && /^(?:xterm|kitty|ghostty|wezterm|foot|alacritty)(?:-|$)/.test(term);
		if (!this.mouseEnabled) return;
		// Multiplexers can lag when every pointer movement is forwarded. Button-motion
		// tracking preserves clicks, wheel events, selections, and scrollbar dragging.
		this.mouseSequence = multiplexed ? ENABLE_BUTTON_MOTION_MOUSE : ENABLE_ALL_MOTION_MOUSE;
		// OSC 22 names are terminal-specific. Unknown terminals still get the inline highlight.
		this.handSequence = "";
		const program = TERM_PROGRAM?.toLowerCase();
		if (program === "iterm.app" || ITERM_SESSION_ID) this.handSequence = "\x1b]22;hand2\x1b\\";
		else if (
			program === "kitty" ||
			program === "ghostty" ||
			program === "foot" ||
			/^(?:xterm-)?(?:kitty|ghostty|foot)(?:-|$)/.test(term) ||
			KITTY_WINDOW_ID ||
			GHOSTTY_RESOURCES_DIR
		)
			this.handSequence = "\x1b]22;pointer\x1b\\";
	}

	protected override beforeTerminalStop(_options: TuiStopOptions): void {
		this.closeSearch();
		this.cancelPointerInteraction();
		this.flashes.dispose();
		if (this.terminal.onFocusChange === this.terminalFocusChangeHandler) {
			if (this.previousTerminalFocusChange) {
				this.terminal.onFocusChange = this.previousTerminalFocusChange;
			} else {
				delete this.terminal.onFocusChange;
			}
		}
		this.previousTerminalFocusChange = undefined;
		if (this.altScreen === "pending") deferredKeyboardProtocols.delete(this.terminal);
		if (this.altScreen !== "active") return;
		this.terminal.write(
			`${BEGIN_SYNCHRONIZED_OUTPUT}${this.deleteKittyImages()}${this.mouseEnabled ? DISABLE_MOUSE : ""}${ENABLE_AUTOWRAP}${END_SYNCHRONIZED_OUTPUT}`,
		);
		this.uploadedKittyImages.clear();
	}

	protected override afterTerminalStop(options: TuiStopOptions): void {
		if (this.altScreen === "inactive") return;
		const entered = this.altScreen === "active";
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
		previouslyUploadedKeys: Map<number, unknown>;
		evictedImageDeletion: string;
	} {
		const visibleImageIds = new Set<number>();
		const previouslyUploadedKeys = new Map<number, unknown>();
		const nextVisibleEntries = new Map<number, CachedKittyImage>();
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
			if (!previouslyUploadedKeys.has(image.imageId)) {
				const cachedImage = this.uploadedKittyImages.get(image.imageId);
				if (cachedImage) previouslyUploadedKeys.set(image.imageId, cachedImage.contentKey);
			}
			nextVisibleEntries.set(image.imageId, {
				contentKey: image.contentKey,
				transmissionBytes: image.transmissionBytes ?? 0,
				decodedBytes: image.decodedBytes ?? 0,
			});
		}
		for (const [imageId, entry] of nextVisibleEntries) {
			if (this.uploadedKittyImages.has(imageId)) this.uploadedKittyImages.delete(imageId);
			this.uploadedKittyImages.set(imageId, entry);
		}

		let cachedOffscreenImageCount = 0;
		let cachedOffscreenTransmissionBytes = 0;
		let cachedOffscreenDecodedBytes = 0;
		for (const [imageId, cachedImage] of this.uploadedKittyImages) {
			if (visibleImageIds.has(imageId)) continue;
			cachedOffscreenImageCount += 1;
			cachedOffscreenTransmissionBytes += cachedImage.transmissionBytes;
			cachedOffscreenDecodedBytes += cachedImage.decodedBytes;
		}

		let evictedImageDeletion = "";
		for (const [imageId, cachedImage] of this.uploadedKittyImages) {
			if (
				cachedOffscreenImageCount <= MAX_CACHED_OFFSCREEN_KITTY_IMAGES &&
				cachedOffscreenTransmissionBytes <= MAX_CACHED_OFFSCREEN_KITTY_TRANSMISSION_BYTES &&
				cachedOffscreenDecodedBytes <= MAX_CACHED_OFFSCREEN_KITTY_DECODED_BYTES
			) {
				break;
			}
			if (visibleImageIds.has(imageId)) continue;
			evictedImageDeletion += deleteKittyImage(imageId);
			this.uploadedKittyImages.delete(imageId);
			cachedOffscreenImageCount -= 1;
			cachedOffscreenTransmissionBytes -= cachedImage.transmissionBytes;
			cachedOffscreenDecodedBytes -= cachedImage.decodedBytes;
		}
		return { previouslyUploadedKeys, evictedImageDeletion };
	}

	protected override invalidateScreenSize(): void {
		// A resize can discard rows even if the dimensions change back before the next paint.
		this.previousScreenWidth = 0;
		this.previousScreenHeight = 0;
	}

	protected override resetRenderState(): void {
		this.previousScreen = [];
		this.previousImages = [];
		this.invalidateScreenSize();
		this.previousRegion = undefined;
		this.currentLayout = undefined;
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

		const { matches, refs } = index.collect(content);
		const indexOf = (key: string | undefined): number =>
			key === undefined ? -1 : refs.findIndex((ref) => ref.key === key);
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
			search.selection = refs[selectedIndex];
			search.selectionMode = "retain";
		}
		search.component.setResult(selectedIndex, matches.length, search.pending);
		if (mode === "retain" || !resolved) return false;

		const selected = matches[selectedIndex];
		const firstSegment = selected?.segments[0];
		const lastSegment = selected?.segments[selected.segments.length - 1];
		if (!firstSegment || !lastSegment || scroller.viewportHeight <= 0) return false;
		const before = scroller.scrollTop;
		const visibleBottom = before + scroller.viewportHeight - 1;
		let target = before;
		if (firstSegment.row < before || lastSegment.row > visibleBottom) {
			target = firstSegment.row - Math.floor(scroller.viewportHeight / 3);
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

	private cancelPointerInteraction(): void {
		this.pointer = undefined;
		if (this.paintedHover) {
			if (this.handSequence) this.terminal.write(RESET_POINTER);
			this.paintedHover = undefined;
			this.requestRender();
		}
		this.popupPress = undefined;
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
		const wheelEvent = this.parseWheelEvent(data);
		if (wheelEvent) {
			this.trackPointer(wheelEvent);
			if (this.dispatchPopupMouse(wheelEvent)) return { consume: true };
			if (this.shouldDeferViewportInputToOverlay()) return undefined;
			this.routeWheel(wheelEvent);
			return { consume: true };
		}
		const mouseEvent = this.parseSgrMouseEvent(data);
		if (mouseEvent) {
			this.trackPointer(mouseEvent);
			if (this.dispatchPopupMouse(mouseEvent)) return { consume: true };
			if (this.handleRightClickPaste(mouseEvent)) return { consume: true };
			const handled = this.handleScrollbarMouseEvent(mouseEvent);
			if (!this.scrollbarDrag) this.updateScrollbarHover(mouseEvent.x, mouseEvent.y);
			if (!handled && !this.dispatchMouseEvent(mouseEvent)) this.handleSelectionMouseEvent(mouseEvent);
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

	private routeWheel(event: WheelEvent): void {
		tuiProfiles.get(this.terminal)?.scroll();
		let remaining = event.direction * this.wheelScrollLines;
		const seen = new Set<Scrollable>();
		for (const scroller of this.currentLayout ? getScrollersAt(this.currentLayout, event.x, event.y) : []) {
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
		this.updateScrollbarHover(event.x, event.y);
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

	private handleRightClickPaste(event: SgrMouseEvent): boolean {
		if (!this.onRightClickPaste || process.platform !== "win32" || event.release || event.button !== 2) {
			return false;
		}
		try {
			this.onRightClickPaste();
		} catch {
			// Clipboard paste is best-effort.
		}
		return true;
	}

	private getScrollbarTargetAt(x: number, y: number, layout = this.currentLayout): ScrollbarTarget | undefined {
		if (this.hasOverlay() || !layout) return undefined;
		for (const scroller of getScrollersAt(layout, x, y)) {
			const box = getScrollerBox(layout, scroller);
			const geometry = box ? getScrollbarGeometry(box) : undefined;
			if (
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

	private updateScrollbarHover(x: number, y: number): void {
		this.setScrollbarHover(this.getScrollbarTargetAt(x, y)?.scroller);
	}

	private stopScrollbarHover(): void {
		this.setScrollbarHover(undefined);
	}

	private handleScrollbarMouseEvent(event: SgrMouseEvent): boolean {
		if (this.scrollbarDrag) {
			if (event.release) {
				this.stopScrollbarDrag();
				// The initial hit test ran while the thumb still owned the pointer.
				this.trackPointer(event);
				return true;
			}
			const profile = tuiProfiles.get(this.terminal);
			const start = profile ? performance.now() : 0;
			const box = this.currentLayout ? getScrollerBox(this.currentLayout, this.scrollbarDrag.scroller) : undefined;
			const geometry = box ? getScrollbarGeometry(box) : undefined;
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

		if (event.release || (event.button & 32) !== 0 || (event.button & 3) !== 0) return false;
		const target = this.getScrollbarTargetAt(event.x, event.y);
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

	/** Overlays block layout components, but not link activation on the composited screen. */
	private *mouseTargets(layout: LayoutFrame, x: number, y: number) {
		if (this.hasOverlay()) return;
		// Follow parents rather than other hits, which can include boxes covered by a higher layer.
		let box: LayoutBox | undefined = hitTestBox(layout.root, x, y)[0];
		for (; box; box = box.parent) {
			// A list's offset counts from its first visible row, not from its own first line.
			const lineOffset = box.list ? 0 : (box.lineOffset ?? 0);
			yield { component: box.component, x: x - box.rect.x, y: y - box.rect.y + lineOffset };
		}
	}

	private trackPointer({ x, y }: { x: number; y: number }): void {
		// Without passive moves we wouldn't know when to restore the pointer.
		if (this.mouseSequence !== ENABLE_ALL_MOTION_MOUSE || this.terminal.focusState === "unfocused") return;
		this.pointer = { x, y };
		const painted = this.paintedHover;
		// An auto thumb can own a cell inside the painted button or link.
		if (painted && y === painted.row && x >= painted.start && x < painted.end && !this.getScrollbarTargetAt(x, y))
			return;
		if (painted || (this.currentLayout && this.hoverTarget(this.currentLayout, this.previousScreen))) {
			this.requestRender();
		}
	}

	private hoverTarget(layout: LayoutFrame, lines: readonly string[]): HoverTarget | undefined {
		if (!this.pointer || this.scrollbarDrag || (this.selectionPressActive && !this.pressedUrl)) return undefined;
		const { x, y } = this.pointer;
		if (x < 0 || x >= layout.width || y < 0 || y >= layout.height) return undefined;
		const hit = (component: Component, localX: number, localY: number) => {
			const button = buttonAt(component, localX, localY);
			if (!button) return undefined;
			const start = x - localX + button.x;
			return { row: y, start, end: start + button.width, underline: !button.onHover };
		};
		const popup = this.focusedPopup();
		if (popup) {
			const cell = popup.bounds && popupCell(popup.bounds, x, y);
			return cell && hit(popup.component, cell.x, cell.y);
		}
		for (const target of this.mouseTargets(layout, x, y)) {
			const button = hit(target.component, target.x, target.y);
			if (button) return this.getScrollbarTargetAt(x, y, layout) ? undefined : button;
		}
		const link = this.openUrl && getOsc8LinkAtColumn(lines[y] ?? "", x);
		if (!link || this.getScrollbarTargetAt(x, y, layout)) return undefined;
		return { row: y, start: link.start, end: link.end, underline: true };
	}

	/** A focused popup owns even the outside press that closes it, including the subsequent release. */
	private dispatchPopupMouse(event: SgrMouseEvent | WheelEvent): boolean {
		if (this.selectionPressActive || this.scrollbarDrag) return false;
		const target = this.focusedPopup();
		if ("button" in event && this.popupPress) {
			const pressed = this.popupPress;
			if (event.release || !(event.button & 32)) this.popupPress = undefined;
			if (pressed !== target?.component && (event.release || (event.button & 32) !== 0)) return true;
		}
		if (!target) return false;
		const { bounds, popup, component } = target;
		if (!bounds || !this.currentLayout || !this.previousScreenWidth) return true;
		const inside = popupCell(bounds, event.x, event.y);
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
			if (inside) component.handleMouse?.({ ...mouse, ...inside });
			if (mouse.kind !== "move") this.requestRender();
		}
		return true;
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
	private dispatchMouseEvent(event: SgrMouseEvent): boolean {
		// A selection in progress keeps the mouse. Buttons from 64 on are wheel steps and extra buttons.
		if (this.selectionPressActive || event.button >= 64 || !this.currentLayout) return false;
		const shared = this.mouseFields(event);
		for (const { component, x, y } of this.mouseTargets(this.currentLayout, event.x, event.y)) {
			if (component.handleMouse?.({ ...shared, x, y }) !== true) continue;
			if (shared.kind === "down") this.clearSelection();
			if (shared.kind !== "move") this.requestRender();
			return true;
		}
		return false;
	}

	private clearSelection(): void {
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

	private getScrollSelectionPoint(scroller: Scrollable, x: number, y: number): SelectionPoint | undefined {
		const found = this.getContent(scroller);
		if (!found) return undefined;
		const { box, content } = found;
		if (box.rect.height <= 0 || box.clip.height <= 0) return undefined;
		const visibleTop = Math.max(0, box.rect.y, box.clip.y);
		const visibleBottom = Math.min(
			this.terminal.rows - 1,
			box.rect.y + box.rect.height - 1,
			box.clip.y + box.clip.height - 1,
		);
		if (visibleBottom < visibleTop) return undefined;
		const pointerRow = Math.max(visibleTop, Math.min(visibleBottom, y));
		const maxContentRow = Math.max(0, content.lineCount - 1);
		const contentRow = Math.max(0, Math.min(maxContentRow, scroller.scrollTop + pointerRow - box.rect.y));
		const located = content.locate(contentRow) ?? (content.rowCount > 0 ? { position: 0, offset: 0 } : undefined);
		const key = located ? content.rowKey(located.position) : undefined;
		if (!located || key === undefined) return undefined;
		return {
			scroller,
			key,
			line: located.offset,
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

	/** A point with its content line (or screen row) as of `layout`; none when its content row is gone. */
	private resolvePoint(point: SelectionPoint, layout = this.currentLayout): ResolvedPoint | undefined {
		if (!point.scroller) return { ...point, row: point.line };
		const content = this.getContent(point.scroller, layout)?.content;
		const position = content?.rowPosition(point.key);
		if (!content || position === undefined) return undefined;
		return { ...point, row: content.rowStart(position) + point.line };
	}

	private isSamePoint(a: SelectionPoint, b: SelectionPoint): boolean {
		return a.scroller === b.scroller && a.key === b.key && a.line === b.line && a.col === b.col;
	}

	private getSelectionSourceLine(point: SelectionPoint): string {
		if (point.scroller) {
			const content = this.getContent(point.scroller)?.content;
			const position = content?.rowPosition(point.key);
			return position === undefined ? "" : (content?.rowLines(position)[point.line] ?? "");
		}
		return this.previousScreen[point.line] ?? "";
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

	private updateSelectionFocus(point: SelectionPoint): void {
		if (this.selectionGranularity === "character" || !this.selectionInitialRange) {
			this.selectionFocus = point;
			return;
		}
		const range = this.selectionGranularity === "word" ? this.getWordSelection(point) : this.getLineSelection(point);
		if (!range) return;
		const initial = this.selectionInitialRange;
		const target = this.resolvePoint(range.start);
		const initialStart = this.resolvePoint(initial.start);
		const targetBeforeInitial =
			target !== undefined &&
			initialStart !== undefined &&
			(target.row < initialStart.row || (target.row === initialStart.row && target.col < initialStart.col));
		if (targetBeforeInitial) {
			this.selectionAnchor = initial.end;
			this.selectionFocus = range.start;
		} else {
			this.selectionAnchor = initial.start;
			this.selectionFocus = range.end;
		}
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
			this.stopSelectionAutoScroll();
			return;
		}
		profile?.scroll(start);
		const point = this.getScrollSelectionPoint(scroller, pointer.x, pointer.y);
		if (point) this.updateSelectionFocus(point);
		this.requestRender();
	}

	private stopSelectionAutoScroll(): void {
		if (this.selectionAutoScrollTimer) {
			clearInterval(this.selectionAutoScrollTimer);
			this.selectionAutoScrollTimer = undefined;
		}
		this.selectionAutoScrollDirection = 0;
		this.selectionDragPointer = undefined;
	}

	private handleSelectionMouseEvent(event: SgrMouseEvent): void {
		const button = event.button & 3;
		if (button !== 0 && !(event.release && button === 3)) return;
		const point = this.getSelectionPoint(event, this.selectionAnchor?.scroller);
		if (event.release) {
			if (!this.selectionPressActive) return;
			this.selectionPressActive = false;
			this.stopSelectionAutoScroll();
			if (!this.selectionAnchor) return;
			this.updateSelectionFocus(point);
			const clickedUrl =
				!this.selectionDragged && this.isSamePoint(this.selectionAnchor, point) ? this.pressedUrl : undefined;
			this.pressedUrl = undefined;
			if (clickedUrl && this.openUrl) {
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
			void this.copySelectionToClipboard();
			this.requestRender();
			return;
		}
		if ((event.button & 32) !== 0) {
			if (!this.selectionPressActive || !this.selectionAnchor) return;
			this.selectionDragged = true;
			this.lastClick = undefined;
			this.pressedUrl = undefined;
			this.updateSelectionFocus(point);
			this.updateSelectionAutoScroll(event);
			this.requestRender();
			return;
		}
		this.stopSelectionAutoScroll();
		this.selectionPressActive = true;
		const scroller =
			!this.hasOverlay() && this.currentLayout ? getScrollersAt(this.currentLayout, event.x, event.y)[0] : undefined;
		const anchor = this.getSelectionPoint(event, scroller);
		const word = this.getWordSelection(anchor);
		const clickCount = this.getClickCount(anchor, word);
		const range = clickCount === 2 ? word : clickCount === 3 ? this.getLineSelection(anchor) : undefined;
		this.selectionGranularity = range ? (clickCount === 2 ? "word" : "line") : "character";
		this.selectionInitialRange = range;
		this.selectionAnchor = range?.start ?? anchor;
		this.selectionFocus = range?.end ?? anchor;
		this.selectionDragged = false;
		this.pressedUrl = range
			? undefined
			: getOsc8LinkAtColumn(
					this.previousScreen[Math.max(0, Math.min(this.terminal.rows - 1, event.y))] ?? "",
					Math.max(0, Math.min(this.terminal.columns - 1, event.x)),
				)?.url;
		this.requestRender();
	}

	private getSelectionBounds(layout = this.currentLayout): SelectionBounds | undefined {
		if (!this.selectionAnchor || !this.selectionFocus) return undefined;
		if (this.selectionAnchor.scroller !== this.selectionFocus.scroller) return undefined;
		const anchor = this.resolvePoint(this.selectionAnchor, layout);
		const focus = this.resolvePoint(this.selectionFocus, layout);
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

	private async copySelectionToClipboard(): Promise<void> {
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
			// Render the selected rows one at a time, by row rather than by content line, so measuring a row does not
			// move the lines of the rows after it.
			const content = this.getContent(selection.start.scroller)?.content;
			const startPosition = content?.rowPosition(selection.start.key);
			const endPosition = content?.rowPosition(selection.end.key);
			if (!content || startPosition === undefined || endPosition === undefined) return;
			for (let position = startPosition; position <= endPosition; position++) {
				const rowLines = content.rowLines(position);
				const from = position === startPosition ? selection.start.line : 0;
				const to = position === endPosition ? selection.end.line : rowLines.length - 1;
				for (let line = from; line <= to; line++) {
					copyLine(
						rowLines[line] ?? "",
						position === startPosition && line === from,
						position === endPosition && line === to,
					);
				}
			}
		} else {
			for (let row = selection.start.row; row <= selection.end.row; row++) {
				copyLine(this.previousScreen[row] ?? "", row === selection.start.row, row === selection.end.row);
			}
		}
		const text = lines.join("\n");
		if (text.length === 0) return;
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

	private applySearchTextHighlight(text: string, current: boolean): string {
		const style = current ? this.searchCurrentMatchStyle : this.searchMatchStyle;
		let result = "";
		let plainStart = 0;
		let index = 0;
		while (index < text.length) {
			const ansi = extractAnsiCode(text, index);
			if (!ansi) {
				index += 1;
				continue;
			}
			if (index > plainStart) result += style(text.slice(plainStart, index));
			result += ansi.code;
			index += ansi.length;
			plainStart = index;
		}
		if (plainStart < text.length) result += style(text.slice(plainStart));
		return result;
	}

	private applySearchHighlights(frame: RenderFrame, layout: LayoutFrame): RenderFrame {
		const search = this.activeSearch;
		if (!search || search.selectedIndex < 0 || search.matches.length === 0) return frame;
		const screen = frame.lines;
		const scroller = this.getPrimaryScroller(layout);
		const box = getScrollerBox(layout, scroller);
		if (!box) return frame;

		const rangesByRow = new Map<number, SearchHighlightRange[]>();
		const scrollbarColumn = getScrollbarGeometry(box)?.column;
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
			for (const segment of search.matches[matchIndex]!.segments) {
				const row = box.rect.y + segment.row - scroller.scrollTop;
				if (row < minRow || row >= maxRow) continue;
				const startCol = Math.max(minColumn, box.rect.x + segment.startCol);
				const endCol = Math.min(maxColumn, box.rect.x + segment.endCol);
				if (endCol <= startCol) continue;
				const ranges = rangesByRow.get(row) ?? [];
				ranges.push({ startCol, endCol, current: matchIndex === search.selectedIndex });
				rangesByRow.set(row, ranges);
			}
		}

		const result = [...screen];
		for (const [row, ranges] of rangesByRow) {
			let line = result[row] ?? "";
			const lineWidth = visibleWidth(line);
			for (const range of ranges.sort((a, b) => b.startCol - a.startCol)) {
				const startCol = Math.min(range.startCol, lineWidth);
				const endCol = Math.min(range.endCol, lineWidth);
				if (endCol <= startCol) continue;
				const before = sliceByColumn(line, 0, startCol, true);
				const highlighted = sliceByColumn(line, startCol, endCol - startCol, true);
				const after = sliceByColumn(line, endCol, Math.max(0, lineWidth - endCol), true);
				line = `${before}${this.applySearchTextHighlight(highlighted, range.current)}${after}`;
			}
			result[row] = line;
		}
		return createRenderFrame(
			result,
			frame.images.map((image) => ({ ...image })),
		);
	}

	private applySelectionHighlight(text: string): string {
		let result = "\x1b[7m";
		let index = 0;
		while (index < text.length) {
			const ansi = extractAnsiCode(text, index);
			if (!ansi) {
				result += text[index];
				index += 1;
				continue;
			}
			result += ansi.code;
			if (ansi.code.endsWith("m")) result += "\x1b[7m";
			index += ansi.length;
		}
		return `${result}\x1b[27m`;
	}

	private applySelection(frame: RenderFrame, layout = this.currentLayout): RenderFrame {
		const selection = this.getSelectionBounds(layout);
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
					row: box.rect.y + selection.start.row - scroller.scrollTop,
					col: box.rect.x + selection.start.col,
				},
				end: {
					...selection.end,
					row: box.rect.y + selection.end.row - scroller.scrollTop,
					col: box.rect.x + selection.end.col,
				},
			};
		}
		const result = screen.map((line, row) => {
			if (row < minRow || row > maxRow || row < screenSelection.start.row || row > screenSelection.end.row) {
				return line;
			}
			const lineWidth = visibleWidth(line);
			const columns = this.getSelectionColumns(
				line,
				screenSelection,
				row === screenSelection.start.row,
				row === screenSelection.end.row,
				minColumn,
				maxColumn,
			);
			if (columns.end <= columns.start) return line;
			const before = sliceByColumn(line, 0, columns.start, true);
			const selected = sliceByColumn(line, columns.start, columns.end - columns.start, true);
			const after = sliceByColumn(line, columns.end, Math.max(0, lineWidth - columns.end), true);
			return `${before}${this.applySelectionHighlight(selected)}${after}`;
		});
		return createRenderFrame(
			result,
			frame.images.map((image) => ({ ...image })),
		);
	}

	private isMouseSequence(data: string): boolean {
		return /^\x1b\[<\d+;\d+;\d+[Mm]$/.test(data) || (data.length === 6 && data.startsWith("\x1b[M"));
	}

	private compositeFlashes(frame: RenderFrame, width: number, height: number): RenderFrame {
		const renderedFlashes = this.flashes.render(width);
		const flashFrame = sliceRenderFrame(renderedFlashes, Math.max(0, renderedFlashes.lines.length - height));
		if (flashFrame.lines.length === 0) return frame;
		const result = [...frame.lines];
		while (result.length < height) result.push("");
		for (let row = 0; row < flashFrame.lines.length; row++) {
			const line = flashFrame.lines[row]!;
			const flashWidth = visibleWidth(line);
			if (flashWidth === 0) continue;
			result[row] = compositeTuiLine(result[row] ?? "", line, width - flashWidth, flashWidth, width);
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
			screenFrame = sliceRenderFrame(screenFrame, screenFrame.lines.length - height);
		}
		screenFrame = this.applySelection(screenFrame, nextLayout);
		screenFrame = this.compositeFlashes(screenFrame, width, height);
		this.recordGeneratedLines(screenFrame.lines.length);

		const cursorLines = [...screenFrame.lines];
		const cursorPos = this.extractCursorPosition(cursorLines, height);
		// Content can move beneath a stationary pointer on scroll, resize, a popup or a streaming update.
		const hover = this.hoverTarget(nextLayout, cursorLines);
		if (hover?.underline) {
			cursorLines[hover.row] = underlineColumns(cursorLines[hover.row]!, hover.start, hover.end);
		}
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
			redrawImages && hasKitty
				? this.prepareKittyPlacements(screenFrame.images, height)
				: { previouslyUploadedKeys: new Map<number, unknown>(), evictedImageDeletion: "" };

		let buffer = BEGIN_SYNCHRONIZED_OUTPUT;
		// Even terminals that ignore synchronized output should receive entry and the prepared frame together.
		if (this.altScreen === "pending") buffer += ENTER_ALT_SCREEN + DISABLE_AUTOWRAP;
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
		buffer += preparedKitty.evictedImageDeletion;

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
			const currentUploadedKeys = new Map<number, unknown>(preparedKitty.previouslyUploadedKeys);
			for (const image of screenFrame.images) {
				if (image.top >= height || image.top + image.rows <= 0) continue;
				const clipTop = Math.max(0, -image.top);
				const visibleTop = image.top + clipTop;
				const visibleRows = Math.min(height, image.top + image.rows) - visibleTop;
				if (visibleRows <= 0) continue;
				const kittyId = image.protocol === "kitty" ? image.imageId : undefined;
				const placementOnly =
					kittyId !== undefined &&
					currentUploadedKeys.has(kittyId) &&
					currentUploadedKeys.get(kittyId) === image.contentKey;
				const seq = image.renderSequence(image.hiddenTopRows + clipTop, visibleRows, {
					placementOnly,
					moveCursor: false,
				});
				if (!seq) {
					if (kittyId !== undefined && !placementOnly) {
						this.uploadedKittyImages.delete(kittyId);
						currentUploadedKeys.delete(kittyId);
					}
					continue;
				}
				if (kittyId !== undefined) currentUploadedKeys.set(kittyId, image.contentKey);
				buffer += `\x1b[${visibleTop + 1};${image.left + 1}H${seq}`;
			}
		}

		if (cursorPos) {
			buffer += `\x1b[${cursorPos.row + 1};${Math.min(width, cursorPos.col) + 1}H`;
			buffer += this.getShowHardwareCursor() ? "\x1b[?25h" : "\x1b[?25l";
		} else {
			buffer += "\x1b[?25l";
		}
		if (this.handSequence && Boolean(hover) !== Boolean(this.paintedHover)) {
			buffer += hover ? this.handSequence : RESET_POINTER;
		}
		buffer += END_SYNCHRONIZED_OUTPUT;
		// A component or image callback may have stopped the TUI while preparing this frame.
		if (this.stopped) return;
		this.writeRenderBuffer(buffer);
		if (this.altScreen === "pending") {
			this.altScreen = "active";
			const deferred = deferredKeyboardProtocols.get(this.terminal);
			deferredKeyboardProtocols.delete(this.terminal);
			deferred?.negotiate?.();
			// On Windows, raw mode and VT input setup can disable mouse forwarding. Enable it last.
			if (this.mouseSequence) this.terminal.write(this.mouseSequence);
		}

		this.paintedHover = hover;
		this.previousScreen = screen;
		this.previousImages = screenFrame.images.map((image) => ({ ...image }));
		this.previousScreenWidth = width;
		this.previousScreenHeight = height;
		this.previousRegion = region;
		this.currentLayout = nextLayout;
	}
}
