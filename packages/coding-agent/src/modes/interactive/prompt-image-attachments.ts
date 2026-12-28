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

export interface DraftImageSource {
	readonly marker: string;
	readonly label: string;
	readonly mimeType: string;
	readonly filePath?: string;
	readonly image?: ImageContent;
}

export interface PromptImageAttachments {
	images: ImageContent[];
	/** Absolute paths or labels of attached images, in prompt order. */
	attachedPaths: string[];
	/** Image paths or labels dropped because the attachment cap was reached. */
	cappedPaths: string[];
	/** Image paths or labels that could not be loaded or resized under the size limit. */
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

/** Whether prompt text names anything an image attachment could load from: a draft marker or path-like token. */
export function mayAttachImages(
	text: string,
	pastedImagePaths?: ReadonlySet<string>,
	draftImages?: ReadonlyMap<string, DraftImageSource>,
): boolean {
	if (draftImages?.size) {
		for (const marker of draftImages.keys()) {
			if (text.includes(marker)) return true;
		}
	}
	return extractPathTokens(text, pastedImagePaths).some(isPathLikeToken);
}

interface PositionedToken {
	readonly start: number;
	readonly kind: "path" | "draft";
	readonly token?: string;
	readonly draft?: DraftImageSource;
}

function extractOrderedReferences(
	text: string,
	pastedImagePaths?: ReadonlySet<string>,
	draftImages?: ReadonlyMap<string, DraftImageSource>,
): PositionedToken[] {
	const refs: PositionedToken[] = [];
	let i = 0;
	while (i < text.length) {
		if (/\s/.test(text[i]!)) {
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
				refs.push({ start, kind: "path", token: text.slice(i + 1, end) });
				i = end + 1;
				continue;
			}
		}
		let j = i;
		while (j < text.length && !/\s/.test(text[j]!)) {
			j++;
		}
		const token = text.slice(start === i ? start : start + 1, j);
		if (token) {
			refs.push({ start, kind: "path", token });
		}
		i = j;
	}

	if (pastedImagePaths?.size) {
		for (const token of pastedImagePaths) {
			const start = text.indexOf(token);
			if (start !== -1) refs.push({ start, kind: "path", token });
		}
	}

	if (draftImages?.size) {
		for (const [marker, draft] of draftImages) {
			const start = text.indexOf(marker);
			if (start !== -1) refs.push({ start, kind: "draft", draft });
		}
	}

	refs.sort((a, b) => a.start - b.start);
	return refs;
}

/**
 * Scan prompt text for draft image markers and existing image files, loading
 * them as attachments resized through the shared image pipeline within the
 * protocol's per-image and combined byte budgets. Returns null when the model
 * does not accept images (leave the paths as plain text) or when nothing matched.
 */
export async function collectPromptImageAttachments(
	text: string,
	cwd: string,
	model: Pick<Model<Api>, "input"> | undefined | null,
	pastedImagePaths?: ReadonlySet<string>,
	draftImages?: ReadonlyMap<string, DraftImageSource>,
): Promise<PromptImageAttachments | null> {
	if (!model?.input.includes("image")) {
		return null;
	}

	type Candidate =
		| { kind: "file"; path: string; mimeType: string; requestedBytes: number }
		| { kind: "memory"; label: string; image: ImageContent; requestedBytes: number };

	const seenPaths = new Set<string>();
	const seenDrafts = new Set<string>();
	const candidates: Candidate[] = [];
	const result: PromptImageAttachments = { images: [], attachedPaths: [], cappedPaths: [], failedPaths: [] };

	for (const ref of extractOrderedReferences(text, pastedImagePaths, draftImages)) {
		if (ref.kind === "draft" && ref.draft) {
			const draft = ref.draft;
			if (seenDrafts.has(draft.marker)) continue;
			seenDrafts.add(draft.marker);

			if (draft.filePath) {
				const resolved = await resolveReadPathAsync(draft.filePath, cwd);
				if (seenPaths.has(resolved)) continue;
				seenPaths.add(resolved);

				const stats = await stat(resolved).catch(() => null);
				if (!stats?.isFile() || stats.size === 0) {
					result.failedPaths.push(draft.filePath);
					continue;
				}
				const mimeType = await detectSupportedImageMimeTypeFromFile(resolved).catch(() => null);
				if (!mimeType) {
					result.failedPaths.push(draft.filePath);
					continue;
				}
				candidates.push({
					kind: "file",
					path: resolved,
					mimeType,
					requestedBytes:
						Math.min(Math.ceil(stats.size / 3) * 4, RPC_CONVERSATION_INPUT_IMAGE_DATA_MAX_UTF8_BYTES) +
						RPC_CONVERSATION_INPUT_IMAGE_MIME_TYPE_MAX_UTF8_BYTES,
				});
			} else if (draft.image) {
				candidates.push({
					kind: "memory",
					label: draft.label,
					image: draft.image,
					requestedBytes:
						Math.min(
							Buffer.byteLength(draft.image.data, "utf8"),
							RPC_CONVERSATION_INPUT_IMAGE_DATA_MAX_UTF8_BYTES,
						) + Buffer.byteLength(draft.image.mimeType, "utf8"),
				});
			}
			continue;
		}

		const token = ref.token;
		if (!token || !isPathLikeToken(token)) {
			continue;
		}
		const resolved = await resolveReadPathAsync(token, cwd);
		if (seenPaths.has(resolved)) {
			continue;
		}
		seenPaths.add(resolved);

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
			requestedBytes:
				Math.min(Math.ceil(stats.size / 3) * 4, RPC_CONVERSATION_INPUT_IMAGE_DATA_MAX_UTF8_BYTES) +
				RPC_CONVERSATION_INPUT_IMAGE_MIME_TYPE_MAX_UTF8_BYTES,
		});
	}

	let remainingBytes = RPC_CONVERSATION_INPUT_IMAGES_MAX_UTF8_BYTES;
	for (const [index, candidate] of candidates.entries()) {
		const displayPath = candidate.kind === "file" ? candidate.path : candidate.label;
		const remainingSlots = MAX_PROMPT_IMAGE_ATTACHMENTS - result.images.length;
		if (remainingSlots === 0) {
			result.cappedPaths.push(displayPath);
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
			const content =
				candidate.kind === "file" ? await readFile(candidate.path) : Buffer.from(candidate.image.data, "base64");
			const mimeType = candidate.kind === "file" ? candidate.mimeType : candidate.image.mimeType;
			const resized = await resizeImage(content, mimeType, { maxBytes });
			if (!resized) {
				result.failedPaths.push(displayPath);
				continue;
			}
			remainingBytes -= Buffer.byteLength(resized.data, "utf8") + Buffer.byteLength(resized.mimeType, "utf8");
			result.images.push({ type: "image", mimeType: resized.mimeType, data: resized.data });
			result.attachedPaths.push(displayPath);
		} catch {
			result.failedPaths.push(displayPath);
		}
	}

	if (result.images.length === 0 && result.failedPaths.length === 0) {
		return null;
	}
	return result;
}
