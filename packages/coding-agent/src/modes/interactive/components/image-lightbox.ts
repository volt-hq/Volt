/**
 * High-quality image lightbox overlay (`app.images.inspect`, default `Alt+I`).
 *
 * Inspects images from the active transcript (user messages and tool results)
 * and any currently attached composer draft images using `Image` with
 * `quality: "high"` and `trueColorFallback: true`.
 */

import { readFile } from "node:fs/promises";
import type { ImageContent, TextContent } from "@hansjm10/volt-ai";
import type { ProjectedEntry, UiNodeStyledText } from "@hansjm10/volt-protocol";
import {
	type Component,
	createRenderFrame,
	getCapabilities,
	getImageDimensions,
	getKeybindings,
	Image,
	type ImageDimensions,
	type ImagePlacement,
	type InlineButton,
	isKeyRelease,
	type MouseWheelEvent,
	probeImageBytes,
	type RenderFrame,
	truncateToWidth,
	visibleWidth,
	withInlineButtons,
} from "@hansjm10/volt-tui";
import { theme } from "../../../core/theme/runtime.ts";
import type { DraftImageAttachment } from "../draft-image-attachments.ts";
import { keyPillButton, pillHoverStyle, primaryKeyText } from "./keybinding-hints.ts";

const LIGHTBOX_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export interface LightboxImageItem {
	readonly label: string;
	readonly mimeType: string;
	/** Base64 string or raw bytes when already in memory. */
	readonly data?: string | Uint8Array;
	/** Local path for lazy loading when bytes are not in memory. */
	readonly filePath?: string;
	readonly dimensions?: ImageDimensions;
}

export interface ImageLightboxOptions {
	readonly items: readonly LightboxImageItem[];
	readonly initialIndex?: number;
	readonly getMaxHeight: () => number;
	readonly requestRender: () => void;
	readonly onClose: () => void;
}

function styledTextPlain(text: UiNodeStyledText | undefined): string | undefined {
	if (text === undefined) return undefined;
	if (typeof text === "string") return text.trim() || undefined;
	const combined = text
		.map((span) => span.text)
		.join("")
		.trim();
	return combined || undefined;
}

function extractSupportedImages(content: string | readonly (TextContent | ImageContent)[]): ImageContent[] {
	if (typeof content === "string") return [];
	return content.filter(
		(block): block is ImageContent =>
			block.type === "image" && block.data.length > 0 && LIGHTBOX_IMAGE_MIME_TYPES.has(block.mimeType),
	);
}

/** Collect inspectable images from transcript entries and active composer draft attachments, oldest to newest. */
export function collectLightboxImages(
	entries: readonly ProjectedEntry[],
	draftAttachments: readonly DraftImageAttachment[] = [],
): LightboxImageItem[] {
	const items: LightboxImageItem[] = [];

	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const message = entry.payload?.message;
		if (!message) continue;

		if (message.role === "user") {
			const images = extractSupportedImages(message.content);
			images.forEach((image, index) => {
				const suffix = images.length > 1 ? ` (${index + 1}/${images.length})` : "";
				items.push({
					label: `User message${suffix}`,
					mimeType: image.mimeType,
					data: image.data,
				});
			});
		} else if (message.role === "toolResult") {
			const images = extractSupportedImages(message.content);
			const presentation = entry.view?.presentation;
			const title =
				presentation !== undefined && "title" in presentation ? styledTextPlain(presentation.title) : undefined;
			const baseLabel = title ?? message.toolName;
			images.forEach((image, index) => {
				const suffix = images.length > 1 ? ` (${index + 1}/${images.length})` : "";
				items.push({
					label: `${baseLabel}${suffix}`,
					mimeType: image.mimeType,
					data: image.data,
				});
			});
		}
	}

	for (const attachment of draftAttachments) {
		items.push({
			label: `${attachment.marker} ${attachment.label} (draft)`,
			mimeType: attachment.mimeType,
			...(attachment.image ? { data: attachment.image.data } : {}),
			...(attachment.filePath ? { filePath: attachment.filePath } : {}),
			...(attachment.dimensions ? { dimensions: attachment.dimensions } : {}),
		});
	}

	return items;
}

function padRight(text: string, targetWidth: number): string {
	const missing = targetWidth - visibleWidth(text);
	return missing > 0 ? text + " ".repeat(missing) : text;
}

function centerText(text: string, targetWidth: number): string {
	const truncated = visibleWidth(text) > targetWidth ? truncateToWidth(text, targetWidth, "…") : text;
	const extra = Math.max(0, targetWidth - visibleWidth(truncated));
	const left = Math.floor(extra / 2);
	return " ".repeat(left) + truncated + " ".repeat(extra - left);
}

export class ImageLightbox implements Component {
	private readonly items: readonly LightboxImageItem[];
	private readonly options: ImageLightboxOptions;
	private index: number;
	private activeImage: Image | undefined;
	private activeImageKey: string | undefined;
	private readonly loadedBytes = new Map<number, Uint8Array>();
	private readonly resolvedDimensions = new Map<number, ImageDimensions>();
	private readonly loadErrors = new Map<number, string>();
	private readonly loadingIndices = new Set<number>();
	private disposed = false;

	constructor(options: ImageLightboxOptions) {
		this.items = options.items;
		this.options = options;
		const fallbackIndex = Math.max(0, options.items.length - 1);
		const requested = options.initialIndex ?? fallbackIndex;
		this.index = Math.max(0, Math.min(Math.max(0, options.items.length - 1), requested));
	}

	get currentIndex(): number {
		return this.index;
	}

	invalidate(): void {
		this.activeImage?.invalidate();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.disposeActiveImage();
		this.loadedBytes.clear();
		this.resolvedDimensions.clear();
		this.loadErrors.clear();
		this.loadingIndices.clear();
	}

	handleInput(data: string): void {
		if (this.disposed || isKeyRelease(data)) return;
		const kb = getKeybindings();

		if (
			kb.matches(data, "tui.select.cancel") ||
			kb.matches(data, "app.interrupt") ||
			kb.matches(data, "app.images.inspect")
		) {
			this.options.onClose();
			return;
		}

		if (this.items.length <= 1) return;

		if (
			kb.matches(data, "tui.select.left") ||
			kb.matches(data, "tui.editor.cursorLeft") ||
			kb.matches(data, "tui.focus.previous")
		) {
			this.selectIndex((this.index - 1 + this.items.length) % this.items.length);
			return;
		}

		if (
			kb.matches(data, "tui.select.right") ||
			kb.matches(data, "tui.editor.cursorRight") ||
			kb.matches(data, "tui.focus.next")
		) {
			this.selectIndex((this.index + 1) % this.items.length);
		}
	}

	handleWheel(event: MouseWheelEvent): boolean {
		if (this.disposed) return false;
		this.stepImage(event.direction);
		return true;
	}

	private stepImage(direction: -1 | 1): void {
		if (this.disposed || this.items.length <= 1) return;
		this.selectIndex((this.index + direction + this.items.length) % this.items.length);
	}

	private selectIndex(nextIndex: number): void {
		if (nextIndex === this.index) return;
		this.index = nextIndex;
		this.disposeActiveImage();
		this.options.requestRender();
	}

	private disposeActiveImage(): void {
		this.activeImage?.dispose();
		this.activeImage = undefined;
		this.activeImageKey = undefined;
	}

	private ensureLoaded(index: number, item: LightboxImageItem): string | Uint8Array | undefined {
		if (item.data !== undefined) return item.data;
		const cached = this.loadedBytes.get(index);
		if (cached !== undefined) return cached;
		if (!item.filePath || this.loadErrors.has(index) || this.loadingIndices.has(index)) return undefined;

		this.loadingIndices.add(index);
		const filePath = item.filePath;
		void readFile(filePath).then(
			(bytes) => {
				this.loadingIndices.delete(index);
				if (this.disposed) return;
				this.loadedBytes.set(index, bytes);
				const probed = probeImageBytes(bytes);
				if (probed) {
					this.resolvedDimensions.set(index, { widthPx: probed.widthPx, heightPx: probed.heightPx });
				}
				if (this.index === index) this.options.requestRender();
			},
			(error: unknown) => {
				this.loadingIndices.delete(index);
				if (this.disposed) return;
				this.loadErrors.set(index, error instanceof Error ? error.message : String(error));
				if (this.index === index) this.options.requestRender();
			},
		);
		return undefined;
	}

	private dimensionsFor(
		index: number,
		item: LightboxImageItem,
		data: string | Uint8Array | undefined,
	): ImageDimensions | undefined {
		const cached = this.resolvedDimensions.get(index) ?? item.dimensions;
		if (cached) return cached;
		if (data === undefined) return undefined;
		const probed = typeof data === "string" ? getImageDimensions(data, item.mimeType) : probeImageBytes(data);
		if (!probed) return undefined;
		const dims = { widthPx: probed.widthPx, heightPx: probed.heightPx };
		this.resolvedDimensions.set(index, dims);
		return dims;
	}

	render(width: number): RenderFrame {
		const border = (text: string) => theme.fg("borderAccent", text);
		const safeMaxWidth = Math.max(4, Math.floor(width));
		const maxInnerWidth = Math.max(1, safeMaxWidth - 4);
		const maxTotalRows = Math.max(6, Math.floor(this.options.getMaxHeight()));
		// Chrome rows: top border (1) + metadata (1) + footer (1) + bottom border (1) = 4 rows.
		const maxImageRows = Math.max(1, maxTotalRows - 4);

		const item = this.items[this.index];
		if (!item) {
			return createRenderFrame([]);
		}

		const data = this.ensureLoaded(this.index, item);
		const dims = this.dimensionsFor(this.index, item, data);
		const caps = getCapabilities();
		const renderMode = caps.images ? "High quality" : caps.trueColor ? "Half-block preview" : "Text fallback";

		const titleCore = `─ Image ${this.index + 1}/${this.items.length} · ${item.label} `;
		const metaParts = [item.mimeType, ...(dims ? [`${dims.widthPx}×${dims.heightPx}`] : []), renderMode];
		const metaRaw = metaParts.join(" · ");

		const footerItems: Array<{ text: string; onPress: () => void }> = [];
		if (this.items.length > 1) {
			footerItems.push({
				text: keyPillButton(primaryKeyText("tui.select.left", { capitalize: true }), "prev"),
				onPress: () => this.stepImage(-1),
			});
			footerItems.push({
				text: keyPillButton(primaryKeyText("tui.select.right", { capitalize: true }), "next"),
				onPress: () => this.stepImage(1),
			});
		}
		footerItems.push({
			text: keyPillButton(primaryKeyText("tui.select.cancel", { capitalize: true }), "close"),
			onPress: () => this.options.onClose(),
		});
		const footerSep = "  ";
		const footerRaw = footerItems.map((entry) => entry.text).join(footerSep);

		const chromeInnerWidth = Math.max(visibleWidth(titleCore) - 2, visibleWidth(metaRaw), visibleWidth(footerRaw));

		const loadError = this.loadErrors.get(this.index);
		let statusMessage: string | undefined;
		let imageFrame: RenderFrame | undefined;
		let bodyContentWidth = 0;

		if (loadError) {
			statusMessage = theme.fg("error", `Failed to load image: ${loadError}`);
			bodyContentWidth = visibleWidth(statusMessage);
		} else if (data === undefined) {
			statusMessage = theme.fg("muted", `Loading ${item.label}…`);
			bodyContentWidth = visibleWidth(statusMessage);
		} else {
			const key = `${this.index}:${maxInnerWidth}x${maxImageRows}`;
			if (this.activeImage === undefined || this.activeImageKey !== key) {
				this.disposeActiveImage();
				this.activeImage = new Image(
					data,
					item.mimeType,
					{ fallbackColor: (text) => theme.fg("muted", text) },
					{
						maxWidthCells: maxInnerWidth,
						maxHeightCells: maxImageRows,
						quality: "high",
						trueColorFallback: true,
						filename: item.label,
					},
					dims,
				);
				this.activeImageKey = key;
			}
			// Image.render(w) reserves 2 columns of margin internally; add 2 so maxWidth reaches maxInnerWidth.
			imageFrame = this.activeImage.render(maxInnerWidth + 2);
			if (imageFrame.images.length > 0) {
				bodyContentWidth = imageFrame.images.reduce((max, p) => Math.max(max, p.left + p.columns), 0);
			} else {
				bodyContentWidth = imageFrame.lines.reduce((max, line) => Math.max(max, visibleWidth(line)), 0);
			}
		}

		// Adapt box width tightly to the rendered image (while keeping header/footer chrome legible).
		const innerWidth = Math.max(1, Math.min(maxInnerWidth, Math.max(bodyContentWidth, chromeInnerWidth)));
		const boxWidth = Math.min(safeMaxWidth, innerWidth + 4);

		const titleText = truncateToWidth(titleCore, Math.max(1, boxWidth - 2), "…");
		const topFill = Math.max(0, boxWidth - 2 - visibleWidth(titleText));
		const topBorder = border(`╭${titleText}${"─".repeat(topFill)}╮`);

		const metaContent = theme.fg("muted", truncateToWidth(metaRaw, innerWidth, "…"));
		const metaRow = `${border("│")} ${padRight(metaContent, innerWidth)} ${border("│")}`;

		const bodyLines: string[] = [];
		const placements: ImagePlacement[] = [];
		const headerRowCount = 2;

		if (statusMessage !== undefined) {
			bodyLines.push(`${border("│")} ${centerText(statusMessage, innerWidth)} ${border("│")}`);
		} else if (imageFrame) {
			if (imageFrame.images.length > 0) {
				const blankInner = " ".repeat(innerWidth);
				for (let row = 0; row < imageFrame.lines.length; row++) {
					bodyLines.push(`${border("│")} ${blankInner} ${border("│")}`);
				}
				for (const placement of imageFrame.images) {
					const leftPad = 2 + Math.max(0, Math.floor((innerWidth - placement.columns) / 2));
					placements.push({
						...placement,
						top: placement.top + headerRowCount,
						left: placement.left + leftPad,
					});
				}
			} else {
				for (const line of imageFrame.lines) {
					bodyLines.push(`${border("│")} ${centerText(line, innerWidth)} ${border("│")}`);
				}
			}
		}

		const footerText = truncateToWidth(footerRaw, innerWidth, "…");
		const footerRow = `${border("│")} ${padRight(footerText, innerWidth)} ${border("│")}`;
		const bottomBorder = border(`╰${"─".repeat(Math.max(0, boxWidth - 2))}╯`);

		const footerRowY = 2 + bodyLines.length;
		const buttons: InlineButton[] = [];
		let buttonX = 2;
		const maxButtonEnd = 2 + innerWidth;
		for (const entry of footerItems) {
			if (buttonX >= maxButtonEnd) break;
			const entryWidth = visibleWidth(entry.text);
			const spanWidth = Math.min(entryWidth, maxButtonEnd - buttonX);
			if (spanWidth > 0) {
				buttons.push({
					x: buttonX,
					y: footerRowY,
					width: spanWidth,
					hoverStyle: pillHoverStyle,
					onPress: entry.onPress,
				});
			}
			buttonX += entryWidth + footerSep.length;
		}
		const frame = createRenderFrame([topBorder, metaRow, ...bodyLines, footerRow, bottomBorder], placements);
		return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
	}
}
