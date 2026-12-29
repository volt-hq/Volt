import type { Terminal as XtermTerminalType } from "@xterm/headless";
import xterm from "@xterm/headless";
import { parseFocusEvent, type Terminal, type TerminalFocusState } from "../src/terminal.ts";
import type { TerminalProgress } from "../src/terminal-progress.ts";

// Extract Terminal class from the module
const XtermTerminal = xterm.Terminal;

/** An OSC 7501 report (`body` after `7501;`) or an OSC 133 A prompt mark, in the order the terminal parsed them. */
export type ProgramStatusEvent = { readonly type: "report"; readonly body: string } | { readonly type: "prompt" };

/** The fields of an OSC 7501 record. */
export type ProgramStatusRecord = Readonly<Record<string, string>>;

/**
 * The root record a terminal following OSC 7501 holds after `events`: each
 * report replaces it, `state=clear` removes it, and a prompt mark (OSC 133 A)
 * drops a working or blocked record.
 */
export function rootProgramStatus(events: readonly ProgramStatusEvent[]): ProgramStatusRecord | undefined {
	let record: ProgramStatusRecord | undefined;
	for (const event of events) {
		if (event.type === "prompt") {
			if (record?.["state"] === "working" || record?.["state"] === "blocked") record = undefined;
			continue;
		}
		const fields: Record<string, string> = {};
		for (const pair of event.body.split(":")) {
			const separator = pair.indexOf("=");
			if (separator > 0) fields[pair.slice(0, separator).trim()] = pair.slice(separator + 1).trim();
		}
		if (fields["id"] !== undefined) continue;
		if (fields["state"] === "clear") record = undefined;
		else if (fields["state"] !== undefined) record = fields;
	}
	return record;
}

/**
 * Virtual terminal for testing using xterm.js for accurate terminal emulation
 */
export class VirtualTerminal implements Terminal {
	private xterm: XtermTerminalType;
	private inputHandler: ((data: string) => void) | undefined;
	private resizeHandler: (() => void) | undefined;
	private _columns: number;
	private _rows: number;
	private _focusState: TerminalFocusState = "unknown";
	public onFocusChange?: (focused: boolean) => void;
	/** OSC 7501 reports and OSC 133 A marks, in the order they were parsed. */
	readonly programStatusEvents: ProgramStatusEvent[] = [];
	/** OSC 9;4 progress reports (the text after `9;4;`), in the order they were parsed. */
	readonly terminalProgressEvents: string[] = [];
	/** OSC 7577 report bodies (the text after `7577;`), in the order they were parsed. */
	readonly programResumeReports: string[] = [];
	/** OSC 7 working directory URLs (the text after `7;`), in the order they were parsed. */
	readonly workingDirectoryReports: string[] = [];
	/** OSC 0 window titles (the text after `0;`), in the order they were parsed. */
	readonly titles: string[] = [];

	private readonly rawWrites: string[] | undefined;

	constructor(columns = 80, rows = 24, options: { ignoreOsc8?: boolean; rawWrites?: string[] } = {}) {
		this.rawWrites = options.rawWrites;
		this._columns = columns;
		this._rows = rows;

		// Create xterm instance with specified dimensions
		this.xterm = new XtermTerminal({
			cols: columns,
			rows: rows,
			// Disable all interactive features for testing
			disableStdin: true,
			allowProposedApi: true,
		});
		// xterm underlines links itself. Consume OSC 8 to observe only the SGR emitted by Volt.
		if (options.ignoreOsc8) this.xterm.parser.registerOscHandler(8, () => true);
		this.xterm.parser.registerOscHandler(7501, (data) => {
			this.programStatusEvents.push({ type: "report", body: data });
			return true;
		});
		this.xterm.parser.registerOscHandler(0, (data) => {
			this.titles.push(data);
			return true;
		});
		this.xterm.parser.registerOscHandler(7, (data) => {
			this.workingDirectoryReports.push(data);
			return true;
		});
		this.xterm.parser.registerOscHandler(7577, (data) => {
			this.programResumeReports.push(data);
			return true;
		});
		this.xterm.parser.registerOscHandler(9, (data) => {
			if (!data.startsWith("4;")) return false;
			this.terminalProgressEvents.push(data.slice(2));
			return true;
		});
		this.xterm.parser.registerOscHandler(133, (data) => {
			if (data === "A" || data.startsWith("A;")) this.programStatusEvents.push({ type: "prompt" });
			return false;
		});
	}

	/** The root OSC 7501 record once every write was parsed, as a terminal following the protocol holds it. */
	async programStatus(): Promise<ProgramStatusRecord | undefined> {
		await this.flush();
		return rootProgramStatus(this.programStatusEvents);
	}

	/** The OSC 9;4 progress state shown once every write was parsed: the last report's, none once cleared. */
	async terminalProgress(): Promise<TerminalProgress | undefined> {
		await this.flush();
		const state = this.terminalProgressEvents.at(-1)?.split(";")[0];
		if (state === "2") return "error";
		if (state === "3") return "indeterminate";
		if (state === "4") return "paused";
		return undefined;
	}

	start(onInput: (data: string) => void, onResize: () => void): void {
		this.inputHandler = onInput;
		this.resizeHandler = onResize;
		// Enable bracketed paste mode for consistency with ProcessTerminal
		this.xterm.write("\x1b[?2004h");
	}

	async drainInput(_maxMs?: number, _idleMs?: number): Promise<void> {
		// No-op for virtual terminal - no stdin to drain
	}

	stop(): void {
		// Disable bracketed paste mode
		this.xterm.write("\x1b[?2004l");
		this._focusState = "unknown";
		this.inputHandler = undefined;
		this.resizeHandler = undefined;
	}

	write(data: string): void {
		this.rawWrites?.push(data);
		this.xterm.write(data);
	}

	get columns(): number {
		return this._columns;
	}

	get rows(): number {
		return this._rows;
	}

	get kittyProtocolActive(): boolean {
		// Virtual terminal always reports Kitty protocol as active for testing
		return true;
	}

	moveBy(lines: number): void {
		if (lines > 0) {
			// Move down
			this.xterm.write(`\x1b[${lines}B`);
		} else if (lines < 0) {
			// Move up
			this.xterm.write(`\x1b[${-lines}A`);
		}
		// lines === 0: no movement
	}

	hideCursor(): void {
		this.xterm.write("\x1b[?25l");
	}

	showCursor(): void {
		this.xterm.write("\x1b[?25h");
	}

	clearLine(): void {
		this.xterm.write("\x1b[K");
	}

	clearFromCursor(): void {
		this.xterm.write("\x1b[J");
	}

	clearScreen(): void {
		this.xterm.write("\x1b[2J\x1b[H"); // Clear screen and move to home (1,1)
	}

	setTitle(title: string): void {
		// OSC 0;title BEL - set terminal window title
		this.xterm.write(`\x1b]0;${title}\x07`);
	}

	alert(): void {
		this.xterm.write("\x07");
	}

	notify(_title: string, _body: string): void {
		// Virtual terminal has no host to notify; emit a bell for parity
		this.xterm.write("\x07");
	}

	get focusState(): TerminalFocusState {
		return this._focusState;
	}

	// Test-specific methods not in Terminal interface

	/**
	 * Simulate a terminal focus change (focus reporting, DECSET 1004)
	 */
	setFocus(focused: boolean): void {
		const next: TerminalFocusState = focused ? "focused" : "unfocused";
		if (this._focusState === next) return;
		this._focusState = next;
		this.onFocusChange?.(focused);
	}

	/**
	 * Simulate keyboard input
	 */
	sendInput(data: string): void {
		const focusEvent = parseFocusEvent(data);
		if (focusEvent) {
			this.setFocus(focusEvent === "in");
			return;
		}
		if (this.inputHandler) {
			this.inputHandler(data);
		}
	}

	/**
	 * Resize the terminal
	 */
	resize(columns: number, rows: number): void {
		this._columns = columns;
		this._rows = rows;
		this.xterm.resize(columns, rows);
		if (this.resizeHandler) {
			this.resizeHandler();
		}
	}

	/**
	 * Wait for all pending writes to complete. Viewport and scroll buffer will be updated.
	 */
	async flush(): Promise<void> {
		// Write an empty string to ensure all previous writes are flushed
		return new Promise<void>((resolve) => {
			this.xterm.write("", () => resolve());
		});
	}

	/**
	 * Flush and get viewport - convenience method for tests
	 */
	async flushAndGetViewport(): Promise<string[]> {
		await this.flush();
		return this.getViewport();
	}

	/**
	 * Get the visible viewport (what's currently on screen)
	 * Note: You should use getViewportAfterWrite() for testing after writing data
	 */
	getViewport(): string[] {
		const lines: string[] = [];
		const buffer = this.xterm.buffer.active;

		// Get only the visible lines (viewport)
		for (let i = 0; i < this.xterm.rows; i++) {
			const line = buffer.getLine(buffer.viewportY + i);
			if (line) {
				lines.push(line.translateToString(true));
			} else {
				lines.push("");
			}
		}

		return lines;
	}

	getCellStyle(x: number, y: number) {
		const buffer = this.xterm.buffer.active;
		const cell = buffer.getLine(buffer.viewportY + y)?.getCell(x);
		if (!cell) throw new RangeError(`No cell at ${x},${y}`);
		return {
			foreground: cell.isFgDefault() ? undefined : cell.getFgColor(),
			background: cell.isBgDefault() ? undefined : cell.getBgColor(),
			bold: Boolean(cell.isBold()),
			inverse: Boolean(cell.isInverse()),
			underline: Boolean(cell.isUnderline()),
		};
	}

	/**
	 * Get the entire scroll buffer
	 */
	getScrollBuffer(): string[] {
		const lines: string[] = [];
		const buffer = this.xterm.buffer.active;

		// Get all lines in the buffer (including scrollback)
		for (let i = 0; i < buffer.length; i++) {
			const line = buffer.getLine(i);
			if (line) {
				lines.push(line.translateToString(true));
			} else {
				lines.push("");
			}
		}

		return lines;
	}

	/**
	 * Clear the terminal viewport
	 */
	clear(): void {
		this.xterm.clear();
	}

	/**
	 * Reset the terminal completely
	 */
	reset(): void {
		this.xterm.reset();
	}

	/**
	 * Get cursor position
	 */
	getCursorPosition(): { x: number; y: number } {
		const buffer = this.xterm.buffer.active;
		return {
			x: buffer.cursorX,
			y: buffer.cursorY,
		};
	}

	/** Wait for TUI's throttled render pipeline to settle. */
	async waitForRender(): Promise<void> {
		await new Promise<void>((resolve) => process.nextTick(resolve));
		await new Promise<void>((resolve) => setTimeout(resolve, 20));
		await this.flush();
	}
}
