/**
 * Minimal TUI implementation with differential rendering
 */

import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { getInlineButtons, placeInlineButtons } from "./inline-buttons.ts";
import { isKeyRelease } from "./keys.ts";
import type { CommittedOverlay, FrameTargets, LayoutBox, LayoutRect } from "./layout.ts";
import { compositeLayoutLine, type FrameLinks } from "./line-compositor.ts";
import { type ProgramResume, programResumeSequence } from "./program-resume.ts";
import { type ProgramStatus, programStatusSequence } from "./program-status.ts";
import {
	concatRenderFrames,
	createRenderFrame,
	mapRenderFrameLines,
	type RenderFrame,
	sliceRenderFrame,
} from "./render-frame.ts";
import type { Terminal } from "./terminal.ts";
import {
	isOsc11BackgroundColorResponse,
	parseOsc11BackgroundColor,
	parseTerminalColorSchemeReport,
	type RgbColor,
	type TerminalColorScheme,
} from "./terminal-colors.ts";
import { terminalEnv } from "./terminal-context.ts";
import {
	applyDeviceAttributes,
	clearPreparedImages,
	getCapabilities,
	setCellDimensions,
	setTerminalBackgroundColor,
} from "./terminal-image.ts";
import { type TerminalProgress, terminalProgressSequence } from "./terminal-progress.ts";
import { TuiProfile, tuiProfiles } from "./tui-profile.ts";
import { normalizeTerminalOutput, sliceByColumn, visibleWidth } from "./utils.ts";
import { type WorkingDirectoryContext, workingDirectorySequence } from "./working-directory.ts";

/** A mouse event as a component receives it. Coordinates are terminal cells, counted from 0. */
export interface MouseEvent {
	kind: "down" | "up" | "move";
	/** The button pressed, released, or held during a move. */
	button: "left" | "middle" | "right" | "none";
	/** Column within the component. */
	x: number;
	/** Line of the component, as `render` returned it; for a `ScrollView` or `VirtualList`, the row of its viewport. */
	y: number;
	screenX: number;
	screenY: number;
	shift: boolean;
	ctrl: boolean;
	alt: boolean;
}

/** A mouse wheel event as a component receives it. Coordinates are terminal cells, counted from 0. */
export interface MouseWheelEvent {
	/** -1 for wheel up, 1 for wheel down. */
	direction: -1 | 1;
	/** Column within the component. */
	x: number;
	/** Line of the component, as `render` returned it; for a `ScrollView` or `VirtualList`, the row of its viewport. */
	y: number;
	screenX: number;
	screenY: number;
}

/**
 * Component interface - all components must implement this
 */
export interface Component {
	/**
	 * Render the component to lines for the given viewport width
	 * @param width - Current viewport width
	 * @returns Rendered lines and explicit terminal-image placements
	 */
	render(width: number): RenderFrame;

	/**
	 * Optional handler for keyboard input when component has focus
	 */
	handleInput?(data: string): void;

	/**
	 * Optional handler for mouse events over the component, in fullscreen mode only. Return true to stop the event;
	 * otherwise it goes on to the component this one is laid out in.
	 *
	 * Only a component with a layout box of its own gets events: the layout root, and what `VStack`, `HStack` and
	 * `ScrollView` place under it. Children of a `Container`, rows of a `VirtualList`, and components added with
	 * `tui.addChild()` get none. A focused, visually frontmost overlay receives events inside its own bounds;
	 * underlying components are blocked while an overlay is visible.
	 *
	 * Act on `down`: `up` goes to whatever is under the pointer by then. A `down` that no component handles starts a
	 * text selection, which keeps the mouse until the release. Nothing needed may depend on hover: there is no leave
	 * event, and moves without a button do not arrive under tmux, screen or Zellij.
	 *
	 * A handled `down` or `up` renders. After a `move` the component requests a render itself.
	 */
	handleMouse?(event: MouseEvent): boolean | undefined;

	/**
	 * Optional handler for mouse wheel events over the component, in fullscreen mode only. Return true to consume the
	 * wheel event before it bubbles to enclosing `ScrollView`/`VirtualList` scrollers.
	 */
	handleWheel?(event: MouseWheelEvent): boolean | undefined;

	/**
	 * If true, component receives key release events (Kitty protocol).
	 * Default is false - release events are filtered out.
	 */
	wantsKeyRelease?: boolean;

	/**
	 * Invalidate any cached rendering state.
	 * Called when theme changes or when component needs to re-render from scratch.
	 */
	invalidate(): void;
}

export interface TuiRenderMetrics {
	frames: number;
	fullRedraws: number;
	generatedLines: number;
	terminalWrites: number;
	terminalBytes: number;
}

export interface RenderSuspensionLease {
	release(): void;
}

export type TuiInputListenerResult = { consume?: boolean; data?: string } | undefined;
export type TuiInputListener = (data: string) => TuiInputListenerResult;
type PendingOsc11BackgroundQuery = {
	settled: boolean;
	resolve: ((rgb: RgbColor | undefined) => void) | undefined;
	timer: NodeJS.Timeout | undefined;
};

/**
 * Interface for components that can receive focus and display a hardware cursor.
 * When focused, the component should emit CURSOR_MARKER at the cursor position
 * in its render output. TUI will find this marker and position the hardware
 * cursor there for proper IME candidate window positioning.
 */
export interface Focusable {
	/** Set by TUI when focus changes. Component should emit CURSOR_MARKER when true. */
	focused: boolean;
}

/** Type guard to check if a component implements Focusable */
export function isFocusable(component: Component | null): component is Component & Focusable {
	return component !== null && "focused" in component;
}

/**
 * Cursor position marker - APC (Application Program Command) sequence.
 * This is a zero-width escape sequence that terminals ignore.
 * Components emit this at the cursor position when focused.
 * TUI finds and strips this marker, then positions the hardware cursor there.
 */
export const CURSOR_MARKER = "\x1b_pi:c\x07";

export { visibleWidth };

/**
 * Anchor position for overlays
 */
export type OverlayAnchor =
	| "center"
	| "top-left"
	| "top-right"
	| "bottom-left"
	| "bottom-right"
	| "top-center"
	| "bottom-center"
	| "left-center"
	| "right-center";

/**
 * Margin configuration for overlays
 */
export interface OverlayMargin {
	top?: number;
	right?: number;
	bottom?: number;
	left?: number;
}

/** Value that can be absolute (number) or percentage (string like "50%") */
export type SizeValue = number | `${number}%`;

/** Parse a SizeValue into absolute value given a reference size */
function parseSizeValue(value: SizeValue | undefined, referenceSize: number): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "number") return value;
	// Parse percentage string like "50%"
	const match = value.match(/^(\d+(?:\.\d+)?)%$/);
	const percentage = match?.[1];
	if (percentage !== undefined) {
		return Math.floor((referenceSize * parseFloat(percentage)) / 100);
	}
	return undefined;
}

/**
 * Options for overlay positioning and sizing.
 * Values can be absolute numbers or percentage strings (e.g., "50%").
 */
export interface OverlayOptions {
	/** Fullscreen only: float above the anchor's right edge instead of using terminal positioning. */
	popup?: {
		/** A component with its own layout box in the current frame. */
		anchor: () => Component | undefined;
		/** Called before render with the number of rows available above the anchor. */
		onHeight: (rows: number) => void;
		/** Close this overlay on an outside press, missing anchor or lack of room. */
		onDismiss: () => void;
		/** One wheel step inside the popup. */
		onWheel?: (direction: -1 | 1) => void;
	};
	/** Fullscreen only: close this overlay on an outside press. */
	onDismiss?: () => void;
	/** Fullscreen only: handle a mouse wheel step inside this overlay. */
	onWheel?: (direction: -1 | 1) => void;
	// === Sizing ===
	/** Width in columns, or percentage of terminal width (e.g., "50%") */
	width?: SizeValue;
	/** Minimum width in columns */
	minWidth?: number;
	/** Shrink overlay width to the widest rendered line (up to resolved `width`) before horizontal anchoring. */
	fitContentWidth?: boolean;
	/** Maximum height in rows, or percentage of terminal height (e.g., "50%") */
	maxHeight?: SizeValue;

	// === Positioning - anchor-based ===
	/** Anchor point for positioning (default: 'center') */
	anchor?: OverlayAnchor;
	/** Horizontal offset from anchor position (positive = right) */
	offsetX?: number;
	/** Vertical offset from anchor position (positive = down) */
	offsetY?: number;

	// === Positioning - percentage or absolute ===
	/** Row position: absolute number, or percentage (e.g., "25%" = 25% from top) */
	row?: SizeValue;
	/** Column position: absolute number, or percentage (e.g., "50%" = centered horizontally) */
	col?: SizeValue;

	// === Margin from terminal edges ===
	/** Margin from terminal edges. Number applies to all sides. */
	margin?: OverlayMargin | number;

	// === Visibility ===
	/**
	 * Control overlay visibility based on terminal dimensions.
	 * If provided, overlay is only rendered when this returns true.
	 * Called each render cycle with current terminal dimensions.
	 */
	visible?: (termWidth: number, termHeight: number) => boolean;
	/** If true, don't capture keyboard focus when shown */
	nonCapturing?: boolean;
}

/** Options for {@link OverlayHandle.unfocus}. */
export interface OverlayUnfocusOptions {
	/** Explicit target to focus after releasing this overlay. */
	target: Component | null;
}

/**
 * Handle returned by showOverlay for controlling the overlay
 */
export interface OverlayHandle {
	/** Permanently remove the overlay (cannot be shown again) */
	hide(): void;
	/** Temporarily hide or show the overlay */
	setHidden(hidden: boolean): void;
	/** Check if overlay is temporarily hidden */
	isHidden(): boolean;
	/** Focus this overlay and bring it to the visual front */
	focus(): void;
	/** Release focus to the next visible capturing overlay or previous target, or to an explicit target when provided */
	unfocus(options?: OverlayUnfocusOptions): void;
	/** Check if this overlay currently has focus */
	isFocused(): boolean;
}

type OverlayStackEntry = {
	component: Component;
	options?: OverlayOptions;
	preFocus: Component | null;
	hidden: boolean;
	focusOrder: number;
};

type OverlayBlockedFocusResume = { status: "restore-overlay" } | { status: "focus-target"; target: Component | null };
type EligibleOverlayFocusRestoreState = { status: "eligible"; overlay: OverlayStackEntry };
type BlockedOverlayFocusRestoreState = {
	status: "blocked";
	overlay: OverlayStackEntry;
	blockedBy: Component;
	resume: OverlayBlockedFocusResume;
};
type ActiveOverlayFocusRestoreState = EligibleOverlayFocusRestoreState | BlockedOverlayFocusRestoreState;
type OverlayFocusRestoreState = { status: "inactive" } | ActiveOverlayFocusRestoreState;
type OverlayFocusRestorePolicy = "clear" | "preserve";

/**
 * Container - a component that contains other components
 */
export class Container implements Component {
	children: Component[] = [];
	private lastChildBounds: Array<{ child: Component; startY: number; endY: number }> = [];

	addChild(component: Component): void {
		this.children.push(component);
	}

	removeChild(component: Component): void {
		const index = this.children.indexOf(component);
		if (index !== -1) {
			this.children.splice(index, 1);
		}
	}

	clear(): void {
		this.children = [];
		this.lastChildBounds = [];
	}

	invalidate(): void {
		for (const child of this.children) {
			child.invalidate?.();
		}
	}

	handleWheel(event: MouseWheelEvent): boolean {
		for (const bound of this.lastChildBounds) {
			if (event.y >= bound.startY && event.y < bound.endY) {
				if (bound.child.handleWheel?.({ ...event, y: event.y - bound.startY }) === true) {
					return true;
				}
			}
		}
		return false;
	}

	render(width: number): RenderFrame {
		const bounds: Array<{ child: Component; startY: number; endY: number }> = [];
		let y = 0;
		const frames = this.children.map((child) => {
			const frame = child.render(width);
			bounds.push({ child, startY: y, endY: y + frame.lines.length });
			y += frame.lines.length;
			return frame;
		});
		this.lastChildBounds = bounds;
		return concatRenderFrames(frames);
	}
}

/**
 * TUI - Main class for managing terminal UI with differential rendering
 */
const SEGMENT_RESET = "\x1b[0m\x1b]8;;\x07";
const OSC133_PROMPT_MARK = /\x1b\]133;A(?:;[^\x07\x1b]*)?(?:\x07|\x1b\\)/;
const PROGRAM_STATUS_CLEAR = programStatusSequence(undefined);
/** The host, platform, and terminal the reported directories belong to. */
function workingDirectoryContext(): WorkingDirectoryContext {
	return { hostname: os.hostname(), platform: process.platform, env: terminalEnv() };
}

/** Ghostty drops a progress state it has not heard about for about 15 seconds, and asks for an update at least once a second. */
const TERMINAL_PROGRESS_KEEPALIVE_MS = 1000;

export type TuiMode = "regular" | "fullscreen";

export interface TuiStopOptions {
	/** Leave renderer output in place for another TUI taking over the same terminal. */
	preserveScreen?: boolean;
	/**
	 * Fullscreen only: after leaving the alternate screen, write these frames to the main screen one at a time
	 * instead of the rendered document, so a long transcript never builds one frame. Ignored with `preserveScreen`.
	 */
	exitTranscript?: (width: number) => Iterable<RenderFrame>;
}

export interface TUI extends Component {
	readonly mode: TuiMode;
	children: Component[];
	terminal: Terminal;
	readonly fullRedraws: number;
	addChild(component: Component): void;
	removeChild(component: Component): void;
	clear(): void;
	getShowHardwareCursor(): boolean;
	setShowHardwareCursor(enabled: boolean): void;
	getClearOnShrink(): boolean;
	setClearOnShrink(enabled: boolean): void;
	getFocusedComponent(): Component | null;
	setFocus(component: Component | null): void;
	/** Replace current focus or an active overlay's eventual restore target. */
	retargetFocus(from: Component, to: Component | null): boolean;
	showOverlay(component: Component, options?: OverlayOptions): OverlayHandle;
	hideOverlay(): void;
	hasOverlay(): boolean;
	start(): void;
	stop(options?: TuiStopOptions): void;
	/**
	 * Report `status` to the terminal (OSC 7501) while started, again on each
	 * start and after any frame that draws an OSC 133 prompt mark;
	 * `undefined` clears a status that was sent.
	 */
	setProgramStatus(status: ProgramStatus | undefined): void;
	/**
	 * Report the command that resumes the program to the terminal (OSC 7577)
	 * while started, built with the current time on every write, again on each
	 * start; `undefined` clears a command that was sent. Stopping writes nothing:
	 * a terminal that ends keeps the record.
	 */
	setProgramResume(resume: ProgramResume | undefined): void;
	/**
	 * Report `cwd` to the terminal as the directory a new tab or split opens in
	 * (OSC 7, and OSC 9;9 where it is read) while started, again on each start;
	 * `undefined` and `stop()` report the process's own directory again in
	 * place of one that was reported, which a shell without integration never
	 * corrects.
	 */
	setWorkingDirectory(cwd: string | undefined): void;
	/**
	 * Show `progress` in the terminal (OSC 9;4) while started, rewritten every
	 * second (a terminal may drop a state it has not heard about) and on each
	 * start; `undefined` and `stop()` clear a state that was shown.
	 */
	setTerminalProgress(progress: TerminalProgress | undefined): void;
	renderNow(force?: boolean): void;
	requestRender(force?: boolean): void;
	suspendRendering(): RenderSuspensionLease;
	getRenderMetrics(): TuiRenderMetrics;
	resetRenderMetrics(): void;
	addInputListener(listener: TuiInputListener): () => void;
	removeInputListener(listener: TuiInputListener): void;
	onTerminalColorSchemeChange(listener: (scheme: TerminalColorScheme) => void): () => void;
	setTerminalColorSchemeNotifications(enabled: boolean): void;
	queryTerminalBackgroundColor(options: { timeoutMs: number }): Promise<RgbColor | undefined>;
	queryTerminalColorScheme(options: { timeoutMs: number }): Promise<TerminalColorScheme | undefined>;
}

export const VIEWPORT_TUI = Symbol.for("@hansjm10/volt-tui/viewport");

export interface ViewportTUI extends TUI {
	readonly [VIEWPORT_TUI]: true;
	setLayoutRoot(component: Component | undefined): void;
}

export function isViewportTUI(tui: TUI): tui is ViewportTUI {
	return (tui as Partial<ViewportTUI>)[VIEWPORT_TUI] === true;
}

export abstract class TuiBase extends Container implements TUI {
	abstract readonly mode: TuiMode;
	public terminal: Terminal;
	private focusedComponent: Component | null = null;
	private inputListeners = new Set<TuiInputListener>();

	private renderRequested = false;
	private forceRenderRequested = false;
	private immediateRenderScheduled = false;
	private renderTimer: NodeJS.Timeout | undefined;
	private renderSuspensions = new Set<symbol>();
	private lastRenderAt = 0;
	private static readonly MIN_RENDER_INTERVAL_MS = 16;
	private showHardwareCursor = process.env["VOLT_HARDWARE_CURSOR"] === "1";
	private clearOnShrink = process.env["VOLT_CLEAR_ON_SHRINK"] === "1";
	protected fullRedrawCount = 0;
	private renderFrameCount = 0;
	private generatedLineCount = 0;
	private renderWriteCount = 0;
	private renderByteCount = 0;
	protected stopped = false;
	private timedOutOsc11BackgroundReplies = 0;
	private pendingOsc11BackgroundQueries: PendingOsc11BackgroundQuery[] = [];
	private terminalColorSchemeListeners = new Set<(scheme: TerminalColorScheme) => void>();
	private terminalColorSchemeNotificationsEnabled = false;
	private terminalStarted = false;
	private programStatus: ProgramStatus | undefined;
	/** The OSC 7501 report last written, the clear included; none before the first. */
	private programStatusWritten: string | undefined;
	private programResume: ProgramResume | undefined;
	/** The OSC 7577 command last reported; none before the first and once cleared. */
	private programResumeWritten: ProgramResume | undefined;
	private workingDirectory: string | undefined;
	/** The directory last reported; none before the first, once the process's own was reported again, and while stopped. */
	private workingDirectoryWritten: string | undefined;
	/** The OSC 9;4 state to show while started. */
	private terminalProgress: TerminalProgress | undefined;
	/** The OSC 9;4 state the terminal shows; none before the first, once cleared, and while stopped. */
	private terminalProgressShown: TerminalProgress | undefined;
	/** Rewrites the shown state while there is one. */
	private terminalProgressKeepalive: NodeJS.Timeout | undefined;
	private previousTerminalDeviceAttributes: ((attributes: readonly number[]) => void) | undefined;
	private readonly terminalDeviceAttributesHandler = (attributes: readonly number[]): void => {
		const capabilitiesChanged = applyDeviceAttributes(attributes);
		this.previousTerminalDeviceAttributes?.call(this.terminal, attributes);
		if (!capabilitiesChanged) return;
		this.onTerminalCapabilitiesChanged();
		this.queryCellSize();
		this.invalidate();
		this.requestRender(true);
	};
	protected readonly logDirectory: string;

	// Overlay stack for modal components rendered on top of base content
	private focusOrderCounter = 0;
	private overlayStack: OverlayStackEntry[] = [];

	get hasOverlayEntries(): boolean {
		return this.overlayStack.length > 0;
	}
	private overlayFocusRestore: OverlayFocusRestoreState = { status: "inactive" };

	constructor(terminal: Terminal, showHardwareCursor?: boolean, logDirectory?: string) {
		super();
		this.terminal = terminal;
		this.logDirectory =
			logDirectory ?? process.env["VOLT_CODING_AGENT_DIR"] ?? path.join(os.homedir(), ".volt", "agent");
		if (showHardwareCursor !== undefined) {
			this.showHardwareCursor = showHardwareCursor;
		}
	}

	/** A deferred attempt schedules its own retry and does not complete a frame. */
	protected shouldDeferRender(): boolean {
		return false;
	}

	protected abstract doRender(): void;

	protected resetRenderState(): void {}

	protected invalidateScreenSize(): void {}

	protected beforeTerminalStart(): void {}

	protected afterTerminalStart(): void {}

	protected beforeTerminalStop(_options: TuiStopOptions): void {}

	protected afterTerminalStop(_options: TuiStopOptions): void {}

	protected onTerminalCapabilitiesChanged(): void {}

	get fullRedraws(): number {
		return this.fullRedrawCount;
	}

	getRenderMetrics(): TuiRenderMetrics {
		return {
			frames: this.renderFrameCount,
			fullRedraws: this.fullRedrawCount,
			generatedLines: this.generatedLineCount,
			terminalWrites: this.renderWriteCount,
			terminalBytes: this.renderByteCount,
		};
	}

	resetRenderMetrics(): void {
		this.renderFrameCount = 0;
		this.generatedLineCount = 0;
		this.renderWriteCount = 0;
		this.renderByteCount = 0;
		this.fullRedrawCount = 0;
	}

	protected recordGeneratedLines(count: number): void {
		this.generatedLineCount += count;
	}

	protected renderStatusSequence(data: string): string | undefined {
		// A terminal drops working and blocked records at a new prompt (OSC 133 A): restate the status in the same write.
		if (this.programStatus !== undefined && OSC133_PROMPT_MARK.test(data)) {
			return programStatusSequence(this.programStatus);
		}
		return undefined;
	}

	protected writeRenderBuffer(data: string): void {
		const sequence = this.renderStatusSequence(data);
		if (sequence !== undefined) {
			data += sequence;
			this.programStatusWritten = sequence;
		}
		this.renderWriteCount++;
		this.renderByteCount += Buffer.byteLength(data);
		const profile = tuiProfiles.get(this.terminal);
		const start = profile ? performance.now() : 0;
		this.terminal.write(data);
		profile?.wrote(start);
	}

	getShowHardwareCursor(): boolean {
		return this.showHardwareCursor;
	}

	setShowHardwareCursor(enabled: boolean): void {
		if (this.showHardwareCursor === enabled) return;
		this.showHardwareCursor = enabled;
		if (!enabled) {
			this.terminal.hideCursor();
		}
		this.requestRender();
	}

	getClearOnShrink(): boolean {
		return this.clearOnShrink;
	}

	/**
	 * Set whether to trigger full re-render when content shrinks.
	 * When true (default), empty rows are cleared when content shrinks.
	 * When false, empty rows remain (reduces redraws on slower terminals).
	 */
	setClearOnShrink(enabled: boolean): void {
		this.clearOnShrink = enabled;
	}

	getFocusedComponent(): Component | null {
		return this.focusedComponent;
	}

	setFocus(component: Component | null): void {
		this.setFocusInternal({ component, overlayFocusRestore: "clear" });
	}

	/**
	 * Replace focus without interrupting a capturing overlay. Returns true when
	 * the current focus or its active overlay restore chain referenced `from`.
	 */
	retargetFocus(from: Component, to: Component | null): boolean {
		if (this.focusedComponent === from) {
			this.setFocus(to);
			return true;
		}

		const retargetOverlayChain = (start: Component | null): boolean => {
			const visited = new Set<Component>();
			let current = start;
			while (current && !visited.has(current)) {
				visited.add(current);
				const overlay = this.overlayStack.find((entry) => entry.component === current);
				if (!overlay) return false;
				if (overlay.preFocus === from) {
					overlay.preFocus = to;
					return true;
				}
				current = overlay.preFocus;
			}
			return false;
		};

		if (retargetOverlayChain(this.focusedComponent)) return true;
		const restoreState = this.getVisibleOverlayFocusRestore();
		if (restoreState.status === "inactive") return false;
		if (restoreState.status === "blocked" && restoreState.resume.status === "focus-target") {
			if (restoreState.resume.target === from) {
				restoreState.resume.target = to;
				return true;
			}
		}
		return retargetOverlayChain(restoreState.overlay.component);
	}

	private setFocusInternal({
		component,
		overlayFocusRestore,
	}: {
		component: Component | null;
		overlayFocusRestore: OverlayFocusRestorePolicy;
	}): void {
		const previousFocus = this.focusedComponent;
		let nextFocus = component;
		const previousFocusedOverlay = previousFocus
			? this.overlayStack.find((entry) => entry.component === previousFocus && this.isOverlayVisible(entry))
			: undefined;
		const nextFocusIsOverlay = nextFocus ? this.overlayStack.some((entry) => entry.component === nextFocus) : false;
		const restoreState = this.getVisibleOverlayFocusRestore();
		if (nextFocus && !nextFocusIsOverlay) {
			if (restoreState.status === "blocked" && restoreState.blockedBy === previousFocus) {
				if (restoreState.resume.status === "focus-target" || !this.isComponentMounted(restoreState.blockedBy)) {
					nextFocus = this.resolveBlockedOverlayFocusResume(restoreState);
				} else {
					this.overlayFocusRestore = {
						status: "blocked",
						overlay: restoreState.overlay,
						blockedBy: nextFocus,
						resume: restoreState.resume,
					};
				}
			} else if (
				previousFocusedOverlay &&
				restoreState.status !== "inactive" &&
				restoreState.overlay === previousFocusedOverlay &&
				!this.isOverlayFocusAncestor(previousFocusedOverlay, nextFocus)
			) {
				this.overlayFocusRestore = {
					status: "blocked",
					overlay: previousFocusedOverlay,
					blockedBy: nextFocus,
					resume: { status: "restore-overlay" },
				};
			}
		} else if (nextFocus === null) {
			if (restoreState.status === "blocked" && restoreState.blockedBy === previousFocus) {
				nextFocus = this.resolveBlockedOverlayFocusResume(restoreState);
			} else if (overlayFocusRestore === "clear") {
				this.clearOverlayFocusRestore();
			}
		}

		if (isFocusable(this.focusedComponent)) {
			this.focusedComponent.focused = false;
		}

		this.focusedComponent = nextFocus;

		if (isFocusable(nextFocus)) {
			nextFocus.focused = true;
		}

		const focusedOverlay = nextFocus
			? this.overlayStack.find((entry) => entry.component === nextFocus && this.isOverlayVisible(entry))
			: undefined;
		if (focusedOverlay) {
			this.overlayFocusRestore = { status: "eligible", overlay: focusedOverlay };
		}
	}

	private clearOverlayFocusRestore(): void {
		this.overlayFocusRestore = { status: "inactive" };
	}

	private clearOverlayFocusRestoreFor(overlay: OverlayStackEntry): void {
		if (this.overlayFocusRestore.status !== "inactive" && this.overlayFocusRestore.overlay === overlay) {
			this.clearOverlayFocusRestore();
		}
	}

	private resolveBlockedOverlayFocusResume(restoreState: BlockedOverlayFocusRestoreState): Component | null {
		if (restoreState.resume.status === "restore-overlay") return restoreState.overlay.component;
		this.clearOverlayFocusRestore();
		return restoreState.resume.target;
	}

	private getVisibleOverlayFocusRestore(): OverlayFocusRestoreState {
		const restoreState = this.overlayFocusRestore;
		if (restoreState.status === "inactive") return restoreState;
		if (!this.overlayStack.includes(restoreState.overlay) || !this.isOverlayVisible(restoreState.overlay)) {
			return { status: "inactive" };
		}
		return restoreState;
	}

	private isOverlayFocusAncestor(entry: OverlayStackEntry, component: Component): boolean {
		const visited = new Set<Component>();
		let current = entry.preFocus;
		while (current && !visited.has(current)) {
			visited.add(current);
			if (current === component) return true;
			current = this.overlayStack.find((overlay) => overlay.component === current)?.preFocus ?? null;
		}
		return false;
	}

	private retargetOverlayPreFocus(removed: OverlayStackEntry): void {
		for (const overlay of this.overlayStack) {
			if (overlay !== removed && overlay.preFocus === removed.component) {
				overlay.preFocus = removed.preFocus;
			}
		}
	}

	protected getMountedRoots(): readonly Component[] {
		return this.children;
	}

	private isComponentMounted(component: Component): boolean {
		return this.getMountedRoots().some((child) => this.containsComponent(child, component));
	}

	private containsComponent(root: Component, target: Component): boolean {
		if (root === target) return true;
		if (!(root instanceof Container)) return false;
		return root.children.some((child) => this.containsComponent(child, target));
	}

	/**
	 * Show an overlay component with configurable positioning and sizing.
	 * Returns a handle to control the overlay's visibility.
	 */
	showOverlay(component: Component, options?: OverlayOptions): OverlayHandle {
		const entry: OverlayStackEntry = {
			component,
			...(options === undefined ? {} : { options }),
			preFocus: this.focusedComponent,
			hidden: false,
			focusOrder: ++this.focusOrderCounter,
		};
		this.overlayStack.push(entry);
		// Only focus if overlay is actually visible
		if (!options?.nonCapturing && this.isOverlayVisible(entry)) {
			this.setFocus(component);
		}
		this.terminal.hideCursor();
		this.requestRender();

		// Return handle for controlling this overlay
		return {
			hide: () => {
				const index = this.overlayStack.indexOf(entry);
				if (index !== -1) {
					this.clearOverlayFocusRestoreFor(entry);
					this.retargetOverlayPreFocus(entry);
					this.overlayStack.splice(index, 1);
					// Restore focus if this overlay had focus
					if (this.focusedComponent === component) {
						const topVisible = this.getTopmostVisibleOverlay();
						this.setFocus(topVisible?.component ?? entry.preFocus);
					}
					if (this.overlayStack.length === 0) this.terminal.hideCursor();
					this.requestRender();
				}
			},
			setHidden: (hidden: boolean) => {
				if (entry.hidden === hidden) return;
				entry.hidden = hidden;
				// Update focus when hiding/showing
				if (hidden) {
					this.clearOverlayFocusRestoreFor(entry);
					// If this overlay had focus, move focus to next visible or preFocus
					if (this.focusedComponent === component) {
						const topVisible = this.getTopmostVisibleOverlay();
						this.setFocus(topVisible?.component ?? entry.preFocus);
					}
				} else {
					// Restore focus to this overlay when showing (if it's actually visible)
					if (!options?.nonCapturing && this.isOverlayVisible(entry)) {
						entry.focusOrder = ++this.focusOrderCounter;
						this.setFocus(component);
					}
				}
				this.requestRender();
			},
			isHidden: () => entry.hidden,
			focus: () => {
				if (!this.overlayStack.includes(entry) || !this.isOverlayVisible(entry)) return;
				entry.focusOrder = ++this.focusOrderCounter;
				this.setFocus(component);
				this.requestRender();
			},
			unfocus: (unfocusOptions) => {
				const isFocused = this.focusedComponent === component;
				const restoreState = this.overlayFocusRestore;
				const hasPendingRestore = restoreState.status !== "inactive" && restoreState.overlay === entry;
				if (!isFocused && !hasPendingRestore) return;
				if (
					restoreState.status === "blocked" &&
					restoreState.overlay === entry &&
					this.focusedComponent === restoreState.blockedBy
				) {
					if (unfocusOptions) {
						this.overlayFocusRestore = {
							status: "blocked",
							overlay: entry,
							blockedBy: restoreState.blockedBy,
							resume: { status: "focus-target", target: unfocusOptions.target },
						};
					} else {
						this.clearOverlayFocusRestore();
					}
					this.requestRender();
					return;
				}
				this.clearOverlayFocusRestoreFor(entry);
				if (isFocused || unfocusOptions) {
					const topVisible = this.getTopmostVisibleOverlay();
					const fallbackTarget = topVisible && topVisible !== entry ? topVisible.component : entry.preFocus;
					this.setFocus(unfocusOptions ? unfocusOptions.target : fallbackTarget);
				}
				this.requestRender();
			},
			isFocused: () => this.focusedComponent === component,
		};
	}

	/** Hide the topmost overlay and restore previous focus. */
	hideOverlay(): void {
		const overlay = this.overlayStack[this.overlayStack.length - 1];
		if (!overlay) return;
		this.clearOverlayFocusRestoreFor(overlay);
		this.retargetOverlayPreFocus(overlay);
		this.overlayStack.pop();
		if (this.focusedComponent === overlay.component) {
			// Find topmost visible overlay, or fall back to preFocus
			const topVisible = this.getTopmostVisibleOverlay();
			this.setFocus(topVisible?.component ?? overlay.preFocus);
		}
		if (this.overlayStack.length === 0) this.terminal.hideCursor();
		this.requestRender();
	}

	/** Check if there are any visible overlays */
	hasOverlay(): boolean {
		return this.overlayStack.some((o) => this.isOverlayVisible(o));
	}

	/** Check if the focused component is a visible overlay */
	protected isOverlayFocused(): boolean {
		return this.overlayStack.some(
			(entry) => entry.component === this.focusedComponent && this.isOverlayVisible(entry),
		);
	}

	/** A visible overlay takes the pointer only while focused and in front of every visible overlay. */
	protected focusedOverlay(overlays?: ReadonlyMap<object, CommittedOverlay>) {
		const front = this.getTopmostVisibleOverlay(true);
		if (!front || front.options?.nonCapturing || front.component !== this.focusedComponent) return;
		return {
			component: front.component,
			isPopup: front.options?.popup !== undefined,
			onDismiss: front.options?.popup?.onDismiss ?? front.options?.onDismiss,
			onWheel: front.options?.popup?.onWheel ?? front.options?.onWheel,
			committed: overlays?.get(front),
		};
	}

	/** Check if an overlay entry is currently visible */
	private isOverlayVisible(entry: OverlayStackEntry): boolean {
		if (entry.hidden) return false;
		if (entry.options?.visible) {
			return entry.options.visible(this.terminal.columns, this.terminal.rows);
		}
		return true;
	}

	/** Find the visual-frontmost visible overlay, normally only among those that take focus. */
	private getTopmostVisibleOverlay(includeNonCapturing = false): OverlayStackEntry | undefined {
		let topmost: OverlayStackEntry | undefined;
		for (const overlay of this.overlayStack) {
			if ((!includeNonCapturing && overlay.options?.nonCapturing) || !this.isOverlayVisible(overlay)) continue;
			if (!topmost || overlay.focusOrder > topmost.focusOrder) {
				topmost = overlay;
			}
		}
		return topmost;
	}

	override invalidate(): void {
		for (const root of this.getMountedRoots()) root.invalidate();
		for (const overlay of this.overlayStack) overlay.component.invalidate();
	}

	start(): void {
		this.stopped = false;
		// Cached image lines can depend on terminal-side preparation cleared by stop().
		this.invalidate();
		this.previousTerminalDeviceAttributes = this.terminal.onDeviceAttributes;
		this.terminal.onDeviceAttributes = this.terminalDeviceAttributesHandler;
		this.beforeTerminalStart();
		this.terminal.start(
			(data) => this.handleTerminalInput(data),
			() => {
				this.invalidateScreenSize();
				this.requestRender();
			},
		);
		this.afterTerminalStart();
		if (this.mode === "regular") this.terminal.hideCursor();
		if (this.terminalColorSchemeNotificationsEnabled) {
			this.terminal.write("\x1b[?2031h");
		}
		this.terminalStarted = true;
		// While stopped, a shell prompt or another program may have replaced the record.
		this.writeProgramStatus(true);
		// While stopped, another program the shell ran may have replaced the record.
		this.writeProgramResume(true);
		// Stopping reported the process's own directory again.
		this.writeWorkingDirectory();
		// Stopping cleared the progress state; show it again.
		if (this.terminalProgress !== undefined) this.showTerminalProgress();
		this.queryCellSize();
		const { VOLT_TUI_PROFILE } = process.env;
		if (VOLT_TUI_PROFILE === "1" && !this.stopped && !tuiProfiles.has(this.terminal)) {
			tuiProfiles.set(this.terminal, new TuiProfile(this, this.logDirectory));
		}
		this.requestRender();
	}

	addInputListener(listener: TuiInputListener): () => void {
		this.inputListeners.add(listener);
		return () => {
			this.inputListeners.delete(listener);
		};
	}

	removeInputListener(listener: TuiInputListener): void {
		this.inputListeners.delete(listener);
	}

	onTerminalColorSchemeChange(listener: (scheme: TerminalColorScheme) => void): () => void {
		this.terminalColorSchemeListeners.add(listener);
		return () => {
			this.terminalColorSchemeListeners.delete(listener);
		};
	}

	setTerminalColorSchemeNotifications(enabled: boolean): void {
		if (this.terminalColorSchemeNotificationsEnabled === enabled) {
			return;
		}
		this.terminalColorSchemeNotificationsEnabled = enabled;
		if (!this.stopped) {
			this.terminal.write(enabled ? "\x1b[?2031h" : "\x1b[?2031l");
		}
	}

	private queryCellSize(): void {
		// Only query if terminal supports images (cell size is only used for image rendering)
		if (!getCapabilities().images) {
			return;
		}
		// Query terminal for cell size in pixels: CSI 16 t
		// Response format: CSI 6 ; height ; width t
		this.terminal.write("\x1b[16t");
	}

	setProgramResume(resume: ProgramResume | undefined): void {
		this.programResume = resume;
		this.writeProgramResume(false);
	}

	/** Report the command when it changed since the last report, or when `restate`; a clear only after a report. */
	private writeProgramResume(restate: boolean): void {
		if (!this.terminalStarted) return;
		const resume = this.programResume;
		const written = this.programResumeWritten;
		const ownership = { pid: process.pid, time: Math.floor(Date.now() / 1000) };
		if (resume !== undefined) {
			const unchanged =
				written !== undefined &&
				written.token === resume.token &&
				written.cwd === resume.cwd &&
				written.argv.length === resume.argv.length &&
				written.argv.every((arg, index) => arg === resume.argv[index]);
			if (!restate && unchanged) return;
			this.programResumeWritten = resume;
			this.terminal.write(
				programResumeSequence({ ...ownership, token: resume.token, argv: resume.argv, cwd: resume.cwd }),
			);
			return;
		}
		if (written === undefined) return;
		this.programResumeWritten = undefined;
		this.terminal.write(programResumeSequence({ ...ownership, token: written.token, clear: true }));
	}

	setWorkingDirectory(cwd: string | undefined): void {
		this.workingDirectory = cwd;
		this.writeWorkingDirectory();
	}

	/** Report the directory when it differs from the last report; without one, the process's own in place of a report. */
	private writeWorkingDirectory(): void {
		if (!this.terminalStarted) return;
		const cwd = this.workingDirectory;
		if (cwd === this.workingDirectoryWritten) return;
		if (cwd === undefined) {
			this.restoreWorkingDirectory();
			return;
		}
		this.workingDirectoryWritten = cwd;
		this.terminal.write(workingDirectorySequence(cwd, workingDirectoryContext()));
	}

	/** Report the process's own directory again in place of one that was reported. */
	private restoreWorkingDirectory(): void {
		if (this.workingDirectoryWritten === undefined) return;
		this.workingDirectoryWritten = undefined;
		this.terminal.write(workingDirectorySequence(process.cwd(), workingDirectoryContext()));
	}

	setProgramStatus(status: ProgramStatus | undefined): void {
		this.programStatus = status;
		this.writeProgramStatus(false);
	}

	/** Write the status when it changed since the last report, or when `restate`; a clear only after a status was sent. */
	private writeProgramStatus(restate: boolean): void {
		if (!this.terminalStarted) return;
		const written = this.programStatusWritten;
		let sequence: string;
		if (this.programStatus !== undefined) {
			sequence = programStatusSequence(this.programStatus);
			if (!restate && sequence === written) return;
		} else {
			if (written === undefined || written === PROGRAM_STATUS_CLEAR) return;
			sequence = PROGRAM_STATUS_CLEAR;
		}
		this.programStatusWritten = sequence;
		this.terminal.write(sequence);
	}

	setTerminalProgress(progress: TerminalProgress | undefined): void {
		this.terminalProgress = progress;
		if (this.terminalStarted && progress !== this.terminalProgressShown) this.showTerminalProgress();
	}

	/** Write the state to show (a clear when there is none) and keep it alive while there is one. */
	private showTerminalProgress(): void {
		const progress = this.terminalProgress;
		this.terminalProgressShown = progress;
		this.terminal.write(terminalProgressSequence(progress));
		if (progress === undefined) {
			this.stopTerminalProgressKeepalive();
		} else if (this.terminalProgressKeepalive === undefined) {
			this.terminalProgressKeepalive = setInterval(() => {
				this.terminal.write(terminalProgressSequence(this.terminalProgress));
			}, TERMINAL_PROGRESS_KEEPALIVE_MS);
			this.terminalProgressKeepalive.unref();
		}
	}

	private stopTerminalProgressKeepalive(): void {
		clearInterval(this.terminalProgressKeepalive);
		this.terminalProgressKeepalive = undefined;
	}

	stop(options: TuiStopOptions = {}): void {
		if (this.stopped) return;
		this.stopped = true;
		this.terminalStarted = false;
		tuiProfiles.get(this.terminal)?.stop();
		this.renderRequested = false;
		this.forceRenderRequested = false;
		this.cancelRenderTimer();
		for (const query of this.pendingOsc11BackgroundQueries.splice(0)) {
			this.settleOsc11BackgroundQuery(query, undefined);
		}
		this.timedOutOsc11BackgroundReplies = 0;
		try {
			// No progress state outlives the TUI: nothing would clear it. The next start shows it again.
			this.stopTerminalProgressKeepalive();
			if (this.terminalProgressShown !== undefined) {
				this.terminalProgressShown = undefined;
				this.terminal.write(terminalProgressSequence(undefined));
			}
			if (this.terminalColorSchemeNotificationsEnabled) {
				this.terminal.write("\x1b[?2031l");
			}
			// The shell (or the next program) runs in the process's directory, not the reported one. The next start reports it
			// again.
			this.restoreWorkingDirectory();
			this.beforeTerminalStop(options);
			this.terminal.showCursor();
			this.terminal.stop();
			if (this.terminal.onDeviceAttributes === this.terminalDeviceAttributesHandler) {
				if (this.previousTerminalDeviceAttributes) {
					this.terminal.onDeviceAttributes = this.previousTerminalDeviceAttributes;
				} else {
					delete this.terminal.onDeviceAttributes;
				}
			}
			this.previousTerminalDeviceAttributes = undefined;
			this.afterTerminalStop(options);
		} finally {
			clearPreparedImages();
		}
	}

	renderNow(force = false): void {
		if (this.stopped) return;
		this.renderRequested = true;
		if (force) this.forceRenderRequested = true;
		if (this.renderSuspensions.size > 0) return;
		this.executeRender();
	}

	requestRender(force = false): void {
		if (this.stopped) return;
		const alreadyRequested = this.renderRequested;
		this.renderRequested = true;
		if (force) this.forceRenderRequested = true;
		if (this.renderSuspensions.size > 0) return;
		if (force) {
			this.requestImmediateRender();
			return;
		}
		if (alreadyRequested) return;
		process.nextTick(() => this.scheduleRender());
	}

	suspendRendering(): RenderSuspensionLease {
		const token = Symbol("render-suspension");
		this.renderSuspensions.add(token);
		this.cancelRenderTimer();

		let released = false;
		return {
			release: () => {
				if (released) return;
				released = true;
				this.renderSuspensions.delete(token);
				if (this.renderSuspensions.size === 0) this.scheduleRequestedRender();
			},
		};
	}

	private executeRender(): void {
		if (this.stopped || this.renderSuspensions.size > 0 || !this.renderRequested) return;
		this.cancelRenderTimer();
		if (this.forceRenderRequested) this.resetRenderState();
		this.renderRequested = false;
		this.forceRenderRequested = false;
		if (this.shouldDeferRender()) return;
		this.lastRenderAt = performance.now();
		this.renderFrameCount++;
		this.doRender();
		tuiProfiles.get(this.terminal)?.rendered(this.lastRenderAt);
		if (this.renderRequested) this.scheduleRequestedRender();
	}

	private requestImmediateRender(): void {
		this.cancelRenderTimer();
		this.renderRequested = true;
		if (this.immediateRenderScheduled) return;
		this.immediateRenderScheduled = true;
		process.nextTick(() => {
			this.immediateRenderScheduled = false;
			if (this.stopped || this.renderSuspensions.size > 0 || !this.renderRequested) return;
			// A previously queued scheduleRender() can create a timer before this
			// callback runs. User input must preempt that throttled frame.
			this.cancelRenderTimer();
			this.executeRender();
		});
	}

	private cancelRenderTimer(): void {
		if (!this.renderTimer) return;
		clearTimeout(this.renderTimer);
		this.renderTimer = undefined;
	}

	private scheduleRequestedRender(): void {
		if (this.stopped || this.renderSuspensions.size > 0 || !this.renderRequested) return;
		if (this.forceRenderRequested) {
			this.requestImmediateRender();
			return;
		}
		process.nextTick(() => this.scheduleRender());
	}

	private scheduleRender(): void {
		if (this.forceRenderRequested) {
			this.requestImmediateRender();
			return;
		}
		if (this.stopped || this.renderSuspensions.size > 0 || this.renderTimer || !this.renderRequested) return;
		const elapsed = performance.now() - this.lastRenderAt;
		const delay = Math.max(0, TuiBase.MIN_RENDER_INTERVAL_MS - elapsed);
		this.renderTimer = setTimeout(() => {
			this.renderTimer = undefined;
			if (this.stopped || this.renderSuspensions.size > 0 || !this.renderRequested) return;
			if (this.forceRenderRequested) {
				this.requestImmediateRender();
				return;
			}
			this.executeRender();
		}, delay);
	}

	private handleTerminalInput(data: string): void {
		if (this.consumeOsc11BackgroundResponse(data)) {
			return;
		}
		if (this.consumeTerminalColorSchemeReport(data)) {
			return;
		}

		if (this.inputListeners.size > 0) {
			let current = data;
			for (const listener of this.inputListeners) {
				const result = listener(current);
				if (result?.consume) {
					return;
				}
				if (result?.data !== undefined) {
					current = result.data;
				}
			}
			if (current.length === 0) {
				return;
			}
			data = current;
		}

		// Consume terminal cell size responses without blocking unrelated input.
		if (this.consumeCellSizeResponse(data)) {
			return;
		}

		// If focused component is an overlay, verify it's still visible
		// (visibility can change due to terminal resize or visible() callback)
		const focusedOverlay = this.overlayStack.find((o) => o.component === this.focusedComponent);
		if (focusedOverlay && !this.isOverlayVisible(focusedOverlay)) {
			// Focused overlay is no longer visible, redirect to topmost visible overlay
			const topVisible = this.getTopmostVisibleOverlay();
			if (topVisible) {
				this.setFocus(topVisible.component);
			} else {
				this.setFocusInternal({ component: focusedOverlay.preFocus, overlayFocusRestore: "preserve" });
			}
		}

		const focusIsOverlay = this.overlayStack.some((o) => o.component === this.focusedComponent);
		if (!focusIsOverlay) {
			const restoreState = this.getVisibleOverlayFocusRestore();
			if (restoreState.status === "eligible") {
				this.setFocus(restoreState.overlay.component);
			} else if (restoreState.status === "blocked" && restoreState.blockedBy !== this.focusedComponent) {
				if (restoreState.resume.status === "restore-overlay") {
					this.setFocus(restoreState.overlay.component);
				} else {
					this.clearOverlayFocusRestore();
					this.setFocus(restoreState.resume.target);
				}
			}
		}

		// Pass input to focused component (including Ctrl+C)
		// The focused component can decide how to handle Ctrl+C
		if (this.focusedComponent?.handleInput) {
			// Filter out key release events unless component opts in
			if (isKeyRelease(data) && !this.focusedComponent.wantsKeyRelease) {
				return;
			}
			tuiProfiles.get(this.terminal)?.input();
			this.focusedComponent.handleInput(data);
			// Keyboard input is latency-sensitive. Avoid the throttled timer path,
			// where even setTimeout(0) can take a full 16 ms tick on Windows.
			this.requestImmediateRender();
		}
	}

	private consumeOsc11BackgroundResponse(data: string): boolean {
		if (this.pendingOsc11BackgroundQueries.length === 0 && this.timedOutOsc11BackgroundReplies <= 0) {
			return false;
		}
		if (!isOsc11BackgroundColorResponse(data)) return false;

		const query = this.pendingOsc11BackgroundQueries.shift();
		if (!query) {
			this.timedOutOsc11BackgroundReplies -= 1;
			return true;
		}

		const rgb = parseOsc11BackgroundColor(data);
		if (rgb) setTerminalBackgroundColor([rgb.r, rgb.g, rgb.b]);
		if (!query.settled) this.settleOsc11BackgroundQuery(query, rgb);
		return true;
	}

	private settleOsc11BackgroundQuery(query: PendingOsc11BackgroundQuery, rgb: RgbColor | undefined): void {
		query.settled = true;
		if (query.timer) {
			clearTimeout(query.timer);
			query.timer = undefined;
		}
		query.resolve?.(rgb);
		query.resolve = undefined;
	}

	private consumeTerminalColorSchemeReport(data: string): boolean {
		const scheme = parseTerminalColorSchemeReport(data);
		if (!scheme) {
			return false;
		}

		for (const listener of this.terminalColorSchemeListeners) {
			listener(scheme);
		}
		return true;
	}

	private consumeCellSizeResponse(data: string): boolean {
		// Response format: ESC [ 6 ; height ; width t
		const match = data.match(/^\x1b\[6;(\d+);(\d+)t$/);
		if (!match) {
			return false;
		}

		const heightValue = match[1];
		const widthValue = match[2];
		if (heightValue === undefined || widthValue === undefined) return false;
		const heightPx = parseInt(heightValue, 10);
		const widthPx = parseInt(widthValue, 10);
		if (heightPx <= 0 || widthPx <= 0) {
			return true;
		}

		setCellDimensions({ widthPx, heightPx });
		// Invalidate all components so images re-render with correct dimensions.
		this.invalidate();
		this.requestRender();
		return true;
	}

	/**
	 * Resolve overlay layout from options.
	 * Returns { width, row, col, maxHeight } for rendering.
	 */
	private resolveOverlayLayout(
		options: OverlayOptions | undefined,
		overlayHeight: number,
		termWidth: number,
		termHeight: number,
		contentWidth?: number,
	): { width: number; row: number; col: number; maxHeight: number | undefined } {
		const opt = options ?? {};

		// Parse margin (clamp to non-negative)
		const margin =
			typeof opt.margin === "number"
				? { top: opt.margin, right: opt.margin, bottom: opt.margin, left: opt.margin }
				: (opt.margin ?? {});
		const marginTop = Math.max(0, margin.top ?? 0);
		const marginRight = Math.max(0, margin.right ?? 0);
		const marginBottom = Math.max(0, margin.bottom ?? 0);
		const marginLeft = Math.max(0, margin.left ?? 0);

		// Available space after margins
		const availWidth = Math.max(1, termWidth - marginLeft - marginRight);
		const availHeight = Math.max(1, termHeight - marginTop - marginBottom);

		// === Resolve width ===
		let width = parseSizeValue(opt.width, termWidth) ?? Math.min(80, availWidth);
		// Apply minWidth
		if (opt.minWidth !== undefined) {
			width = Math.max(width, opt.minWidth);
		}
		// Clamp to available space
		width = Math.max(1, Math.min(width, availWidth));
		if (contentWidth !== undefined && opt.fitContentWidth) {
			const minWidth = Math.max(1, Math.min(opt.minWidth ?? 1, width));
			width = Math.max(minWidth, Math.min(width, Math.ceil(contentWidth)));
		}

		// === Resolve maxHeight ===
		let maxHeight = parseSizeValue(opt.maxHeight, termHeight);
		// Clamp to available space
		if (maxHeight !== undefined) {
			maxHeight = Math.max(1, Math.min(maxHeight, availHeight));
		}

		// Effective overlay height (may be clamped by maxHeight)
		const effectiveHeight = maxHeight !== undefined ? Math.min(overlayHeight, maxHeight) : overlayHeight;

		// === Resolve position ===
		let row: number;
		let col: number;

		if (opt.row !== undefined) {
			if (typeof opt.row === "string") {
				// Percentage: 0% = top, 100% = bottom (overlay stays within bounds)
				const match = opt.row.match(/^(\d+(?:\.\d+)?)%$/);
				const percentage = match?.[1];
				if (percentage !== undefined) {
					const maxRow = Math.max(0, availHeight - effectiveHeight);
					const percent = parseFloat(percentage) / 100;
					row = marginTop + Math.floor(maxRow * percent);
				} else {
					// Invalid format, fall back to center
					row = this.resolveAnchorRow("center", effectiveHeight, availHeight, marginTop);
				}
			} else {
				// Absolute row position
				row = opt.row;
			}
		} else {
			// Anchor-based (default: center)
			const anchor = opt.anchor ?? "center";
			row = this.resolveAnchorRow(anchor, effectiveHeight, availHeight, marginTop);
		}

		if (opt.col !== undefined) {
			if (typeof opt.col === "string") {
				// Percentage: 0% = left, 100% = right (overlay stays within bounds)
				const match = opt.col.match(/^(\d+(?:\.\d+)?)%$/);
				const percentage = match?.[1];
				if (percentage !== undefined) {
					const maxCol = Math.max(0, availWidth - width);
					const percent = parseFloat(percentage) / 100;
					col = marginLeft + Math.floor(maxCol * percent);
				} else {
					// Invalid format, fall back to center
					col = this.resolveAnchorCol("center", width, availWidth, marginLeft);
				}
			} else {
				// Absolute column position
				col = opt.col;
			}
		} else {
			// Anchor-based (default: center)
			const anchor = opt.anchor ?? "center";
			col = this.resolveAnchorCol(anchor, width, availWidth, marginLeft);
		}

		// Apply offsets
		if (opt.offsetY !== undefined) row += opt.offsetY;
		if (opt.offsetX !== undefined) col += opt.offsetX;

		// Clamp to terminal bounds (respecting margins)
		row = Math.max(marginTop, Math.min(row, termHeight - marginBottom - effectiveHeight));
		col = Math.max(marginLeft, Math.min(col, termWidth - marginRight - width));

		return { width, row, col, maxHeight };
	}

	private resolveAnchorRow(anchor: OverlayAnchor, height: number, availHeight: number, marginTop: number): number {
		switch (anchor) {
			case "top-left":
			case "top-center":
			case "top-right":
				return marginTop;
			case "bottom-left":
			case "bottom-center":
			case "bottom-right":
				return marginTop + availHeight - height;
			case "left-center":
			case "center":
			case "right-center":
				return marginTop + Math.floor((availHeight - height) / 2);
		}
	}

	private resolveAnchorCol(anchor: OverlayAnchor, width: number, availWidth: number, marginLeft: number): number {
		switch (anchor) {
			case "top-left":
			case "left-center":
			case "bottom-left":
				return marginLeft;
			case "top-right":
			case "right-center":
			case "bottom-right":
				return marginLeft + availWidth - width;
			case "top-center":
			case "center":
			case "bottom-center":
				return marginLeft + Math.floor((availWidth - width) / 2);
		}
	}

	/** Composite all overlays into a frame (sorted by focusOrder, higher = on top). */
	protected compositeOverlays(
		frame: RenderFrame,
		termWidth: number,
		termHeight: number,
		root?: LayoutBox & Partial<FrameTargets>,
	): RenderFrame {
		if (this.overlayStack.length === 0) return frame;
		const result = [...frame.lines];
		let images = frame.images.map((image) => ({ ...image }));

		// Pre-render all visible overlays and calculate positions
		const rendered: {
			overlayFrame: RenderFrame;
			row: number;
			col: number;
			w: number;
		}[] = [];
		let minLinesNeeded = result.length;

		const visibleEntries = this.overlayStack.filter((entry) => this.isOverlayVisible(entry));
		visibleEntries.sort((a, b) => a.focusOrder - b.focusOrder);
		for (const entry of visibleEntries) {
			const { component, options } = entry;

			let layout = options;
			const popup = root && options?.popup;
			if (popup) {
				const anchor = popup.anchor();
				const find = (box: LayoutBox): LayoutRect | undefined => {
					if (box.component === anchor) return box.clip;
					for (const child of box.children) {
						const match = find(child);
						if (match) return match;
					}
					return undefined;
				};
				const rect = find(root);
				if (!rect || !rect.width || !rect.height || rect.y <= 0) {
					popup.onDismiss();
					continue;
				}
				layout = {
					...(options.width !== undefined && { width: options.width }),
					...(options.minWidth !== undefined && { minWidth: options.minWidth }),
					...(options.fitContentWidth !== undefined && { fitContentWidth: options.fitContentWidth }),
					maxHeight: options.maxHeight ?? rect.y,
					anchor: "bottom-right",
					margin: { left: rect.x, right: termWidth - rect.x - rect.width, bottom: termHeight - rect.y },
				};
			}
			const { width, maxHeight } = this.resolveOverlayLayout(layout, 0, termWidth, termHeight);
			if (popup && maxHeight !== undefined) popup.onHeight(maxHeight);

			const rawOverlayFrame = component.render(width);
			let overlayFrame = rawOverlayFrame;
			if (maxHeight !== undefined && overlayFrame.lines.length > maxHeight) {
				overlayFrame = sliceRenderFrame(overlayFrame, 0, maxHeight);
			}

			if (popup && overlayFrame.lines.length === 0) {
				popup.onDismiss();
				continue;
			}

			let measuredWidth: number | undefined;
			if (layout?.fitContentWidth && overlayFrame.lines.length > 0) {
				const lineWidth = overlayFrame.lines.reduce((max, line) => Math.max(max, visibleWidth(line)), 1);
				measuredWidth = overlayFrame.images.reduce((max, img) => Math.max(max, img.left + img.columns), lineWidth);
			}

			// Get final row/col (and fitted width, when requested) with actual overlay size
			const {
				width: finalWidth,
				row,
				col,
			} = this.resolveOverlayLayout(layout, overlayFrame.lines.length, termWidth, termHeight, measuredWidth);
			if (root?.overlays) {
				const bounds: LayoutRect = { x: col, y: row, width: finalWidth, height: overlayFrame.lines.length };
				const clipX = Math.max(0, bounds.x);
				const clipY = Math.max(0, bounds.y);
				const clip: LayoutRect = {
					x: clipX,
					y: clipY,
					width: Math.max(0, Math.min(termWidth, bounds.x + bounds.width) - clipX),
					height: Math.max(0, Math.min(termHeight, bounds.y + bounds.height) - clipY),
				};
				const buttons = placeInlineButtons(getInlineButtons(overlayFrame), bounds.x, bounds.y, bounds.height, clip);
				root.overlays.set(entry, { bounds, buttons });
			}

			rendered.push({ overlayFrame, row, col, w: finalWidth });
			minLinesNeeded = Math.max(minLinesNeeded, row + overlayFrame.lines.length);
		}

		// Pad to at least terminal height so overlays have screen-relative positions.
		// Excludes maxLinesRendered: the historical high-water mark caused self-reinforcing
		// inflation that pushed content into scrollback on terminal widen.
		const workingHeight = Math.max(result.length, termHeight, minLinesNeeded);
		while (result.length < workingHeight) result.push("");

		const viewportStart = Math.max(0, workingHeight - termHeight);
		for (const { overlayFrame, row, col, w } of rendered) {
			const overlayTop = viewportStart + row;
			const overlayBottom = overlayTop + overlayFrame.lines.length;
			const overlayRight = col + w;
			for (const [index, overlayLine] of overlayFrame.lines.entries()) {
				const targetRow = overlayTop + index;
				const baseLine = result[targetRow];
				if (baseLine === undefined) continue;
				const truncatedOverlayLine =
					visibleWidth(overlayLine) > w ? sliceByColumn(overlayLine, 0, w, true) : overlayLine;
				result[targetRow] = this.compositeLineAt(
					baseLine,
					truncatedOverlayLine,
					col,
					w,
					termWidth,
					root?.links,
					targetRow,
				);
			}
			// Occlude underlying images intersecting this overlay so terminal graphics do not bleed over modal content.
			if (overlayBottom > overlayTop && overlayRight > col) {
				images = images.filter(
					(image) =>
						image.top >= overlayBottom ||
						image.top + image.rows <= overlayTop ||
						image.left >= overlayRight ||
						image.left + image.columns <= col,
				);
			}
			for (const image of overlayFrame.images) {
				images.push({
					...image,
					top: image.top + overlayTop,
					left: image.left + col,
				});
			}
		}

		return createRenderFrame(result, images);
	}

	protected applyLineResets(frame: RenderFrame, maxWidth?: number): RenderFrame {
		return mapRenderFrameLines(frame, (line) => {
			const text = normalizeTerminalOutput(line);
			// Clip before closing styles and links: the next row written may be anywhere on screen.
			const clipped = maxWidth !== undefined && visibleWidth(text) > maxWidth;
			return (clipped ? sliceByColumn(text, 0, maxWidth, true) : text) + SEGMENT_RESET;
		});
	}

	private compositeLineAt(
		baseLine: string,
		overlayLine: string,
		startCol: number,
		overlayWidth: number,
		totalWidth: number,
		links?: FrameLinks,
		row?: number,
	): string {
		return compositeLayoutLine(baseLine, overlayLine, startCol, overlayWidth, totalWidth, links, row);
	}

	/**
	 * Find and extract cursor position from rendered lines.
	 * Searches for CURSOR_MARKER, calculates its position, and strips it from the output.
	 * Only scans the bottom terminal height lines (visible viewport).
	 * @param lines - Rendered lines to search
	 * @param height - Terminal height (visible viewport size)
	 * @returns Cursor position { row, col } or null if no marker found
	 */
	protected extractCursorPosition(lines: string[], height: number): { row: number; col: number } | null {
		// Only scan the bottom `height` lines (visible viewport)
		const viewportTop = Math.max(0, lines.length - height);
		for (let row = lines.length - 1; row >= viewportTop; row--) {
			const line = lines[row];
			if (line === undefined) continue;
			const markerIndex = line.indexOf(CURSOR_MARKER);
			if (markerIndex !== -1) {
				// Calculate visual column (width of text before marker)
				const beforeMarker = line.slice(0, markerIndex);
				const col = visibleWidth(beforeMarker);

				// Strip marker from the line
				lines[row] = line.slice(0, markerIndex) + line.slice(markerIndex + CURSOR_MARKER.length);

				return { row, col };
			}
		}
		return null;
	}

	/**
	 * Query the terminal's default background color with OSC 11 (`ESC ] 11 ; ? BEL`).
	 * @param timeoutMs Query timeout in milliseconds.
	 * @returns Promise containing the parsed RGB color, or undefined if it times out or fails to parse.
	 */
	queryTerminalBackgroundColor({ timeoutMs }: { timeoutMs: number }): Promise<RgbColor | undefined> {
		return new Promise((resolve) => {
			const query: PendingOsc11BackgroundQuery = {
				settled: false,
				resolve,
				timer: undefined,
			};

			query.timer = setTimeout(() => {
				if (query.settled) return;
				const index = this.pendingOsc11BackgroundQueries.indexOf(query);
				if (index !== -1) {
					this.pendingOsc11BackgroundQueries.splice(index, 1);
					this.timedOutOsc11BackgroundReplies += 1;
				}
				this.settleOsc11BackgroundQuery(query, undefined);
			}, timeoutMs);
			this.pendingOsc11BackgroundQueries.push(query);
			this.terminal.write("\x1b]11;?\x07");
		});
	}

	/**
	 * Query the terminal's color-scheme preference with DSR (`CSI ? 996 n`).
	 * Terminals that support the color palette notification protocol reply with
	 * `CSI ? 997 ; 1 n` for dark or `CSI ? 997 ; 2 n` for light.
	 */
	queryTerminalColorScheme({ timeoutMs }: { timeoutMs: number }): Promise<TerminalColorScheme | undefined> {
		return new Promise((resolve) => {
			let settled = false;
			let timer: NodeJS.Timeout | undefined;
			let unsubscribe: () => void = () => {};
			const settle = (scheme: TerminalColorScheme | undefined) => {
				if (settled) return;
				settled = true;
				if (timer) {
					clearTimeout(timer);
					timer = undefined;
				}
				unsubscribe();
				resolve(scheme);
			};

			unsubscribe = this.onTerminalColorSchemeChange(settle);
			timer = setTimeout(() => settle(undefined), timeoutMs);
			this.terminal.write("\x1b[?996n");
		});
	}
}
