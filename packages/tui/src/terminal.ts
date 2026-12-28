import * as fs from "node:fs";
import * as path from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { setKittyProtocolActive } from "./keys.ts";
import { loadNativeAddon } from "./native-loader.ts";
import { isNativeModifierPressed } from "./native-modifiers.ts";
import { StdinBuffer } from "./stdin-buffer.ts";
import { terminalEnv } from "./terminal-context.ts";

const moduleUrl: string | undefined = import.meta.url;

const TERMINAL_ALERT_SEQUENCE = "\x07";
const MAX_NOTIFICATION_TEXT_LENGTH = 200;

/** Notification transport picked for the current terminal. */
export type NotificationProtocol = "osc99" | "osc777" | "osc9" | "bell";

/**
 * Focus state reported by the terminal via focus reporting (DECSET 1004).
 * "unknown" until the terminal reports a focus event; terminals without
 * focus reporting support never leave "unknown".
 */
export type TerminalFocusState = "focused" | "unfocused" | "unknown";

const FOCUS_REPORTING_ENABLE_SEQUENCE = "\x1b[?1004h";
const FOCUS_REPORTING_DISABLE_SEQUENCE = "\x1b[?1004l";
const FOCUS_IN_SEQUENCE = "\x1b[I";
const FOCUS_OUT_SEQUENCE = "\x1b[O";

// xterm title stack (XTWINOPS 22/23): save the icon and window title on start,
// restore it on stop. Terminals without the stack ignore both.
const TITLE_PUSH_SEQUENCE = "\x1b[22;0t";
const TITLE_POP_SEQUENCE = "\x1b[23;0t";

/**
 * Parse a focus reporting event sent by terminals when focus reporting
 * (DECSET 1004) is enabled. Returns undefined for any other sequence.
 */
export function parseFocusEvent(sequence: string): "in" | "out" | undefined {
	if (sequence === FOCUS_IN_SEQUENCE) return "in";
	if (sequence === FOCUS_OUT_SEQUENCE) return "out";
	return undefined;
}

/**
 * Strip control characters (C0/C1, ESC, BEL) so notification text can never
 * break out of the OSC sequence, then collapse whitespace and cap the length.
 */
export function sanitizeNotificationText(text: string): string {
	let out = "";
	for (const ch of text) {
		const code = ch.codePointAt(0) ?? 0;
		const isControl = code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f);
		out += isControl ? " " : ch;
	}
	out = out.replace(/\s+/g, " ").trim();
	if (out.length > MAX_NOTIFICATION_TEXT_LENGTH) {
		out = `${out.slice(0, MAX_NOTIFICATION_TEXT_LENGTH - 1)}…`;
	}
	return out;
}

/**
 * Whether the program runs inside a terminal multiplexer (tmux, screen),
 * which drops unknown OSC sequences unless passthrough is configured.
 */
export function isInsideTerminalMultiplexer(env: NodeJS.ProcessEnv = process.env): boolean {
	const { TERM: term = "", TERM_PROGRAM: termProgram = "", TMUX } = env;
	return Boolean(TMUX) || termProgram === "tmux" || term.startsWith("screen") || term.startsWith("tmux");
}

/**
 * Pick the best desktop-notification escape protocol for the current terminal.
 *
 * - kitty → OSC 99 (kitty desktop notification protocol)
 * - WezTerm, Ghostty, foot, urxvt → OSC 777 (urxvt-style notify)
 * - iTerm2, ConEmu → OSC 9 (Growl-style notification)
 * - tmux/screen and everything else (Windows Terminal, Apple Terminal,
 *   VS Code, unknown) → BEL, which those hosts surface as a taskbar flash,
 *   dock bounce, or bell indicator and which multiplexers forward reliably.
 */
export function detectNotificationProtocol(env: NodeJS.ProcessEnv = process.env): NotificationProtocol {
	const { TERM: term = "", TERM_PROGRAM: termProgram = "", KITTY_WINDOW_ID, ConEmuANSI } = env;

	// Multiplexers drop unknown OSC sequences by default (tmux needs
	// allow-passthrough); BEL is always forwarded to the outer terminal.
	if (isInsideTerminalMultiplexer(env)) {
		return "bell";
	}

	if (term.includes("kitty") || KITTY_WINDOW_ID) return "osc99";
	if (termProgram === "WezTerm") return "osc777";
	if (termProgram === "ghostty" || term.includes("ghostty")) return "osc777";
	if (term.startsWith("foot") || term.includes("rxvt")) return "osc777";
	if (termProgram === "iTerm.app") return "osc9";
	if (ConEmuANSI === "ON") return "osc9";
	return "bell";
}

/**
 * Build the escape sequence for a desktop notification on the current
 * terminal, falling back to the terminal bell when no notification
 * protocol is supported.
 */
export function buildNotificationSequence(title: string, body: string, env: NodeJS.ProcessEnv = process.env): string {
	const safeTitle = sanitizeNotificationText(title);
	const safeBody = sanitizeNotificationText(body);

	switch (detectNotificationProtocol(env)) {
		case "osc99":
			// kitty desktop notification protocol: title part (d=0, more to come)
			// followed by the body part (d=1, done).
			return `\x1b]99;i=volt:d=0:p=title;${safeTitle}\x1b\\\x1b]99;i=volt:d=1:p=body;${safeBody}\x1b\\`;
		case "osc777":
			// urxvt-style notify. Title is not the final field, so it must not
			// contain the field separator.
			return `\x1b]777;notify;${safeTitle.replaceAll(";", ",")};${safeBody}\x1b\\`;
		case "osc9":
			// iTerm2/ConEmu Growl-style notification (single text field).
			return `\x1b]9;${safeTitle ? `${safeTitle}: ` : ""}${safeBody}\x07`;
		default:
			return TERMINAL_ALERT_SEQUENCE;
	}
}
const NATIVE_SHIFT_ENTER_SEQUENCE = "\x1b[13;2u";
const DEFAULT_ESCAPE_TIMEOUT_MS = 10;
const DEFAULT_SSH_ESCAPE_TIMEOUT_MS = 100;
const DESIRED_KITTY_KEYBOARD_PROTOCOL_FLAGS = 7;
const KEYBOARD_PROTOCOL_RESPONSE_FRAGMENT_TIMEOUT_MS = 150;
const KITTY_KEYBOARD_PROTOCOL_QUERY = `\x1b[>${DESIRED_KITTY_KEYBOARD_PROTOCOL_FLAGS}u\x1b[?u\x1b[c`;

export type KeyboardProtocolNegotiationSequence =
	| { type: "kitty-flags"; flags: number }
	| { type: "device-attributes"; attributes: number[] };

export function parseKeyboardProtocolNegotiationSequence(
	sequence: string,
): KeyboardProtocolNegotiationSequence | undefined {
	const kittyFlags = sequence.match(/^\x1b\[\?(\d+)u$/);
	if (kittyFlags) {
		return { type: "kitty-flags", flags: Number.parseInt(kittyFlags[1]!, 10) };
	}
	const deviceAttributes = sequence.match(/^\x1b\[\?([\d;]*)c$/);
	if (deviceAttributes) {
		const attributes = (deviceAttributes[1] ?? "")
			.split(";")
			.filter((value) => value.length > 0)
			.map((value) => Number.parseInt(value, 10));
		return { type: "device-attributes", attributes };
	}
	return undefined;
}

function isKeyboardProtocolNegotiationSequencePrefix(sequence: string): boolean {
	return sequence === "\x1b[" || /^\x1b\[\?[\d;]*$/.test(sequence);
}

export function isAppleTerminalSession(): boolean {
	const { TERM_PROGRAM } = terminalEnv();
	return process.platform === "darwin" && TERM_PROGRAM === "Apple_Terminal";
}

export function normalizeNativeShiftEnterInput(
	data: string,
	shouldDetectNativeShiftEnter: boolean,
	isShiftPressed: boolean,
): string {
	if (shouldDetectNativeShiftEnter && data === "\r" && isShiftPressed) return NATIVE_SHIFT_ENTER_SEQUENCE;
	return data;
}

/** Resolve the lone-Escape reassembly timeout without shortening fragmented CSI/mouse sequences. */
export function resolveEscapeTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
	const configured = Number(env["VOLT_TUI_ESC_TIMEOUT"]);
	if (Number.isFinite(configured) && configured > 0) return configured;
	if (env["SSH_CONNECTION"] || env["SSH_TTY"]) return DEFAULT_SSH_ESCAPE_TIMEOUT_MS;
	return DEFAULT_ESCAPE_TIMEOUT_MS;
}

/**
 * Minimal terminal interface for TUI
 */
export interface Terminal {
	// Start the terminal with input and resize handlers
	start(onInput: (data: string) => void, onResize: () => void): void;

	// Stop the terminal and restore state
	stop(): void;

	/**
	 * Drain stdin before exiting to prevent Kitty key release events from
	 * leaking to the parent shell over slow SSH connections.
	 * @param maxMs - Maximum time to drain (default: 1000ms)
	 * @param idleMs - Exit early if no input arrives within this time (default: 50ms)
	 */
	drainInput(maxMs?: number, idleMs?: number): Promise<void>;

	// Write output to terminal
	write(data: string): void;

	// Get terminal dimensions
	get columns(): number;
	get rows(): number;

	// Whether Kitty keyboard protocol is active
	get kittyProtocolActive(): boolean;

	// Cursor positioning (relative to current position)
	moveBy(lines: number): void; // Move cursor up (negative) or down (positive) by N lines

	// Cursor visibility
	hideCursor(): void; // Hide the cursor
	showCursor(): void; // Show the cursor

	// Clear operations
	clearLine(): void; // Clear current line
	clearFromCursor(): void; // Clear from cursor to end of screen
	clearScreen(): void; // Clear entire screen and move cursor to (0,0)

	// Title operations
	setTitle(title: string): void; // Set terminal window title

	// Terminal alert/bell
	alert(): void;

	// Desktop notification (falls back to the terminal bell when unsupported)
	notify(title: string, body: string): void;

	/**
	 * Focus state reported by the terminal (focus reporting, DECSET 1004).
	 * Stays "unknown" until the terminal reports a focus event, so callers can
	 * distinguish "definitely focused" from "focus reporting unsupported".
	 */
	get focusState(): TerminalFocusState;

	// Optional callback invoked when the terminal reports a focus change
	onFocusChange?: (focused: boolean) => void;

	// Optional callback invoked for a primary device attributes (DA1) response
	onDeviceAttributes?: (attributes: readonly number[]) => void;
}

/** @internal Fullscreen starts input immediately but pushes keyboard flags on the alternate screen's own stack. */
export const deferredKeyboardProtocols = new WeakMap<Terminal, { negotiate?: () => void }>();

/**
 * Terminal protocol shared by a local TTY and a hosted terminal stream.
 */
export class ProcessTerminal implements Terminal {
	private readonly input: Readable & { isRaw?: boolean; setRawMode?(raw: boolean): void };
	private readonly output: Writable & { columns?: number; rows?: number };

	constructor(streams?: { input: Readable; output: Writable & { columns?: number; rows?: number } }) {
		this.input = streams?.input ?? process.stdin;
		this.output = streams?.output ?? process.stdout;
	}

	private wasRaw = false;
	private inputHandler: ((data: string) => void) | undefined;
	private resizeHandler: (() => void) | undefined;
	private handlingWinch = false;
	private readonly beginWinch = (): void => {
		this.handlingWinch = true;
	};
	private readonly endWinch = (): void => {
		this.handlingWinch = false;
		this.resizeHandler?.();
	};
	private readonly stdoutResize = (): void => {
		if (!this.handlingWinch) this.resizeHandler?.();
	};
	private _kittyProtocolActive = false;
	private _modifyOtherKeysActive = false;
	private _focusState: TerminalFocusState = "unknown";
	private title: string | undefined;
	private started = false;
	private titlePushed = false;
	public onFocusChange?: (focused: boolean) => void;
	public onDeviceAttributes?: (attributes: readonly number[]) => void;
	private keyboardProtocolPushed = false;
	private keyboardProtocolNegotiationBuffer = "";
	private bufferedBeforeKeyboardQuery = false;
	private keyboardProtocolBufferFlushTimer: ReturnType<typeof setTimeout> | undefined;
	private stdinBuffer: StdinBuffer | undefined;
	private stdinDataHandler: ((data: string) => void) | undefined;
	private writeLogPath = (() => {
		const { VOLT_TUI_WRITE_LOG: env = "" } = process.env;
		if (!env) return "";
		try {
			if (fs.statSync(env).isDirectory()) {
				const now = new Date();
				const ts = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}_${String(now.getHours()).padStart(2, "0")}-${String(now.getMinutes()).padStart(2, "0")}-${String(now.getSeconds()).padStart(2, "0")}`;
				return path.join(env, `tui-${ts}-${process.pid}.log`);
			}
		} catch {
			// Not an existing directory - use as-is (file path)
		}
		return env;
	})();

	get kittyProtocolActive(): boolean {
		return this._kittyProtocolActive;
	}

	get modifyOtherKeysActive(): boolean {
		return this._modifyOtherKeysActive;
	}

	get focusState(): TerminalFocusState {
		return this._focusState;
	}

	start(onInput: (data: string) => void, onResize: () => void): void {
		this.inputHandler = onInput;
		this.resizeHandler = onResize;

		// Save previous state and enable raw mode
		this.wasRaw = this.input.isRaw || false;
		if (this.input.setRawMode) {
			this.input.setRawMode(true);
		}
		this.input.setEncoding("utf8");
		this.input.resume();

		// Enable bracketed paste mode - terminal will wrap pastes in \x1b[200~ ... \x1b[201~
		this.output.write("\x1b[?2004h");

		// Enable focus reporting - terminal sends \x1b[I / \x1b[O on focus changes.
		// Terminals without support ignore this and focusState stays "unknown".
		this.output.write(FOCUS_REPORTING_ENABLE_SEQUENCE);

		// Save the current title so stop() can restore it, then apply Volt's
		// title again after a suspend, external editor, or TUI mode switch.
		this.output.write(TITLE_PUSH_SEQUENCE);
		this.titlePushed = true;
		if (this.title !== undefined) {
			this.output.write(`\x1b]0;${this.title}\x07`);
		}
		this.started = true;

		this.output.on("resize", this.stdoutResize);
		if (this.output === process.stdout && process.platform !== "win32") {
			// Refresh dimensions after suspend/resume before subscribing, so our own refresh
			// doesn't invalidate the first paint when the size hasn't changed.
			process.emit("SIGWINCH", "SIGWINCH");
			// Node synchronously emits stdout resize during SIGWINCH, but only if the final
			// size changed. Notify once after its refresh, even for a coalesced shrink/restore.
			process.prependListener("SIGWINCH", this.beginWinch);
			process.on("SIGWINCH", this.endWinch);
		}

		// On Windows, enable ENABLE_VIRTUAL_TERMINAL_INPUT so the console sends
		// VT escape sequences (e.g. \x1b[Z for Shift+Tab) instead of raw console
		// events that lose modifier information. Must run AFTER setRawMode(true)
		// since that resets console mode flags.
		if (this.input === process.stdin) this.enableWindowsVTInput();

		this.clearKeyboardProtocolNegotiationBuffer();
		this.setupStdinBuffer();
		this.input.on("data", this.stdinDataHandler!);
		const deferred = deferredKeyboardProtocols.get(this);
		if (deferred) deferred.negotiate = () => this.queryAndEnableKittyProtocol();
		else this.queryAndEnableKittyProtocol();
	}

	/**
	 * Set up StdinBuffer to split batched input into individual sequences.
	 * This ensures components receive single events, making matchesKey/isKeyRelease work correctly.
	 *
	 * Also watches for Kitty protocol response and enables it when detected.
	 * This is done here (after stdinBuffer parsing) rather than on raw stdin
	 * to handle the case where the response arrives split across multiple events.
	 */
	private setupStdinBuffer(): void {
		this.stdinBuffer = new StdinBuffer({ escapeTimeout: resolveEscapeTimeoutMs() });

		// Forward individual sequences to the input handler
		this.stdinBuffer.on("data", (sequence) => {
			const negotiationSequence = this.readKeyboardProtocolNegotiationSequence(sequence);
			if (negotiationSequence === "pending") {
				this.scheduleKeyboardProtocolNegotiationBufferFlush();
				return; // Wait briefly for the rest of a split Kitty response.
			}
			const fromCurrentQuery = this.keyboardProtocolPushed && !this.bufferedBeforeKeyboardQuery;
			if (this.keyboardProtocolNegotiationBuffer || this.bufferedBeforeKeyboardQuery) {
				this.clearKeyboardProtocolNegotiationBuffer();
			}
			if (!negotiationSequence) this.forwardInputSequence(sequence);
			else if (fromCurrentQuery) this.handleKeyboardProtocolNegotiationSequence(negotiationSequence);
		});

		// Re-wrap paste content with bracketed paste markers for existing editor handling
		this.stdinBuffer.on("paste", (content) => {
			if (!this.keyboardProtocolNegotiationBuffer) this.bufferedBeforeKeyboardQuery = false;
			if (this.inputHandler) {
				this.inputHandler(`\x1b[200~${content}\x1b[201~`);
			}
		});

		// Handler that pipes stdin data through the buffer
		this.stdinDataHandler = (data: string) => {
			this.stdinBuffer!.process(data);
		};
	}

	/**
	 * Query terminal for Kitty keyboard protocol support and enable it if available.
	 *
	 * Kitty's progressive enhancement detection requires requesting the desired
	 * flags before querying them. The trailing DA query is a sentinel supported by
	 * terminals that do not know Kitty keyboard protocol; receiving DA before a
	 * Kitty response enables modifyOtherKeys fallback without a startup timeout.
	 *
	 * The requested flags are:
	 * - 1 = disambiguate escape codes
	 * - 2 = report event types (press/repeat/release)
	 * - 4 = report alternate keys (shifted key, base layout key)
	 */
	private queryAndEnableKittyProtocol(): void {
		// A reply already underway in either buffer belongs to the previous screen. Finish parsing
		// it so its tail isn't typed as input, but don't let it answer this query.
		const prefix = this.keyboardProtocolNegotiationBuffer || this.stdinBuffer?.getBuffer() || "";
		this.bufferedBeforeKeyboardQuery = prefix === "\x1b" || isKeyboardProtocolNegotiationSequencePrefix(prefix);
		this.keyboardProtocolPushed = true;
		this.output.write(KITTY_KEYBOARD_PROTOCOL_QUERY);
	}

	private handleKeyboardProtocolNegotiationSequence(negotiationSequence: KeyboardProtocolNegotiationSequence): void {
		if (negotiationSequence.type === "kitty-flags") {
			if (negotiationSequence.flags !== 0) {
				this.disableModifyOtherKeys();
				if (!this._kittyProtocolActive) {
					this._kittyProtocolActive = true;
					setKittyProtocolActive(true);
				}
			} else {
				this.enableModifyOtherKeys();
			}
			return;
		}

		this.onDeviceAttributes?.(negotiationSequence.attributes);
		if (!this._kittyProtocolActive) {
			this.enableModifyOtherKeys();
		}
	}

	private readKeyboardProtocolNegotiationSequence(
		sequence: string,
	): KeyboardProtocolNegotiationSequence | "pending" | undefined {
		if (this.keyboardProtocolNegotiationBuffer) {
			const bufferedSequence = this.keyboardProtocolNegotiationBuffer + sequence;
			const negotiationSequence = parseKeyboardProtocolNegotiationSequence(bufferedSequence);
			if (negotiationSequence) return negotiationSequence;
			if (isKeyboardProtocolNegotiationSequencePrefix(bufferedSequence)) {
				this.setKeyboardProtocolNegotiationBuffer(bufferedSequence);
				return "pending";
			}
			this.flushKeyboardProtocolNegotiationBufferAsInput();
		}

		const negotiationSequence = parseKeyboardProtocolNegotiationSequence(sequence);
		if (negotiationSequence) return negotiationSequence;
		if (isKeyboardProtocolNegotiationSequencePrefix(sequence)) {
			this.setKeyboardProtocolNegotiationBuffer(sequence);
			return "pending";
		}
		return undefined;
	}

	private setKeyboardProtocolNegotiationBuffer(sequence: string): void {
		this.clearKeyboardProtocolNegotiationBufferFlushTimer();
		this.keyboardProtocolNegotiationBuffer = sequence;
	}

	private clearKeyboardProtocolNegotiationBuffer(): void {
		this.clearKeyboardProtocolNegotiationBufferFlushTimer();
		this.keyboardProtocolNegotiationBuffer = "";
		this.bufferedBeforeKeyboardQuery = false;
	}

	private flushKeyboardProtocolNegotiationBufferAsInput(): void {
		if (!this.keyboardProtocolNegotiationBuffer) return;
		const sequence = this.keyboardProtocolNegotiationBuffer;
		this.clearKeyboardProtocolNegotiationBuffer();
		this.forwardInputSequence(sequence);
	}

	private scheduleKeyboardProtocolNegotiationBufferFlush(): void {
		if (!this.keyboardProtocolNegotiationBuffer || this.keyboardProtocolBufferFlushTimer) return;
		this.keyboardProtocolBufferFlushTimer = setTimeout(() => {
			this.keyboardProtocolBufferFlushTimer = undefined;
			this.flushKeyboardProtocolNegotiationBufferAsInput();
		}, KEYBOARD_PROTOCOL_RESPONSE_FRAGMENT_TIMEOUT_MS);
	}

	private clearKeyboardProtocolNegotiationBufferFlushTimer(): void {
		if (!this.keyboardProtocolBufferFlushTimer) return;
		clearTimeout(this.keyboardProtocolBufferFlushTimer);
		this.keyboardProtocolBufferFlushTimer = undefined;
	}

	private forwardInputSequence(sequence: string): void {
		const focusEvent = parseFocusEvent(sequence);
		if (focusEvent) {
			this.handleFocusEvent(focusEvent === "in");
			return;
		}
		if (!this.inputHandler) return;
		const shouldDetectNativeShiftEnter =
			sequence === "\r" &&
			(isAppleTerminalSession() || (this.input === process.stdin && process.platform === "win32"));
		const input = normalizeNativeShiftEnterInput(
			sequence,
			shouldDetectNativeShiftEnter,
			shouldDetectNativeShiftEnter && isNativeModifierPressed("shift"),
		);
		this.inputHandler(input);
	}

	private handleFocusEvent(focused: boolean): void {
		const next: TerminalFocusState = focused ? "focused" : "unfocused";
		if (this._focusState === next) return;
		this._focusState = next;
		this.onFocusChange?.(focused);
	}

	private enableModifyOtherKeys(): void {
		if (this._kittyProtocolActive || this._modifyOtherKeysActive) return;
		this.output.write("\x1b[>4;2m");
		this._modifyOtherKeysActive = true;
	}

	private disableModifyOtherKeys(): void {
		if (!this._modifyOtherKeysActive) return;
		this.output.write("\x1b[>4;0m");
		this._modifyOtherKeysActive = false;
	}

	/**
	 * On Windows, add ENABLE_VIRTUAL_TERMINAL_INPUT (0x0200) to the stdin
	 * console handle so the terminal sends VT sequences for modified keys
	 * (e.g. \x1b[Z for Shift+Tab). Without this, libuv's ReadConsoleInputW
	 * discards modifier state and Shift+Tab arrives as plain \t.
	 */
	private enableWindowsVTInput(): void {
		if (process.platform !== "win32") return;
		try {
			const arch = process.arch;
			if (arch !== "x64" && arch !== "arm64") return;

			// Dynamic require so non-Windows and bundled/browser paths never load the
			// native helper. In the npm package native/ is next to dist/; in compiled
			// binary archives native/ is copied next to the executable.
			const moduleDir = moduleUrl ? path.dirname(fileURLToPath(moduleUrl)) : path.dirname(process.execPath);
			const nativePath = path.join("native", "win32", "prebuilds", `win32-${arch}`, "win32-console-mode.node");
			const candidates = [
				path.join(moduleDir, "..", nativePath),
				path.join(moduleDir, nativePath),
				path.join(path.dirname(process.execPath), nativePath),
			];
			const helper = loadNativeAddon(
				candidates,
				(value): value is { enableVirtualTerminalInput: () => boolean } =>
					typeof value === "object" &&
					value !== null &&
					typeof (value as { enableVirtualTerminalInput?: unknown }).enableVirtualTerminalInput === "function",
			);
			helper?.enableVirtualTerminalInput();
		} catch {
			// Native helper not available — Shift+Tab won't be distinguishable from Tab.
		}
	}

	async drainInput(maxMs = 1000, idleMs = 50): Promise<void> {
		deferredKeyboardProtocols.delete(this);
		const shouldDisableKittyProtocol = this.keyboardProtocolPushed || this._kittyProtocolActive;
		this.clearKeyboardProtocolNegotiationBuffer();
		if (shouldDisableKittyProtocol) {
			// Disable Kitty keyboard protocol first so any late key releases
			// do not generate new Kitty escape sequences.
			this.output.write("\x1b[<u");
			this.keyboardProtocolPushed = false;
			this._kittyProtocolActive = false;
			setKittyProtocolActive(false);
		}
		this.disableModifyOtherKeys();

		const previousHandler = this.inputHandler;
		this.inputHandler = undefined;

		let lastDataTime = Date.now();
		const onData = () => {
			lastDataTime = Date.now();
		};

		this.input.on("data", onData);
		const endTime = Date.now() + maxMs;

		try {
			while (true) {
				const now = Date.now();
				const timeLeft = endTime - now;
				if (timeLeft <= 0) break;
				if (now - lastDataTime >= idleMs) break;
				await new Promise((resolve) => setTimeout(resolve, Math.min(idleMs, timeLeft)));
			}
		} finally {
			this.input.removeListener("data", onData);
			this.inputHandler = previousHandler;
		}
	}

	stop(): void {
		// Disable bracketed paste mode
		this.output.write("\x1b[?2004l");

		// Disable focus reporting
		this.output.write(FOCUS_REPORTING_DISABLE_SEQUENCE);
		this._focusState = "unknown";

		// Restore the title saved by start(). Pop only what was pushed: a TUI that
		// never started still stops the terminal, and an extra pop would discard
		// an entry saved by the shell or a multiplexer. The title is kept for the
		// next start().
		this.started = false;
		if (this.titlePushed) {
			this.output.write(TITLE_POP_SEQUENCE);
			this.titlePushed = false;
		}

		const shouldDisableKittyProtocol = this.keyboardProtocolPushed || this._kittyProtocolActive;
		this.clearKeyboardProtocolNegotiationBuffer();

		// Disable Kitty keyboard protocol if not already done by drainInput()
		if (shouldDisableKittyProtocol) {
			this.output.write("\x1b[<u");
			this.keyboardProtocolPushed = false;
			this._kittyProtocolActive = false;
			setKittyProtocolActive(false);
		}
		this.disableModifyOtherKeys();

		// Clean up StdinBuffer
		if (this.stdinBuffer) {
			this.stdinBuffer.destroy();
			this.stdinBuffer = undefined;
		}

		// Remove event handlers
		if (this.stdinDataHandler) {
			this.input.removeListener("data", this.stdinDataHandler);
			this.stdinDataHandler = undefined;
		}
		this.inputHandler = undefined;
		if (this.resizeHandler) {
			this.output.removeListener("resize", this.stdoutResize);
			if (this.output === process.stdout && process.platform !== "win32") {
				process.removeListener("SIGWINCH", this.beginWinch);
				process.removeListener("SIGWINCH", this.endWinch);
				this.handlingWinch = false;
			}
			this.resizeHandler = undefined;
		}

		// Pause stdin to prevent any buffered input (e.g., Ctrl+D) from being
		// re-interpreted after raw mode is disabled. This fixes a race condition
		// where Ctrl+D could close the parent shell over SSH.
		this.input.pause();

		// Restore raw mode state
		if (this.input.setRawMode) {
			this.input.setRawMode(this.wasRaw);
		}
	}

	write(data: string): void {
		this.output.write(data);
		if (this.writeLogPath) {
			try {
				fs.appendFileSync(this.writeLogPath, data, { encoding: "utf8" });
			} catch {
				// Ignore logging errors
			}
		}
	}

	get columns(): number {
		const { COLUMNS } = process.env;
		return this.output.columns || Number(COLUMNS) || 80;
	}

	get rows(): number {
		const { LINES } = process.env;
		return this.output.rows || Number(LINES) || 24;
	}

	moveBy(lines: number): void {
		if (lines > 0) {
			// Move down
			this.output.write(`\x1b[${lines}B`);
		} else if (lines < 0) {
			// Move up
			this.output.write(`\x1b[${-lines}A`);
		}
		// lines === 0: no movement
	}

	hideCursor(): void {
		this.output.write("\x1b[?25l");
	}

	showCursor(): void {
		this.output.write("\x1b[?25h");
	}

	clearLine(): void {
		this.output.write("\x1b[K");
	}

	clearFromCursor(): void {
		this.output.write("\x1b[J");
	}

	clearScreen(): void {
		this.output.write("\x1b[2J\x1b[H"); // Clear screen and move to home (1,1)
	}

	setTitle(title: string): void {
		// While stopped, the shell or an external editor owns the terminal, and the
		// next start() would push Volt's title as the one to restore. Record the
		// title and let start() apply it.
		this.title = title;
		if (!this.started) return;
		// OSC 0;title BEL - set terminal window title
		this.output.write(`\x1b]0;${title}\x07`);
	}

	alert(): void {
		// BEL is the most portable terminal alert: local terminals, Windows Terminal,
		// Apple Terminal, Linux terminal emulators, and tmux all handle or forward it.
		this.output.write(TERMINAL_ALERT_SEQUENCE);
	}

	notify(title: string, body: string): void {
		this.output.write(buildNotificationSequence(title, body, terminalEnv()));
	}
}
