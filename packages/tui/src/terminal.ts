import * as fs from "node:fs";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { setKittyProtocolActive } from "./keys.ts";
import { loadNativeAddon } from "./native-loader.ts";
import { isNativeModifierPressed } from "./native-modifiers.ts";
import { StdinBuffer } from "./stdin-buffer.ts";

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
	const { TERM_PROGRAM } = process.env;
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
	 * Stop dispatching user input immediately, until the next start. Keep
	 * consuming replies and late key releases before relinquishing stdin.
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

// Device Status Reports have no request ID. A renderer can stop and start
// between a query and its reply, even with a new wrapper around the same stdin.
const probes = new WeakMap<object, TerminalProbe>();

/** Stop probing and let an in-flight reply arrive before giving another program stdin. */
export function prepareTuiHandoff(terminal: Terminal): Promise<void> {
	probes.get(terminal instanceof ProcessTerminal ? process.stdin : terminal)?.pause();
	return terminal.drainInput(1000, 0);
}

export class TerminalProbe {
	private timer: NodeJS.Timeout | undefined;
	private sentAt: number | "expired" | undefined;
	private fragment = "";
	private carriedLength = 0;
	private onReply: ((ms: number) => void) | undefined;

	static for(terminal: Terminal): TerminalProbe {
		const key = terminal instanceof ProcessTerminal ? process.stdin : terminal;
		let probe = probes.get(key);
		if (!probe) {
			probe = new TerminalProbe();
			probes.set(key, probe);
		}
		return probe;
	}

	start(terminal: Terminal, onReply: (ms: number) => void): void {
		this.pause();
		this.onReply = onReply;
		this.timer = setInterval(() => {
			if (this.sentAt !== undefined) return;
			this.sentAt = performance.now();
			terminal.write("\x1b[5n");
		}, 250).unref();
	}

	pause(): void {
		clearInterval(this.timer);
		this.timer = undefined;
	}

	detach(): void {
		this.pause();
		this.onReply = undefined;
	}

	expirePending(): void {
		// A reply may still arrive after resume. Don't time it or send another
		// indistinguishable query until it arrives.
		if (this.sentAt !== undefined) this.sentAt = "expired";
	}

	get pendingMs(): number | undefined {
		return typeof this.sentAt === "number" ? Math.round(performance.now() - this.sentAt) : undefined;
	}

	// Only at a renderer boundary can an unexpired lone Escape be part of a
	// reply. During normal input, StdinBuffer owns the Escape key timeout.
	carryPrefix(buffered: string): void {
		if (this.sentAt === undefined) return;
		if (buffered) this.fragment = /^\x1b(?:\[[03]?)?$/.test(buffered) ? buffered : "";
		this.carriedLength = this.fragment.length;
	}

	route(sequence: string, dispatch: (data: string) => void): void {
		if (this.fragment) {
			if (this.match(this.fragment + sequence)) return;
			this.flushPrefix(dispatch);
		}
		if (!this.match(sequence)) dispatch(sequence);
	}

	private match(data: string): boolean {
		if (this.consume(data)) return true;
		if (this.sentAt === undefined || !/^\x1b\[[03]?$/.test(data)) return false;
		this.fragment = data;
		return true;
	}

	flushPrefix(dispatch: (data: string) => void): void {
		const fragment = this.fragment;
		const carriedLength = this.carriedLength;
		this.fragment = "";
		this.carriedLength = 0;
		// A mismatch belongs to the user. Never replay bytes from the old UI;
		// the new UI's part arrived as individual printable characters.
		if (carriedLength) {
			for (const key of fragment.slice(carriedLength)) dispatch(key);
		} else if (fragment) dispatch(fragment);
	}

	consume(data: string): boolean {
		if (data !== "\x1b[0n" && data !== "\x1b[3n") return false;
		this.fragment = "";
		this.carriedLength = 0;
		if (typeof this.sentAt === "number") this.onReply?.(performance.now() - this.sentAt);
		this.sentAt = undefined;
		return true;
	}
}

type InputState =
	| { kind: "stopped" }
	| { kind: "active"; onInput: (data: string) => void }
	| { kind: "draining"; promise: Promise<void>; onData: () => void; finish: () => void };

/**
 * Real terminal using process.stdin/stdout
 */
export class ProcessTerminal implements Terminal {
	private wasRaw = false;
	private input: InputState = { kind: "stopped" };
	private resizeHandler: (() => void) | undefined;
	private _kittyProtocolActive = false;
	private _modifyOtherKeysActive = false;
	private _focusState: TerminalFocusState = "unknown";
	private title: string | undefined;
	private titlePushed = false;
	public onFocusChange?: (focused: boolean) => void;
	public onDeviceAttributes?: (attributes: readonly number[]) => void;
	private keyboardProtocolPushed = false;
	private keyboardProtocolNegotiationBuffer = "";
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
		if (this.input.kind !== "stopped") return;
		this.input = { kind: "active", onInput };
		this.resizeHandler = onResize;

		// Save previous state and enable raw mode
		this.wasRaw = process.stdin.isRaw || false;
		if (process.stdin.setRawMode) {
			process.stdin.setRawMode(true);
		}
		process.stdin.setEncoding("utf8");
		process.stdin.resume();

		// Enable bracketed paste mode - terminal will wrap pastes in \x1b[200~ ... \x1b[201~
		process.stdout.write("\x1b[?2004h");

		// Enable focus reporting - terminal sends \x1b[I / \x1b[O on focus changes.
		// Terminals without support ignore this and focusState stays "unknown".
		process.stdout.write(FOCUS_REPORTING_ENABLE_SEQUENCE);

		// Save the current title so stop() can restore it, then apply Volt's
		// title again after a suspend, external editor, or TUI mode switch.
		process.stdout.write(TITLE_PUSH_SEQUENCE);
		this.titlePushed = true;
		if (this.title !== undefined) {
			process.stdout.write(`\x1b]0;${this.title}\x07`);
		}

		// Set up resize handler immediately
		process.stdout.on("resize", this.resizeHandler);

		// Refresh terminal dimensions - they may be stale after suspend/resume
		// (SIGWINCH is lost while process is stopped). Unix only.
		if (process.platform !== "win32") {
			process.kill(process.pid, "SIGWINCH");
		}

		// On Windows, enable ENABLE_VIRTUAL_TERMINAL_INPUT so the console sends
		// VT escape sequences (e.g. \x1b[Z for Shift+Tab) instead of raw console
		// events that lose modifier information. Must run AFTER setRawMode(true)
		// since that resets console mode flags.
		this.enableWindowsVTInput();

		// Query Kitty keyboard protocol and fall back to modifyOtherKeys when DA confirms no Kitty response.
		// See: https://sw.kovidgoyal.net/kitty/keyboard-protocol/
		this.queryAndEnableKittyProtocol();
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

		const dispatch = (sequence: string) => {
			// Draining keeps the status parser attached, not the keyboard negotiator.
			if (this.input.kind !== "active") return;
			const negotiationSequence = this.readKeyboardProtocolNegotiationSequence(sequence);
			if (negotiationSequence === "pending") {
				this.scheduleKeyboardProtocolNegotiationBufferFlush();
				return; // Wait briefly for the rest of a split Kitty response.
			}
			if (this.handleKeyboardProtocolNegotiationSequence(negotiationSequence)) {
				return;
			}

			this.forwardInputSequence(sequence);
		};

		this.stdinBuffer.on("data", (sequence) => {
			const probe = probes.get(process.stdin);
			if (probe) probe.route(sequence, dispatch);
			else dispatch(sequence);
		});

		// Re-wrap paste content with bracketed paste markers for existing editor handling
		this.stdinBuffer.on("paste", (content) => {
			probes.get(process.stdin)?.flushPrefix((data) => this.forwardInputSequence(data));
			if (this.input.kind === "active") {
				this.input.onInput(`\x1b[200~${content}\x1b[201~`);
			}
		});

		// Handler that pipes stdin data through the buffer
		this.stdinDataHandler = (data: string) => {
			this.stdinBuffer!.process(data);
			// The shortcut that started the drain and its reply can share this chunk.
			if (this.input.kind === "draining") this.input.onData();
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
		this.setupStdinBuffer();
		process.stdin.on("data", this.stdinDataHandler!);
		this.keyboardProtocolPushed = true;
		this.clearKeyboardProtocolNegotiationBuffer();
		process.stdout.write(KITTY_KEYBOARD_PROTOCOL_QUERY);
	}

	private handleKeyboardProtocolNegotiationSequence(
		negotiationSequence: KeyboardProtocolNegotiationSequence | undefined,
	): boolean {
		if (!negotiationSequence) return false;
		this.clearKeyboardProtocolNegotiationBuffer();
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
			return true;
		}

		this.onDeviceAttributes?.(negotiationSequence.attributes);
		if (!this._kittyProtocolActive) {
			this.enableModifyOtherKeys();
		}
		return true;
	}

	private readKeyboardProtocolNegotiationSequence(
		sequence: string,
	): KeyboardProtocolNegotiationSequence | "pending" | undefined {
		if (this.keyboardProtocolNegotiationBuffer) {
			const bufferedSequence = this.keyboardProtocolNegotiationBuffer + sequence;
			const negotiationSequence = parseKeyboardProtocolNegotiationSequence(bufferedSequence);
			if (negotiationSequence) {
				this.clearKeyboardProtocolNegotiationBuffer();
				return negotiationSequence;
			}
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
		if (this.input.kind !== "active") return;
		const focusEvent = parseFocusEvent(sequence);
		if (focusEvent) {
			this.handleFocusEvent(focusEvent === "in");
			return;
		}
		const shouldDetectNativeShiftEnter =
			sequence === "\r" && (isAppleTerminalSession() || process.platform === "win32");
		const input = normalizeNativeShiftEnterInput(
			sequence,
			shouldDetectNativeShiftEnter,
			shouldDetectNativeShiftEnter && isNativeModifierPressed("shift"),
		);
		this.input.onInput(input);
	}

	private handleFocusEvent(focused: boolean): void {
		const next: TerminalFocusState = focused ? "focused" : "unfocused";
		if (this._focusState === next) return;
		this._focusState = next;
		this.onFocusChange?.(focused);
	}

	private enableModifyOtherKeys(): void {
		if (!this.keyboardProtocolPushed || this._kittyProtocolActive || this._modifyOtherKeysActive) return;
		process.stdout.write("\x1b[>4;2m");
		this._modifyOtherKeysActive = true;
	}

	private releaseKeyboardModes(): void {
		this.clearKeyboardProtocolNegotiationBuffer();
		// Only our startup push owns a pop. A flags reply is not a second push.
		if (this.keyboardProtocolPushed) {
			this.keyboardProtocolPushed = false;
			this._kittyProtocolActive = false;
			setKittyProtocolActive(false);
			process.stdout.write("\x1b[<u");
		}
		this.disableModifyOtherKeys();
	}

	private disableModifyOtherKeys(): void {
		if (!this._modifyOtherKeysActive) return;
		process.stdout.write("\x1b[>4;0m");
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

	drainInput(maxMs = 1000, idleMs = 50): Promise<void> {
		if (this.input.kind === "stopped") return Promise.resolve();
		if (this.input.kind === "draining") return this.input.promise;

		// StdinBuffer may still be emitting the rest of the shortcut's chunk.
		const probe = probes.get(process.stdin);
		probe?.pause();
		const done = Promise.withResolvers<void>();
		let idle: NodeJS.Timeout | undefined;
		let finished = false;
		const finish = () => {
			if (finished) return;
			finished = true;
			clearTimeout(deadline);
			clearTimeout(idle);
			probe?.expirePending();
			done.resolve();
		};
		const deadline = setTimeout(finish, maxMs);
		const onData = () => {
			if (finished || probe?.pendingMs !== undefined) return;
			clearTimeout(idle);
			if (idleMs === 0) finish();
			else idle = setTimeout(finish, idleMs);
		};
		this.input = { kind: "draining", promise: done.promise, onData, finish };

		this.releaseKeyboardModes();
		onData();
		return done.promise;
	}

	stop(): void {
		if (this.input.kind === "stopped") return;
		if (this.input.kind === "draining") this.input.finish();
		this.input = { kind: "stopped" };
		// Disable bracketed paste mode
		process.stdout.write("\x1b[?2004l");

		// Disable focus reporting
		process.stdout.write(FOCUS_REPORTING_DISABLE_SEQUENCE);
		this._focusState = "unknown";

		// Restore the title saved by start(). Pop only what was pushed: a TUI that
		// never started still stops the terminal, and an extra pop would discard
		// an entry saved by the shell or a multiplexer. The title is kept for the
		// next start().
		if (this.titlePushed) {
			process.stdout.write(TITLE_POP_SEQUENCE);
			this.titlePushed = false;
		}

		this.releaseKeyboardModes();

		// Clean up StdinBuffer
		if (this.stdinBuffer) {
			probes.get(process.stdin)?.carryPrefix(this.stdinBuffer.getBuffer());
			this.stdinBuffer.destroy();
			this.stdinBuffer = undefined;
		}

		// Remove event handlers
		if (this.stdinDataHandler) {
			process.stdin.removeListener("data", this.stdinDataHandler);
			this.stdinDataHandler = undefined;
		}
		if (this.resizeHandler) {
			process.stdout.removeListener("resize", this.resizeHandler);
			this.resizeHandler = undefined;
		}

		// Pause stdin to prevent any buffered input (e.g., Ctrl+D) from being
		// re-interpreted after raw mode is disabled. This fixes a race condition
		// where Ctrl+D could close the parent shell over SSH.
		process.stdin.pause();

		// Restore raw mode state
		if (process.stdin.setRawMode) {
			process.stdin.setRawMode(this.wasRaw);
		}
	}

	write(data: string): void {
		process.stdout.write(data);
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
		return process.stdout.columns || Number(COLUMNS) || 80;
	}

	get rows(): number {
		const { LINES } = process.env;
		return process.stdout.rows || Number(LINES) || 24;
	}

	moveBy(lines: number): void {
		if (lines > 0) {
			// Move down
			process.stdout.write(`\x1b[${lines}B`);
		} else if (lines < 0) {
			// Move up
			process.stdout.write(`\x1b[${-lines}A`);
		}
		// lines === 0: no movement
	}

	hideCursor(): void {
		process.stdout.write("\x1b[?25l");
	}

	showCursor(): void {
		process.stdout.write("\x1b[?25h");
	}

	clearLine(): void {
		process.stdout.write("\x1b[K");
	}

	clearFromCursor(): void {
		process.stdout.write("\x1b[J");
	}

	clearScreen(): void {
		process.stdout.write("\x1b[2J\x1b[H"); // Clear screen and move to home (1,1)
	}

	setTitle(title: string): void {
		// While stopped, the shell or an external editor owns the terminal, and the
		// next start() would push Volt's title as the one to restore. Record the
		// title and let start() apply it.
		this.title = title;
		if (this.input.kind === "stopped") return;
		// OSC 0;title BEL - set terminal window title
		process.stdout.write(`\x1b]0;${title}\x07`);
	}

	alert(): void {
		// BEL is the most portable terminal alert: local terminals, Windows Terminal,
		// Apple Terminal, Linux terminal emulators, and tmux all handle or forward it.
		process.stdout.write(TERMINAL_ALERT_SEQUENCE);
	}

	notify(title: string, body: string): void {
		process.stdout.write(buildNotificationSequence(title, body));
	}
}
