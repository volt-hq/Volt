import { loadVoltImage } from "./volt-image.ts";

export interface ImageResizeOptions {
	maxWidth?: number; // Default: 2000
	maxHeight?: number; // Default: 2000
	maxBytes?: number; // Default: 4.5MB of base64 payload (below Anthropic's 5MB limit)
	jpegQuality?: number; // Default: 80
}

export interface ResizedImage {
	data: string; // base64
	mimeType: string;
	originalWidth: number;
	originalHeight: number;
	width: number;
	height: number;
	wasResized: boolean;
}

// 4.5MB of base64 payload. Provides headroom below Anthropic's 5MB limit.
const DEFAULT_MAX_BYTES = 4.5 * 1024 * 1024;
const MAX_U32 = 0xffff_ffff;

const DEFAULT_OPTIONS: Required<ImageResizeOptions> = {
	maxWidth: 2000,
	maxHeight: 2000,
	maxBytes: DEFAULT_MAX_BYTES,
	jpegQuality: 80,
};

function maxRawBytesForBase64Budget(maxBase64Bytes: number): number {
	if (Number.isNaN(maxBase64Bytes) || maxBase64Bytes <= 0) return 0;
	if (!Number.isFinite(maxBase64Bytes)) return MAX_U32;
	// Base64 length is ceil(raw / 3) * 4. Keep base64 length strictly below maxBase64Bytes.
	const maxFullQuadruples = Math.floor((Math.floor(maxBase64Bytes) - 1) / 4);
	if (maxFullQuadruples <= 0) return 0;
	return Math.min(MAX_U32, maxFullQuadruples * 3);
}

function clampU32Dimension(value: number): number {
	if (!Number.isFinite(value)) return value > 0 ? MAX_U32 : 1;
	return Math.min(MAX_U32, Math.max(1, Math.floor(value)));
}

/**
 * Resize an image to fit within the specified max dimensions and encoded base64 size.
 * Runs native decoding, SIMD resizing, and PNG/JPEG encoding off the main thread via
 * `@hansjm10/volt-image` on libuv's worker pool.
 */
export async function resizeImage(
	inputBytes: Uint8Array,
	_mimeType: string,
	options?: ImageResizeOptions,
): Promise<ResizedImage | null> {
	const maxWidth = options?.maxWidth ?? DEFAULT_OPTIONS.maxWidth;
	const maxHeight = options?.maxHeight ?? DEFAULT_OPTIONS.maxHeight;
	const maxBytes = options?.maxBytes ?? DEFAULT_OPTIONS.maxBytes;
	const jpegQuality = options?.jpegQuality ?? DEFAULT_OPTIONS.jpegQuality;
	const maxRawBytes = maxRawBytesForBase64Budget(maxBytes);
	if (maxRawBytes <= 0 || inputBytes.byteLength === 0) {
		return null;
	}

	const voltImage = loadVoltImage();
	if (!voltImage) {
		return null;
	}

	try {
		const resized = await voltImage.resizeImage(inputBytes, {
			maxWidth: clampU32Dimension(maxWidth),
			maxHeight: clampU32Dimension(maxHeight),
			maxBytes: maxRawBytes,
			jpegQuality: Math.min(100, Math.max(1, Math.round(jpegQuality))),
		});
		if (!resized) return null;
		return {
			data: resized.bytes.toString("base64"),
			mimeType: resized.mimeType,
			originalWidth: resized.originalWidth,
			originalHeight: resized.originalHeight,
			width: resized.width,
			height: resized.height,
			wasResized: resized.wasResized,
		};
	} catch {
		return null;
	}
}

/**
 * Format a dimension note for resized images.
 * This helps the model understand the coordinate mapping.
 */
export function formatDimensionNote(result: ResizedImage): string | undefined {
	if (!result.wasResized) {
		return undefined;
	}

	const scale = result.originalWidth / result.width;
	return `[Image: original ${result.originalWidth}x${result.originalHeight}, displayed at ${result.width}x${result.height}. Multiply coordinates by ${scale.toFixed(2)} to map to original image.]`;
}
