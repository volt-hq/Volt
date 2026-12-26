/**
 * Prompt image path parsing and submit-time attachment preparation.
 *
 * Interactive mode attaches images in two ways:
 * 1. Explicit composer attachments staged on drag-and-drop or clipboard paste
 *    (referenced inline by `[Image #N]` markers and shown in the attachment strip).
 * 2. Submit-time scanning of image file paths typed or `@`-completed directly in
 *    the prompt text.
 *
 * Both share the protocol's image count and combined byte budgets. Callers gate
 * on the current model's image support — for text-only models paths stay plain
 * text and the vision-capable `read` tool remains the fallback.
 */

import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Api, ImageContent, Model } from "@hansjm10/volt-ai";
import {
	RPC_CONVERSATION_INPUT_IMAGE_DATA_MAX_UTF8_BYTES,
	RPC_CONVERSATION_INPUT_IMAGE_MIME_TYPE_MAX_UTF8_BYTES,
	RPC_CONVERSATION_INPUT_IMAGES_MAX_UTF8_BYTES,
	RPC_CONVERSATION_INPUT_MAX_IMAGES,
} from "@hansjm10/volt-protocol/wire-limits";
import { resolveReadPathAsync } from "../../core/tools/path-utils.ts";
import { resizeImage } from "../../utils/image-resize.ts";
import { detectSupportedImageMimeTypeFromFile } from "../../utils/mime.ts";
import type { ComposerImageAttachment } from "./composer-images.ts";

export const MAX_PROMPT_IMAGE_ATTACHMENTS = RPC_CONVERSATION_INPUT_MAX_IMAGES;

const IMAGE_EXTENSION_PATTERN = /\.(png|jpe?g|gif|webp)$/i;
const REMOTE_URL_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const WINDOWS_DRIVE_PATH_PATTERN = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_PATH_PATTERN = /^\\\\[^\\\s]+\\[^\\\s]+/;
const POSIX_SHELL_ESCAPABLE = /[\s'"\\()[\]{}&;$#!*?~|<>`,=]/;

export interface PromptImageAttachments {
	images: ImageContent[];
	/** Absolute paths or labels of attached images, in prompt order. */
	attachedPaths: string[];
	/** Image paths or labels dropped because the attachment cap was reached. */
	cappedPaths: string[];
	/** Image paths or labels that could not be loaded or resized under the size limit. */
	failedPaths: string[];
}

/** Decode a `file://` URI into a local filesystem path across platforms. */
export function decodeFileUri(token: string): string | null {
	if (!/^file:\/\//i.test(token)) return null;
	try {
		const url = new URL(token);
		if (url.protocol !== "file:") return null;
		try {
			return fileURLToPath(url);
		} catch {
			// Cross-platform fallback (e.g., POSIX `file:///Users/...` parsed on Windows).
			const decoded = decodeURIComponent(url.pathname);
			return decoded || null;
		}
	} catch {
		return null;
	}
}

function isWindowsBarePathStart(text: string, index: number): boolean {
	const slice = text.slice(index);
	return WINDOWS_DRIVE_PATH_PATTERN.test(slice) || slice.startsWith("\\\\");
}

interface ParsedToken {
	readonly value: string;
	readonly quoted: boolean;
	readonly hadFileUri: boolean;
}

/**
 * Tokenize text into shell/drag-drop path tokens:
 * - Double- or single-quoted segments (with optional `@` prefix)
 * - PowerShell drag-and-drop `& '...'` / `& "..."` prefixes
 * - Windows bare drive (`C:\...`) and UNC (`\\host\share\...`) paths without eating backslashes
 * - POSIX backslash-escaped spaces/metacharacters (`/Users/a/My\ File\ \(1\).png`)
 * - `file://` URIs decoded to local paths
 */
function tokenizePaths(text: string, options: { strictQuotes?: boolean } = {}): ParsedToken[] | null {
	const tokens: ParsedToken[] = [];
	let i = 0;
	while (i < text.length) {
		if (/\s/.test(text[i]!)) {
			i++;
			continue;
		}

		// PowerShell drag-and-drop prefixes paths containing spaces with `& '...'` or `& "..."`.
		if (text[i] === "&") {
			let afterAmp = i + 1;
			while (afterAmp < text.length && /[ \t]/.test(text[afterAmp]!)) afterAmp++;
			if (afterAmp > i + 1 && (text[afterAmp] === "'" || text[afterAmp] === '"')) {
				i = afterAmp;
				continue;
			}
		}

		const start = i;
		if (text[i] === "@") {
			i++;
		}
		const quote = text[i] === '"' || text[i] === "'" ? text[i] : undefined;
		if (quote) {
			const end = text.indexOf(quote, i + 1);
			if (end !== -1) {
				const raw = text.slice(i + 1, end);
				const decoded = decodeFileUri(raw);
				tokens.push({ value: decoded ?? raw, quoted: true, hadFileUri: decoded !== null });
				i = end + 1;
				continue;
			}
			if (options.strictQuotes) {
				return null;
			}
		}

		const tokenStart = start === i ? start : start + 1;
		const windowsBare = isWindowsBarePathStart(text, tokenStart);
		let j = tokenStart;
		let value = "";
		while (j < text.length) {
			const ch = text[j]!;
			if (/\s/.test(ch)) break;
			if (!windowsBare && ch === "\\" && j + 1 < text.length && POSIX_SHELL_ESCAPABLE.test(text[j + 1]!)) {
				value += text[j + 1]!;
				j += 2;
				continue;
			}
			value += ch;
			j++;
		}

		if (value) {
			const decoded = decodeFileUri(value);
			tokens.push({ value: decoded ?? value, quoted: false, hadFileUri: decoded !== null });
		}
		i = j;
	}
	return tokens;
}

/**
 * Extract candidate path tokens from prompt text: double- or single-quoted
 * segments (with optional `@` prefix), PowerShell `& '...'` paths, POSIX
 * backslash-escaped paths, `file://` URIs, and whitespace-separated bare tokens.
 */
export function extractPathTokens(text: string): string[] {
	return (tokenizePaths(text) ?? []).map((token) => token.value);
}

/** Whether a token has an explicit filesystem path root (absolute, home, relative, drive, UNC, or `file://`). */
function hasPathRoot(token: string, hadFileUri = false): boolean {
	if (hadFileUri) return true;
	if (REMOTE_URL_PATTERN.test(token)) return /^file:\/\//i.test(token);
	return (
		token.startsWith("/") ||
		token.startsWith("~") ||
		token.startsWith("./") ||
		token.startsWith("../") ||
		token.startsWith(".\\") ||
		token.startsWith("..\\") ||
		WINDOWS_DRIVE_PATH_PATTERN.test(token) ||
		WINDOWS_UNC_PATH_PATTERN.test(token)
	);
}

/**
 * Whether a token is worth a filesystem check: path-shaped or carrying a
 * supported image extension (excluding remote URLs like `https://...`).
 */
function isPathLikeToken(token: string, hadFileUri = false): boolean {
	if (!hadFileUri && REMOTE_URL_PATTERN.test(token) && !/^file:\/\//i.test(token)) {
		return false;
	}
	return hasPathRoot(token, hadFileUri) || IMAGE_EXTENSION_PATTERN.test(token);
}

/**
 * Parse a bracketed-paste payload as dropped file paths.
 * Returns candidate paths only when the entire pasted payload consists of one
 * or more rooted filesystem paths (or `file://` URIs), rejecting prose and
 * remote URLs so ordinary text paste is never intercepted.
 */
export function parseDroppedPaths(pastedText: string): string[] | null {
	const trimmed = pastedText.trim();
	if (!trimmed) return null;
	const tokens = tokenizePaths(trimmed, { strictQuotes: true });
	if (!tokens || tokens.length === 0) return null;
	for (const token of tokens) {
		if (!hasPathRoot(token.value, token.hadFileUri)) {
			return null;
		}
	}
	return tokens.map((token) => token.value);
}

/** Whether prompt text names anything an image attachment could load from: a path-like token. */
export function mayAttachImages(text: string): boolean {
	return extractPathTokens(text).some((token) => isPathLikeToken(token));
}

type PreparedCandidate =
	| {
			readonly kind: "file";
			readonly path: string;
			readonly mimeType: string;
			readonly requestedBytes: number;
	  }
	| {
			readonly kind: "bytes";
			readonly label: string;
			readonly bytes: Uint8Array;
			readonly mimeType: string;
			readonly requestedBytes: number;
	  }
	| {
			readonly kind: "encoded";
			readonly label: string;
			readonly image: ImageContent;
			readonly requestedBytes: number;
	  };

function requestedBytesForRawSize(sizeBytes: number): number {
	return (
		Math.min(Math.ceil(sizeBytes / 3) * 4, RPC_CONVERSATION_INPUT_IMAGE_DATA_MAX_UTF8_BYTES) +
		RPC_CONVERSATION_INPUT_IMAGE_MIME_TYPE_MAX_UTF8_BYTES
	);
}

async function encodeCandidates(candidates: readonly PreparedCandidate[]): Promise<PromptImageAttachments | null> {
	const result: PromptImageAttachments = { images: [], attachedPaths: [], cappedPaths: [], failedPaths: [] };
	let remainingBytes = RPC_CONVERSATION_INPUT_IMAGES_MAX_UTF8_BYTES;

	for (const [index, candidate] of candidates.entries()) {
		const idLabel = candidate.kind === "file" ? candidate.path : candidate.label;
		const remainingSlots = MAX_PROMPT_IMAGE_ATTACHMENTS - result.images.length;
		if (remainingSlots === 0) {
			result.cappedPaths.push(idLabel);
			continue;
		}

		// Reserve a fair share for each remaining image, but only its source
		// size when smaller. Unused bytes stay available to later attachments.
		const pending = candidates.slice(index, index + remainingSlots);
		const share = Math.floor(remainingBytes / pending.length);
		const reservedBytes = pending.slice(1).reduce((total, image) => total + Math.min(image.requestedBytes, share), 0);
		const maxBytes = Math.min(
			RPC_CONVERSATION_INPUT_IMAGE_DATA_MAX_UTF8_BYTES,
			remainingBytes - reservedBytes - RPC_CONVERSATION_INPUT_IMAGE_MIME_TYPE_MAX_UTF8_BYTES,
		);

		try {
			if (candidate.kind === "encoded") {
				const dataBytes = Buffer.byteLength(candidate.image.data, "utf8");
				const mimeBytes = Buffer.byteLength(candidate.image.mimeType, "utf8");
				if (dataBytes <= maxBytes) {
					remainingBytes -= dataBytes + mimeBytes;
					result.images.push(candidate.image);
					result.attachedPaths.push(idLabel);
					continue;
				}
				const decoded = Buffer.from(candidate.image.data, "base64");
				const resized = await resizeImage(decoded, candidate.image.mimeType, { maxBytes });
				if (!resized) {
					result.failedPaths.push(idLabel);
					continue;
				}
				remainingBytes -= Buffer.byteLength(resized.data, "utf8") + Buffer.byteLength(resized.mimeType, "utf8");
				result.images.push({ type: "image", mimeType: resized.mimeType, data: resized.data });
				result.attachedPaths.push(idLabel);
				continue;
			}

			const content = candidate.kind === "file" ? await readFile(candidate.path) : Buffer.from(candidate.bytes);
			const resized = await resizeImage(content, candidate.mimeType, { maxBytes });
			if (!resized) {
				result.failedPaths.push(idLabel);
				continue;
			}
			remainingBytes -= Buffer.byteLength(resized.data, "utf8") + Buffer.byteLength(resized.mimeType, "utf8");
			result.images.push({ type: "image", mimeType: resized.mimeType, data: resized.data });
			result.attachedPaths.push(idLabel);
		} catch {
			result.failedPaths.push(idLabel);
		}
	}

	if (result.images.length === 0 && result.failedPaths.length === 0 && result.cappedPaths.length === 0) {
		return null;
	}
	return result;
}

/**
 * Scan prompt text for existing image files and load them as attachments,
 * resized through the shared image pipeline within the protocol's per-image
 * and combined byte budgets. Returns null when the model does not accept
 * images (leave the paths as plain text) or when nothing matched.
 */
export async function collectPromptImageAttachments(
	text: string,
	cwd: string,
	model: Pick<Model<Api>, "input"> | undefined | null,
	composerAttachments: readonly ComposerImageAttachment[] = [],
): Promise<PromptImageAttachments | null> {
	if (!model?.input.includes("image")) {
		return null;
	}

	const seenFiles = new Set<string>();
	const candidates: PreparedCandidate[] = [];

	// 1. Explicit composer attachments first (in marker order).
	for (const attachment of composerAttachments) {
		if (attachment.sourcePath) {
			const resolved = path.resolve(cwd, attachment.sourcePath);
			seenFiles.add(resolved);
			const stats = await stat(resolved).catch(() => null);
			if (!stats?.isFile() || stats.size === 0) {
				candidates.push({
					kind: "file",
					path: resolved,
					mimeType: attachment.mimeType,
					requestedBytes: requestedBytesForRawSize(attachment.sizeBytes ?? 0),
				});
				continue;
			}
			const mimeType =
				(await detectSupportedImageMimeTypeFromFile(resolved).catch(() => null)) ?? attachment.mimeType;
			candidates.push({
				kind: "file",
				path: resolved,
				mimeType,
				requestedBytes: requestedBytesForRawSize(stats.size),
			});
		} else if (attachment.bytes) {
			candidates.push({
				kind: "bytes",
				label: attachment.label,
				bytes: attachment.bytes,
				mimeType: attachment.mimeType,
				requestedBytes: requestedBytesForRawSize(attachment.bytes.byteLength),
			});
		} else if (attachment.encoded) {
			candidates.push({
				kind: "encoded",
				label: attachment.label,
				image: attachment.encoded,
				requestedBytes:
					Buffer.byteLength(attachment.encoded.data, "utf8") +
					Buffer.byteLength(attachment.encoded.mimeType, "utf8"),
			});
		}
	}

	// 2. Fallback scan of explicit image paths typed or @-completed in the prompt text.
	for (const token of extractPathTokens(text)) {
		if (!isPathLikeToken(token)) {
			continue;
		}
		const resolved = await resolveReadPathAsync(token, cwd);
		if (seenFiles.has(resolved)) {
			continue;
		}
		seenFiles.add(resolved);

		const stats = await stat(resolved).catch(() => null);
		if (!stats?.isFile() || stats.size === 0) {
			continue;
		}
		const mimeType = await detectSupportedImageMimeTypeFromFile(resolved).catch(() => null);
		if (!mimeType) {
			continue;
		}

		candidates.push({
			kind: "file",
			path: resolved,
			mimeType,
			requestedBytes: requestedBytesForRawSize(stats.size),
		});
	}

	return encodeCandidates(candidates);
}
