/**
 * Submit-time scanning of prompt text for image file paths.
 *
 * Interactive mode attaches images referenced by path in the submitted prompt:
 * clipboard paste inserts a temp-file path, the editor's autocomplete inserts
 * `@`-mentions, and users hand-type paths. The path text stays in the message;
 * matched images ride alongside as attachments. Callers gate on the current
 * model's image support — for text-only models the paths stay plain text and
 * the vision-capable `read` tool remains the fallback.
 */

import { readFile, stat } from "node:fs/promises";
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

export const MAX_PROMPT_IMAGE_ATTACHMENTS = RPC_CONVERSATION_INPUT_MAX_IMAGES;

const IMAGE_EXTENSION_PATTERN = /\.(png|jpe?g|gif|webp)$/i;

export interface PromptImageAttachments {
	images: ImageContent[];
	/** Absolute paths of attached images, in prompt order. */
	attachedPaths: string[];
	/** Image paths dropped because the attachment cap was reached. */
	cappedPaths: string[];
	/** Image paths that could not be loaded or resized under the size limit. */
	failedPaths: string[];
}

/**
 * Extract candidate path tokens from prompt text: double- or single-quoted
 * segments (with optional `@` prefix, as inserted by autocomplete for paths
 * containing spaces), whitespace-separated bare tokens, and this terminal's
 * pasted pictures, which the editor inserts without delimiters.
 */
export function extractPathTokens(text: string, pastedImagePaths?: ReadonlySet<string>): string[] {
	const tokens: { start: number; token: string }[] = [];
	let i = 0;
	while (i < text.length) {
		if (/\s/.test(text[i])) {
			i++;
			continue;
		}
		const start = i;
		if (text[i] === "@") {
			i++;
		}
		const quote = text[i] === '"' || text[i] === "'" ? text[i] : undefined;
		if (quote) {
			const end = text.indexOf(quote, i + 1);
			if (end !== -1) {
				tokens.push({ start, token: text.slice(i + 1, end) });
				i = end + 1;
				continue;
			}
		}
		let j = i;
		while (j < text.length && !/\s/.test(text[j])) {
			j++;
		}
		// Strip the @ prefix from bare tokens; resolveToCwd also strips it, but
		// keeping tokens clean makes the path-likeness check below reliable.
		const token = text.slice(start === i ? start : start + 1, j);
		if (token) {
			tokens.push({ start, token });
		}
		i = j;
	}

	// Look for complete, literal paste paths in the original text. Splitting around
	// them would turn adjoining prose into new file references. Only the first
	// occurrence matters: attachments are deduplicated by resolved path.
	if (pastedImagePaths?.size) {
		for (const token of pastedImagePaths) {
			const start = text.indexOf(token);
			if (start !== -1) tokens.push({ start, token });
		}
		tokens.sort((a, b) => a.start - b.start);
	}
	return tokens.map(({ token }) => token);
}

/**
 * Whether a token is worth a filesystem check: path-shaped or carrying a
 * supported image extension. Keeps the scanner from stat'ing every word of
 * prose while still catching relative names like `screenshot.png`.
 */
function isPathLikeToken(token: string): boolean {
	return (
		IMAGE_EXTENSION_PATTERN.test(token) ||
		token.startsWith("/") ||
		token.startsWith("~") ||
		token.startsWith("./") ||
		token.startsWith("../")
	);
}

/** Whether prompt text names anything an image attachment could load from: a path-like token. */
export function mayAttachImages(text: string, pastedImagePaths?: ReadonlySet<string>): boolean {
	return extractPathTokens(text, pastedImagePaths).some(isPathLikeToken);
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
	pastedImagePaths?: ReadonlySet<string>,
): Promise<PromptImageAttachments | null> {
	if (!model?.input.includes("image")) {
		return null;
	}

	const seen = new Set<string>();
	const candidates: { path: string; mimeType: string; requestedBytes: number }[] = [];
	const result: PromptImageAttachments = { images: [], attachedPaths: [], cappedPaths: [], failedPaths: [] };

	for (const token of extractPathTokens(text, pastedImagePaths)) {
		if (!isPathLikeToken(token)) {
			continue;
		}
		const resolved = await resolveReadPathAsync(token, cwd);
		if (seen.has(resolved)) {
			continue;
		}
		seen.add(resolved);

		const stats = await stat(resolved).catch(() => null);
		if (!stats?.isFile() || stats.size === 0) {
			continue;
		}
		const mimeType = await detectSupportedImageMimeTypeFromFile(resolved).catch(() => null);
		if (!mimeType) {
			continue;
		}

		candidates.push({
			path: resolved,
			mimeType,
			requestedBytes:
				Math.min(Math.ceil(stats.size / 3) * 4, RPC_CONVERSATION_INPUT_IMAGE_DATA_MAX_UTF8_BYTES) +
				RPC_CONVERSATION_INPUT_IMAGE_MIME_TYPE_MAX_UTF8_BYTES,
		});
	}

	let remainingBytes = RPC_CONVERSATION_INPUT_IMAGES_MAX_UTF8_BYTES;
	for (const [index, candidate] of candidates.entries()) {
		const { path: resolved, mimeType } = candidate;
		const remainingSlots = MAX_PROMPT_IMAGE_ATTACHMENTS - result.images.length;
		if (remainingSlots === 0) {
			result.cappedPaths.push(resolved);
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
			const content = await readFile(resolved);
			const resized = await resizeImage(content, mimeType, { maxBytes });
			if (!resized) {
				result.failedPaths.push(resolved);
				continue;
			}
			remainingBytes -= Buffer.byteLength(resized.data, "utf8") + Buffer.byteLength(resized.mimeType, "utf8");
			result.images.push({ type: "image", mimeType: resized.mimeType, data: resized.data });
			result.attachedPaths.push(resolved);
		} catch {
			result.failedPaths.push(resolved);
		}
	}

	if (result.images.length === 0 && result.failedPaths.length === 0) {
		return null;
	}
	return result;
}
