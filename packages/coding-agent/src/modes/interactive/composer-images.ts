/**
 * Draft image attachment store for the interactive composer.
 *
 * Each dropped, pasted, or restored image gets a numeric ID and an inline
 * atomic marker (`[Image #N]`) inserted at the cursor. Removing a marker from
 * the editor hides it from the active attachment list while retaining the
 * backing entry until submit or explicit clear, so editor undo restores both
 * the marker and its attachment strip pill.
 */

import { closeSync, openSync, readSync, statSync } from "node:fs";
import path from "node:path";
import type { ImageContent } from "@hansjm10/volt-ai";
import { RPC_CONVERSATION_INPUT_MAX_IMAGES } from "@hansjm10/volt-protocol/wire-limits";
import { getImageDimensions } from "@hansjm10/volt-tui";
import { extensionForImageMimeType } from "../../utils/clipboard-image.ts";
import { detectSupportedImageMimeType } from "../../utils/mime.ts";

const HEADER_SNIFF_BYTES = 65_536;
const IMAGE_MARKER_GLOBAL = /\[Image #(\d+)\]/g;

export interface ComposerImageAttachment {
	readonly id: number;
	readonly marker: string;
	readonly label: string;
	readonly mimeType: string;
	readonly widthPx?: number;
	readonly heightPx?: number;
	readonly sizeBytes?: number;
	/** Local file path when attached via drag-and-drop. */
	readonly sourcePath?: string;
	/** Raw image bytes when attached via clipboard paste. */
	readonly bytes?: Uint8Array;
	/** Pre-encoded ImageContent when restored from a withdrawn queued message. */
	readonly encoded?: ImageContent;
}

export interface SniffedImageFile {
	readonly mimeType: string;
	readonly sizeBytes: number;
	readonly widthPx?: number;
	readonly heightPx?: number;
}

/**
 * Synchronously check whether `filePath` is a readable, non-empty supported
 * image file and extract its pixel dimensions from the file header.
 */
export function sniffImageFileSync(filePath: string): SniffedImageFile | null {
	try {
		const stats = statSync(filePath);
		if (!stats.isFile() || stats.size <= 0) return null;
		const readSize = Math.min(stats.size, HEADER_SNIFF_BYTES);
		const buffer = Buffer.allocUnsafe(readSize);
		const fd = openSync(filePath, "r");
		let bytesRead = 0;
		try {
			bytesRead = readSync(fd, buffer, 0, readSize, 0);
		} finally {
			closeSync(fd);
		}
		const slice = buffer.subarray(0, bytesRead);
		const mimeType = detectSupportedImageMimeType(slice);
		if (!mimeType) return null;
		const dimensions = getImageDimensions(slice.toString("base64"), mimeType);
		return {
			mimeType,
			sizeBytes: stats.size,
			...(dimensions ? { widthPx: dimensions.widthPx, heightPx: dimensions.heightPx } : {}),
		};
	} catch {
		return null;
	}
}

/** Remove `[Image #N]` markers from `text` (used for prompt history and image-only detection). */
export function stripImageMarkers(text: string, ids?: ReadonlySet<number>): string {
	return text
		.replace(IMAGE_MARKER_GLOBAL, (match, rawId: string) => {
			if (!ids) return "";
			return ids.has(Number.parseInt(rawId, 10)) ? "" : match;
		})
		.replace(/[ \t]{2,}/g, " ")
		.trim();
}

/** Remove a single `[Image #id]` marker and one adjacent space from `text`. */
export function removeImageMarkerFromText(text: string, id: number): string {
	const pattern = new RegExp(` ?\\[Image #${id}\\] ?`, "g");
	return text.replace(pattern, (match) => (match.startsWith(" ") && match.endsWith(" ") ? " " : ""));
}

export class ComposerImageStore {
	private nextId = 1;
	private readonly items = new Map<number, ComposerImageAttachment>();
	private activeOrder: number[] = [];

	/** Active attachments referenced in the current editor text, in order of first appearance. */
	active(): readonly ComposerImageAttachment[] {
		const result: ComposerImageAttachment[] = [];
		for (const id of this.activeOrder) {
			const item = this.items.get(id);
			if (item) result.push(item);
		}
		return result;
	}

	/** Number of active attachments currently referenced in the editor. */
	activeCount(): number {
		return this.activeOrder.length;
	}

	/** Remaining attachment slots before hitting the protocol cap. */
	remainingSlots(): number {
		return Math.max(0, RPC_CONVERSATION_INPUT_MAX_IMAGES - this.activeOrder.length);
	}

	get(id: number): ComposerImageAttachment | undefined {
		return this.items.get(id);
	}

	/** Register a dropped local image file. Returns null if the attachment cap is full. */
	addFile(
		sourcePath: string,
		mimeType: string,
		meta: { widthPx?: number; heightPx?: number; sizeBytes?: number } = {},
	): ComposerImageAttachment | null {
		if (this.remainingSlots() <= 0) return null;
		const id = this.nextId++;
		const item: ComposerImageAttachment = {
			id,
			marker: `[Image #${id}]`,
			label: path.basename(sourcePath) || sourcePath,
			mimeType,
			sourcePath,
			...(meta.widthPx === undefined ? {} : { widthPx: meta.widthPx }),
			...(meta.heightPx === undefined ? {} : { heightPx: meta.heightPx }),
			...(meta.sizeBytes === undefined ? {} : { sizeBytes: meta.sizeBytes }),
		};
		this.items.set(id, item);
		this.activeOrder.push(id);
		return item;
	}

	/** Register an image pasted from the system clipboard. Returns null if the cap is full. */
	addClipboard(bytes: Uint8Array, mimeType: string): ComposerImageAttachment | null {
		if (this.remainingSlots() <= 0) return null;
		const id = this.nextId++;
		const ext = extensionForImageMimeType(mimeType) ?? "png";
		const headerBase64 = Buffer.from(bytes.subarray(0, Math.min(bytes.byteLength, HEADER_SNIFF_BYTES))).toString(
			"base64",
		);
		const dimensions = getImageDimensions(headerBase64, mimeType);
		const item: ComposerImageAttachment = {
			id,
			marker: `[Image #${id}]`,
			label: `clipboard.${ext}`,
			mimeType,
			bytes,
			sizeBytes: bytes.byteLength,
			...(dimensions ? { widthPx: dimensions.widthPx, heightPx: dimensions.heightPx } : {}),
		};
		this.items.set(id, item);
		this.activeOrder.push(id);
		return item;
	}

	/** Register a pre-encoded image (e.g., restored from a withdrawn queued message). */
	addEncoded(image: ImageContent, label?: string): ComposerImageAttachment | null {
		if (this.remainingSlots() <= 0) return null;
		const id = this.nextId++;
		const ext = extensionForImageMimeType(image.mimeType) ?? "png";
		const dimensions = getImageDimensions(image.data, image.mimeType);
		const item: ComposerImageAttachment = {
			id,
			marker: `[Image #${id}]`,
			label: label ?? `image.${ext}`,
			mimeType: image.mimeType,
			encoded: image,
			...(dimensions ? { widthPx: dimensions.widthPx, heightPx: dimensions.heightPx } : {}),
		};
		this.items.set(id, item);
		this.activeOrder.push(id);
		return item;
	}

	/**
	 * Reconcile active attachment IDs against the current editor text.
	 * Retains backing items so undo restores deleted markers without losing image data.
	 * Returns true if the ordered active list changed.
	 */
	syncText(text: string): boolean {
		const nextOrder: number[] = [];
		const seen = new Set<number>();
		if (this.items.size > 0 && text.includes("[Image #")) {
			for (const match of text.matchAll(IMAGE_MARKER_GLOBAL)) {
				const id = Number.parseInt(match[1]!, 10);
				if (!this.items.has(id) || seen.has(id)) continue;
				seen.add(id);
				nextOrder.push(id);
			}
		}
		if (
			nextOrder.length === this.activeOrder.length &&
			nextOrder.every((id, index) => id === this.activeOrder[index])
		) {
			return false;
		}
		this.activeOrder = nextOrder;
		return true;
	}

	/**
	 * Take all active attachments referenced in `text` for submission and reset the store.
	 * If `text` contains only active image markers and whitespace, `promptText` is `""`.
	 */
	takeForSubmit(text: string): {
		attachments: ComposerImageAttachment[];
		promptText: string;
		historyText: string;
	} {
		this.syncText(text);
		const attachments = [...this.active()];
		const activeIds = new Set(attachments.map((item) => item.id));
		const stripped = stripImageMarkers(text, activeIds);
		const promptText = attachments.length > 0 && stripped.length === 0 ? "" : text;
		this.clear();
		return { attachments, promptText, historyText: stripped };
	}

	/** Clear all stored and active attachments. */
	clear(): void {
		this.items.clear();
		this.activeOrder = [];
		this.nextId = 1;
	}
}
