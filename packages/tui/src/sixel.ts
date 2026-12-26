import { convertIndexedToRgb, type DecodedPng, decode } from "fast-png";

const SIXEL_MAX_COLORS = 256;
const SIXEL_ALPHA_THRESHOLD = 128;

/**
 * Conservative hard limits for Sixel work. These bounds apply before decode,
 * resize, quantization, and output construction so malformed images cannot
 * turn a terminal render into unbounded allocation or event-loop work.
 */
export const SIXEL_LIMITS = {
	maxPngSourceBytes: 8 * 1024 * 1024,
	maxDecodedDimension: 16_384,
	maxDecodedPixels: 16 * 1024 * 1024,
	maxTargetPixels: 2 * 1024 * 1024,
	maxTargetWidth: 4_096,
	maxTargetHeight: 2_048,
	maxEncodedBytes: 12 * 1024 * 1024,
} as const;

export interface RgbaRaster {
	width: number;
	height: number;
	data: Uint8Array;
}

export interface IndexedSixelRaster {
	width: number;
	height: number;
	colors: Array<readonly [number, number, number]>;
	indexes: Int16Array;
}

export type SixelDitherMode = "floyd-steinberg" | "none";

export interface SixelPrepareOptions {
	/** Terminal background color used to composite semi-transparent pixels cleanly. */
	readonly background?: readonly [number, number, number];
	/** Maximum adaptive palette colors (2..256). Defaults to 256. */
	readonly maxColors?: number;
	/** Dithering strategy when quantizing > maxColors. Defaults to "floyd-steinberg". */
	readonly dither?: SixelDitherMode;
}

function checkedPixelCount(width: number, height: number, maxPixels: number): number | undefined {
	if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return undefined;
	if (width > Math.floor(maxPixels / height)) return undefined;
	return width * height;
}

export function isSixelPngSourceSizeAllowed(base64Length: number): boolean {
	if (!Number.isSafeInteger(base64Length) || base64Length < 0) return false;
	return base64Length <= Math.ceil(SIXEL_LIMITS.maxPngSourceBytes / 3) * 4;
}

export function isSixelTargetSizeAllowed(width: number, height: number): boolean {
	return (
		width <= SIXEL_LIMITS.maxTargetWidth &&
		height <= SIXEL_LIMITS.maxTargetHeight &&
		checkedPixelCount(width, height, SIXEL_LIMITS.maxTargetPixels) !== undefined
	);
}

/** Proportionally clamp a target raster size so it fits within all Sixel limits. */
export function clampSixelTargetSize(
	width: number,
	height: number,
	maxTargetPixels: number = SIXEL_LIMITS.maxTargetPixels,
): { width: number; height: number } {
	const effectiveMaxPixels = Math.max(1, Math.min(SIXEL_LIMITS.maxTargetPixels, Math.floor(maxTargetPixels)));
	let targetWidth = Math.max(1, Math.floor(width));
	let targetHeight = Math.max(1, Math.floor(height));
	if (
		targetWidth <= SIXEL_LIMITS.maxTargetWidth &&
		targetHeight <= SIXEL_LIMITS.maxTargetHeight &&
		checkedPixelCount(targetWidth, targetHeight, effectiveMaxPixels) !== undefined
	) {
		return { width: targetWidth, height: targetHeight };
	}
	const widthScale = SIXEL_LIMITS.maxTargetWidth / targetWidth;
	const heightScale = SIXEL_LIMITS.maxTargetHeight / targetHeight;
	const pixelScale = Math.sqrt(effectiveMaxPixels / (targetWidth * targetHeight));
	const scale = Math.min(1, widthScale, heightScale, pixelScale);
	targetWidth = Math.max(1, Math.min(SIXEL_LIMITS.maxTargetWidth, Math.floor(targetWidth * scale)));
	targetHeight = Math.max(1, Math.min(SIXEL_LIMITS.maxTargetHeight, Math.floor(targetHeight * scale)));
	while (targetWidth * targetHeight > effectiveMaxPixels && (targetWidth > 1 || targetHeight > 1)) {
		if (targetWidth >= targetHeight && targetWidth > 1) targetWidth--;
		else targetHeight--;
	}
	return { width: targetWidth, height: targetHeight };
}

function sampleToByte(value: number, depth: number): number {
	if (depth === 16) return Math.round(value / 257);
	if (depth === 8) return value;
	return Math.round((value * 255) / ((1 << depth) - 1));
}

function paletteRaster(decoded: DecodedPng): RgbaRaster {
	const palette = decoded.palette;
	if (!palette?.[0]) throw new Error("Indexed PNG has no palette entries");
	const channels = palette[0].length;
	if (channels !== 3 && channels !== 4) throw new Error("Indexed PNG palette must contain RGB or RGBA entries");
	const pixelCount = checkedPixelCount(decoded.width, decoded.height, SIXEL_LIMITS.maxDecodedPixels);
	if (pixelCount === undefined) throw new RangeError("PNG dimensions exceed Sixel decode limits");
	const source = convertIndexedToRgb(decoded);
	const data = new Uint8Array(pixelCount * 4);
	for (let pixel = 0; pixel < pixelCount; pixel++) {
		const sourceOffset = pixel * channels;
		const targetOffset = pixel * 4;
		data[targetOffset] = source[sourceOffset] ?? 0;
		data[targetOffset + 1] = source[sourceOffset + 1] ?? 0;
		data[targetOffset + 2] = source[sourceOffset + 2] ?? 0;
		data[targetOffset + 3] = channels === 4 ? (source[sourceOffset + 3] ?? 255) : 255;
	}
	return { width: decoded.width, height: decoded.height, data };
}

function directRaster(decoded: DecodedPng): RgbaRaster {
	const { width, height, channels, depth, transparency } = decoded;
	if (channels < 1 || channels > 4) throw new Error(`Unsupported PNG channel count: ${channels}`);
	const pixelCount = checkedPixelCount(width, height, SIXEL_LIMITS.maxDecodedPixels);
	if (pixelCount === undefined) throw new RangeError("PNG dimensions exceed Sixel decode limits");
	if (decoded.data.length !== pixelCount * channels) throw new Error("Unsupported packed PNG sample layout");
	const data = new Uint8Array(pixelCount * 4);

	for (let pixel = 0; pixel < pixelCount; pixel++) {
		const sourceOffset = pixel * channels;
		const targetOffset = pixel * 4;
		const first = decoded.data[sourceOffset] ?? 0;
		const second = decoded.data[sourceOffset + 1] ?? 0;
		const third = decoded.data[sourceOffset + 2] ?? 0;
		let red: number;
		let green: number;
		let blue: number;
		let alpha = 255;

		if (channels === 1 || channels === 2) {
			red = green = blue = sampleToByte(first, depth);
			if (channels === 2) alpha = sampleToByte(second, depth);
			else if (transparency?.[0] === first) alpha = 0;
		} else {
			red = sampleToByte(first, depth);
			green = sampleToByte(second, depth);
			blue = sampleToByte(third, depth);
			if (channels === 4) alpha = sampleToByte(decoded.data[sourceOffset + 3] ?? 0, depth);
			else if (transparency?.[0] === first && transparency[1] === second && transparency[2] === third) alpha = 0;
		}

		data[targetOffset] = red;
		data[targetOffset + 1] = green;
		data[targetOffset + 2] = blue;
		data[targetOffset + 3] = alpha;
	}
	return { width, height, data };
}

function hasAllowedPngHeader(buffer: Buffer): boolean {
	if (buffer.length < 24 || buffer.length > SIXEL_LIMITS.maxPngSourceBytes) return false;
	if (
		buffer[0] !== 0x89 ||
		buffer[1] !== 0x50 ||
		buffer[2] !== 0x4e ||
		buffer[3] !== 0x47 ||
		buffer[4] !== 0x0d ||
		buffer[5] !== 0x0a ||
		buffer[6] !== 0x1a ||
		buffer[7] !== 0x0a ||
		buffer.readUInt32BE(8) !== 13 ||
		buffer.toString("ascii", 12, 16) !== "IHDR"
	) {
		return false;
	}
	const width = buffer.readUInt32BE(16);
	const height = buffer.readUInt32BE(20);
	return (
		width <= SIXEL_LIMITS.maxDecodedDimension &&
		height <= SIXEL_LIMITS.maxDecodedDimension &&
		checkedPixelCount(width, height, SIXEL_LIMITS.maxDecodedPixels) !== undefined
	);
}

export function decodePngRaster(base64Data: string): RgbaRaster | null {
	try {
		if (!isSixelPngSourceSizeAllowed(base64Data.length)) return null;
		const buffer = Buffer.from(base64Data, "base64");
		if (!hasAllowedPngHeader(buffer)) return null;
		const decoded = decode(buffer);
		if (decoded.width <= 0 || decoded.height <= 0) return null;
		return decoded.palette ? paletteRaster(decoded) : directRaster(decoded);
	} catch {
		return null;
	}
}

function validateRgbaRaster(raster: RgbaRaster, maxPixels: number): number {
	const pixelCount = checkedPixelCount(raster.width, raster.height, maxPixels);
	if (pixelCount === undefined || raster.data.byteLength !== pixelCount * 4) {
		throw new RangeError("RGBA raster exceeds Sixel limits or has an invalid data length");
	}
	return pixelCount;
}

function clampByte(value: number): number {
	return value <= 0 ? 0 : value >= 255 ? 255 : Math.round(value);
}

/**
 * Separable two-pass RGBA resampler with premultiplied alpha.
 * Uses exact box area-averaging when downscaling (preserving thin text strokes
 * and avoiding nearest-neighbor aliasing) and bilinear interpolation when upscaling.
 */
export function resizeRgbaRaster(source: RgbaRaster, width: number, height: number): RgbaRaster {
	validateRgbaRaster(source, SIXEL_LIMITS.maxDecodedPixels);
	const targetWidth = Math.max(1, Math.floor(width));
	const targetHeight = Math.max(1, Math.floor(height));
	if (!isSixelTargetSizeAllowed(targetWidth, targetHeight)) throw new RangeError("Target raster exceeds Sixel limits");
	if (targetWidth === source.width && targetHeight === source.height) return source;

	const srcW = source.width;
	const srcH = source.height;
	const src = source.data;

	// Pass 1: horizontal resample into premultiplied-alpha Float32 buffer (targetWidth x srcH)
	const horiz = new Float32Array(targetWidth * srcH * 4);
	const scaleX = srcW / targetWidth;
	if (scaleX > 1) {
		for (let dx = 0; dx < targetWidth; dx++) {
			const x0 = dx * scaleX;
			const x1 = (dx + 1) * scaleX;
			const ix0 = Math.floor(x0);
			const ix1 = Math.min(srcW - 1, Math.ceil(x1) - 1);
			const invSpan = 1 / (x1 - x0);
			for (let y = 0; y < srcH; y++) {
				const srcRow = y * srcW;
				let r = 0;
				let g = 0;
				let b = 0;
				let a = 0;
				for (let sx = ix0; sx <= ix1; sx++) {
					const overlap = Math.min(sx + 1, x1) - Math.max(sx, x0);
					if (overlap <= 0) continue;
					const off = (srcRow + sx) * 4;
					const alpha = src[off + 3]! / 255;
					const w = overlap * invSpan;
					const wa = w * alpha;
					r += src[off]! * wa;
					g += src[off + 1]! * wa;
					b += src[off + 2]! * wa;
					a += wa;
				}
				const dstOff = (y * targetWidth + dx) * 4;
				horiz[dstOff] = r;
				horiz[dstOff + 1] = g;
				horiz[dstOff + 2] = b;
				horiz[dstOff + 3] = a;
			}
		}
	} else {
		for (let dx = 0; dx < targetWidth; dx++) {
			const fx = (dx + 0.5) * scaleX - 0.5;
			const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(fx)));
			const x1 = Math.min(srcW - 1, x0 + 1);
			const t = Math.max(0, Math.min(1, fx - x0));
			const w0 = 1 - t;
			const w1 = t;
			for (let y = 0; y < srcH; y++) {
				const off0 = (y * srcW + x0) * 4;
				const off1 = (y * srcW + x1) * 4;
				const a0 = (src[off0 + 3]! / 255) * w0;
				const a1 = (src[off1 + 3]! / 255) * w1;
				const dstOff = (y * targetWidth + dx) * 4;
				horiz[dstOff] = src[off0]! * a0 + src[off1]! * a1;
				horiz[dstOff + 1] = src[off0 + 1]! * a0 + src[off1 + 1]! * a1;
				horiz[dstOff + 2] = src[off0 + 2]! * a0 + src[off1 + 2]! * a1;
				horiz[dstOff + 3] = a0 + a1;
			}
		}
	}

	// Pass 2: vertical resample from premultiplied horiz buffer into un-premultiplied RGBA Uint8Array
	const data = new Uint8Array(targetWidth * targetHeight * 4);
	const scaleY = srcH / targetHeight;
	if (scaleY > 1) {
		for (let dy = 0; dy < targetHeight; dy++) {
			const y0 = dy * scaleY;
			const y1 = (dy + 1) * scaleY;
			const iy0 = Math.floor(y0);
			const iy1 = Math.min(srcH - 1, Math.ceil(y1) - 1);
			const invSpan = 1 / (y1 - y0);
			for (let dx = 0; dx < targetWidth; dx++) {
				let r = 0;
				let g = 0;
				let b = 0;
				let a = 0;
				for (let sy = iy0; sy <= iy1; sy++) {
					const overlap = Math.min(sy + 1, y1) - Math.max(sy, y0);
					if (overlap <= 0) continue;
					const w = overlap * invSpan;
					const off = (sy * targetWidth + dx) * 4;
					r += horiz[off]! * w;
					g += horiz[off + 1]! * w;
					b += horiz[off + 2]! * w;
					a += horiz[off + 3]! * w;
				}
				const dstOff = (dy * targetWidth + dx) * 4;
				if (a > 1e-6) {
					const invA = 1 / a;
					data[dstOff] = clampByte(r * invA);
					data[dstOff + 1] = clampByte(g * invA);
					data[dstOff + 2] = clampByte(b * invA);
					data[dstOff + 3] = clampByte(a * 255);
				} else {
					data[dstOff] = 0;
					data[dstOff + 1] = 0;
					data[dstOff + 2] = 0;
					data[dstOff + 3] = 0;
				}
			}
		}
	} else {
		for (let dy = 0; dy < targetHeight; dy++) {
			const fy = (dy + 0.5) * scaleY - 0.5;
			const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(fy)));
			const y1 = Math.min(srcH - 1, y0 + 1);
			const t = Math.max(0, Math.min(1, fy - y0));
			const w0 = 1 - t;
			const w1 = t;
			for (let dx = 0; dx < targetWidth; dx++) {
				const off0 = (y0 * targetWidth + dx) * 4;
				const off1 = (y1 * targetWidth + dx) * 4;
				const r = horiz[off0]! * w0 + horiz[off1]! * w1;
				const g = horiz[off0 + 1]! * w0 + horiz[off1 + 1]! * w1;
				const b = horiz[off0 + 2]! * w0 + horiz[off1 + 2]! * w1;
				const a = horiz[off0 + 3]! * w0 + horiz[off1 + 3]! * w1;
				const dstOff = (dy * targetWidth + dx) * 4;
				if (a > 1e-6) {
					const invA = 1 / a;
					data[dstOff] = clampByte(r * invA);
					data[dstOff + 1] = clampByte(g * invA);
					data[dstOff + 2] = clampByte(b * invA);
					data[dstOff + 3] = clampByte(a * 255);
				} else {
					data[dstOff] = 0;
					data[dstOff + 1] = 0;
					data[dstOff + 2] = 0;
					data[dstOff + 3] = 0;
				}
			}
		}
	}

	return { width: targetWidth, height: targetHeight, data };
}

interface HistogramBucket {
	key: number;
	red: number;
	green: number;
	blue: number;
	sumRed: number;
	sumGreen: number;
	sumBlue: number;
	count: number;
}

interface ColorBox {
	colors: HistogramBucket[];
	population: number;
	redRange: number;
	greenRange: number;
	blueRange: number;
}

function createColorBox(colors: HistogramBucket[]): ColorBox {
	let population = 0;
	let minRed = 255;
	let maxRed = 0;
	let minGreen = 255;
	let maxGreen = 0;
	let minBlue = 255;
	let maxBlue = 0;
	for (const color of colors) {
		population += color.count;
		if (color.red < minRed) minRed = color.red;
		if (color.red > maxRed) maxRed = color.red;
		if (color.green < minGreen) minGreen = color.green;
		if (color.green > maxGreen) maxGreen = color.green;
		if (color.blue < minBlue) minBlue = color.blue;
		if (color.blue > maxBlue) maxBlue = color.blue;
	}
	return {
		colors,
		population,
		redRange: maxRed - minRed,
		greenRange: maxGreen - minGreen,
		blueRange: maxBlue - minBlue,
	};
}

function splitColorBox(box: ColorBox): [ColorBox, ColorBox] | null {
	if (box.colors.length < 2) return null;
	const channel =
		box.greenRange > box.redRange && box.greenRange >= box.blueRange
			? "green"
			: box.blueRange > box.redRange && box.blueRange > box.greenRange
				? "blue"
				: "red";
	const colors = [...box.colors].sort((left, right) => left[channel] - right[channel] || left.key - right.key);
	const targetPopulation = box.population / 2;
	let cumulativePopulation = 0;
	let splitIndex = 1;
	for (let index = 0; index < colors.length - 1; index++) {
		cumulativePopulation += colors[index]!.count;
		splitIndex = index + 1;
		if (cumulativePopulation >= targetPopulation) break;
	}
	return [createColorBox(colors.slice(0, splitIndex)), createColorBox(colors.slice(splitIndex))];
}

function representativeColor(box: ColorBox): readonly [number, number, number] {
	let red = 0;
	let green = 0;
	let blue = 0;
	for (const color of box.colors) {
		red += color.sumRed;
		green += color.sumGreen;
		blue += color.sumBlue;
	}
	return [Math.round(red / box.population), Math.round(green / box.population), Math.round(blue / box.population)];
}

function nearestPaletteIndexRgb(
	red: number,
	green: number,
	blue: number,
	palette: readonly (readonly [number, number, number])[],
): number {
	let bestIndex = 0;
	let bestDistance = Number.POSITIVE_INFINITY;
	for (let index = 0; index < palette.length; index++) {
		const candidate = palette[index]!;
		const dr = red - candidate[0];
		const dg = green - candidate[1];
		const db = blue - candidate[2];
		const distance = dr * dr + dg * dg + db * db;
		if (distance < bestDistance) {
			bestDistance = distance;
			bestIndex = index;
		}
	}
	return bestIndex;
}

function colorPercentage(value: number): number {
	return Math.round((value * 100) / 255);
}

/** Sixel encodes palette channels as integer percentages (0..100); compute the effective 8-bit RGB shown on screen. */
function effectiveSixelRgb(color: readonly [number, number, number]): readonly [number, number, number] {
	return [
		Math.round((colorPercentage(color[0]) * 255) / 100),
		Math.round((colorPercentage(color[1]) * 255) / 100),
		Math.round((colorPercentage(color[2]) * 255) / 100),
	];
}

export function prepareSixelRaster(raster: RgbaRaster, options: SixelPrepareOptions = {}): IndexedSixelRaster {
	const pixelCount = validateRgbaRaster(raster, SIXEL_LIMITS.maxTargetPixels);
	if (!isSixelTargetSizeAllowed(raster.width, raster.height))
		throw new RangeError("Target raster exceeds Sixel limits");

	const bg = options.background;
	const maxColors = Math.max(2, Math.min(SIXEL_MAX_COLORS, Math.floor(options.maxColors ?? SIXEL_MAX_COLORS)));
	const dither: SixelDitherMode = options.dither ?? "floyd-steinberg";
	const opaque = new Uint8Array(pixelCount);
	const rgb = new Uint8Array(pixelCount * 3);
	const exactColors = new Map<number, number>();
	let exactOverflow = false;

	for (let pixel = 0; pixel < pixelCount; pixel++) {
		const offset = pixel * 4;
		const a = raster.data[offset + 3] ?? 255;
		let r = raster.data[offset] ?? 0;
		let g = raster.data[offset + 1] ?? 0;
		let b = raster.data[offset + 2] ?? 0;
		if (bg) {
			if (a === 0) continue;
			if (a < 255) {
				const inv = 255 - a;
				r = Math.round((r * a + bg[0] * inv) / 255);
				g = Math.round((g * a + bg[1] * inv) / 255);
				b = Math.round((b * a + bg[2] * inv) / 255);
			}
		} else {
			if (a < SIXEL_ALPHA_THRESHOLD) continue;
		}
		opaque[pixel] = 1;
		const outOff = pixel * 3;
		rgb[outOff] = r;
		rgb[outOff + 1] = g;
		rgb[outOff + 2] = b;
		if (!exactOverflow) {
			const packed = (r << 16) | (g << 8) | b;
			if (!exactColors.has(packed)) {
				if (exactColors.size >= maxColors) {
					exactOverflow = true;
				} else {
					exactColors.set(packed, 0);
				}
			}
		}
	}

	// Exact-color fast path: <= maxColors unique colors preserve exact source colors without dithering.
	if (!exactOverflow) {
		const sorted = [...exactColors.keys()].sort((left, right) => left - right);
		const colors: Array<readonly [number, number, number]> = sorted.map((value) => [
			(value >> 16) & 0xff,
			(value >> 8) & 0xff,
			value & 0xff,
		]);
		const colorIndexes = new Map<number, number>();
		for (let i = 0; i < sorted.length; i++) colorIndexes.set(sorted[i]!, i);
		const indexes = new Int16Array(pixelCount);
		indexes.fill(-1);
		for (let pixel = 0; pixel < pixelCount; pixel++) {
			if (!opaque[pixel]) continue;
			const o = pixel * 3;
			const packed = (rgb[o]! << 16) | (rgb[o + 1]! << 8) | rgb[o + 2]!;
			indexes[pixel] = colorIndexes.get(packed) ?? -1;
		}
		return { width: raster.width, height: raster.height, colors, indexes };
	}

	// 5-bit-per-channel weighted histogram (32x32x32) for fast median-cut quantization.
	const BUCKET_COUNT = 32 * 32 * 32;
	const bucketCount = new Uint32Array(BUCKET_COUNT);
	const bucketSumR = new Float64Array(BUCKET_COUNT);
	const bucketSumG = new Float64Array(BUCKET_COUNT);
	const bucketSumB = new Float64Array(BUCKET_COUNT);

	for (let pixel = 0; pixel < pixelCount; pixel++) {
		if (!opaque[pixel]) continue;
		const o = pixel * 3;
		const r = rgb[o]!;
		const g = rgb[o + 1]!;
		const b = rgb[o + 2]!;
		const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
		bucketCount[key] = bucketCount[key]! + 1;
		bucketSumR[key] = bucketSumR[key]! + r;
		bucketSumG[key] = bucketSumG[key]! + g;
		bucketSumB[key] = bucketSumB[key]! + b;
	}

	const histogramColors: HistogramBucket[] = [];
	for (let key = 0; key < BUCKET_COUNT; key++) {
		const count = bucketCount[key]!;
		if (count === 0) continue;
		const sumRed = bucketSumR[key]!;
		const sumGreen = bucketSumG[key]!;
		const sumBlue = bucketSumB[key]!;
		histogramColors.push({
			key,
			red: sumRed / count,
			green: sumGreen / count,
			blue: sumBlue / count,
			sumRed,
			sumGreen,
			sumBlue,
			count,
		});
	}

	const boxes = [createColorBox(histogramColors)];
	while (boxes.length < maxColors) {
		let splitIndex = -1;
		let splitScore = -1;
		for (let index = 0; index < boxes.length; index++) {
			const box = boxes[index]!;
			if (box.colors.length < 2) continue;
			const score = Math.max(box.redRange, box.greenRange, box.blueRange) * box.population;
			if (score > splitScore) {
				splitIndex = index;
				splitScore = score;
			}
		}
		if (splitIndex === -1) break;
		const split = splitColorBox(boxes[splitIndex]!);
		if (!split) break;
		boxes.splice(splitIndex, 1, split[0], split[1]);
	}

	const colors = boxes.map(representativeColor);
	const effectivePalette = colors.map(effectiveSixelRgb);

	// 5-bit lookup cache + Floyd-Steinberg error-diffusion dithering against the effective Sixel RGB palette.
	const lut = new Int16Array(BUCKET_COUNT);
	lut.fill(-1);
	const lookupNearest = (r: number, g: number, b: number): number => {
		const cr = r < 0 ? 0 : r > 255 ? 255 : r;
		const cg = g < 0 ? 0 : g > 255 ? 255 : g;
		const cb = b < 0 ? 0 : b > 255 ? 255 : b;
		const key = ((cr >> 3) << 10) | ((cg >> 3) << 5) | (cb >> 3);
		let idx = lut[key]!;
		if (idx < 0) {
			idx = nearestPaletteIndexRgb((cr & 0xf8) | 4, (cg & 0xf8) | 4, (cb & 0xf8) | 4, effectivePalette);
			lut[key] = idx;
		}
		return idx;
	};

	const w = raster.width;
	const h = raster.height;
	const indexes = new Int16Array(pixelCount);
	indexes.fill(-1);

	if (dither === "none") {
		for (let pixel = 0; pixel < pixelCount; pixel++) {
			if (!opaque[pixel]) continue;
			const o = pixel * 3;
			indexes[pixel] = lookupNearest(rgb[o]!, rgb[o + 1]!, rgb[o + 2]!);
		}
		return { width: w, height: h, colors, indexes };
	}

	const errCur = new Float32Array((w + 2) * 3);
	const errNext = new Float32Array((w + 2) * 3);

	const clampErr = (v: number): number => (v < -64 ? -64 : v > 64 ? 64 : v);

	for (let y = 0; y < h; y++) {
		errNext.fill(0);
		const rowOffset = y * w;
		for (let x = 0; x < w; x++) {
			const pixel = rowOffset + x;
			if (!opaque[pixel]) continue;
			const o = pixel * 3;
			const eo = (x + 1) * 3;
			const r = rgb[o]! + errCur[eo]!;
			const g = rgb[o + 1]! + errCur[eo + 1]!;
			const b = rgb[o + 2]! + errCur[eo + 2]!;
			const best = lookupNearest(r, g, b);
			indexes[pixel] = best;
			const chosen = effectivePalette[best]!;
			const er = clampErr(r - chosen[0]);
			const eg = clampErr(g - chosen[1]);
			const eb = clampErr(b - chosen[2]);

			// Right (x + 1, y): 7/16
			const eRight = (x + 2) * 3;
			errCur[eRight] = errCur[eRight]! + er * (7 / 16);
			errCur[eRight + 1] = errCur[eRight + 1]! + eg * (7 / 16);
			errCur[eRight + 2] = errCur[eRight + 2]! + eb * (7 / 16);

			// Bottom-left (x - 1, y + 1): 3/16
			const eBL = x * 3;
			errNext[eBL] = errNext[eBL]! + er * (3 / 16);
			errNext[eBL + 1] = errNext[eBL + 1]! + eg * (3 / 16);
			errNext[eBL + 2] = errNext[eBL + 2]! + eb * (3 / 16);

			// Bottom (x, y + 1): 5/16
			errNext[eo] = errNext[eo]! + er * (5 / 16);
			errNext[eo + 1] = errNext[eo + 1]! + eg * (5 / 16);
			errNext[eo + 2] = errNext[eo + 2]! + eb * (5 / 16);

			// Bottom-right (x + 1, y + 1): 1/16
			errNext[eRight] = errNext[eRight]! + er * (1 / 16);
			errNext[eRight + 1] = errNext[eRight + 1]! + eg * (1 / 16);
			errNext[eRight + 2] = errNext[eRight + 2]! + eb * (1 / 16);
		}
		errCur.set(errNext);
	}

	return { width: w, height: h, colors, indexes };
}

const SIXEL_CHARS: readonly string[] = Array.from({ length: 64 }, (_, i) => String.fromCharCode(63 + i));

interface CachedSixelBands {
	readonly bandStrings: readonly string[];
	/** 8 Uint32 bitmask words (256 palette bits) per 6-row band. */
	readonly bandColorMasks: Uint32Array;
}

const cachedSixelBands = new WeakMap<IndexedSixelRaster, CachedSixelBands>();

function encodeRun(character: string, count: number): string {
	if (count >= 4) return `!${count}${character}`;
	if (count === 1) return character;
	if (count === 2) return character + character;
	return character + character + character;
}

export function encodePreparedSixelRange(
	prepared: IndexedSixelRaster,
	top = 0,
	height = prepared.height,
	maxOutputBytes = SIXEL_LIMITS.maxEncodedBytes,
): string {
	const pixelCount = checkedPixelCount(prepared.width, prepared.height, SIXEL_LIMITS.maxTargetPixels);
	if (
		pixelCount === undefined ||
		prepared.height > SIXEL_LIMITS.maxTargetHeight ||
		prepared.indexes.length !== pixelCount ||
		prepared.colors.length > SIXEL_MAX_COLORS
	) {
		throw new RangeError("Prepared Sixel raster exceeds limits");
	}
	const safeTop = Math.floor(top);
	const safeHeight = Math.floor(height);
	if (safeTop < 0 || safeHeight <= 0 || safeTop + safeHeight > prepared.height) {
		throw new RangeError("Invalid Sixel row range");
	}
	if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0) throw new RangeError("Invalid Sixel output limit");

	let outputLength = 0;
	const chunks: string[] = [];
	const append = (value: string): void => {
		outputLength += value.length;
		if (outputLength > maxOutputBytes) throw new RangeError("Encoded Sixel output exceeds limit");
		chunks.push(value);
	};

	const width = prepared.width;
	const colorCount = prepared.colors.length;
	const bandCount = Math.ceil(safeHeight / 6);

	// Fast path: reuse pre-encoded 6-row bands for band-aligned vertical crops.
	if (safeTop % 6 === 0 && (safeHeight % 6 === 0 || safeTop + safeHeight === prepared.height)) {
		const cached = cachedSixelBands.get(prepared);
		if (cached) {
			const startBand = safeTop / 6;
			const endBand = startBand + bandCount;
			let m0 = 0;
			let m1 = 0;
			let m2 = 0;
			let m3 = 0;
			let m4 = 0;
			let m5 = 0;
			let m6 = 0;
			let m7 = 0;
			for (let band = startBand; band < endBand; band++) {
				const base = band * 8;
				m0 |= cached.bandColorMasks[base]!;
				m1 |= cached.bandColorMasks[base + 1]!;
				m2 |= cached.bandColorMasks[base + 2]!;
				m3 |= cached.bandColorMasks[base + 3]!;
				m4 |= cached.bandColorMasks[base + 4]!;
				m5 |= cached.bandColorMasks[base + 5]!;
				m6 |= cached.bandColorMasks[base + 6]!;
				m7 |= cached.bandColorMasks[base + 7]!;
			}
			const masks = [m0, m1, m2, m3, m4, m5, m6, m7];
			append(`\x1b7\x1bP0;1;0q"1;1;${width};${safeHeight}`);
			for (let color = 0; color < colorCount; color++) {
				if (((masks[color >> 5]! >>> (color & 31)) & 1) === 0) continue;
				const paletteColor = prepared.colors[color];
				if (!paletteColor) throw new RangeError("Prepared Sixel palette index is invalid");
				append(
					`#${color};2;${colorPercentage(paletteColor[0])};${colorPercentage(paletteColor[1])};${colorPercentage(paletteColor[2])}`,
				);
			}
			for (let band = startBand; band < endBand; band++) {
				if (band > startBand) append("-");
				append(cached.bandStrings[band]!);
			}
			append("\x1b\\\x1b8");
			return chunks.join("");
		}
	}

	const usedColors = new Uint8Array(colorCount);
	for (let y = safeTop; y < safeTop + safeHeight; y++) {
		const rowOffset = y * width;
		for (let x = 0; x < width; x++) {
			const color = prepared.indexes[rowOffset + x] ?? -1;
			if (color < 0) continue;
			if (color >= colorCount) throw new RangeError("Prepared Sixel palette index is invalid");
			usedColors[color] = 1;
		}
	}
	append(`\x1b7\x1bP0;1;0q"1;1;${width};${safeHeight}`);
	for (let color = 0; color < colorCount; color++) {
		if (!usedColors[color]) continue;
		const paletteColor = prepared.colors[color];
		if (!paletteColor) throw new RangeError("Prepared Sixel palette index is invalid");
		append(
			`#${color};2;${colorPercentage(paletteColor[0])};${colorPercentage(paletteColor[1])};${colorPercentage(paletteColor[2])}`,
		);
	}

	const cacheFullBands = safeTop === 0 && safeHeight === prepared.height;
	const bandStrings: string[] | undefined = cacheFullBands ? [] : undefined;
	const bandColorMasks: Uint32Array | undefined = cacheFullBands ? new Uint32Array(bandCount * 8) : undefined;

	const stamp = new Int32Array(colorCount);
	const minCol = new Int32Array(colorCount);
	const maxCol = new Int32Array(colorCount);
	const activeColors = new Int32Array(colorCount);
	const buf = new Uint8Array(colorCount * width);

	for (let band = 0; band < bandCount; band++) {
		const bandId = band + 1;
		let activeCount = 0;
		const yBase = safeTop + band * 6;
		const bitLimit = Math.min(6, safeTop + safeHeight - yBase);
		const maskBase = band * 8;

		for (let bit = 0; bit < bitLimit; bit++) {
			const bitMask = 1 << bit;
			const rowOffset = (yBase + bit) * width;
			for (let x = 0; x < width; x++) {
				const color = prepared.indexes[rowOffset + x] ?? -1;
				if (color < 0) continue;
				const base = color * width;
				if (stamp[color] !== bandId) {
					stamp[color] = bandId;
					activeColors[activeCount++] = color;
					minCol[color] = x;
					maxCol[color] = x;
					if (bandColorMasks) {
						bandColorMasks[maskBase + (color >> 5)] =
							bandColorMasks[maskBase + (color >> 5)]! | (1 << (color & 31));
					}
				} else {
					if (x < minCol[color]!) minCol[color] = x;
					if (x > maxCol[color]!) maxCol[color] = x;
				}
				buf[base + x] = buf[base + x]! | bitMask;
			}
		}

		let bandStr: string;
		if (activeCount === 0) {
			bandStr = "?";
		} else {
			const sub = activeColors.subarray(0, activeCount);
			sub.sort();
			const bandParts: string[] = [];
			for (let index = 0; index < activeCount; index++) {
				const color = sub[index]!;
				const base = color * width;
				const start = minCol[color]!;
				const end = maxCol[color]! + 1;
				let rowStr = index > 0 ? `$#${color}` : `#${color}`;
				if (start > 0) rowStr += encodeRun("?", start);
				let current = buf[base + start]!;
				let count = 1;
				for (let x = start + 1; x < end; x++) {
					const value = buf[base + x]!;
					if (value === current) {
						count++;
					} else {
						rowStr += encodeRun(SIXEL_CHARS[current]!, count);
						current = value;
						count = 1;
					}
				}
				rowStr += encodeRun(SIXEL_CHARS[current]!, count);
				buf.fill(0, base + start, base + end);
				bandParts.push(rowStr);
			}
			bandStr = bandParts.length === 1 ? bandParts[0]! : bandParts.join("");
		}

		if (bandStrings) bandStrings.push(bandStr);
		if (band > 0) append("-");
		append(bandStr);
	}
	append("\x1b\\\x1b8");
	if (bandStrings && bandColorMasks) {
		cachedSixelBands.set(prepared, { bandStrings, bandColorMasks });
	}
	return chunks.join("");
}
