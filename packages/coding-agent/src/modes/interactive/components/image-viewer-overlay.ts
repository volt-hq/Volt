/**
 * Full-viewport modal image lightbox overlay (`Alt+I` / `/images`).
 *
 * Displays staged composer attachments and transcript images at the full
 * viewport resolution (no 60-cell clamp or 1:1 height cap), with keyboard
 * navigation between images and an action to open the active image in the
 * OS default viewer.
 */

import { readFile } from "node:fs/promises";
import {
	type Component,
	concatRenderFrames,
	createRenderFrame,
	getCapabilities,
	getImageDimensions,
	getKeybindings,
	Image,
	type ImageDimensions,
	imageFallback,
	prefixRenderFrame,
	type RenderFrame,
	type TUI,
	truncateToWidth,
} from "@hansjm10/volt-tui";
import { theme } from "../../../core/theme/runtime.ts";
import { convertToPng } from "../../../utils/image-convert.ts";

export interface InspectableImage {
	/** Composer attachment ID when this image is currently staged in the editor. */
	readonly id?: number;
	readonly label: string;
	readonly source: "draft" | "user" | "tool";
	readonly mimeType: string;
	/** Original file path on disk when available. */
	readonly sourcePath?: string;
	/** Base64-encoded image bytes (present for transcript and restored draft images). */
	readonly data?: string;
	/** Raw image bytes (present for clipboard drafts). */
	readonly bytes?: Uint8Array;
}

export interface ImageViewerOverlayOptions {
	readonly images: readonly InspectableImage[];
	readonly initialIndex?: number;
	readonly ui: TUI;
	readonly trueColorFallback: boolean;
	readonly onClose: () => void;
	readonly onOpenExternal?: (image: InspectableImage, resolvedData?: string) => string | undefined;
}

interface ResolvedImageState {
	readonly sourceData: string;
	readonly renderData: string;
	readonly renderMimeType: string;
	readonly dimensions: ImageDimensions | undefined;
}

const SOURCE_LABELS: Readonly<Record<InspectableImage["source"], string>> = {
	draft: "draft",
	user: "prompt",
	tool: "tool",
};

export class ImageViewerOverlayComponent implements Component {
	private readonly images: readonly InspectableImage[];
	private readonly ui: TUI;
	private readonly trueColorFallback: boolean;
	private readonly onClose: () => void;
	private readonly onOpenExternal:
		| ((image: InspectableImage, resolvedData?: string) => string | undefined)
		| undefined;
	private index: number;
	private statusMessage: string | undefined;
	private readonly resolvedCache = new Map<number, ResolvedImageState>();
	private readonly loadingIndices = new Set<number>();
	private readonly failedIndices = new Set<number>();
	private activeImageComponent: Image | undefined;
	private activeImageKey: string | undefined;
	private disposed = false;

	constructor(options: ImageViewerOverlayOptions) {
		this.images = options.images;
		this.ui = options.ui;
		this.trueColorFallback = options.trueColorFallback;
		this.onClose = options.onClose;
		this.onOpenExternal = options.onOpenExternal;
		const count = options.images.length;
		this.index = count === 0 ? 0 : Math.max(0, Math.min(count - 1, options.initialIndex ?? count - 1));
		this.ensureLoaded(this.index);
	}

	get selectedIndex(): number {
		return this.index;
	}

	invalidate(): void {
		this.activeImageComponent?.invalidate();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.activeImageComponent?.dispose();
		this.activeImageComponent = undefined;
		this.activeImageKey = undefined;
		this.resolvedCache.clear();
		this.loadingIndices.clear();
		this.failedIndices.clear();
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.cancel")) {
			this.onClose();
			return;
		}
		if (this.images.length === 0) return;

		if (kb.matches(data, "tui.select.left") || kb.matches(data, "tui.select.up")) {
			if (this.images.length > 1) {
				this.index = (this.index - 1 + this.images.length) % this.images.length;
				this.statusMessage = undefined;
				this.ensureLoaded(this.index);
				this.ui.requestRender();
			}
			return;
		}

		if (kb.matches(data, "tui.select.right") || kb.matches(data, "tui.select.down")) {
			if (this.images.length > 1) {
				this.index = (this.index + 1) % this.images.length;
				this.statusMessage = undefined;
				this.ensureLoaded(this.index);
				this.ui.requestRender();
			}
			return;
		}

		if (kb.matches(data, "tui.select.confirm") && this.onOpenExternal) {
			const current = this.images[this.index];
			if (!current) return;
			const resolved = this.resolvedCache.get(this.index);
			const message = this.onOpenExternal(current, resolved?.sourceData);
			if (message) {
				this.statusMessage = message;
				this.ui.requestRender();
			}
		}
	}

	render(width: number): RenderFrame {
		if (width <= 0) return createRenderFrame([]);
		const terminalRows = Math.max(8, this.ui.terminal.rows);
		const rule = theme.fg("border", "─".repeat(width));

		if (this.images.length === 0) {
			const lines = [
				rule,
				truncateToWidth(` ${theme.bold(theme.fg("accent", "Image Viewer"))}`, width, "…"),
				"",
				truncateToWidth(`  ${theme.fg("muted", "No images attached or in transcript.")}`, width, "…"),
				rule,
				truncateToWidth(` ${theme.fg("dim", "Esc close")}`, width, "…"),
			];
			return createRenderFrame(lines);
		}

		const current = this.images[this.index]!;
		const resolved = this.resolvedCache.get(this.index);
		const dimensions = resolved?.dimensions;
		const headerParts = [
			theme.bold(theme.fg("accent", `Image ${this.index + 1}/${this.images.length}`)),
			theme.fg("text", current.label),
			...(dimensions ? [theme.fg("muted", `${dimensions.widthPx}x${dimensions.heightPx}`)] : []),
			theme.fg("muted", current.mimeType),
			theme.fg("dim", `[${SOURCE_LABELS[current.source]}]`),
		];
		const headerLine = truncateToWidth(` ${headerParts.join(theme.fg("dim", " · "))}`, width, "…");

		const navParts = [
			...(this.images.length > 1 ? ["←/→ navigate"] : []),
			...(this.onOpenExternal ? ["Enter open in viewer"] : []),
			"Esc close",
		];
		const footerContent = this.statusMessage
			? `${theme.fg("accent", this.statusMessage)}  ${theme.fg("dim", `· ${navParts.join(" · ")}`)}`
			: theme.fg("dim", navParts.join(" · "));
		const footerLine = truncateToWidth(` ${footerContent}`, width, "…");

		// Chrome uses 5 rows: top rule, header, spacer, bottom rule, footer.
		const availableCanvasRows = Math.max(2, terminalRows - 5);
		const maxImageWidth = Math.max(1, width - 4);
		const maxImageHeight = Math.max(2, availableCanvasRows - 1);

		let canvasFrame: RenderFrame;
		if (this.failedIndices.has(this.index)) {
			canvasFrame = createRenderFrame([
				truncateToWidth(`  ${theme.fg("warning", `Could not load ${current.label}`)}`, width, "…"),
			]);
		} else if (!resolved) {
			canvasFrame = createRenderFrame([truncateToWidth(`  ${theme.fg("muted", "Loading image…")}`, width, "…")]);
		} else {
			canvasFrame = this.renderResolvedImage(current, resolved, width, maxImageWidth, maxImageHeight);
		}

		// Pad canvas to fill viewport height cleanly so underlying transcript rows never peek through.
		const paddedCanvasLines = [...canvasFrame.lines];
		while (paddedCanvasLines.length < availableCanvasRows) {
			paddedCanvasLines.push("");
		}
		const paddedCanvas = createRenderFrame(paddedCanvasLines, canvasFrame.images);

		return concatRenderFrames([
			createRenderFrame([rule, headerLine, ""]),
			paddedCanvas,
			createRenderFrame([rule, footerLine]),
		]);
	}

	private renderResolvedImage(
		current: InspectableImage,
		resolved: ResolvedImageState,
		viewportWidth: number,
		maxWidthCells: number,
		maxHeightCells: number,
	): RenderFrame {
		const caps = getCapabilities();
		const canNative = caps.images !== null && (caps.images === "iterm2" || resolved.renderMimeType === "image/png");
		const canHalfBlock =
			caps.images === null && this.trueColorFallback && caps.trueColor && resolved.renderMimeType === "image/png";

		if (!canNative && !canHalfBlock) {
			const fallback = imageFallback(current.mimeType, resolved.dimensions, current.sourcePath ?? current.label);
			return createRenderFrame([truncateToWidth(`  ${theme.fg("muted", fallback)}`, viewportWidth, "…")]);
		}

		const key = `${this.index}:${resolved.renderMimeType}:${maxWidthCells}x${maxHeightCells}:${canHalfBlock ? 1 : 0}`;
		if (!this.activeImageComponent || this.activeImageKey !== key) {
			this.activeImageComponent?.dispose();
			this.activeImageComponent = new Image(
				resolved.renderData,
				resolved.renderMimeType,
				{ fallbackColor: (text) => theme.fg("muted", text) },
				{
					maxWidthCells,
					maxHeightCells,
					...(current.sourcePath ? { filename: current.sourcePath } : { filename: current.label }),
					trueColorFallback: canHalfBlock,
					sixelQuality: "high",
				},
				resolved.dimensions,
			);
			this.activeImageKey = key;
		}
		// Keep image rows free of side borders so TuiMainScreen reserves all rows cleanly.
		return prefixRenderFrame(this.activeImageComponent.render(Math.max(1, viewportWidth - 2)), "  ");
	}

	private needsPngConversion(): boolean {
		const caps = getCapabilities();
		return (
			caps.images === "kitty" ||
			caps.images === "sixel" ||
			(caps.images === null && this.trueColorFallback && caps.trueColor)
		);
	}

	private ensureLoaded(index: number): void {
		const item = this.images[index];
		if (!item || this.resolvedCache.has(index) || this.loadingIndices.has(index) || this.failedIndices.has(index)) {
			return;
		}

		const needsPng = this.needsPngConversion();

		// Synchronous fast path when base64/bytes are already in memory and no PNG conversion is needed.
		const syncSourceData =
			item.data !== undefined
				? item.data
				: item.bytes !== undefined
					? Buffer.from(item.bytes).toString("base64")
					: undefined;
		if (syncSourceData !== undefined && (!needsPng || item.mimeType === "image/png")) {
			const dimensions = getImageDimensions(syncSourceData, item.mimeType) ?? undefined;
			this.resolvedCache.set(index, {
				sourceData: syncSourceData,
				renderData: syncSourceData,
				renderMimeType: item.mimeType,
				dimensions,
			});
			return;
		}

		this.loadingIndices.add(index);
		void (async () => {
			try {
				let sourceData = syncSourceData;
				if (sourceData === undefined) {
					if (!item.sourcePath) {
						this.failedIndices.add(index);
						return;
					}
					const bytes = await readFile(item.sourcePath);
					sourceData = bytes.toString("base64");
				}
				if (this.disposed) return;

				const dimensions = getImageDimensions(sourceData, item.mimeType) ?? undefined;
				let renderData = sourceData;
				let renderMimeType = item.mimeType;
				if (needsPng && item.mimeType !== "image/png") {
					const converted = await convertToPng(sourceData, item.mimeType);
					if (this.disposed) return;
					if (converted) {
						renderData = converted.data;
						renderMimeType = converted.mimeType;
					}
				}
				this.resolvedCache.set(index, {
					sourceData,
					renderData,
					renderMimeType,
					dimensions,
				});
			} catch {
				this.failedIndices.add(index);
			} finally {
				this.loadingIndices.delete(index);
				if (!this.disposed) this.ui.requestRender();
			}
		})();
	}
}
