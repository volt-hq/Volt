/**
 * StdinBuffer buffers input and emits complete sequences.
 *
 * This is necessary because stdin data events can arrive in partial chunks,
 * especially for escape sequences like mouse events. Without buffering,
 * partial sequences can be misinterpreted as regular keypresses.
 *
 * For example, the mouse SGR sequence `\x1b[<35;20;5m` might arrive as:
 * - Event 1: `\x1b`
 * - Event 2: `[<35`
 * - Event 3: `;20;5m`
 *
 * The buffer accumulates these until a complete sequence is detected.
 * Call the `process()` method to feed input data.
 *
 * Based on code from OpenTUI (https://github.com/anomalyco/opentui)
 * MIT License - Copyright (c) 2025 opentui
 */

import { EventEmitter } from "events";

const ESC = "\x1b";
export const ESC_PAIR = ESC + ESC;
export const STATUS_PREFIX = /^\x1b(?:\[[03]?)?$/;
// Only a possible reply, never user input or paste state, follows a stream to its next parser.
const carriedPrefixes = new WeakMap<object, StatusPrefix>();
const pasting = new WeakSet<StdinBuffer>();

type StatusPrefix = {
	bytes: string;
	/** Skip bytes from a previous renderer or an already dispatched event on mismatch. */
	replayFrom: number;
	/** A timed-out lone Escape is ambiguous; an intact pair has already been dispatched. */
	escapeKey: "held" | "dispatched" | undefined;
};

type InputSequence = string | { paste: string };

// A trailing Escape may belong to a pair, a control string terminator or a split reply.
function statusSuffix(buffer: string): string | undefined {
	const suffix = buffer.slice(buffer.lastIndexOf(ESC));
	return STATUS_PREFIX.test(suffix) ? suffix : undefined;
}

export function isStatusReply(sequence: string): boolean {
	return sequence === "\x1b[0n" || sequence === "\x1b[3n";
}

/** Never inject a query into a paste or an unfinished sequence (including a split paste opener). */
export function canProbe(buffer: StdinBuffer): boolean {
	if (pasting.has(buffer)) return false;
	return buffer.getBuffer() === "";
}

export const DEFAULT_SEQUENCE_TIMEOUT_MS = 50;
const DEFAULT_ESCAPE_TIMEOUT_MS = 10;
const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";
const SGR_MOUSE_PREFIX = /^\x1b\[<[\d;]*$/;
const SGR_MOUSE_SEQUENCE = /^\x1b\[<\d+;\d+;\d+[Mm]$/;
const SGR_MOUSE_TAIL = /^[\d;]*[Mm]/;

/**
 * Check if a string is a complete escape sequence or needs more data
 */
function isCompleteSequence(data: string): "complete" | "incomplete" | "not-escape" {
	if (!data.startsWith(ESC)) {
		return "not-escape";
	}

	if (data.length === 1) {
		return "incomplete";
	}

	const afterEsc = data.slice(1);

	// CSI sequences: ESC [
	if (afterEsc.startsWith("[")) {
		// Check for old-style mouse sequence: ESC[M + 3 bytes
		if (afterEsc.startsWith("[M")) {
			// Old-style mouse needs ESC[M + 3 bytes = 6 total
			return data.length >= 6 ? "complete" : "incomplete";
		}
		return isCompleteCsiSequence(data);
	}

	// OSC sequences: ESC ]
	if (afterEsc.startsWith("]")) {
		return isCompleteOscSequence(data);
	}

	// DCS sequences: ESC P ... ESC \ (includes XTVersion responses)
	if (afterEsc.startsWith("P")) {
		return isCompleteDcsSequence(data);
	}

	// APC sequences: ESC _ ... ESC \ (includes Kitty graphics responses)
	if (afterEsc.startsWith("_")) {
		return isCompleteApcSequence(data);
	}

	// SS3 sequences: ESC O
	if (afterEsc.startsWith("O")) {
		// ESC O followed by a single character
		return afterEsc.length >= 2 ? "complete" : "incomplete";
	}

	// Meta key sequences: ESC followed by a single character
	if (afterEsc.length === 1) {
		return "complete";
	}

	// Unknown escape sequence - treat as complete
	return "complete";
}

/**
 * Check if CSI sequence is complete
 * CSI sequences: ESC [ ... followed by a final byte (0x40-0x7E)
 */
function isCompleteCsiSequence(data: string): "complete" | "incomplete" {
	if (!data.startsWith(`${ESC}[`)) {
		return "complete";
	}

	// Need at least ESC [ and one more character
	if (data.length < 3) {
		return "incomplete";
	}

	const payload = data.slice(2);

	// CSI sequences end with a byte in the range 0x40-0x7E (@-~)
	// This includes all letters and several special characters
	const lastChar = payload[payload.length - 1];
	if (lastChar === undefined) return "incomplete";
	const lastCharCode = lastChar.charCodeAt(0);

	if (lastCharCode >= 0x40 && lastCharCode <= 0x7e) {
		// Special handling for SGR mouse sequences
		// Format: ESC[<B;X;Ym or ESC[<B;X;YM
		if (payload.startsWith("<")) {
			// Must have format: <digits;digits;digits[Mm]
			const mouseMatch = /^<\d+;\d+;\d+[Mm]$/.test(payload);
			if (mouseMatch) {
				return "complete";
			}
			// If it ends with M or m but doesn't match the pattern, still incomplete
			if (lastChar === "M" || lastChar === "m") {
				// Check if we have the right structure
				const parts = payload.slice(1, -1).split(";");
				if (parts.length === 3 && parts.every((p) => /^\d+$/.test(p))) {
					return "complete";
				}
			}

			return "incomplete";
		}

		return "complete";
	}

	return "incomplete";
}

/**
 * Check if OSC sequence is complete
 * OSC sequences: ESC ] ... ST (where ST is ESC \ or BEL)
 */
function isCompleteOscSequence(data: string): "complete" | "incomplete" {
	if (!data.startsWith(`${ESC}]`)) {
		return "complete";
	}

	// OSC sequences end with ST (ESC \) or BEL (\x07)
	if (data.endsWith(`${ESC}\\`) || data.endsWith("\x07")) {
		return "complete";
	}

	return "incomplete";
}

/**
 * Check if DCS (Device Control String) sequence is complete
 * DCS sequences: ESC P ... ST (where ST is ESC \)
 * Used for XTVersion responses like ESC P >| ... ESC \
 */
function isCompleteDcsSequence(data: string): "complete" | "incomplete" {
	if (!data.startsWith(`${ESC}P`)) {
		return "complete";
	}

	// DCS sequences end with ST (ESC \)
	if (data.endsWith(`${ESC}\\`)) {
		return "complete";
	}

	return "incomplete";
}

/**
 * Check if APC (Application Program Command) sequence is complete
 * APC sequences: ESC _ ... ST (where ST is ESC \)
 * Used for Kitty graphics responses like ESC _ G ... ESC \
 */
function isCompleteApcSequence(data: string): "complete" | "incomplete" {
	if (!data.startsWith(`${ESC}_`)) {
		return "complete";
	}

	// APC sequences end with ST (ESC \)
	if (data.endsWith(`${ESC}\\`)) {
		return "complete";
	}

	return "incomplete";
}

/**
 * Split accumulated buffer into complete sequences
 */
function parseUnmodifiedKittyPrintableCodepoint(sequence: string): number | undefined {
	const match = sequence.match(/^\x1b\[(\d+)(?::\d*)?(?::\d+)?u$/);
	if (!match) return undefined;

	const codepoint = parseInt(match[1]!, 10);
	return codepoint >= 32 ? codepoint : undefined;
}

function extractCompleteSequences(
	buffer: string,
	pendingStatus: StdinBufferOptions["pendingStatus"],
	sequences: InputSequence[],
): string {
	let pos = 0;

	while (pos < buffer.length) {
		const remaining = buffer.slice(pos);

		// Try to extract a sequence starting at this position
		if (remaining.startsWith(ESC)) {
			// Find the end of this escape sequence
			let seqEnd = 1;
			while (seqEnd <= remaining.length) {
				const candidate = remaining.slice(0, seqEnd);
				const status = isCompleteSequence(candidate);

				if (status === "complete") {
					// WezTerm with enable_kitty_keyboard sends the Escape key press as a
					// raw '\x1b' byte (simple text path in encode_kitty, ignoring
					// DISAMBIGUATE_ESCAPE_CODES) and the release as a full Kitty CSI-u
					// sequence. These arrive concatenated as '\x1b\x1b[27;...u'.
					// The buffer would normally treat '\x1b\x1b' as a complete meta-key
					// sequence (ESC + single char), leaving '[27;...u' to be typed as
					// plain text. If the character immediately following '\x1b\x1b'
					// would begin a new escape sequence, emit only the first ESC and
					// restart from the second.
					if (candidate === ESC_PAIR) {
						const nextChar = remaining[seqEnd];
						if (
							nextChar === "[" || // CSI
							nextChar === "]" || // OSC
							nextChar === "O" || // SS3
							nextChar === "P" || // DCS
							nextChar === "_" // APC
						) {
							sequences.push(ESC);
							pos += 1;
							break;
						}
					}
					sequences.push(candidate);
					pos += seqEnd;
					break;
				} else if (status === "incomplete") {
					// CSI and SS3 restart on Escape. Inside OSC, DCS or APC it may instead
					// start the string terminator, so split only on a recognized reply.
					if (
						remaining[seqEnd] === ESC &&
						pendingStatus?.() &&
						(candidate[1] === "[" || candidate[1] === "O" || isStatusReply(remaining.slice(seqEnd, seqEnd + 4)))
					) {
						sequences.push(candidate);
						pos += seqEnd;
						break;
					}
					seqEnd++;
				} else {
					// Should not happen when starting with ESC
					sequences.push(candidate);
					pos += seqEnd;
					break;
				}
			}

			if (seqEnd > remaining.length) {
				return remaining;
			}
		} else {
			// Not an escape sequence - take a single character
			sequences.push(remaining[0]!);
			pos++;
		}
	}

	return "";
}

export type StdinBufferOptions = {
	/**
	 * Maximum time to wait for an incomplete sequence such as CSI or mouse
	 * (default: 50ms).
	 */
	timeout?: number;
	/**
	 * Maximum time to wait after a lone ESC before treating it as Escape
	 * (default: 10ms). Increase for high-latency Alt+key input (SSH).
	 */
	escapeTimeout?: number;
	/** Read live: a shortcut earlier in the same chunk may have started a drain. */
	pendingStatus?: () => "active" | "draining" | undefined;
	/** Identifies the same input across parser replacement. */
	statusStream?: object;
};

export type StdinBufferEventMap = {
	data: [string];
	paste: [string];
};

/**
 * Buffers stdin input and emits complete sequences via the 'data' event.
 * Handles partial escape sequences that arrive across multiple chunks.
 */
export class StdinBuffer extends EventEmitter<StdinBufferEventMap> {
	private buffer: string = "";
	private timeout: ReturnType<typeof setTimeout> | null = null;
	private readonly timeoutMs: number;
	private readonly escapeTimeoutMs: number;
	private readonly pendingStatus: StdinBufferOptions["pendingStatus"];
	private readonly statusStream: object | undefined;
	private statusPrefix: StatusPrefix | undefined;
	private replyQueued = false;
	private pasteBuffer: string = "";
	private pendingKittyPrintableCodepoint: number | undefined;
	private staleMouseFragment: string | undefined;

	constructor(options: StdinBufferOptions = {}) {
		super();
		this.timeoutMs = options.timeout ?? DEFAULT_SEQUENCE_TIMEOUT_MS;
		this.escapeTimeoutMs = options.escapeTimeout ?? DEFAULT_ESCAPE_TIMEOUT_MS;
		this.pendingStatus = options.pendingStatus;
		this.statusStream = options.statusStream;
		if (this.statusStream) {
			this.statusPrefix = carriedPrefixes.get(this.statusStream);
			carriedPrefixes.delete(this.statusStream);
		}
	}

	public process(data: string | Buffer): void {
		// Clear any pending timeout
		if (this.timeout) {
			clearTimeout(this.timeout);
			this.timeout = null;
		}

		// Handle high-byte conversion (for compatibility with parseKeypress)
		// If buffer has single byte > 127, convert to ESC + (byte - 128)
		let str: string;
		if (Buffer.isBuffer(data)) {
			if (data.length === 1 && data[0]! > 127) {
				const byte = data[0]! - 128;
				str = `\x1b${String.fromCharCode(byte)}`;
			} else {
				str = data.toString();
			}
		} else {
			str = data;
		}

		// Reattach the tail of a mouse report whose prefix timed out (slow transports such as SSH),
		// so the tail is not typed into the focused input as text.
		const staleMouseFragment = this.staleMouseFragment;
		this.staleMouseFragment = undefined;
		if (staleMouseFragment !== undefined) {
			const tail = SGR_MOUSE_TAIL.exec(str)?.[0];
			if (tail !== undefined && SGR_MOUSE_SEQUENCE.test(staleMouseFragment + tail)) {
				str = staleMouseFragment + str;
			}
		}

		if (str.length === 0 && this.buffer.length === 0) {
			this.emitDataSequence("");
			return;
		}

		const sequences: InputSequence[] = [];
		// A timeout or renderer switch left a possible reply. Never replay bytes
		// from another renderer or an Escape already dispatched as a key.
		if (this.statusPrefix) {
			const prefix = this.statusPrefix;
			const candidate = prefix.bytes + str;
			if (STATUS_PREFIX.test(candidate)) {
				this.holdStatusPrefix({ ...prefix, bytes: candidate });
				return;
			}
			this.statusPrefix = undefined;
			if (isStatusReply(candidate.slice(0, 4))) str = candidate;
			else if (prefix.escapeKey === "held") {
				for (const key of prefix.bytes) sequences.push(key);
			} else if (prefix.replayFrom === 0) sequences.push(prefix.bytes);
			else str = candidate.slice(prefix.replayFrom);
		}

		// A chunk ended in ESC ESC while awaiting a status report. Only split
		// that key if the second Escape actually introduces the reply.
		if (this.buffer.startsWith(ESC_PAIR)) {
			const candidate = this.buffer.slice(1) + str;
			if (STATUS_PREFIX.test(candidate)) {
				this.buffer += str;
				this.scheduleFlush();
				return;
			}
			if (!isStatusReply(candidate.slice(0, 4))) {
				str = this.buffer.slice(2) + str;
				this.buffer = "";
				sequences.push(ESC_PAIR);
			}
		}

		// Parse the whole chunk before any key or paste listener can replace this parser.
		// Only the unparsed suffix outside a paste can belong to the next renderer.
		this.buffer += str;
		while (this.buffer) {
			if (!pasting.has(this)) {
				const start = this.buffer.indexOf(BRACKETED_PASTE_START);
				if (start === -1) {
					this.buffer = extractCompleteSequences(this.buffer, this.pendingStatus, sequences);
					break;
				}
				extractCompleteSequences(this.buffer.slice(0, start), this.pendingStatus, sequences);
				this.buffer = this.buffer.slice(start + BRACKETED_PASTE_START.length);
				pasting.add(this);
			}
			this.pasteBuffer += this.buffer;
			this.buffer = "";
			const end = this.pasteBuffer.indexOf(BRACKETED_PASTE_END);
			if (end === -1) break;
			sequences.push({ paste: this.pasteBuffer.slice(0, end) });
			this.buffer = this.pasteBuffer.slice(end + BRACKETED_PASTE_END.length);
			this.pasteBuffer = "";
			pasting.delete(this);
		}

		// A reply already in the batch satisfies the only outstanding probe. Don't
		// transfer a later Escape or CSI if an earlier callback switches renderers.
		const trailingPair = !this.buffer && !pasting.has(this) && sequences.at(-1) === ESC_PAIR;
		if ((this.buffer || trailingPair) && this.pendingStatus?.()) {
			this.replyQueued = sequences.some((sequence) => typeof sequence === "string" && isStatusReply(sequence));
			if (trailingPair && !this.replyQueued) {
				sequences.pop();
				this.buffer = ESC_PAIR;
			}
		}
		for (const sequence of sequences) {
			if (typeof sequence === "string") this.emitDataSequence(sequence);
			else {
				this.pendingKittyPrintableCodepoint = undefined;
				this.emit("paste", sequence.paste);
			}
		}
		this.replyQueued = false;
		if (this.buffer) this.scheduleFlush();
	}

	private holdStatusPrefix(prefix: StatusPrefix): void {
		this.statusPrefix = prefix;
		// Only typing after a dispatched pair can time out. A held Escape may still be a reply.
		if (
			prefix.escapeKey !== "dispatched" ||
			prefix.bytes.length === prefix.replayFrom ||
			this.pendingStatus?.() !== "active"
		)
			return;
		this.timeout = setTimeout(() => {
			this.timeout = null;
			if (this.pendingStatus?.() === "draining") return;
			this.statusPrefix = undefined;
			for (const key of prefix.bytes.slice(prefix.replayFrom)) this.emitDataSequence(key);
		}, this.timeoutMs);
	}

	private scheduleFlush(): void {
		const isEscapeKey = this.buffer === ESC || this.buffer.startsWith(ESC_PAIR);
		this.timeout = setTimeout(
			() => {
				this.timeout = null;
				const pending = this.pendingStatus?.();
				if (pending) {
					const bytes = statusSuffix(this.buffer);
					if (bytes) {
						const interrupted = this.buffer.slice(0, -bytes.length);
						this.buffer = "";
						// Never dispatch a possible reply as an interrupt. On mismatch replay a
						// timed-out Escape separately from the characters that followed it.
						const escapeKey =
							pending === "active" && isEscapeKey ? (interrupted ? "dispatched" : "held") : undefined;
						// An Escape at the end of a control string may still introduce ST.
						const replayFrom =
							escapeKey === "dispatched" || (!isEscapeKey && interrupted && bytes === ESC) ? 1 : 0;
						this.holdStatusPrefix({ bytes, replayFrom, escapeKey });
						if (escapeKey === "dispatched") this.emitDataSequence(ESC_PAIR);
						else if (!isEscapeKey && interrupted) this.emitDataSequence(interrupted);
						return;
					}
				}
				if (SGR_MOUSE_PREFIX.test(this.buffer)) {
					// A partial mouse report is never a key; hold it until its tail arrives.
					this.staleMouseFragment = this.buffer;
					this.buffer = "";
					return;
				}
				for (const sequence of this.flush()) this.emitDataSequence(sequence);
			},
			isEscapeKey ? this.escapeTimeoutMs : this.timeoutMs,
		);
	}

	private emitDataSequence(sequence: string): void {
		const rawCodepoint = sequence.length === 1 ? sequence.codePointAt(0) : undefined;
		if (rawCodepoint !== undefined && rawCodepoint === this.pendingKittyPrintableCodepoint) {
			this.pendingKittyPrintableCodepoint = undefined;
			return;
		}

		this.pendingKittyPrintableCodepoint = parseUnmodifiedKittyPrintableCodepoint(sequence);
		this.emit("data", sequence);
	}

	flush(): string[] {
		if (this.timeout) {
			clearTimeout(this.timeout);
			this.timeout = null;
		}

		if (this.buffer.length === 0) {
			return [];
		}

		const sequences = this.buffer.startsWith(ESC_PAIR) ? [ESC_PAIR, ...this.buffer.slice(2)] : [this.buffer];
		this.buffer = "";
		this.pendingKittyPrintableCodepoint = undefined;
		return sequences;
	}

	clear(): void {
		if (this.timeout) {
			clearTimeout(this.timeout);
			this.timeout = null;
		}
		this.buffer = "";
		pasting.delete(this);
		this.pasteBuffer = "";
		this.pendingKittyPrintableCodepoint = undefined;
		this.staleMouseFragment = undefined;
		this.statusPrefix = undefined;
		this.replyQueued = false;
	}

	getBuffer(): string {
		return this.buffer;
	}

	destroy(): void {
		if (this.statusStream && !this.replyQueued && this.pendingStatus?.()) {
			const prefix = this.statusPrefix?.bytes ?? statusSuffix(this.buffer);
			if (prefix) {
				carriedPrefixes.set(this.statusStream, {
					bytes: prefix,
					replayFrom: prefix.length,
					escapeKey: this.statusPrefix?.escapeKey === "dispatched" ? "dispatched" : undefined,
				});
			}
		}
		this.clear();
	}
}
