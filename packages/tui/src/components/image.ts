import { createRenderFrame, type ImagePlacement, type RenderFrame } from "../render-frame.ts";
import {
	allocateImageId,
	calculateImageLayout,
	getCapabilities,
	getCellDimensions,
	getImageRenderGeneration,
	getRegisteredPreparedImage,
	getTerminalBackgroundColor,
	type ImageDimensions,
	type ImageQuality,
	imageFallback,
	isNativeImageAvailable,
	type PreparedTerminalImage,
	prepareTerminalImageHandle,
	probeImageBytes,
	registerPreparedImage,
	releasePreparedImage,
	TERMINAL_IMAGE_LIMITS,
} from "../terminal-image.ts";
import type { Component } from "../tui.ts";

export interface ImageTheme {
	fallbackColor: (str: string) => string;
}

export interface ImageOptions {
	maxWidthCells?: number;
	maxHeightCells?: number;
	filename?: string;
	/** Kitty image ID. If provided, reuses this ID (for animations/updates). */
	imageId?: number;
	/** Render truecolor Unicode half-block pixels when no native image protocol is available. */
	trueColorFallback?: boolean;
	/** Encoding preset (`"balanced"` default for inline display, `"high"` for full-res inspection). */
	quality?: ImageQuality;
}

function isWithinTerminalImageLimits(bytesLength: number, dimensions: ImageDimensions): boolean {
	if (bytesLength <= 0 || bytesLength > TERMINAL_IMAGE_LIMITS.maxInputBytes) return false;
	if (
		dimensions.widthPx <= 0 ||
		dimensions.heightPx <= 0 ||
		dimensions.widthPx > TERMINAL_IMAGE_LIMITS.maxDecodedDimension ||
		dimensions.heightPx > TERMINAL_IMAGE_LIMITS.maxDecodedDimension
	) {
		return false;
	}
	return dimensions.widthPx * dimensions.heightPx <= TERMINAL_IMAGE_LIMITS.maxDecodedPixels;
}

let nextImageInstanceId = 1;

export class Image implements Component {
	private readonly instanceId = nextImageInstanceId++;
	private readonly sourceBytes: Buffer;
	private readonly mimeType: string;
	private readonly probedDimensions: ImageDimensions | undefined;
	private readonly dimensions: ImageDimensions;
	private readonly theme: ImageTheme;
	private readonly options: ImageOptions;
	private imageId: number | undefined;
	private cachedPreparedKey: string | undefined;

	private cachedFrame: RenderFrame | undefined;
	private cachedWidth: number | undefined;
	private cachedGeneration: number | undefined;

	constructor(
		data: string | Uint8Array,
		mimeType: string,
		theme: ImageTheme,
		options: ImageOptions = {},
		dimensions?: ImageDimensions,
	) {
		this.sourceBytes = typeof data === "string" ? Buffer.from(data, "base64") : Buffer.from(data);
		this.mimeType = mimeType;
		this.theme = theme;
		this.options = options;
		const probed = probeImageBytes(this.sourceBytes);
		this.probedDimensions = probed ? { widthPx: probed.widthPx, heightPx: probed.heightPx } : undefined;
		this.dimensions = dimensions ?? this.probedDimensions ?? { widthPx: 800, heightPx: 600 };
		this.imageId = options.imageId;
	}

	/** Get the Kitty/resource image ID used by this image (if any). */
	getImageId(): number | undefined {
		return this.imageId;
	}

	invalidate(): void {
		if (this.cachedPreparedKey !== undefined) {
			releasePreparedImage(this.cachedPreparedKey);
			this.cachedPreparedKey = undefined;
		}
		this.cachedFrame = undefined;
		this.cachedWidth = undefined;
		this.cachedGeneration = undefined;
	}

	/** Release native prepared pixel buffers retained for this image. Safe to call repeatedly. */
	dispose(): void {
		if (this.cachedPreparedKey !== undefined) {
			releasePreparedImage(this.cachedPreparedKey);
			this.cachedPreparedKey = undefined;
		}
		this.cachedFrame = undefined;
		this.cachedWidth = undefined;
		this.cachedGeneration = undefined;
	}

	render(width: number): RenderFrame {
		const generation = getImageRenderGeneration();
		if (this.cachedFrame && this.cachedWidth === width && this.cachedGeneration === generation) {
			return this.cachedFrame;
		}

		// Width or terminal generation changed: drop this instance's prior prepared handle.
		if (this.cachedPreparedKey !== undefined) {
			releasePreparedImage(this.cachedPreparedKey);
			this.cachedPreparedKey = undefined;
		}

		const maxWidth = Math.max(1, Math.min(width - 2, this.options.maxWidthCells ?? 60));
		const cellDimensions = getCellDimensions();
		const defaultMaxHeight = Math.max(
			1,
			Math.ceil((maxWidth * 1.5 * cellDimensions.widthPx) / cellDimensions.heightPx),
		);
		const maxHeight = this.options.maxHeightCells ?? defaultMaxHeight;
		const quality: ImageQuality = this.options.quality ?? "balanced";

		const caps = getCapabilities();
		const nativeReady = isNativeImageAvailable();
		const canDecode =
			nativeReady &&
			this.probedDimensions !== undefined &&
			isWithinTerminalImageLimits(this.sourceBytes.byteLength, this.probedDimensions);

		let lines: string[];
		let imagePlacement: ImagePlacement | undefined;

		if (caps.images && canDecode) {
			const protocol = caps.images;
			if (this.imageId === undefined) this.imageId = allocateImageId();
			const imageId = this.imageId;
			const sourceDimensions = this.probedDimensions!;
			const maxTargetPixels =
				protocol === "sixel"
					? quality === "high"
						? TERMINAL_IMAGE_LIMITS.sixelHighMaxPixels
						: TERMINAL_IMAGE_LIMITS.sixelBalancedMaxPixels
					: undefined;

			// Compute exact cell footprint and resized pixel dimensions without decoding pixels.
			const layout = calculateImageLayout(sourceDimensions, maxWidth, maxHeight, cellDimensions, maxTargetPixels);
			let { columns, rows } = layout;
			let targetWidthPx = Math.max(1, Math.round(layout.displayWidthPx));
			let targetHeightPx = Math.max(1, Math.round(layout.displayHeightPx));
			if (protocol === "sixel") {
				const maxColsByWidth = Math.max(1, Math.ceil(TERMINAL_IMAGE_LIMITS.sixelMaxWidth / cellDimensions.widthPx));
				const maxRowsByHeight = Math.max(
					1,
					Math.ceil(TERMINAL_IMAGE_LIMITS.sixelMaxHeight / cellDimensions.heightPx),
				);
				columns = Math.min(columns, maxColsByWidth);
				rows = Math.min(rows, maxRowsByHeight);
				targetWidthPx = Math.min(targetWidthPx, TERMINAL_IMAGE_LIMITS.sixelMaxWidth);
				targetHeightPx = Math.min(targetHeightPx, TERMINAL_IMAGE_LIMITS.sixelMaxHeight);
			}

			const background = getTerminalBackgroundColor();
			const bgKey = background ? `${background[0]},${background[1]},${background[2]}` : "none";
			const contentKey = `${this.instanceId}:${imageId}:${generation}:${protocol}:${maxWidth}x${maxHeight}:${quality}:${bgKey}`;
			this.cachedPreparedKey = contentKey;
			const sourceBytes = this.sourceBytes;

			const willResizeForKitty =
				protocol === "kitty" &&
				quality === "balanced" &&
				(sourceDimensions.widthPx > targetWidthPx * 2 || sourceDimensions.heightPx > targetHeightPx * 2);
			const effectiveWidthPx = protocol === "sixel" || willResizeForKitty ? targetWidthPx : sourceDimensions.widthPx;
			const effectiveHeightPx =
				protocol === "sixel" || willResizeForKitty ? targetHeightPx : sourceDimensions.heightPx;
			const decodedBytes = effectiveWidthPx * effectiveHeightPx * 4;
			const rawTransmissionBytes = willResizeForKitty
				? Math.min(sourceBytes.byteLength, decodedBytes)
				: sourceBytes.byteLength;
			const transmissionBytes = Math.ceil((rawTransmissionBytes * 4) / 3);

			let decodeFailed = false;
			const ensurePrepared = (): PreparedTerminalImage | null => {
				if (decodeFailed) return null;
				const cached = getRegisteredPreparedImage(contentKey);
				if (cached) return cached;
				const handle = prepareTerminalImageHandle(sourceBytes, {
					protocol,
					maxWidthCells: maxWidth,
					maxHeightCells: maxHeight,
					cellWidthPx: cellDimensions.widthPx,
					cellHeightPx: cellDimensions.heightPx,
					...(background === undefined ? {} : { backgroundRgb: background }),
					quality,
				});
				if (!handle) {
					decodeFailed = true;
					return null;
				}
				registerPreparedImage(contentKey, handle);
				return handle;
			};

			lines = Array.from({ length: rows }, () => "");
			imagePlacement = {
				top: 0,
				left: 0,
				columns,
				rows,
				protocol,
				imageId,
				hiddenTopRows: 0,
				contentKey,
				transmissionBytes,
				decodedBytes,
				renderSequence: (hiddenTopRows, visibleRows, options) => {
					const handle = ensurePrepared();
					if (!handle) return null;
					const encoded = handle.encode({
						hiddenTopRows,
						visibleRows,
						imageId,
						placementOnly: options?.placementOnly ?? false,
						moveCursor: options?.moveCursor ?? false,
					});
					return encoded?.sequence ?? null;
				},
			};
		} else if (this.options.trueColorFallback && caps.trueColor && canDecode) {
			const background = getTerminalBackgroundColor();
			const handle = prepareTerminalImageHandle(this.sourceBytes, {
				protocol: "halfblock",
				maxWidthCells: maxWidth,
				maxHeightCells: maxHeight,
				cellWidthPx: cellDimensions.widthPx,
				cellHeightPx: cellDimensions.heightPx,
				...(background === undefined ? {} : { backgroundRgb: background }),
				quality,
			});
			const encoded = handle?.encode();
			handle?.dispose();
			if (encoded?.lines && encoded.lines.length > 0) {
				lines = encoded.lines;
			} else {
				lines = [this.theme.fallbackColor(imageFallback(this.mimeType, this.dimensions, this.options.filename))];
			}
		} else {
			lines = [this.theme.fallbackColor(imageFallback(this.mimeType, this.dimensions, this.options.filename))];
		}

		const frame = createRenderFrame(lines, imagePlacement ? [imagePlacement] : []);
		this.cachedFrame = frame;
		this.cachedWidth = width;
		this.cachedGeneration = generation;
		return frame;
	}
}
