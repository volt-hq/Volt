/**
 * Drag-and-drop image path detection and composer draft image attachment state.
 *
 * When a user drops one or more local image files into the terminal (or pastes
 * an image from the clipboard), each image is registered here with a monotonic
 * inline marker (`[Image #1]`, `[Image #2]`, ...). Active attachments are
 * derived from markers present in the editor text so deletion and undo stay in
 * sync automatically.
 */

import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ImageContent } from "@hansjm10/volt-ai";
import { type ImageDimensions, probeImageBytes } from "@hansjm10/volt-tui";
import { detectSupportedImageMimeTypeFromFileSync } from "../../utils/mime.ts";

const MAX_DROPPED_PASTE_CHARS = 16_384;
const MAX_DROPPED_PATH_TOKENS = 32;
const MAX_DIMENSION_PROBE_BYTES = 32 * 1024 * 1024;

const IMAGE_EXTENSION_PATTERN = /\.(png|jpe?g|gif|webp)$/i;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:[\\/]/;
const URI_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

export interface DroppedImageFile {
	readonly filePath: string;
	readonly label: string;
	readonly mimeType: string;
	readonly sizeBytes: number;
}

export interface DraftImageAttachment {
	readonly id: number;
	readonly marker: string;
	readonly label: string;
	readonly mimeType: string;
	readonly filePath?: string;
	readonly image?: ImageContent;
	readonly sizeBytes: number;
	dimensions?: ImageDimensions;
}

export function formatImageMarker(id: number): string {
	return `[Image #${id}]`;
}

/**
 * Parse a pasted or dropped string into raw candidate path tokens if and only
 * if the entire string is a whitespace/newline-separated sequence of path-like
 * tokens. Handles single/double quotes, PowerShell `& '...'` drag-drop syntax,
 * POSIX backslash escapes, and `file://` URIs.
 */
export function parseDroppedPathTokens(rawText: string): string[] | null {
	const trimmed = rawText.trim();
	if (!trimmed || trimmed.length > MAX_DROPPED_PASTE_CHARS) return null;

	const tokens: string[] = [];
	let i = 0;
	const len = trimmed.length;

	while (i < len) {
		while (i < len && /\s/.test(trimmed[i]!)) i++;
		if (i >= len) break;

		// PowerShell / Windows Terminal drops quoted paths prefixed with `& `.
		if (trimmed[i] === "&" && i + 1 < len && /\s/.test(trimmed[i + 1]!)) {
			let next = i + 1;
			while (next < len && /\s/.test(trimmed[next]!)) next++;
			if (next < len && (trimmed[next] === "'" || trimmed[next] === '"')) {
				i = next;
			}
		}

		const ch = trimmed[i]!;
		if (ch === "'" || ch === '"') {
			const quote = ch;
			let value = "";
			i++;
			let closed = false;
			while (i < len) {
				const cur = trimmed[i]!;
				if (quote === "'" && cur === "'") {
					// PowerShell escapes an embedded single quote inside single quotes as `''`.
					if (i + 1 < len && trimmed[i + 1] === "'") {
						value += "'";
						i += 2;
						continue;
					}
					closed = true;
					i++;
					break;
				}
				if (quote === '"' && cur === '"') {
					closed = true;
					i++;
					break;
				}
				if (quote === '"' && cur === "\\" && i + 1 < len && trimmed[i + 1] === '"') {
					value += '"';
					i += 2;
					continue;
				}
				value += cur;
				i++;
			}
			if (!closed || !value) return null;
			// Quotes must end at whitespace or end-of-input (unless POSIX `'\''` splice follows).
			while (quote === "'" && i < len && trimmed[i] === "\\" && trimmed[i + 1] === "'") {
				value += "'";
				i += 2;
				if (i < len && trimmed[i] === "'") {
					i++;
					let nextClosed = false;
					while (i < len) {
						if (trimmed[i] === "'") {
							nextClosed = true;
							i++;
							break;
						}
						value += trimmed[i]!;
						i++;
					}
					if (!nextClosed) return null;
				}
			}
			if (i < len && !/\s/.test(trimmed[i]!)) return null;
			tokens.push(value);
		} else {
			// Detect Windows drive (`C:\...`) or UNC (`\\server\...`) so literal backslashes are preserved.
			const isWindowsPath =
				WINDOWS_DRIVE_PATTERN.test(trimmed.slice(i)) ||
				(trimmed[i] === "\\" && i + 1 < len && trimmed[i + 1] === "\\");
			let value = "";
			while (i < len && !/\s/.test(trimmed[i]!)) {
				const cur = trimmed[i]!;
				if (!isWindowsPath && cur === "\\" && i + 1 < len) {
					value += trimmed[i + 1]!;
					i += 2;
					continue;
				}
				value += cur;
				i++;
			}
			if (!value) return null;
			tokens.push(value);
		}

		if (tokens.length > MAX_DROPPED_PATH_TOKENS) return null;
	}

	return tokens.length > 0 ? tokens : null;
}

/** Normalize a parsed token (`file://` URI, `~` home path, or relative path) to an absolute path, or null if non-path. */
export function normalizeDroppedPath(token: string, cwd: string): string | null {
	const value = token.trim();
	if (!value) return null;

	if (/^file:\/\//i.test(value)) {
		try {
			return fileURLToPath(value);
		} catch {
			return null;
		}
	}

	// Reject non-file URI schemes (e.g. `https://example.com/a.png`), keeping Windows drive letters (`C:\...`).
	if (URI_SCHEME_PATTERN.test(value) && !WINDOWS_DRIVE_PATTERN.test(value)) {
		return null;
	}

	const looksLikePath =
		IMAGE_EXTENSION_PATTERN.test(value) ||
		WINDOWS_DRIVE_PATTERN.test(value) ||
		value.startsWith("\\\\") ||
		value.startsWith("/") ||
		value.startsWith("~/") ||
		value.startsWith("~\\") ||
		value.startsWith("./") ||
		value.startsWith("../") ||
		value.startsWith(".\\") ||
		value.startsWith("..\\");
	if (!looksLikePath) return null;

	if (value === "~") return os.homedir();
	if (value.startsWith("~/") || value.startsWith("~\\")) {
		return path.join(os.homedir(), value.slice(2));
	}
	if (WINDOWS_DRIVE_PATTERN.test(value) || value.startsWith("\\\\")) {
		return value;
	}
	return path.resolve(cwd, value);
}

function inspectImageFileSync(candidatePath: string, cwd: string): DroppedImageFile | null {
	const resolved = normalizeDroppedPath(candidatePath, cwd);
	if (!resolved) return null;

	try {
		const stats = statSync(resolved);
		if (!stats.isFile() || stats.size <= 0) return null;
		const mimeType = detectSupportedImageMimeTypeFromFileSync(resolved);
		if (!mimeType) return null;
		return {
			filePath: resolved,
			label: path.basename(resolved),
			mimeType,
			sizeBytes: stats.size,
		};
	} catch {
		return null;
	}
}

/**
 * Resolve a pasted/dropped payload to existing supported image files.
 * Returns null unless the entire payload consists of valid existing image files.
 */
export function resolveDroppedImageFiles(rawText: string, cwd: string): DroppedImageFile[] | null {
	const tokens = parseDroppedPathTokens(rawText);
	if (!tokens) return null;

	const resolved: DroppedImageFile[] = [];
	let allValid = true;
	for (const token of tokens) {
		const file = inspectImageFileSync(token, cwd);
		if (!file) {
			allValid = false;
			break;
		}
		resolved.push(file);
	}
	if (allValid && resolved.length > 0) {
		return resolved;
	}

	// Fallback for unquoted paths containing spaces (single line or one path per line).
	const trimmed = rawText.trim();
	if (tokens.length > 1 && !trimmed.includes('"') && !trimmed.includes("'")) {
		if (!trimmed.includes("\n")) {
			const single = inspectImageFileSync(trimmed, cwd);
			if (single) return [single];
		} else {
			const lines = trimmed
				.split("\n")
				.map((line) => line.trim())
				.filter(Boolean);
			if (lines.length > 0 && lines.length <= MAX_DROPPED_PATH_TOKENS) {
				const byLine = lines.map((line) => inspectImageFileSync(line, cwd));
				if (byLine.every((file): file is DroppedImageFile => file !== null)) {
					return byLine;
				}
			}
		}
	}

	return null;
}

/** Probe dimensions of a file-backed draft attachment asynchronously without blocking input. */
export function probeDraftAttachmentDimensions(attachment: DraftImageAttachment, onUpdated: () => void): void {
	if (attachment.dimensions || !attachment.filePath || attachment.sizeBytes > MAX_DIMENSION_PROBE_BYTES) {
		return;
	}
	const filePath = attachment.filePath;
	void readFile(filePath)
		.then((bytes) => {
			const probed = probeImageBytes(bytes);
			if (!probed) return;
			attachment.dimensions = { widthPx: probed.widthPx, heightPx: probed.heightPx };
			onUpdated();
		})
		.catch(() => undefined);
}

/**
 * Holds composer draft image attachments across edits and undo until submitted
 * or cleared. Active attachments are derived from `[Image #N]` markers present
 * in the current editor text.
 */
export class DraftImageStore {
	private nextId = 1;
	private readonly byMarker = new Map<string, DraftImageAttachment>();

	addFile(file: DroppedImageFile & { dimensions?: ImageDimensions }): DraftImageAttachment {
		const id = this.nextId++;
		const marker = formatImageMarker(id);
		const attachment: DraftImageAttachment = {
			id,
			marker,
			label: file.label,
			mimeType: file.mimeType,
			filePath: file.filePath,
			sizeBytes: file.sizeBytes,
			...(file.dimensions === undefined ? {} : { dimensions: file.dimensions }),
		};
		this.byMarker.set(marker, attachment);
		return attachment;
	}

	addMemoryImage(image: ImageContent, label: string, dimensions?: ImageDimensions): DraftImageAttachment {
		const id = this.nextId++;
		const marker = formatImageMarker(id);
		const attachment: DraftImageAttachment = {
			id,
			marker,
			label,
			mimeType: image.mimeType,
			image,
			sizeBytes: Math.floor((image.data.length * 3) / 4),
			...(dimensions === undefined ? {} : { dimensions }),
		};
		this.byMarker.set(marker, attachment);
		return attachment;
	}

	/** All registered markers in this draft (kept across delete/undo until clear). */
	allMarkers(): string[] {
		return [...this.byMarker.keys()];
	}

	/** Attachments whose markers currently appear in `text`, ordered by first occurrence. */
	activeInText(text: string): DraftImageAttachment[] {
		if (this.byMarker.size === 0 || !text) return [];
		const found: Array<{ index: number; attachment: DraftImageAttachment }> = [];
		for (const [marker, attachment] of this.byMarker) {
			const index = text.indexOf(marker);
			if (index !== -1) found.push({ index, attachment });
		}
		found.sort((a, b) => a.index - b.index);
		return found.map((entry) => entry.attachment);
	}

	/** Snapshot active attachments referenced in `text`, keyed by marker string. */
	snapshotForText(text: string): Map<string, DraftImageAttachment> {
		const snapshot = new Map<string, DraftImageAttachment>();
		for (const attachment of this.activeInText(text)) {
			snapshot.set(attachment.marker, attachment);
		}
		return snapshot;
	}

	/**
	 * Replace draft markers with their file paths when sending to a text-only
	 * model so the prompt stays meaningful without opaque `[Image #N]` tokens.
	 */
	expandMarkersToPaths(text: string, snapshot?: ReadonlyMap<string, DraftImageAttachment>): string {
		const source = snapshot ?? this.byMarker;
		if (source.size === 0 || !text) return text;
		return text.replace(/\[Image #\d+\]/g, (match) => {
			const attachment = source.get(match);
			if (!attachment?.filePath) return match;
			return /\s/.test(attachment.filePath) ? `"${attachment.filePath}"` : attachment.filePath;
		});
	}

	clear(): void {
		this.byMarker.clear();
		this.nextId = 1;
	}
}
