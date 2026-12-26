/**
 * Pure-TypeScript WebP decoder (RFC 9649 / RFC 6386) for single-frame images.
 *
 * Supports VP8L (lossless), VP8 (lossy keyframe), and VP8X containers with
 * optional ALPH chunks (raw or VP8L-compressed, with all four inverse filters).
 * Animated WebP and images exceeding decode bounds are rejected.
 */

export interface DecodedWebp {
	readonly width: number;
	readonly height: number;
	readonly data: Uint8Array;
}

const MAX_WEBP_DIMENSION = 16_384;
const MAX_WEBP_PIXELS = 16 * 1024 * 1024;

function clampByte(value: number): number {
	return value < 0 ? 0 : value > 255 ? 255 : value;
}

function readU16LE(bytes: Uint8Array, offset: number): number {
	return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function readU24LE(bytes: Uint8Array, offset: number): number {
	return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8) | ((bytes[offset + 2] ?? 0) << 16);
}

function readU32LE(bytes: Uint8Array, offset: number): number {
	return (
		((bytes[offset] ?? 0) |
			((bytes[offset + 1] ?? 0) << 8) |
			((bytes[offset + 2] ?? 0) << 16) |
			((bytes[offset + 3] ?? 0) << 24)) >>>
		0
	);
}

function readFourCC(bytes: Uint8Array, offset: number): string {
	return String.fromCharCode(
		bytes[offset] ?? 0,
		bytes[offset + 1] ?? 0,
		bytes[offset + 2] ?? 0,
		bytes[offset + 3] ?? 0,
	);
}

function validateDimensions(width: number, height: number): void {
	if (
		!Number.isSafeInteger(width) ||
		!Number.isSafeInteger(height) ||
		width <= 0 ||
		height <= 0 ||
		width > MAX_WEBP_DIMENSION ||
		height > MAX_WEBP_DIMENSION ||
		width * height > MAX_WEBP_PIXELS
	) {
		throw new RangeError("WebP dimensions exceed decode limits");
	}
}

export function isWebpBytes(bytes: Uint8Array): boolean {
	return bytes.length >= 12 && readFourCC(bytes, 0) === "RIFF" && readFourCC(bytes, 8) === "WEBP";
}

// ============================================================================
// VP8L (Lossless WebP, RFC 9649 §3)
// ============================================================================

const CODE_LENGTH_CODE_ORDER = [17, 18, 0, 1, 2, 3, 4, 5, 16, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] as const;

const VP8L_DISTANCE_MAP: readonly (readonly [number, number])[] = [
	[0, 1],
	[1, 0],
	[1, 1],
	[-1, 1],
	[0, 2],
	[2, 0],
	[1, 2],
	[-1, 2],
	[2, 1],
	[-2, 1],
	[2, 2],
	[-2, 2],
	[0, 3],
	[3, 0],
	[1, 3],
	[-1, 3],
	[3, 1],
	[-3, 1],
	[2, 3],
	[-2, 3],
	[3, 2],
	[-3, 2],
	[0, 4],
	[4, 0],
	[1, 4],
	[-1, 4],
	[4, 1],
	[-4, 1],
	[3, 3],
	[-3, 3],
	[2, 4],
	[-2, 4],
	[4, 2],
	[-4, 2],
	[0, 5],
	[3, 4],
	[-3, 4],
	[4, 3],
	[-4, 3],
	[5, 0],
	[1, 5],
	[-1, 5],
	[5, 1],
	[-5, 1],
	[2, 5],
	[-2, 5],
	[5, 2],
	[-5, 2],
	[4, 4],
	[-4, 4],
	[3, 5],
	[-3, 5],
	[5, 3],
	[-5, 3],
	[0, 6],
	[6, 0],
	[1, 6],
	[-1, 6],
	[6, 1],
	[-6, 1],
	[2, 6],
	[-2, 6],
	[6, 2],
	[-6, 2],
	[4, 5],
	[-4, 5],
	[5, 4],
	[-5, 4],
	[3, 6],
	[-3, 6],
	[6, 3],
	[-6, 3],
	[0, 7],
	[7, 0],
	[1, 7],
	[-1, 7],
	[5, 5],
	[-5, 5],
	[7, 1],
	[-7, 1],
	[4, 6],
	[-4, 6],
	[6, 4],
	[-6, 4],
	[2, 7],
	[-2, 7],
	[7, 2],
	[-7, 2],
	[3, 7],
	[-3, 7],
	[7, 3],
	[-7, 3],
	[5, 6],
	[-5, 6],
	[6, 5],
	[-6, 5],
	[8, 0],
	[4, 7],
	[-4, 7],
	[7, 4],
	[-7, 4],
	[8, 1],
	[8, 2],
	[6, 6],
	[-6, 6],
	[8, 3],
	[5, 7],
	[-5, 7],
	[7, 5],
	[-7, 5],
	[8, 4],
	[6, 7],
	[-6, 7],
	[7, 6],
	[-7, 6],
	[8, 5],
	[7, 7],
	[-7, 7],
	[8, 6],
	[8, 7],
];

class LsbBitReader {
	private readonly data: Uint8Array;
	private pos: number;
	private bitBuf = 0;
	private bitCount = 0;

	constructor(data: Uint8Array, offset = 0) {
		this.data = data;
		this.pos = offset;
	}

	private ensure(n: number): void {
		while (this.bitCount < n && this.pos < this.data.length) {
			this.bitBuf |= (this.data[this.pos++] ?? 0) << this.bitCount;
			this.bitCount += 8;
		}
	}

	peekBits(n: number): number {
		if (n === 0) return 0;
		this.ensure(n);
		return this.bitBuf & ((1 << n) - 1);
	}

	consumeBits(n: number): void {
		if (n === 0) return;
		this.ensure(n);
		if (this.bitCount < n) throw new Error("Unexpected end of VP8L bitstream");
		this.bitBuf >>>= n;
		this.bitCount -= n;
	}

	readBits(n: number): number {
		if (n === 0) return 0;
		if (n > 24) {
			const low = this.readBits(16);
			const high = this.readBits(n - 16);
			return low | (high << 16);
		}
		this.ensure(n);
		if (this.bitCount < n) throw new Error("Unexpected end of VP8L bitstream");
		const value = this.bitBuf & ((1 << n) - 1);
		this.bitBuf >>>= n;
		this.bitCount -= n;
		return value;
	}
}

interface HuffmanCode {
	/** Non-negative when this code has a single 0-bit symbol. */
	readonly singleSymbol: number;
	readonly maxBits: number;
	/** Primary lookup table (length = 1 << tableBits): entry = (bits << 16) | symbol. */
	readonly tableBits: number;
	readonly table: Int32Array;
	/** Fallback arrays sorted by bit length for codes longer than tableBits. */
	readonly longCodes: number[];
	readonly longLengths: number[];
	readonly longSymbols: number[];
}

function reverseBits(code: number, length: number): number {
	let reversed = 0;
	let value = code;
	for (let i = 0; i < length; i++) {
		reversed = (reversed << 1) | (value & 1);
		value >>>= 1;
	}
	return reversed;
}

function buildHuffmanCode(codeLengths: Int32Array): HuffmanCode {
	let maxBits = 0;
	let nonZeroCount = 0;
	let lastSymbol = -1;
	const counts = new Int32Array(16);
	for (let sym = 0; sym < codeLengths.length; sym++) {
		const len = codeLengths[sym] ?? 0;
		if (len > 0) {
			if (len > 15) throw new Error("Invalid VP8L Huffman code length");
			counts[len] = (counts[len] ?? 0) + 1;
			if (len > maxBits) maxBits = len;
			nonZeroCount++;
			lastSymbol = sym;
		}
	}

	if (nonZeroCount === 0) {
		return {
			singleSymbol: 0,
			maxBits: 0,
			tableBits: 0,
			table: new Int32Array(0),
			longCodes: [],
			longLengths: [],
			longSymbols: [],
		};
	}

	if (nonZeroCount === 1) {
		return {
			singleSymbol: lastSymbol,
			maxBits: 0,
			tableBits: 0,
			table: new Int32Array(0),
			longCodes: [],
			longLengths: [],
			longSymbols: [],
		};
	}

	const nextCode = new Int32Array(16);
	let code = 0;
	for (let bits = 1; bits <= maxBits; bits++) {
		code = (code + (counts[bits - 1] ?? 0)) << 1;
		nextCode[bits] = code;
	}

	const tableBits = Math.min(maxBits, 10);
	const tableSize = 1 << tableBits;
	const table = new Int32Array(tableSize);
	table.fill(-1);
	const longCodes: number[] = [];
	const longLengths: number[] = [];
	const longSymbols: number[] = [];

	for (let sym = 0; sym < codeLengths.length; sym++) {
		const len = codeLengths[sym] ?? 0;
		if (len === 0) continue;
		const canonical = nextCode[len]!;
		nextCode[len] = canonical + 1;
		const reversed = reverseBits(canonical, len);
		if (len <= tableBits) {
			const step = 1 << len;
			const entry = (len << 16) | sym;
			for (let idx = reversed; idx < tableSize; idx += step) {
				table[idx] = entry;
			}
		} else {
			longCodes.push(reversed);
			longLengths.push(len);
			longSymbols.push(sym);
		}
	}

	return {
		singleSymbol: -1,
		maxBits,
		tableBits,
		table,
		longCodes,
		longLengths,
		longSymbols,
	};
}

function decodeHuffmanSymbol(reader: LsbBitReader, code: HuffmanCode): number {
	if (code.singleSymbol >= 0) return code.singleSymbol;
	const peek = reader.peekBits(code.tableBits);
	const entry = code.table[peek] ?? -1;
	if (entry >= 0) {
		reader.consumeBits(entry >>> 16);
		return entry & 0xffff;
	}
	const fullPeek = reader.peekBits(code.maxBits);
	for (let i = 0; i < code.longCodes.length; i++) {
		const len = code.longLengths[i]!;
		if ((fullPeek & ((1 << len) - 1)) === code.longCodes[i]) {
			reader.consumeBits(len);
			return code.longSymbols[i]!;
		}
	}
	throw new Error("Invalid VP8L Huffman code");
}

function readHuffmanCode(reader: LsbBitReader, alphabetSize: number): HuffmanCode {
	const simpleCode = reader.readBits(1);
	if (simpleCode === 1) {
		const numSymbols = reader.readBits(1) + 1;
		const isFirst8Bits = reader.readBits(1);
		const symbol0 = reader.readBits(isFirst8Bits ? 8 : 1);
		if (symbol0 >= alphabetSize) throw new Error("VP8L simple symbol out of range");
		if (numSymbols === 1) {
			return {
				singleSymbol: symbol0,
				maxBits: 0,
				tableBits: 0,
				table: new Int32Array(0),
				longCodes: [],
				longLengths: [],
				longSymbols: [],
			};
		}
		const symbol1 = reader.readBits(8);
		if (symbol1 >= alphabetSize) throw new Error("VP8L simple symbol out of range");
		const table = new Int32Array(2);
		table[0] = (1 << 16) | symbol0;
		table[1] = (1 << 16) | symbol1;
		return {
			singleSymbol: -1,
			maxBits: 1,
			tableBits: 1,
			table,
			longCodes: [],
			longLengths: [],
			longSymbols: [],
		};
	}

	const numCodeLengths = reader.readBits(4) + 4;
	const codeLengthLengths = new Int32Array(19);
	for (let i = 0; i < numCodeLengths; i++) {
		codeLengthLengths[CODE_LENGTH_CODE_ORDER[i]!] = reader.readBits(3);
	}
	const codeLengthCode = buildHuffmanCode(codeLengthLengths);

	let maxSymbol = alphabetSize;
	if (reader.readBits(1) === 1) {
		const lengthNBits = 2 + 2 * reader.readBits(3);
		maxSymbol = 2 + reader.readBits(lengthNBits);
		if (maxSymbol > alphabetSize) throw new Error("VP8L max symbol exceeds alphabet");
	}

	const codeLengths = new Int32Array(alphabetSize);
	let prevCodeLen = 8;
	let sym = 0;
	let remaining = maxSymbol;
	while (sym < alphabetSize && remaining > 0) {
		const codeSym = decodeHuffmanSymbol(reader, codeLengthCode);
		remaining--;
		if (codeSym < 16) {
			codeLengths[sym++] = codeSym;
			if (codeSym !== 0) prevCodeLen = codeSym;
		} else {
			let repeat: number;
			let value: number;
			if (codeSym === 16) {
				repeat = reader.readBits(2) + 3;
				value = prevCodeLen;
			} else if (codeSym === 17) {
				repeat = reader.readBits(3) + 3;
				value = 0;
			} else {
				repeat = reader.readBits(7) + 11;
				value = 0;
			}
			if (sym + repeat > alphabetSize) {
				throw new Error(
					`VP8L code length repeat overflow (sym=${sym}, repeat=${repeat}, alphabet=${alphabetSize}, codeSym=${codeSym})`,
				);
			}
			for (let r = 0; r < repeat; r++) codeLengths[sym++] = value;
		}
	}
	return buildHuffmanCode(codeLengths);
}

interface Vp8lPrefixGroup {
	readonly green: HuffmanCode;
	readonly red: HuffmanCode;
	readonly blue: HuffmanCode;
	readonly alpha: HuffmanCode;
	readonly distance: HuffmanCode;
}

function subSampleSize(size: number, bits: number): number {
	return (size + (1 << bits) - 1) >>> bits;
}

function decodePrefixValue(reader: LsbBitReader, prefixCode: number): number {
	if (prefixCode < 4) return prefixCode + 1;
	const extraBits = (prefixCode - 2) >> 1;
	const offset = (2 + (prefixCode & 1)) << extraBits;
	return offset + reader.readBits(extraBits) + 1;
}

function planeCodeToDistance(xsize: number, planeCode: number): number {
	if (planeCode > 120) return planeCode - 120;
	const pair = VP8L_DISTANCE_MAP[planeCode - 1]!;
	const dist = pair[0] + pair[1] * xsize;
	return dist < 1 ? 1 : dist;
}

function addPixels(a: number, b: number): number {
	const alpha = (((a >>> 24) + (b >>> 24)) & 0xff) << 24;
	const red = (((a >>> 16) + (b >>> 16)) & 0xff) << 16;
	const green = (((a >>> 8) + (b >>> 8)) & 0xff) << 8;
	const blue = (a + b) & 0xff;
	return (alpha | red | green | blue) >>> 0;
}

function avg2(a: number, b: number): number {
	return (((a & b) + (((a ^ b) & 0xfefefefe) >>> 1)) >>> 0) & 0xffffffff;
}

function clampAddSubtractFull(a: number, b: number, c: number): number {
	const alpha = clampByte(((a >>> 24) & 0xff) + ((b >>> 24) & 0xff) - ((c >>> 24) & 0xff));
	const red = clampByte(((a >>> 16) & 0xff) + ((b >>> 16) & 0xff) - ((c >>> 16) & 0xff));
	const green = clampByte(((a >>> 8) & 0xff) + ((b >>> 8) & 0xff) - ((c >>> 8) & 0xff));
	const blue = clampByte((a & 0xff) + (b & 0xff) - (c & 0xff));
	return ((alpha << 24) | (red << 16) | (green << 8) | blue) >>> 0;
}

function clampAddSubtractHalf(a: number, b: number): number {
	const half = (av: number, bv: number) => clampByte(av + ((av - bv) >> 1));
	const alpha = half((a >>> 24) & 0xff, (b >>> 24) & 0xff);
	const red = half((a >>> 16) & 0xff, (b >>> 16) & 0xff);
	const green = half((a >>> 8) & 0xff, (b >>> 8) & 0xff);
	const blue = half(a & 0xff, b & 0xff);
	return ((alpha << 24) | (red << 16) | (green << 8) | blue) >>> 0;
}

function selectPredictor(left: number, top: number, topLeft: number): number {
	const pAlpha = ((left >>> 24) & 0xff) + ((top >>> 24) & 0xff) - ((topLeft >>> 24) & 0xff);
	const pRed = ((left >>> 16) & 0xff) + ((top >>> 16) & 0xff) - ((topLeft >>> 16) & 0xff);
	const pGreen = ((left >>> 8) & 0xff) + ((top >>> 8) & 0xff) - ((topLeft >>> 8) & 0xff);
	const pBlue = (left & 0xff) + (top & 0xff) - (topLeft & 0xff);
	const pL =
		Math.abs(pAlpha - ((left >>> 24) & 0xff)) +
		Math.abs(pRed - ((left >>> 16) & 0xff)) +
		Math.abs(pGreen - ((left >>> 8) & 0xff)) +
		Math.abs(pBlue - (left & 0xff));
	const pT =
		Math.abs(pAlpha - ((top >>> 24) & 0xff)) +
		Math.abs(pRed - ((top >>> 16) & 0xff)) +
		Math.abs(pGreen - ((top >>> 8) & 0xff)) +
		Math.abs(pBlue - (top & 0xff));
	return pL < pT ? left : top;
}

function predictPixel(mode: number, left: number, top: number, topLeft: number, topRight: number): number {
	switch (mode) {
		case 0:
			return 0xff000000;
		case 1:
			return left;
		case 2:
			return top;
		case 3:
			return topRight;
		case 4:
			return topLeft;
		case 5:
			return avg2(avg2(left, topRight), top);
		case 6:
			return avg2(left, topLeft);
		case 7:
			return avg2(left, top);
		case 8:
			return avg2(topLeft, top);
		case 9:
			return avg2(top, topRight);
		case 10:
			return avg2(avg2(left, topLeft), avg2(top, topRight));
		case 11:
			return selectPredictor(left, top, topLeft);
		case 12:
			return clampAddSubtractFull(left, top, topLeft);
		case 13:
			return clampAddSubtractHalf(avg2(left, top), topLeft);
		default:
			return 0xff000000;
	}
}

function colorTransformDelta(t: number, c: number): number {
	const ts = (t << 24) >> 24;
	const cs = (c << 24) >> 24;
	return (ts * cs) >> 5;
}

type Vp8lTransform =
	| { readonly type: 0; readonly bits: number; readonly blockWidth: number; readonly data: Uint32Array }
	| { readonly type: 1; readonly bits: number; readonly blockWidth: number; readonly data: Uint32Array }
	| { readonly type: 2 }
	| { readonly type: 3; readonly widthBits: number; readonly originalWidth: number; readonly palette: Uint32Array };

function decodeVp8lImageStream(reader: LsbBitReader, width: number, height: number, isTopLevel: boolean): Uint32Array {
	const transforms: Vp8lTransform[] = [];
	let currentWidth = width;

	if (isTopLevel) {
		while (reader.readBits(1) === 1) {
			const type = reader.readBits(2);
			if (type === 0 || type === 1) {
				const bits = reader.readBits(3) + 2;
				const blockWidth = subSampleSize(currentWidth, bits);
				const blockHeight = subSampleSize(height, bits);
				const data = decodeVp8lImageStream(reader, blockWidth, blockHeight, false);
				transforms.push({ type, bits, blockWidth, data });
			} else if (type === 2) {
				transforms.push({ type: 2 });
			} else {
				const colorTableSize = reader.readBits(8) + 1;
				const palette = decodeVp8lImageStream(reader, colorTableSize, 1, false);
				for (let i = 1; i < colorTableSize; i++) {
					palette[i] = addPixels(palette[i]!, palette[i - 1]!);
				}
				const widthBits = colorTableSize <= 2 ? 3 : colorTableSize <= 4 ? 2 : colorTableSize <= 16 ? 1 : 0;
				transforms.push({ type: 3, widthBits, originalWidth: currentWidth, palette });
				currentWidth = subSampleSize(currentWidth, widthBits);
			}
		}
	}

	let colorCacheBits = 0;
	let colorCacheSize = 0;
	let colorCache: Uint32Array | undefined;
	if (reader.readBits(1) === 1) {
		colorCacheBits = reader.readBits(4);
		if (colorCacheBits < 1 || colorCacheBits > 11) throw new Error("Invalid VP8L color cache bits");
		colorCacheSize = 1 << colorCacheBits;
		colorCache = new Uint32Array(colorCacheSize);
	}

	let huffmanBits = 0;
	let metaWidth = 0;
	let metaData: Uint32Array | undefined;
	let numGroups = 1;
	if (isTopLevel && reader.readBits(1) === 1) {
		huffmanBits = reader.readBits(3) + 2;
		metaWidth = subSampleSize(currentWidth, huffmanBits);
		const metaHeight = subSampleSize(height, huffmanBits);
		metaData = decodeVp8lImageStream(reader, metaWidth, metaHeight, false);
		let maxGroup = 0;
		for (let i = 0; i < metaData.length; i++) {
			const g = (metaData[i]! >>> 8) & 0xffff;
			if (g > maxGroup) maxGroup = g;
		}
		numGroups = maxGroup + 1;
	}

	const groups: Vp8lPrefixGroup[] = [];
	for (let g = 0; g < numGroups; g++) {
		groups.push({
			green: readHuffmanCode(reader, 256 + 24 + colorCacheSize),
			red: readHuffmanCode(reader, 256),
			blue: readHuffmanCode(reader, 256),
			alpha: readHuffmanCode(reader, 256),
			distance: readHuffmanCode(reader, 40),
		});
	}

	const pixelCount = currentWidth * height;
	const pixels = new Uint32Array(pixelCount);
	const cacheShift = 32 - colorCacheBits;
	let pos = 0;
	let x = 0;
	let y = 0;
	const huffmanMask = (1 << huffmanBits) - 1;
	let group = groups[0]!;

	while (pos < pixelCount) {
		if (metaData !== undefined && (x & huffmanMask) === 0) {
			const gIdx = (metaData[(y >>> huffmanBits) * metaWidth + (x >>> huffmanBits)]! >>> 8) & 0xffff;
			group = groups[gIdx]!;
		}
		const sym = decodeHuffmanSymbol(reader, group.green);
		if (sym < 256) {
			const r = decodeHuffmanSymbol(reader, group.red);
			const b = decodeHuffmanSymbol(reader, group.blue);
			const a = decodeHuffmanSymbol(reader, group.alpha);
			const argb = ((a << 24) | (r << 16) | (sym << 8) | b) >>> 0;
			pixels[pos++] = argb;
			if (colorCache) colorCache[Math.imul(argb, 0x1e35a7bd) >>> cacheShift] = argb;
			if (++x === currentWidth) {
				x = 0;
				y++;
			}
		} else if (sym < 256 + 24) {
			const length = decodePrefixValue(reader, sym - 256);
			const distSym = decodeHuffmanSymbol(reader, group.distance);
			const distCode = decodePrefixValue(reader, distSym);
			const dist = planeCodeToDistance(currentWidth, distCode);
			if (dist > pos || pos + length > pixelCount) {
				throw new Error("VP8L backward reference out of bounds");
			}
			for (let i = 0; i < length; i++) {
				const argb = pixels[pos - dist]!;
				pixels[pos++] = argb;
				if (colorCache) colorCache[Math.imul(argb, 0x1e35a7bd) >>> cacheShift] = argb;
				if (++x === currentWidth) {
					x = 0;
					y++;
				}
			}
			if (metaData !== undefined && pos < pixelCount) {
				const gIdx = (metaData[(y >>> huffmanBits) * metaWidth + (x >>> huffmanBits)]! >>> 8) & 0xffff;
				group = groups[gIdx]!;
			}
		} else {
			if (!colorCache) throw new Error("VP8L color cache symbol without cache");
			const cacheIndex = sym - 256 - 24;
			if (cacheIndex >= colorCacheSize) throw new Error("VP8L color cache index out of range");
			const argb = colorCache[cacheIndex]!;
			pixels[pos++] = argb;
			colorCache[Math.imul(argb, 0x1e35a7bd) >>> cacheShift] = argb;
			if (++x === currentWidth) {
				x = 0;
				y++;
			}
		}
	}

	let out = pixels;
	let outWidth = currentWidth;
	for (let t = transforms.length - 1; t >= 0; t--) {
		const transform = transforms[t]!;
		if (transform.type === 2) {
			for (let i = 0; i < out.length; i++) {
				const argb = out[i]!;
				const g = (argb >>> 8) & 0xff;
				const r = (((argb >>> 16) & 0xff) + g) & 0xff;
				const b = ((argb & 0xff) + g) & 0xff;
				out[i] = ((argb & 0xff00ff00) | (r << 16) | b) >>> 0;
			}
		} else if (transform.type === 1) {
			const { bits, blockWidth, data } = transform;
			for (let py = 0; py < height; py++) {
				const rowOffset = py * outWidth;
				const blockRow = (py >>> bits) * blockWidth;
				for (let px = 0; px < outWidth; px++) {
					const argb = out[rowOffset + px]!;
					const elem = data[blockRow + (px >>> bits)]!;
					const greenToRed = elem & 0xff;
					const greenToBlue = (elem >>> 8) & 0xff;
					const redToBlue = (elem >>> 16) & 0xff;
					const g = (argb >>> 8) & 0xff;
					const r = (((argb >>> 16) & 0xff) + colorTransformDelta(greenToRed, g)) & 0xff;
					const b =
						((argb & 0xff) + colorTransformDelta(greenToBlue, g) + colorTransformDelta(redToBlue, r)) & 0xff;
					out[rowOffset + px] = ((argb & 0xff00ff00) | (r << 16) | b) >>> 0;
				}
			}
		} else if (transform.type === 0) {
			const { bits, blockWidth, data } = transform;
			out[0] = addPixels(out[0]!, 0xff000000);
			for (let px = 1; px < outWidth; px++) {
				out[px] = addPixels(out[px]!, out[px - 1]!);
			}
			for (let py = 1; py < height; py++) {
				const rowOffset = py * outWidth;
				const prevRowOffset = (py - 1) * outWidth;
				out[rowOffset] = addPixels(out[rowOffset]!, out[prevRowOffset]!);
				const blockRow = (py >>> bits) * blockWidth;
				for (let px = 1; px < outWidth; px++) {
					const mode = (data[blockRow + (px >>> bits)]! >>> 8) & 0xff;
					const left = out[rowOffset + px - 1]!;
					const top = out[prevRowOffset + px]!;
					const topLeft = out[prevRowOffset + px - 1]!;
					const topRight = px + 1 < outWidth ? out[prevRowOffset + px + 1]! : out[rowOffset]!;
					const pred = predictPixel(mode, left, top, topLeft, topRight);
					out[rowOffset + px] = addPixels(out[rowOffset + px]!, pred);
				}
			}
		} else {
			const { widthBits, originalWidth, palette } = transform;
			const unpacked = new Uint32Array(originalWidth * height);
			const pixelsPerEntry = 1 << widthBits;
			const bitsPerPixel = 8 >>> widthBits;
			const mask = (1 << bitsPerPixel) - 1;
			for (let py = 0; py < height; py++) {
				const srcRow = py * outWidth;
				const dstRow = py * originalWidth;
				for (let px = 0; px < originalWidth; px++) {
					const packed = (out[srcRow + (px >>> widthBits)]! >>> 8) & 0xff;
					const shift = (px & (pixelsPerEntry - 1)) * bitsPerPixel;
					const index = (packed >>> shift) & mask;
					unpacked[dstRow + px] = index < palette.length ? palette[index]! : 0;
				}
			}
			out = unpacked;
			outWidth = originalWidth;
		}
	}

	return out;
}

function decodeVp8l(chunk: Uint8Array): DecodedWebp {
	if (chunk.length < 5 || chunk[0] !== 0x2f) throw new Error("Invalid VP8L header");
	const header = readU32LE(chunk, 1);
	const width = (header & 0x3fff) + 1;
	const height = ((header >>> 14) & 0x3fff) + 1;
	const version = (header >>> 29) & 7;
	if (version !== 0) throw new Error("Unsupported VP8L version");
	validateDimensions(width, height);

	const reader = new LsbBitReader(chunk, 5);
	const argb = decodeVp8lImageStream(reader, width, height, true);
	const rgba = new Uint8Array(width * height * 4);
	for (let i = 0; i < argb.length; i++) {
		const p = argb[i]!;
		const o = i * 4;
		rgba[o] = (p >>> 16) & 0xff;
		rgba[o + 1] = (p >>> 8) & 0xff;
		rgba[o + 2] = p & 0xff;
		rgba[o + 3] = (p >>> 24) & 0xff;
	}
	return { width, height, data: rgba };
}

function decodeAlphaChunk(chunk: Uint8Array, width: number, height: number): Uint8Array {
	if (chunk.length < 1) throw new Error("Empty WebP ALPH chunk");
	const flags = chunk[0]!;
	const compression = flags & 0x03;
	const filtering = (flags >>> 2) & 0x03;
	const payload = chunk.subarray(1);
	const pixelCount = width * height;
	const raw = new Uint8Array(pixelCount);

	if (compression === 0) {
		if (payload.length < pixelCount) throw new Error("Truncated raw ALPH chunk");
		raw.set(payload.subarray(0, pixelCount));
	} else if (compression === 1) {
		const reader = new LsbBitReader(payload, 0);
		const argb = decodeVp8lImageStream(reader, width, height, true);
		for (let i = 0; i < pixelCount; i++) {
			raw[i] = (argb[i]! >>> 8) & 0xff;
		}
	} else {
		throw new Error("Unsupported WebP ALPH compression");
	}

	if (filtering === 0) return raw;
	const out = new Uint8Array(pixelCount);
	for (let y = 0; y < height; y++) {
		const row = y * width;
		for (let x = 0; x < width; x++) {
			let pred = 0;
			if (filtering === 1) {
				pred = x > 0 ? out[row + x - 1]! : y > 0 ? out[row - width]! : 0;
			} else if (filtering === 2) {
				pred = y > 0 ? out[row - width + x]! : x > 0 ? out[row + x - 1]! : 0;
			} else {
				if (x === 0 && y === 0) pred = 0;
				else if (y === 0) pred = out[row + x - 1]!;
				else if (x === 0) pred = out[row - width]!;
				else pred = clampByte(out[row + x - 1]! + out[row - width + x]! - out[row - width + x - 1]!);
			}
			out[row + x] = (raw[row + x]! + pred) & 0xff;
		}
	}
	return out;
}

// ============================================================================
// VP8 (Lossy WebP keyframe, RFC 6386)
// ============================================================================

const DC_QLOOKUP = new Int16Array([
	4, 5, 6, 7, 8, 9, 10, 10, 11, 12, 13, 14, 15, 16, 17, 17, 18, 19, 20, 20, 21, 21, 22, 22, 23, 23, 24, 25, 25, 26, 27,
	28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 46, 47, 48, 49, 50, 51, 52, 53, 54,
	55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 76, 77, 78, 79, 80, 81, 82,
	83, 84, 85, 86, 87, 88, 89, 91, 93, 95, 96, 98, 100, 101, 102, 104, 106, 108, 110, 112, 114, 116, 118, 122, 124, 126,
	128, 130, 132, 134, 136, 138, 140, 143, 145, 148, 151, 154, 157,
]);

const AC_QLOOKUP = new Int16Array([
	4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34,
	35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63,
	64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92,
	93, 94, 95, 96, 97, 98, 99, 100, 101, 102, 104, 106, 108, 110, 112, 114, 116, 118, 120, 122, 124, 126, 128, 130, 132,
	134, 136, 138, 140, 142, 144, 146, 148, 150, 152, 155, 158, 161, 164,
]);

const ZIGZAG = [0, 1, 4, 8, 5, 2, 3, 6, 9, 12, 13, 10, 7, 11, 14, 15] as const;
const COEFF_BANDS = [0, 1, 2, 3, 6, 4, 5, 6, 6, 6, 6, 6, 6, 6, 6, 7] as const;

const KF_YMODE_TREE = [-4, 2, 4, 6, -0, -1, -2, -3] as const;
const KF_YMODE_PROBS = [145, 156, 163, 128] as const;
const UV_MODE_TREE = [-0, 2, -1, 4, -2, -3] as const;
const KF_UV_MODE_PROBS = [142, 114, 183] as const;
const BMODE_TREE = [-0, 2, -1, 4, -2, 6, 8, 12, -3, 10, -5, -6, -4, 14, -7, 16, -8, -9] as const;
const SEGMENT_ID_TREE = [2, 4, -0, -1, -2, -3] as const;
const COEFF_TREE = [-0, 2, -1, 4, -2, 6, 8, 12, -3, 10, -4, -5, 14, 16, -6, -7, 18, 20, -8, -9, -10, -11] as const;

const CAT_PROBS: readonly (readonly number[])[] = [
	[159],
	[165, 145],
	[173, 148, 140],
	[176, 155, 140, 135],
	[180, 157, 141, 134, 130],
	[254, 254, 243, 230, 196, 177, 153, 140, 133, 130, 129],
];
const CAT_BASE = [5, 7, 11, 19, 35, 67] as const;

// RFC 6386 §13.4 default coefficient probabilities [4][8][3][11]
const DEFAULT_COEFF_PROBS: readonly (readonly (readonly (readonly number[])[])[])[] = [
	[
		[
			[128, 128, 128, 128, 128, 128, 128, 128, 128, 128, 128],
			[128, 128, 128, 128, 128, 128, 128, 128, 128, 128, 128],
			[128, 128, 128, 128, 128, 128, 128, 128, 128, 128, 128],
		],
		[
			[253, 136, 254, 255, 228, 219, 128, 128, 128, 128, 128],
			[189, 129, 242, 255, 227, 213, 255, 219, 128, 128, 128],
			[106, 126, 227, 252, 214, 209, 255, 255, 128, 128, 128],
		],
		[
			[1, 98, 248, 255, 236, 226, 255, 255, 128, 128, 128],
			[181, 133, 238, 254, 221, 234, 255, 154, 128, 128, 128],
			[78, 134, 202, 247, 198, 180, 255, 219, 128, 128, 128],
		],
		[
			[1, 185, 249, 255, 243, 255, 128, 128, 128, 128, 128],
			[184, 150, 247, 255, 236, 224, 128, 128, 128, 128, 128],
			[77, 110, 216, 255, 236, 230, 128, 128, 128, 128, 128],
		],
		[
			[1, 101, 251, 255, 241, 255, 128, 128, 128, 128, 128],
			[170, 139, 241, 252, 236, 209, 255, 255, 128, 128, 128],
			[37, 116, 196, 243, 228, 255, 255, 255, 128, 128, 128],
		],
		[
			[1, 204, 254, 255, 245, 255, 128, 128, 128, 128, 128],
			[207, 160, 250, 255, 238, 128, 128, 128, 128, 128, 128],
			[102, 103, 231, 255, 211, 171, 128, 128, 128, 128, 128],
		],
		[
			[1, 152, 252, 255, 240, 255, 128, 128, 128, 128, 128],
			[177, 135, 243, 255, 234, 225, 128, 128, 128, 128, 128],
			[80, 129, 211, 255, 194, 224, 128, 128, 128, 128, 128],
		],
		[
			[1, 1, 255, 128, 128, 128, 128, 128, 128, 128, 128],
			[246, 1, 255, 128, 128, 128, 128, 128, 128, 128, 128],
			[255, 128, 128, 128, 128, 128, 128, 128, 128, 128, 128],
		],
	],
	[
		[
			[198, 35, 237, 223, 193, 187, 162, 160, 145, 155, 62],
			[131, 45, 198, 221, 172, 176, 220, 157, 252, 221, 1],
			[68, 47, 146, 208, 149, 167, 221, 162, 255, 223, 128],
		],
		[
			[1, 149, 241, 255, 221, 224, 255, 255, 128, 128, 128],
			[184, 141, 234, 253, 222, 220, 255, 199, 128, 128, 128],
			[81, 99, 181, 242, 176, 190, 249, 202, 255, 255, 128],
		],
		[
			[1, 129, 232, 253, 214, 197, 242, 196, 255, 255, 128],
			[99, 121, 210, 250, 201, 198, 255, 202, 128, 128, 128],
			[23, 91, 163, 242, 170, 187, 247, 210, 255, 255, 128],
		],
		[
			[1, 200, 246, 255, 234, 255, 128, 128, 128, 128, 128],
			[109, 178, 241, 255, 231, 245, 255, 255, 128, 128, 128],
			[44, 130, 201, 253, 205, 192, 255, 255, 128, 128, 128],
		],
		[
			[1, 132, 239, 251, 219, 209, 255, 165, 128, 128, 128],
			[94, 136, 225, 251, 218, 190, 255, 255, 128, 128, 128],
			[22, 100, 174, 245, 186, 161, 255, 199, 128, 128, 128],
		],
		[
			[1, 182, 249, 255, 232, 235, 128, 128, 128, 128, 128],
			[124, 143, 241, 255, 227, 234, 128, 128, 128, 128, 128],
			[35, 77, 181, 251, 193, 211, 255, 205, 128, 128, 128],
		],
		[
			[1, 157, 247, 255, 236, 231, 255, 255, 128, 128, 128],
			[121, 141, 235, 255, 225, 227, 255, 255, 128, 128, 128],
			[45, 99, 188, 251, 195, 217, 255, 224, 128, 128, 128],
		],
		[
			[1, 1, 251, 255, 213, 255, 128, 128, 128, 128, 128],
			[203, 1, 248, 255, 255, 128, 128, 128, 128, 128, 128],
			[137, 1, 177, 255, 224, 255, 128, 128, 128, 128, 128],
		],
	],
	[
		[
			[253, 9, 248, 251, 207, 208, 255, 192, 128, 128, 128],
			[175, 13, 224, 243, 193, 185, 249, 198, 255, 255, 128],
			[73, 17, 171, 221, 161, 179, 236, 167, 255, 234, 128],
		],
		[
			[1, 95, 247, 253, 212, 183, 255, 255, 128, 128, 128],
			[239, 90, 244, 250, 211, 209, 255, 255, 128, 128, 128],
			[155, 77, 195, 248, 188, 195, 255, 255, 128, 128, 128],
		],
		[
			[1, 24, 239, 251, 218, 219, 255, 205, 128, 128, 128],
			[201, 51, 219, 255, 196, 186, 128, 128, 128, 128, 128],
			[69, 46, 190, 239, 201, 218, 255, 228, 128, 128, 128],
		],
		[
			[1, 191, 251, 255, 255, 128, 128, 128, 128, 128, 128],
			[223, 165, 249, 255, 213, 255, 128, 128, 128, 128, 128],
			[141, 124, 248, 255, 255, 128, 128, 128, 128, 128, 128],
		],
		[
			[1, 16, 248, 255, 255, 128, 128, 128, 128, 128, 128],
			[190, 36, 230, 255, 236, 255, 128, 128, 128, 128, 128],
			[149, 1, 255, 128, 128, 128, 128, 128, 128, 128, 128],
		],
		[
			[1, 226, 255, 128, 128, 128, 128, 128, 128, 128, 128],
			[247, 192, 255, 128, 128, 128, 128, 128, 128, 128, 128],
			[240, 128, 255, 128, 128, 128, 128, 128, 128, 128, 128],
		],
		[
			[1, 134, 252, 255, 255, 128, 128, 128, 128, 128, 128],
			[213, 62, 250, 255, 255, 128, 128, 128, 128, 128, 128],
			[55, 93, 255, 128, 128, 128, 128, 128, 128, 128, 128],
		],
		[
			[128, 128, 128, 128, 128, 128, 128, 128, 128, 128, 128],
			[128, 128, 128, 128, 128, 128, 128, 128, 128, 128, 128],
			[128, 128, 128, 128, 128, 128, 128, 128, 128, 128, 128],
		],
	],
	[
		[
			[202, 24, 213, 235, 186, 191, 220, 160, 240, 175, 255],
			[126, 38, 182, 232, 169, 184, 228, 174, 255, 187, 128],
			[61, 46, 138, 219, 151, 178, 240, 170, 255, 216, 128],
		],
		[
			[1, 112, 230, 250, 199, 191, 247, 159, 255, 255, 128],
			[166, 109, 228, 252, 211, 215, 255, 174, 128, 128, 128],
			[39, 77, 162, 232, 172, 180, 245, 178, 255, 255, 128],
		],
		[
			[1, 52, 220, 246, 198, 199, 249, 220, 255, 255, 128],
			[124, 74, 191, 243, 183, 193, 250, 221, 255, 255, 128],
			[24, 71, 130, 219, 154, 170, 243, 182, 255, 255, 128],
		],
		[
			[1, 182, 225, 249, 219, 240, 255, 224, 128, 128, 128],
			[149, 150, 226, 252, 216, 205, 255, 171, 128, 128, 128],
			[28, 108, 170, 242, 183, 194, 254, 223, 255, 255, 128],
		],
		[
			[1, 81, 230, 252, 204, 203, 255, 192, 128, 128, 128],
			[123, 102, 209, 247, 188, 196, 255, 233, 128, 128, 128],
			[20, 95, 153, 243, 164, 173, 255, 203, 128, 128, 128],
		],
		[
			[1, 222, 248, 255, 216, 213, 128, 128, 128, 128, 128],
			[168, 175, 246, 252, 235, 205, 255, 255, 128, 128, 128],
			[47, 116, 215, 255, 211, 212, 255, 255, 128, 128, 128],
		],
		[
			[1, 121, 236, 253, 212, 214, 255, 255, 128, 128, 128],
			[141, 84, 213, 252, 201, 202, 255, 219, 128, 128, 128],
			[42, 80, 160, 240, 162, 185, 255, 205, 128, 128, 128],
		],
		[
			[1, 1, 255, 128, 128, 128, 128, 128, 128, 128, 128],
			[244, 1, 255, 128, 128, 128, 128, 128, 128, 128, 128],
			[238, 1, 255, 128, 128, 128, 128, 128, 128, 128, 128],
		],
	],
];

// RFC 6386 §13.4 coefficient probability update probabilities [4][8][3][11]
const COEFF_UPDATE_PROBS: readonly (readonly (readonly (readonly number[])[])[])[] = [
	[
		[
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
		],
		[
			[176, 246, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[223, 241, 252, 255, 255, 255, 255, 255, 255, 255, 255],
			[249, 253, 253, 255, 255, 255, 255, 255, 255, 255, 255],
		],
		[
			[255, 244, 252, 255, 255, 255, 255, 255, 255, 255, 255],
			[234, 254, 254, 255, 255, 255, 255, 255, 255, 255, 255],
			[253, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
		],
		[
			[255, 246, 254, 255, 255, 255, 255, 255, 255, 255, 255],
			[239, 253, 254, 255, 255, 255, 255, 255, 255, 255, 255],
			[254, 255, 254, 255, 255, 255, 255, 255, 255, 255, 255],
		],
		[
			[255, 248, 254, 255, 255, 255, 255, 255, 255, 255, 255],
			[251, 255, 254, 255, 255, 255, 255, 255, 255, 255, 255],
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
		],
		[
			[255, 253, 254, 255, 255, 255, 255, 255, 255, 255, 255],
			[251, 254, 254, 255, 255, 255, 255, 255, 255, 255, 255],
			[254, 255, 254, 255, 255, 255, 255, 255, 255, 255, 255],
		],
		[
			[255, 254, 253, 255, 254, 255, 255, 255, 255, 255, 255],
			[250, 255, 254, 255, 254, 255, 255, 255, 255, 255, 255],
			[254, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
		],
		[
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
		],
	],
	[
		[
			[217, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[225, 252, 241, 253, 255, 255, 254, 255, 255, 255, 255],
			[234, 250, 241, 250, 253, 255, 253, 254, 255, 255, 255],
		],
		[
			[255, 254, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[223, 254, 254, 255, 255, 255, 255, 255, 255, 255, 255],
			[238, 253, 254, 254, 255, 255, 255, 255, 255, 255, 255],
		],
		[
			[255, 248, 254, 255, 255, 255, 255, 255, 255, 255, 255],
			[249, 254, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
		],
		[
			[255, 253, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[247, 254, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
		],
		[
			[255, 253, 254, 255, 255, 255, 255, 255, 255, 255, 255],
			[252, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
		],
		[
			[255, 254, 254, 255, 255, 255, 255, 255, 255, 255, 255],
			[253, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
		],
		[
			[255, 254, 253, 255, 255, 255, 255, 255, 255, 255, 255],
			[250, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[254, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
		],
		[
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
		],
	],
	[
		[
			[186, 251, 250, 255, 255, 255, 255, 255, 255, 255, 255],
			[234, 251, 244, 254, 255, 255, 255, 255, 255, 255, 255],
			[251, 251, 243, 253, 254, 255, 254, 255, 255, 255, 255],
		],
		[
			[255, 253, 254, 255, 255, 255, 255, 255, 255, 255, 255],
			[236, 253, 254, 255, 255, 255, 255, 255, 255, 255, 255],
			[251, 253, 253, 254, 254, 255, 255, 255, 255, 255, 255],
		],
		[
			[255, 254, 254, 255, 255, 255, 255, 255, 255, 255, 255],
			[254, 254, 254, 255, 255, 255, 255, 255, 255, 255, 255],
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
		],
		[
			[255, 254, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[254, 254, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[254, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
		],
		[
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[254, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
		],
		[
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
		],
		[
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
		],
		[
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
		],
	],
	[
		[
			[248, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[250, 254, 252, 254, 255, 255, 255, 255, 255, 255, 255],
			[248, 254, 249, 253, 255, 255, 255, 255, 255, 255, 255],
		],
		[
			[255, 253, 253, 255, 255, 255, 255, 255, 255, 255, 255],
			[246, 253, 253, 255, 255, 255, 255, 255, 255, 255, 255],
			[252, 254, 251, 254, 254, 255, 255, 255, 255, 255, 255],
		],
		[
			[255, 254, 252, 255, 255, 255, 255, 255, 255, 255, 255],
			[248, 254, 253, 255, 255, 255, 255, 255, 255, 255, 255],
			[253, 255, 254, 254, 255, 255, 255, 255, 255, 255, 255],
		],
		[
			[255, 251, 254, 255, 255, 255, 255, 255, 255, 255, 255],
			[245, 251, 254, 255, 255, 255, 255, 255, 255, 255, 255],
			[253, 253, 254, 255, 255, 255, 255, 255, 255, 255, 255],
		],
		[
			[255, 251, 253, 255, 255, 255, 255, 255, 255, 255, 255],
			[252, 253, 254, 255, 255, 255, 255, 255, 255, 255, 255],
			[255, 254, 255, 255, 255, 255, 255, 255, 255, 255, 255],
		],
		[
			[255, 252, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[249, 255, 254, 255, 255, 255, 255, 255, 255, 255, 255],
			[255, 255, 254, 255, 255, 255, 255, 255, 255, 255, 255],
		],
		[
			[255, 255, 253, 255, 255, 255, 255, 255, 255, 255, 255],
			[250, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
		],
		[
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[254, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
			[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255],
		],
	],
];

// RFC 6386 §11.3 keyframe 4x4 subblock mode probabilities [10][10][9]
const KF_BMODE_PROBS: readonly (readonly (readonly number[])[])[] = [
	[
		[231, 120, 48, 89, 115, 113, 120, 152, 112],
		[152, 179, 64, 126, 170, 118, 46, 70, 95],
		[175, 69, 143, 80, 85, 82, 72, 155, 103],
		[56, 58, 10, 171, 218, 189, 17, 13, 152],
		[144, 71, 10, 38, 171, 213, 144, 34, 26],
		[114, 26, 17, 163, 44, 195, 21, 10, 173],
		[121, 24, 80, 195, 26, 62, 44, 64, 85],
		[170, 46, 55, 19, 136, 160, 33, 206, 71],
		[63, 20, 8, 114, 114, 208, 12, 9, 226],
		[81, 40, 11, 96, 182, 84, 29, 16, 36],
	],
	[
		[134, 183, 89, 137, 98, 101, 106, 165, 148],
		[72, 187, 100, 130, 157, 111, 32, 75, 80],
		[66, 102, 167, 99, 74, 62, 40, 234, 128],
		[41, 53, 9, 178, 241, 141, 26, 8, 107],
		[104, 79, 12, 27, 217, 255, 87, 17, 7],
		[74, 43, 26, 146, 73, 166, 49, 23, 157],
		[65, 38, 105, 160, 51, 52, 31, 115, 128],
		[87, 68, 71, 44, 114, 51, 15, 186, 23],
		[47, 41, 14, 110, 182, 183, 21, 17, 194],
		[66, 45, 25, 102, 197, 189, 23, 18, 22],
	],
	[
		[88, 88, 147, 150, 42, 46, 45, 196, 205],
		[43, 97, 183, 117, 85, 38, 35, 179, 61],
		[39, 53, 200, 87, 26, 21, 43, 232, 171],
		[56, 34, 51, 104, 114, 102, 29, 93, 77],
		[107, 54, 32, 26, 51, 1, 81, 43, 31],
		[39, 28, 85, 171, 58, 165, 90, 98, 64],
		[34, 22, 116, 206, 23, 34, 43, 166, 73],
		[68, 25, 106, 22, 64, 171, 36, 225, 114],
		[34, 19, 21, 102, 132, 188, 16, 76, 124],
		[62, 18, 78, 95, 85, 57, 50, 48, 51],
	],
	[
		[193, 101, 35, 159, 215, 111, 89, 46, 111],
		[60, 148, 31, 172, 219, 228, 21, 18, 111],
		[112, 113, 77, 85, 179, 255, 38, 120, 114],
		[40, 42, 1, 196, 245, 209, 10, 25, 109],
		[100, 80, 8, 43, 154, 1, 51, 26, 71],
		[88, 43, 29, 140, 166, 213, 37, 43, 154],
		[61, 63, 30, 155, 67, 45, 68, 1, 209],
		[142, 78, 78, 16, 255, 128, 34, 197, 171],
		[41, 40, 5, 102, 211, 183, 4, 1, 221],
		[51, 50, 17, 168, 209, 192, 23, 25, 82],
	],
	[
		[125, 98, 42, 88, 104, 85, 117, 175, 82],
		[95, 84, 53, 89, 128, 100, 113, 101, 45],
		[75, 79, 123, 47, 51, 128, 81, 171, 1],
		[57, 17, 5, 71, 102, 57, 53, 41, 49],
		[115, 21, 2, 10, 102, 255, 166, 23, 6],
		[38, 33, 13, 121, 57, 73, 26, 1, 85],
		[41, 10, 67, 138, 77, 110, 90, 47, 114],
		[101, 29, 16, 10, 85, 128, 101, 196, 26],
		[57, 18, 10, 102, 102, 213, 34, 20, 43],
		[117, 20, 15, 36, 163, 128, 68, 1, 26],
	],
	[
		[138, 31, 36, 171, 27, 166, 38, 44, 229],
		[67, 87, 58, 169, 82, 115, 26, 59, 179],
		[63, 59, 90, 180, 59, 166, 93, 73, 154],
		[40, 40, 21, 116, 143, 209, 34, 39, 175],
		[57, 46, 22, 24, 128, 1, 54, 17, 37],
		[47, 15, 16, 183, 34, 223, 49, 45, 183],
		[46, 17, 33, 183, 6, 98, 15, 32, 183],
		[65, 32, 73, 115, 28, 128, 23, 128, 205],
		[40, 3, 9, 115, 51, 192, 18, 6, 223],
		[87, 37, 9, 115, 59, 77, 64, 21, 47],
	],
	[
		[104, 55, 44, 218, 9, 54, 53, 130, 226],
		[64, 90, 70, 205, 40, 41, 23, 26, 57],
		[54, 57, 112, 184, 5, 41, 38, 166, 213],
		[30, 34, 26, 133, 152, 116, 10, 32, 134],
		[75, 32, 12, 51, 192, 255, 160, 43, 51],
		[39, 19, 53, 221, 26, 114, 32, 73, 255],
		[31, 9, 65, 234, 2, 15, 1, 118, 73],
		[88, 31, 35, 67, 102, 85, 55, 186, 85],
		[56, 21, 23, 111, 59, 205, 45, 37, 192],
		[55, 38, 70, 124, 73, 102, 1, 34, 98],
	],
	[
		[102, 61, 71, 37, 34, 53, 31, 243, 192],
		[69, 60, 71, 38, 73, 119, 28, 222, 37],
		[68, 45, 128, 34, 1, 47, 11, 245, 171],
		[62, 17, 19, 70, 146, 85, 55, 62, 70],
		[75, 15, 9, 9, 64, 255, 184, 119, 16],
		[37, 43, 37, 154, 100, 163, 85, 160, 1],
		[63, 9, 92, 136, 28, 64, 32, 201, 85],
		[86, 6, 28, 5, 64, 255, 25, 248, 1],
		[56, 8, 17, 132, 137, 255, 55, 116, 128],
		[58, 15, 20, 82, 135, 57, 26, 121, 40],
	],
	[
		[164, 50, 31, 137, 154, 133, 25, 35, 218],
		[51, 103, 44, 131, 131, 123, 31, 6, 158],
		[86, 40, 64, 135, 148, 224, 45, 183, 128],
		[22, 26, 17, 131, 240, 154, 14, 1, 209],
		[83, 12, 13, 54, 192, 255, 68, 47, 28],
		[45, 16, 21, 91, 64, 222, 7, 1, 197],
		[56, 21, 39, 155, 60, 138, 23, 102, 213],
		[85, 26, 85, 85, 128, 128, 32, 146, 171],
		[18, 11, 7, 63, 144, 171, 4, 4, 246],
		[35, 27, 10, 146, 174, 171, 12, 26, 128],
	],
	[
		[190, 80, 35, 99, 180, 80, 126, 54, 45],
		[85, 126, 47, 87, 176, 51, 41, 20, 32],
		[101, 75, 128, 139, 118, 146, 116, 128, 85],
		[56, 41, 15, 176, 236, 85, 37, 9, 62],
		[146, 36, 19, 30, 171, 255, 97, 27, 20],
		[71, 30, 17, 119, 118, 255, 17, 18, 138],
		[101, 38, 60, 138, 55, 70, 43, 26, 142],
		[138, 45, 61, 62, 219, 1, 81, 188, 64],
		[32, 41, 20, 117, 151, 142, 20, 21, 163],
		[112, 19, 12, 61, 195, 128, 48, 4, 24],
	],
];

class BoolDecoder {
	private readonly data: Uint8Array;
	private pos: number;
	private readonly end: number;
	private range = 255;
	private value: number;
	private bitCount = 0;

	constructor(data: Uint8Array, offset: number, length: number) {
		this.data = data;
		this.pos = offset;
		this.end = Math.min(data.length, offset + length);
		const b0 = this.pos < this.end ? data[this.pos++]! : 0;
		const b1 = this.pos < this.end ? data[this.pos++]! : 0;
		this.value = (b0 << 8) | b1;
	}

	readBool(prob: number): number {
		const split = 1 + (((this.range - 1) * prob) >>> 8);
		const splitVal = split << 8;
		let bit = 0;
		if (this.value >= splitVal) {
			bit = 1;
			this.range -= split;
			this.value -= splitVal;
		} else {
			this.range = split;
		}
		while (this.range < 128) {
			this.value <<= 1;
			this.range <<= 1;
			if (++this.bitCount === 8) {
				this.bitCount = 0;
				if (this.pos < this.end) this.value |= this.data[this.pos++]!;
			}
		}
		return bit;
	}

	readLiteral(n: number): number {
		let v = 0;
		for (let i = 0; i < n; i++) v = (v << 1) | this.readBool(128);
		return v;
	}

	readSigned(n: number): number {
		const v = this.readLiteral(n);
		return this.readBool(128) ? -v : v;
	}

	readTree(tree: readonly number[], probs: readonly number[]): number {
		let i = 0;
		while (true) {
			i = tree[i + this.readBool(probs[i >> 1]!)]!;
			if (i <= 0) break;
		}
		return -i;
	}
}

function iwht4x4(input: Int32Array, output: Int32Array): void {
	const tmp = new Int32Array(16);
	for (let i = 0; i < 4; i++) {
		const a1 = input[i]! + input[12 + i]!;
		const b1 = input[4 + i]! + input[8 + i]!;
		const c1 = input[4 + i]! - input[8 + i]!;
		const d1 = input[i]! - input[12 + i]!;
		tmp[i] = a1 + b1;
		tmp[4 + i] = c1 + d1;
		tmp[8 + i] = a1 - b1;
		tmp[12 + i] = d1 - c1;
	}
	for (let i = 0; i < 4; i++) {
		const o = i * 4;
		const a1 = tmp[o]! + tmp[o + 3]!;
		const b1 = tmp[o + 1]! + tmp[o + 2]!;
		const c1 = tmp[o + 1]! - tmp[o + 2]!;
		const d1 = tmp[o]! - tmp[o + 3]!;
		output[o] = (a1 + b1 + 3) >> 3;
		output[o + 1] = (c1 + d1 + 3) >> 3;
		output[o + 2] = (a1 - b1 + 3) >> 3;
		output[o + 3] = (d1 - c1 + 3) >> 3;
	}
}

function idct4x4Add(coeffs: Int32Array, dst: Uint8Array, offset: number, stride: number): void {
	const C1 = 20091;
	const C2 = 35468;
	const tmp = new Int32Array(16);

	for (let i = 0; i < 4; i++) {
		const c0 = coeffs[i]!;
		const c4 = coeffs[4 + i]!;
		const c8 = coeffs[8 + i]!;
		const c12 = coeffs[12 + i]!;
		const a1 = c0 + c8;
		const b1 = c0 - c8;
		const t1 = (c4 * C2) >> 16;
		const t2 = c12 + ((c12 * C1) >> 16);
		const c1 = t1 - t2;
		const t3 = c4 + ((c4 * C1) >> 16);
		const t4 = (c12 * C2) >> 16;
		const d1 = t3 + t4;
		tmp[i] = a1 + d1;
		tmp[12 + i] = a1 - d1;
		tmp[4 + i] = b1 + c1;
		tmp[8 + i] = b1 - c1;
	}

	for (let i = 0; i < 4; i++) {
		const o = i * 4;
		const r = offset + i * stride;
		const t0 = tmp[o]!;
		const t1 = tmp[o + 1]!;
		const t2 = tmp[o + 2]!;
		const t3 = tmp[o + 3]!;
		const a1 = t0 + t2;
		const b1 = t0 - t2;
		const s1 = (t1 * C2) >> 16;
		const s2 = t3 + ((t3 * C1) >> 16);
		const c1 = s1 - s2;
		const s3 = t1 + ((t1 * C1) >> 16);
		const s4 = (t3 * C2) >> 16;
		const d1 = s3 + s4;
		dst[r] = clampByte(dst[r]! + ((a1 + d1 + 4) >> 3));
		dst[r + 3] = clampByte(dst[r + 3]! + ((a1 - d1 + 4) >> 3));
		dst[r + 1] = clampByte(dst[r + 1]! + ((b1 + c1 + 4) >> 3));
		dst[r + 2] = clampByte(dst[r + 2]! + ((b1 - c1 + 4) >> 3));
	}
}

function predictBlockNxN(plane: Uint8Array, stride: number, x: number, y: number, size: number, mode: number): void {
	const hasAbove = y > 0;
	const hasLeft = x > 0;
	if (mode === 0) {
		// DC_PRED
		let dc = 128;
		if (hasAbove || hasLeft) {
			let sum = 0;
			let shift = size === 16 ? 4 : 3;
			if (hasAbove) {
				const aboveRow = (y - 1) * stride + x;
				for (let i = 0; i < size; i++) sum += plane[aboveRow + i]!;
			}
			if (hasLeft) {
				for (let i = 0; i < size; i++) sum += plane[(y + i) * stride + x - 1]!;
			}
			if (hasAbove && hasLeft) shift += 1;
			dc = (sum + (1 << (shift - 1))) >> shift;
		} else {
			dc = 128;
		}
		for (let r = 0; r < size; r++) {
			const row = (y + r) * stride + x;
			plane.fill(dc, row, row + size);
		}
	} else if (mode === 1) {
		// V_PRED
		for (let r = 0; r < size; r++) {
			const row = (y + r) * stride + x;
			for (let c = 0; c < size; c++) {
				plane[row + c] = hasAbove ? plane[(y - 1) * stride + x + c]! : 127;
			}
		}
	} else if (mode === 2) {
		// H_PRED
		for (let r = 0; r < size; r++) {
			const row = (y + r) * stride + x;
			const left = hasLeft ? plane[row - 1]! : 129;
			plane.fill(left, row, row + size);
		}
	} else {
		// TM_PRED
		const topLeft = hasAbove && hasLeft ? plane[(y - 1) * stride + x - 1]! : hasAbove ? 129 : 127;
		for (let r = 0; r < size; r++) {
			const row = (y + r) * stride + x;
			const left = hasLeft ? plane[row - 1]! : 129;
			for (let c = 0; c < size; c++) {
				const above = hasAbove ? plane[(y - 1) * stride + x + c]! : 127;
				plane[row + c] = clampByte(left + above - topLeft);
			}
		}
	}
}

function avg3(a: number, b: number, c: number): number {
	return (a + 2 * b + c + 2) >> 2;
}

function predictSubblock4x4(
	plane: Uint8Array,
	stride: number,
	mbX: number,
	mbY: number,
	subX: number,
	subY: number,
	mode: number,
	aboveRightRow: Uint8Array,
): void {
	const x = mbX * 16 + subX * 4;
	const y = mbY * 16 + subY * 4;
	const hasAbove = y > 0;
	const hasLeft = x > 0;

	const A0 = hasAbove ? plane[(y - 1) * stride + x]! : 127;
	const A1 = hasAbove ? plane[(y - 1) * stride + x + 1]! : 127;
	const A2 = hasAbove ? plane[(y - 1) * stride + x + 2]! : 127;
	const A3 = hasAbove ? plane[(y - 1) * stride + x + 3]! : 127;

	let A4: number;
	let A5: number;
	let A6: number;
	let A7: number;
	if (!hasAbove) {
		A4 = A5 = A6 = A7 = 127;
	} else if (subX < 3) {
		A4 = plane[(y - 1) * stride + x + 4]!;
		A5 = plane[(y - 1) * stride + x + 5]!;
		A6 = plane[(y - 1) * stride + x + 6]!;
		A7 = plane[(y - 1) * stride + x + 7]!;
	} else if (subY === 0) {
		const base = mbX * 16 + 16;
		if (base < stride) {
			A4 = plane[(y - 1) * stride + base]!;
			A5 = plane[(y - 1) * stride + base + 1]!;
			A6 = plane[(y - 1) * stride + base + 2]!;
			A7 = plane[(y - 1) * stride + base + 3]!;
		} else {
			A4 = A5 = A6 = A7 = A3;
		}
	} else {
		A4 = aboveRightRow[0]!;
		A5 = aboveRightRow[1]!;
		A6 = aboveRightRow[2]!;
		A7 = aboveRightRow[3]!;
	}

	const L0 = hasLeft ? plane[y * stride + x - 1]! : 129;
	const L1 = hasLeft ? plane[(y + 1) * stride + x - 1]! : 129;
	const L2 = hasLeft ? plane[(y + 2) * stride + x - 1]! : 129;
	const L3 = hasLeft ? plane[(y + 3) * stride + x - 1]! : 129;
	const P = hasAbove && hasLeft ? plane[(y - 1) * stride + x - 1]! : hasAbove ? 129 : 127;

	const r0 = y * stride + x;
	const r1 = r0 + stride;
	const r2 = r1 + stride;
	const r3 = r2 + stride;

	switch (mode) {
		case 0: {
			// B_DC_PRED
			const dc = (A0 + A1 + A2 + A3 + L0 + L1 + L2 + L3 + 4) >> 3;
			for (let i = 0; i < 4; i++) {
				const r = r0 + i * stride;
				plane.fill(dc, r, r + 4);
			}
			break;
		}
		case 1: {
			// B_TM_PRED
			const ls = [L0, L1, L2, L3];
			const as = [A0, A1, A2, A3];
			for (let r = 0; r < 4; r++) {
				const row = r0 + r * stride;
				for (let c = 0; c < 4; c++) plane[row + c] = clampByte(ls[r]! + as[c]! - P);
			}
			break;
		}
		case 2: {
			// B_VE_PRED
			const v0 = avg3(P, A0, A1);
			const v1 = avg3(A0, A1, A2);
			const v2 = avg3(A1, A2, A3);
			const v3 = avg3(A2, A3, A4);
			for (let r = 0; r < 4; r++) {
				const row = r0 + r * stride;
				plane[row] = v0;
				plane[row + 1] = v1;
				plane[row + 2] = v2;
				plane[row + 3] = v3;
			}
			break;
		}
		case 3: {
			// B_HE_PRED
			const h0 = avg3(P, L0, L1);
			const h1 = avg3(L0, L1, L2);
			const h2 = avg3(L1, L2, L3);
			const h3 = avg3(L2, L3, L3);
			plane.fill(h0, r0, r0 + 4);
			plane.fill(h1, r1, r1 + 4);
			plane.fill(h2, r2, r2 + 4);
			plane.fill(h3, r3, r3 + 4);
			break;
		}
		case 4: {
			// B_LD_PRED
			plane[r0] = avg3(A0, A1, A2);
			plane[r0 + 1] = plane[r1] = avg3(A1, A2, A3);
			plane[r0 + 2] = plane[r1 + 1] = plane[r2] = avg3(A2, A3, A4);
			plane[r0 + 3] = plane[r1 + 2] = plane[r2 + 1] = plane[r3] = avg3(A3, A4, A5);
			plane[r1 + 3] = plane[r2 + 2] = plane[r3 + 1] = avg3(A4, A5, A6);
			plane[r2 + 3] = plane[r3 + 2] = avg3(A5, A6, A7);
			plane[r3 + 3] = avg3(A6, A7, A7);
			break;
		}
		case 5: {
			// B_RD_PRED
			plane[r3] = avg3(L3, L2, L1);
			plane[r2] = plane[r3 + 1] = avg3(L2, L1, L0);
			plane[r1] = plane[r2 + 1] = plane[r3 + 2] = avg3(L1, L0, P);
			plane[r0] = plane[r1 + 1] = plane[r2 + 2] = plane[r3 + 3] = avg3(L0, P, A0);
			plane[r0 + 1] = plane[r1 + 2] = plane[r2 + 3] = avg3(P, A0, A1);
			plane[r0 + 2] = plane[r1 + 3] = avg3(A0, A1, A2);
			plane[r0 + 3] = avg3(A1, A2, A3);
			break;
		}
		case 6: {
			// B_VR_PRED
			plane[r0] = plane[r2 + 1] = (P + A0 + 1) >> 1;
			plane[r0 + 1] = plane[r2 + 2] = (A0 + A1 + 1) >> 1;
			plane[r0 + 2] = plane[r2 + 3] = (A1 + A2 + 1) >> 1;
			plane[r0 + 3] = (A2 + A3 + 1) >> 1;
			plane[r1] = plane[r3 + 1] = avg3(L0, P, A0);
			plane[r1 + 1] = plane[r3 + 2] = avg3(P, A0, A1);
			plane[r1 + 2] = plane[r3 + 3] = avg3(A0, A1, A2);
			plane[r1 + 3] = avg3(A1, A2, A3);
			plane[r2] = avg3(L1, L0, P);
			plane[r3] = avg3(L2, L1, L0);
			break;
		}
		case 7: {
			// B_VL_PRED
			plane[r0] = (A0 + A1 + 1) >> 1;
			plane[r0 + 1] = plane[r2] = (A1 + A2 + 1) >> 1;
			plane[r0 + 2] = plane[r2 + 1] = (A2 + A3 + 1) >> 1;
			plane[r0 + 3] = plane[r2 + 2] = (A3 + A4 + 1) >> 1;
			plane[r2 + 3] = avg3(A4, A5, A6);
			plane[r1] = avg3(A0, A1, A2);
			plane[r1 + 1] = plane[r3] = avg3(A1, A2, A3);
			plane[r1 + 2] = plane[r3 + 1] = avg3(A2, A3, A4);
			plane[r1 + 3] = plane[r3 + 2] = avg3(A3, A4, A5);
			plane[r3 + 3] = avg3(A5, A6, A7);
			break;
		}
		case 8: {
			// B_HD_PRED
			plane[r0] = plane[r1 + 2] = (L0 + P + 1) >> 1;
			plane[r0 + 1] = plane[r1 + 3] = avg3(L0, P, A0);
			plane[r0 + 2] = avg3(P, A0, A1);
			plane[r0 + 3] = avg3(A0, A1, A2);
			plane[r1] = plane[r2 + 2] = (L1 + L0 + 1) >> 1;
			plane[r1 + 1] = plane[r2 + 3] = avg3(L1, L0, P);
			plane[r2] = plane[r3 + 2] = (L2 + L1 + 1) >> 1;
			plane[r2 + 1] = plane[r3 + 3] = avg3(L2, L1, L0);
			plane[r3] = (L3 + L2 + 1) >> 1;
			plane[r3 + 1] = avg3(L3, L2, L1);
			break;
		}
		default: {
			// B_HU_PRED (9)
			plane[r0] = (L0 + L1 + 1) >> 1;
			plane[r0 + 1] = avg3(L0, L1, L2);
			plane[r0 + 2] = plane[r1] = (L1 + L2 + 1) >> 1;
			plane[r0 + 3] = plane[r1 + 1] = avg3(L1, L2, L3);
			plane[r1 + 2] = plane[r2] = (L2 + L3 + 1) >> 1;
			plane[r1 + 3] = plane[r2 + 1] = avg3(L2, L3, L3);
			plane[r2 + 2] = plane[r2 + 3] = plane[r3] = plane[r3 + 1] = plane[r3 + 2] = plane[r3 + 3] = L3;
			break;
		}
	}
}

function clampS8(v: number): number {
	return v < -128 ? -128 : v > 127 ? 127 : v;
}

function commonAdjust(useOuterTaps: boolean, buf: Uint8Array, p0Idx: number, step: number): number {
	const p1 = buf[p0Idx - step]! - 128;
	const p0 = buf[p0Idx]! - 128;
	const q0 = buf[p0Idx + step]! - 128;
	const q1 = buf[p0Idx + 2 * step]! - 128;
	const a = clampS8((useOuterTaps ? clampS8(p1 - q1) : 0) + 3 * (q0 - p0));
	const a1 = clampS8(a + 4) >> 3;
	const a2 = clampS8(a + 3) >> 3;
	buf[p0Idx] = clampByte(p0 + a2 + 128);
	buf[p0Idx + step] = clampByte(q0 - a1 + 128);
	return a1;
}

function filterEdgeNormal(
	buf: Uint8Array,
	edgeStart: number,
	step: number,
	rowStep: number,
	length: number,
	mbEdge: boolean,
	edgeLimit: number,
	interiorLimit: number,
	hevThresh: number,
): void {
	for (let i = 0; i < length; i++) {
		const p0Idx = edgeStart + i * rowStep - step;
		const p3 = buf[p0Idx - 3 * step]!;
		const p2 = buf[p0Idx - 2 * step]!;
		const p1 = buf[p0Idx - step]!;
		const p0 = buf[p0Idx]!;
		const q0 = buf[p0Idx + step]!;
		const q1 = buf[p0Idx + 2 * step]!;
		const q2 = buf[p0Idx + 3 * step]!;
		const q3 = buf[p0Idx + 4 * step]!;
		if (
			Math.abs(p0 - q0) * 2 + (Math.abs(p1 - q1) >> 1) > edgeLimit ||
			Math.abs(p3 - p2) > interiorLimit ||
			Math.abs(p2 - p1) > interiorLimit ||
			Math.abs(p1 - p0) > interiorLimit ||
			Math.abs(q3 - q2) > interiorLimit ||
			Math.abs(q2 - q1) > interiorLimit ||
			Math.abs(q1 - q0) > interiorLimit
		) {
			continue;
		}
		const hev = Math.abs(p1 - p0) > hevThresh || Math.abs(q1 - q0) > hevThresh;
		if (mbEdge && !hev) {
			const w = clampS8(clampS8(p1 - q1) + 3 * (q0 - p0));
			const a1 = (27 * w + 63) >> 7;
			const a2 = (18 * w + 63) >> 7;
			const a3 = (9 * w + 63) >> 7;
			buf[p0Idx - 2 * step] = clampByte(p2 + a3);
			buf[p0Idx - step] = clampByte(p1 + a2);
			buf[p0Idx] = clampByte(p0 + a1);
			buf[p0Idx + step] = clampByte(q0 - a1);
			buf[p0Idx + 2 * step] = clampByte(q1 - a2);
			buf[p0Idx + 3 * step] = clampByte(q2 - a3);
		} else {
			const a = commonAdjust(hev, buf, p0Idx, step);
			if (!hev) {
				const a3 = (a + 1) >> 1;
				buf[p0Idx - step] = clampByte(p1 + a3);
				buf[p0Idx + 2 * step] = clampByte(q1 - a3);
			}
		}
	}
}

function filterEdgeSimple(
	buf: Uint8Array,
	edgeStart: number,
	step: number,
	rowStep: number,
	length: number,
	limit: number,
): void {
	for (let i = 0; i < length; i++) {
		const p0Idx = edgeStart + i * rowStep - step;
		const p1 = buf[p0Idx - step]!;
		const p0 = buf[p0Idx]!;
		const q0 = buf[p0Idx + step]!;
		const q1 = buf[p0Idx + 2 * step]!;
		if (Math.abs(p0 - q0) * 2 + (Math.abs(p1 - q1) >> 1) <= limit) {
			commonAdjust(true, buf, p0Idx, step);
		}
	}
}

function decodeVp8Tokens(
	reader: BoolDecoder,
	coeffs: Int32Array,
	planeType: number,
	startIdx: number,
	initialCtx: number,
	dcQ: number,
	acQ: number,
	probs: Uint8Array,
): boolean {
	coeffs.fill(0);
	let ctx = initialCtx;
	let hasNonZero = false;
	const planeBase = planeType * 8 * 3 * 11;

	for (let i = startIdx; i < 16; i++) {
		const band = COEFF_BANDS[i]!;
		const pBase = planeBase + (band * 3 + ctx) * 11;
		if (reader.readBool(probs[pBase]!) === 0) break; // EOB

		// Walk remaining token tree starting at node 2 (skipping EOB branch).
		let node = 2;
		while (node > 0) {
			node = COEFF_TREE[node + reader.readBool(probs[pBase + (node >> 1)]!)]!;
		}
		const token = -node;
		if (token === 1) {
			// ZERO_TOKEN: loop while consecutive zeros without testing EOB again.
			ctx = 0;
			let zeroIdx = i + 1;
			while (zeroIdx < 16) {
				const zBase = planeBase + COEFF_BANDS[zeroIdx]! * 3 * 11;
				let zNode = 2;
				while (zNode > 0) {
					zNode = COEFF_TREE[zNode + reader.readBool(probs[zBase + (zNode >> 1)]!)]!;
				}
				const zToken = -zNode;
				if (zToken !== 1) {
					i = zeroIdx;
					let mag: number;
					if (zToken <= 5) {
						mag = zToken - 1;
					} else {
						const cat = zToken - 6;
						const catProbs = CAT_PROBS[cat]!;
						let extra = 0;
						for (let b = 0; b < catProbs.length; b++) {
							extra = (extra << 1) | reader.readBool(catProbs[b]!);
						}
						mag = CAT_BASE[cat]! + extra;
					}
					const signed = reader.readBool(128) ? -mag : mag;
					coeffs[ZIGZAG[i]!] = signed * (i === 0 ? dcQ : acQ);
					ctx = mag === 1 ? 1 : 2;
					hasNonZero = true;
					break;
				}
				zeroIdx++;
			}
			if (zeroIdx >= 16) break;
			continue;
		}

		let mag: number;
		if (token <= 5) {
			mag = token - 1;
		} else {
			const cat = token - 6;
			const catProbs = CAT_PROBS[cat]!;
			let extra = 0;
			for (let b = 0; b < catProbs.length; b++) {
				extra = (extra << 1) | reader.readBool(catProbs[b]!);
			}
			mag = CAT_BASE[cat]! + extra;
		}
		const signed = reader.readBool(128) ? -mag : mag;
		coeffs[ZIGZAG[i]!] = signed * (i === 0 ? dcQ : acQ);
		ctx = mag === 1 ? 1 : 2;
		hasNonZero = true;
	}
	return hasNonZero;
}

function decodeVp8(chunk: Uint8Array): DecodedWebp {
	if (chunk.length < 10) throw new Error("Truncated VP8 frame");
	const frameTag = readU24LE(chunk, 0);
	const frameType = frameTag & 1;
	if (frameType !== 0) throw new Error("VP8 non-keyframe is not supported in WebP");
	const firstPartSize = frameTag >>> 5;
	if (chunk[3] !== 0x9d || chunk[4] !== 0x01 || chunk[5] !== 0x2a) {
		throw new Error("Invalid VP8 start code");
	}
	const width = readU16LE(chunk, 6) & 0x3fff;
	const height = readU16LE(chunk, 8) & 0x3fff;
	validateDimensions(width, height);
	if (10 + firstPartSize > chunk.length) throw new Error("Truncated VP8 first partition");

	const headerReader = new BoolDecoder(chunk, 10, firstPartSize);
	headerReader.readBool(128); // colorSpace
	headerReader.readBool(128); // clampType

	// Segmentation
	const segEnabled = headerReader.readBool(128) === 1;
	let segUpdateMap = false;
	let segAbs = false;
	const segQuant = new Int32Array(4);
	const segLf = new Int32Array(4);
	const segProbs = [255, 255, 255];
	if (segEnabled) {
		segUpdateMap = headerReader.readBool(128) === 1;
		const updateData = headerReader.readBool(128) === 1;
		if (updateData) {
			segAbs = headerReader.readBool(128) === 1;
			for (let i = 0; i < 4; i++) {
				if (headerReader.readBool(128)) segQuant[i] = headerReader.readSigned(7);
			}
			for (let i = 0; i < 4; i++) {
				if (headerReader.readBool(128)) segLf[i] = headerReader.readSigned(6);
			}
		}
		if (segUpdateMap) {
			for (let i = 0; i < 3; i++) {
				segProbs[i] = headerReader.readBool(128) ? headerReader.readLiteral(8) : 255;
			}
		}
	}

	// Loop filter
	const filterType = headerReader.readBool(128);
	const filterLevel = headerReader.readLiteral(6);
	const sharpnessLevel = headerReader.readLiteral(3);
	const lfDeltaEnabled = headerReader.readBool(128) === 1;
	const refDeltas = new Int32Array(4);
	const modeDeltas = new Int32Array(4);
	if (lfDeltaEnabled && headerReader.readBool(128) === 1) {
		for (let i = 0; i < 4; i++) {
			if (headerReader.readBool(128)) refDeltas[i] = headerReader.readSigned(6);
		}
		for (let i = 0; i < 4; i++) {
			if (headerReader.readBool(128)) modeDeltas[i] = headerReader.readSigned(6);
		}
	}

	// Token partitions
	const numPartitions = 1 << headerReader.readLiteral(2);
	const partOffset = 10 + firstPartSize;
	const partLengths: number[] = [];
	const headerBytes = (numPartitions - 1) * 3;
	if (partOffset + headerBytes > chunk.length) throw new Error("Truncated VP8 partition table");
	const partDataStart = partOffset + headerBytes;
	for (let p = 0; p < numPartitions - 1; p++) {
		partLengths.push(readU24LE(chunk, partOffset + p * 3));
	}
	const tokenReaders: BoolDecoder[] = [];
	let cur = partDataStart;
	for (let p = 0; p < numPartitions; p++) {
		const len = p < numPartitions - 1 ? partLengths[p]! : chunk.length - cur;
		if (cur > chunk.length || cur + len > chunk.length) throw new Error("Truncated VP8 token partition");
		tokenReaders.push(new BoolDecoder(chunk, cur, len));
		cur += len;
	}

	// Quantization
	const baseQ = headerReader.readLiteral(7);
	const yDcDelta = headerReader.readBool(128) ? headerReader.readSigned(4) : 0;
	const y2DcDelta = headerReader.readBool(128) ? headerReader.readSigned(4) : 0;
	const y2AcDelta = headerReader.readBool(128) ? headerReader.readSigned(4) : 0;
	const uvDcDelta = headerReader.readBool(128) ? headerReader.readSigned(4) : 0;
	const uvAcDelta = headerReader.readBool(128) ? headerReader.readSigned(4) : 0;

	const clampQ = (q: number) => (q < 0 ? 0 : q > 127 ? 127 : q);
	const segQuantizers = Array.from({ length: 4 }, (_, s) => {
		const q = segEnabled ? clampQ(segAbs ? segQuant[s]! : baseQ + segQuant[s]!) : baseQ;
		return {
			yDc: DC_QLOOKUP[clampQ(q + yDcDelta)]!,
			yAc: AC_QLOOKUP[q]!,
			y2Dc: DC_QLOOKUP[clampQ(q + y2DcDelta)]! * 2,
			y2Ac: Math.max(8, Math.trunc((AC_QLOOKUP[clampQ(q + y2AcDelta)]! * 155) / 100)),
			uvDc: Math.min(132, DC_QLOOKUP[clampQ(q + uvDcDelta)]!),
			uvAc: AC_QLOOKUP[clampQ(q + uvAcDelta)]!,
		};
	});

	// Refresh entropy probs (unused for single-frame keyframe)
	headerReader.readBool(128);

	// Flatten default coeff probs and apply updates
	const coeffProbs = new Uint8Array(4 * 8 * 3 * 11);
	for (let p = 0; p < 4; p++) {
		for (let b = 0; b < 8; b++) {
			for (let c = 0; c < 3; c++) {
				for (let t = 0; t < 11; t++) {
					const idx = ((p * 8 + b) * 3 + c) * 11 + t;
					let prob = DEFAULT_COEFF_PROBS[p]![b]![c]![t]!;
					if (headerReader.readBool(COEFF_UPDATE_PROBS[p]![b]![c]![t]!)) {
						prob = headerReader.readLiteral(8);
					}
					coeffProbs[idx] = prob;
				}
			}
		}
	}

	const mbNoSkipCoeff = headerReader.readBool(128) === 1;
	const probSkipFalse = mbNoSkipCoeff ? headerReader.readLiteral(8) : 0;

	const mbCols = (width + 15) >> 4;
	const mbRows = (height + 15) >> 4;
	const yStride = mbCols * 16;
	const uvStride = mbCols * 8;
	const yPlane = new Uint8Array(yStride * mbRows * 16);
	const uPlane = new Uint8Array(uvStride * mbRows * 8);
	const vPlane = new Uint8Array(uvStride * mbRows * 8);

	const aboveBModes = new Uint8Array(mbCols * 4);
	const leftBModes = new Uint8Array(4);
	const aboveNzY2 = new Uint8Array(mbCols);
	const aboveNzY = new Uint8Array(mbCols * 4);
	const aboveNzU = new Uint8Array(mbCols * 2);
	const aboveNzV = new Uint8Array(mbCols * 2);
	const leftNzY = new Uint8Array(4);
	const leftNzU = new Uint8Array(2);
	const leftNzV = new Uint8Array(2);

	const mbInfoLf = new Uint8Array(mbCols * mbRows);
	const mbInfoHasInner = new Uint8Array(mbCols * mbRows);

	const y2Coeffs = new Int32Array(16);
	const y2DcOut = new Int32Array(16);
	const blockCoeffs = new Int32Array(16);
	const subModes = new Uint8Array(16);
	const aboveRightRow = new Uint8Array(4);

	for (let mbY = 0; mbY < mbRows; mbY++) {
		const tokenReader = tokenReaders[mbY & (numPartitions - 1)]!;
		leftBModes.fill(0);
		let leftNzY2 = 0;
		leftNzY.fill(0);
		leftNzU.fill(0);
		leftNzV.fill(0);

		for (let mbX = 0; mbX < mbCols; mbX++) {
			const segId = segEnabled && segUpdateMap ? headerReader.readTree(SEGMENT_ID_TREE, segProbs) : 0;
			const skipCoeff = mbNoSkipCoeff ? headerReader.readBool(probSkipFalse) === 1 : false;
			const yMode = headerReader.readTree(KF_YMODE_TREE, KF_YMODE_PROBS);

			if (yMode === 4) {
				for (let sy = 0; sy < 4; sy++) {
					for (let sx = 0; sx < 4; sx++) {
						const aboveMode = sy === 0 ? aboveBModes[mbX * 4 + sx]! : subModes[(sy - 1) * 4 + sx]!;
						const leftMode = sx === 0 ? leftBModes[sy]! : subModes[sy * 4 + sx - 1]!;
						subModes[sy * 4 + sx] = headerReader.readTree(BMODE_TREE, KF_BMODE_PROBS[aboveMode]![leftMode]!);
					}
				}
			} else {
				const mapped = yMode === 0 ? 0 : yMode === 1 ? 2 : yMode === 2 ? 3 : 1;
				subModes.fill(mapped);
			}
			for (let sx = 0; sx < 4; sx++) aboveBModes[mbX * 4 + sx] = subModes[12 + sx]!;
			for (let sy = 0; sy < 4; sy++) leftBModes[sy] = subModes[sy * 4 + 3]!;

			const uvMode = headerReader.readTree(UV_MODE_TREE, KF_UV_MODE_PROBS);
			const q = segQuantizers[segId]!;

			// Compute macroblock loop filter level
			let mbLf = segEnabled ? (segAbs ? segLf[segId]! : filterLevel + segLf[segId]!) : filterLevel;
			if (lfDeltaEnabled) {
				mbLf += refDeltas[0]!;
				if (yMode === 4) mbLf += modeDeltas[0]!;
			}
			mbInfoLf[mbY * mbCols + mbX] = mbLf < 0 ? 0 : mbLf > 63 ? 63 : mbLf;

			let mbNonZero = false;
			if (yMode !== 4) {
				predictBlockNxN(yPlane, yStride, mbX * 16, mbY * 16, 16, yMode);
				if (!skipCoeff) {
					const nzY2 = decodeVp8Tokens(
						tokenReader,
						y2Coeffs,
						1,
						0,
						aboveNzY2[mbX]! + leftNzY2,
						q.y2Dc,
						q.y2Ac,
						coeffProbs,
					);
					aboveNzY2[mbX] = leftNzY2 = nzY2 ? 1 : 0;
					iwht4x4(y2Coeffs, y2DcOut);
					if (nzY2) mbNonZero = true;
					for (let sy = 0; sy < 4; sy++) {
						for (let sx = 0; sx < 4; sx++) {
							const nz = decodeVp8Tokens(
								tokenReader,
								blockCoeffs,
								0,
								1,
								aboveNzY[mbX * 4 + sx]! + leftNzY[sy]!,
								q.yDc,
								q.yAc,
								coeffProbs,
							);
							aboveNzY[mbX * 4 + sx] = leftNzY[sy] = nz ? 1 : 0;
							blockCoeffs[0] = y2DcOut[sy * 4 + sx]!;
							if (nz || blockCoeffs[0] !== 0) {
								idct4x4Add(blockCoeffs, yPlane, (mbY * 16 + sy * 4) * yStride + mbX * 16 + sx * 4, yStride);
								if (nz) mbNonZero = true;
							}
						}
					}
				} else {
					aboveNzY2[mbX] = leftNzY2 = 0;
					for (let s = 0; s < 4; s++) {
						aboveNzY[mbX * 4 + s] = 0;
						leftNzY[s] = 0;
					}
				}
			} else {
				// Capture the row above the right edge of this macroblock for subblocks (3, 1..3)
				if (mbY > 0) {
					const aboveMbRow = (mbY * 16 - 1) * yStride;
					const rightBase = mbX * 16 + 16;
					if (rightBase < yStride) {
						for (let k = 0; k < 4; k++) aboveRightRow[k] = yPlane[aboveMbRow + rightBase + k]!;
					} else {
						const edgeVal = yPlane[aboveMbRow + mbX * 16 + 15]!;
						aboveRightRow.fill(edgeVal);
					}
				} else {
					aboveRightRow.fill(127);
				}

				for (let sy = 0; sy < 4; sy++) {
					for (let sx = 0; sx < 4; sx++) {
						predictSubblock4x4(yPlane, yStride, mbX, mbY, sx, sy, subModes[sy * 4 + sx]!, aboveRightRow);
						if (!skipCoeff) {
							const nz = decodeVp8Tokens(
								tokenReader,
								blockCoeffs,
								3,
								0,
								aboveNzY[mbX * 4 + sx]! + leftNzY[sy]!,
								q.yDc,
								q.yAc,
								coeffProbs,
							);
							aboveNzY[mbX * 4 + sx] = leftNzY[sy] = nz ? 1 : 0;
							if (nz) {
								idct4x4Add(blockCoeffs, yPlane, (mbY * 16 + sy * 4) * yStride + mbX * 16 + sx * 4, yStride);
								mbNonZero = true;
							}
						} else {
							aboveNzY[mbX * 4 + sx] = 0;
							leftNzY[sy] = 0;
						}
					}
				}
			}

			predictBlockNxN(uPlane, uvStride, mbX * 8, mbY * 8, 8, uvMode);
			predictBlockNxN(vPlane, uvStride, mbX * 8, mbY * 8, 8, uvMode);
			if (!skipCoeff) {
				for (let sy = 0; sy < 2; sy++) {
					for (let sx = 0; sx < 2; sx++) {
						const nz = decodeVp8Tokens(
							tokenReader,
							blockCoeffs,
							2,
							0,
							aboveNzU[mbX * 2 + sx]! + leftNzU[sy]!,
							q.uvDc,
							q.uvAc,
							coeffProbs,
						);
						aboveNzU[mbX * 2 + sx] = leftNzU[sy] = nz ? 1 : 0;
						if (nz) {
							idct4x4Add(blockCoeffs, uPlane, (mbY * 8 + sy * 4) * uvStride + mbX * 8 + sx * 4, uvStride);
							mbNonZero = true;
						}
					}
				}
				for (let sy = 0; sy < 2; sy++) {
					for (let sx = 0; sx < 2; sx++) {
						const nz = decodeVp8Tokens(
							tokenReader,
							blockCoeffs,
							2,
							0,
							aboveNzV[mbX * 2 + sx]! + leftNzV[sy]!,
							q.uvDc,
							q.uvAc,
							coeffProbs,
						);
						aboveNzV[mbX * 2 + sx] = leftNzV[sy] = nz ? 1 : 0;
						if (nz) {
							idct4x4Add(blockCoeffs, vPlane, (mbY * 8 + sy * 4) * uvStride + mbX * 8 + sx * 4, uvStride);
							mbNonZero = true;
						}
					}
				}
			} else {
				for (let s = 0; s < 2; s++) {
					aboveNzU[mbX * 2 + s] = 0;
					leftNzU[s] = 0;
					aboveNzV[mbX * 2 + s] = 0;
					leftNzV[s] = 0;
				}
			}

			mbInfoHasInner[mbY * mbCols + mbX] = yMode === 4 || mbNonZero ? 1 : 0;
		}
	}

	// Loop filter (RFC 6386 §15)
	if (filterLevel > 0) {
		for (let mbY = 0; mbY < mbRows; mbY++) {
			for (let mbX = 0; mbX < mbCols; mbX++) {
				const lvl = mbInfoLf[mbY * mbCols + mbX]!;
				if (lvl === 0) continue;
				const hasInner = mbInfoHasInner[mbY * mbCols + mbX] === 1;
				let interior = lvl;
				if (sharpnessLevel > 0) {
					interior >>= sharpnessLevel > 4 ? 2 : 1;
					if (interior > 9 - sharpnessLevel) interior = 9 - sharpnessLevel;
				}
				if (interior < 1) interior = 1;
				const mbEdgeLimit = (lvl + 2) * 2 + interior;
				const subEdgeLimit = lvl * 2 + interior;
				const hevThresh = lvl >= 40 ? 2 : lvl >= 15 ? 1 : 0;
				const yOff = mbY * 16 * yStride + mbX * 16;
				const uvOff = mbY * 8 * uvStride + mbX * 8;

				if (filterType === 1) {
					const simpleMb = (lvl + 2) * 2 + interior;
					const simpleSub = lvl * 2 + interior;
					if (mbX > 0) filterEdgeSimple(yPlane, yOff, 1, yStride, 16, simpleMb);
					if (hasInner) {
						filterEdgeSimple(yPlane, yOff + 4, 1, yStride, 16, simpleSub);
						filterEdgeSimple(yPlane, yOff + 8, 1, yStride, 16, simpleSub);
						filterEdgeSimple(yPlane, yOff + 12, 1, yStride, 16, simpleSub);
					}
					if (mbY > 0) filterEdgeSimple(yPlane, yOff, yStride, 1, 16, simpleMb);
					if (hasInner) {
						filterEdgeSimple(yPlane, yOff + 4 * yStride, yStride, 1, 16, simpleSub);
						filterEdgeSimple(yPlane, yOff + 8 * yStride, yStride, 1, 16, simpleSub);
						filterEdgeSimple(yPlane, yOff + 12 * yStride, yStride, 1, 16, simpleSub);
					}
				} else {
					if (mbX > 0) {
						filterEdgeNormal(yPlane, yOff, 1, yStride, 16, true, mbEdgeLimit, interior, hevThresh);
						filterEdgeNormal(uPlane, uvOff, 1, uvStride, 8, true, mbEdgeLimit, interior, hevThresh);
						filterEdgeNormal(vPlane, uvOff, 1, uvStride, 8, true, mbEdgeLimit, interior, hevThresh);
					}
					if (hasInner) {
						filterEdgeNormal(yPlane, yOff + 4, 1, yStride, 16, false, subEdgeLimit, interior, hevThresh);
						filterEdgeNormal(yPlane, yOff + 8, 1, yStride, 16, false, subEdgeLimit, interior, hevThresh);
						filterEdgeNormal(yPlane, yOff + 12, 1, yStride, 16, false, subEdgeLimit, interior, hevThresh);
						filterEdgeNormal(uPlane, uvOff + 4, 1, uvStride, 8, false, subEdgeLimit, interior, hevThresh);
						filterEdgeNormal(vPlane, uvOff + 4, 1, uvStride, 8, false, subEdgeLimit, interior, hevThresh);
					}
					if (mbY > 0) {
						filterEdgeNormal(yPlane, yOff, yStride, 1, 16, true, mbEdgeLimit, interior, hevThresh);
						filterEdgeNormal(uPlane, uvOff, uvStride, 1, 8, true, mbEdgeLimit, interior, hevThresh);
						filterEdgeNormal(vPlane, uvOff, uvStride, 1, 8, true, mbEdgeLimit, interior, hevThresh);
					}
					if (hasInner) {
						filterEdgeNormal(
							yPlane,
							yOff + 4 * yStride,
							yStride,
							1,
							16,
							false,
							subEdgeLimit,
							interior,
							hevThresh,
						);
						filterEdgeNormal(
							yPlane,
							yOff + 8 * yStride,
							yStride,
							1,
							16,
							false,
							subEdgeLimit,
							interior,
							hevThresh,
						);
						filterEdgeNormal(
							yPlane,
							yOff + 12 * yStride,
							yStride,
							1,
							16,
							false,
							subEdgeLimit,
							interior,
							hevThresh,
						);
						filterEdgeNormal(
							uPlane,
							uvOff + 4 * uvStride,
							uvStride,
							1,
							8,
							false,
							subEdgeLimit,
							interior,
							hevThresh,
						);
						filterEdgeNormal(
							vPlane,
							uvOff + 4 * uvStride,
							uvStride,
							1,
							8,
							false,
							subEdgeLimit,
							interior,
							hevThresh,
						);
					}
				}
			}
		}
	}

	// BT.601 YUV420 -> RGBA with bilinear (fancy) chroma upsampling (matching libwebp)
	const rgba = new Uint8Array(width * height * 4);
	const uvMaxX = ((width + 1) >> 1) - 1;
	const uvMaxY = ((height + 1) >> 1) - 1;
	for (let y = 0; y < height; y++) {
		const yRow = y * yStride;
		const cy0 = y >> 1;
		const cy1 = y === 0 ? cy0 : (y & 1) === 1 ? Math.min(uvMaxY, cy0 + 1) : cy0 - 1;
		const r0 = cy0 * uvStride;
		const r1 = cy1 * uvStride;
		const dstRow = y * width * 4;
		for (let x = 0; x < width; x++) {
			const cx0 = x >> 1;
			const cx1 = x === 0 ? cx0 : (x & 1) === 1 ? Math.min(uvMaxX, cx0 + 1) : cx0 - 1;
			const U =
				((9 * uPlane[r0 + cx0]! + 3 * uPlane[r0 + cx1]! + 3 * uPlane[r1 + cx0]! + uPlane[r1 + cx1]! + 8) >> 4) -
				128;
			const V =
				((9 * vPlane[r0 + cx0]! + 3 * vPlane[r0 + cx1]! + 3 * vPlane[r1 + cx0]! + vPlane[r1 + cx1]! + 8) >> 4) -
				128;
			const Y = yPlane[yRow + x]! - 16;
			const c = 298 * Y;
			const o = dstRow + x * 4;
			rgba[o] = clampByte((c + 409 * V + 128) >> 8);
			rgba[o + 1] = clampByte((c - 100 * U - 208 * V + 128) >> 8);
			rgba[o + 2] = clampByte((c + 516 * U + 128) >> 8);
			rgba[o + 3] = 255;
		}
	}
	return { width, height, data: rgba };
}

// ============================================================================
// RIFF WebP container entry point
// ============================================================================

export function decodeWebp(bytes: Uint8Array): DecodedWebp {
	if (!isWebpBytes(bytes)) throw new Error("Not a WebP file");
	const riffSize = readU32LE(bytes, 4);
	if (riffSize < 12 || riffSize + 8 > bytes.length) throw new Error("Truncated WebP RIFF container");
	const riffEnd = riffSize + 8;

	let vp8Chunk: Uint8Array | undefined;
	let vp8lChunk: Uint8Array | undefined;
	let alphChunk: Uint8Array | undefined;
	let vp8xWidth: number | undefined;
	let vp8xHeight: number | undefined;

	let offset = 12;
	while (offset + 8 <= riffEnd) {
		const fourCC = readFourCC(bytes, offset);
		const chunkSize = readU32LE(bytes, offset + 4);
		const dataStart = offset + 8;
		const dataEnd = dataStart + chunkSize;
		if (dataEnd > riffEnd || dataEnd > bytes.length) throw new Error("Truncated WebP chunk");

		if (fourCC === "ANIM" || fourCC === "ANMF") {
			throw new Error("Animated WebP is not supported");
		}
		if (fourCC === "VP8X") {
			if (chunkSize < 10) throw new Error("Invalid VP8X chunk");
			const flags = bytes[dataStart]!;
			if ((flags & 0x02) !== 0) throw new Error("Animated WebP is not supported");
			vp8xWidth = readU24LE(bytes, dataStart + 4) + 1;
			vp8xHeight = readU24LE(bytes, dataStart + 7) + 1;
			validateDimensions(vp8xWidth, vp8xHeight);
		} else if (fourCC === "VP8 " && !vp8Chunk) {
			vp8Chunk = bytes.subarray(dataStart, dataEnd);
		} else if (fourCC === "VP8L" && !vp8lChunk) {
			vp8lChunk = bytes.subarray(dataStart, dataEnd);
		} else if (fourCC === "ALPH" && !alphChunk) {
			alphChunk = bytes.subarray(dataStart, dataEnd);
		}

		offset = dataEnd + (chunkSize & 1);
	}

	if (vp8lChunk) {
		const decoded = decodeVp8l(vp8lChunk);
		if (vp8xWidth !== undefined && (decoded.width !== vp8xWidth || decoded.height !== vp8xHeight)) {
			throw new Error("VP8L dimensions do not match VP8X header");
		}
		return decoded;
	}

	if (vp8Chunk) {
		const decoded = decodeVp8(vp8Chunk);
		if (vp8xWidth !== undefined && (decoded.width !== vp8xWidth || decoded.height !== vp8xHeight)) {
			throw new Error("VP8 dimensions do not match VP8X header");
		}
		if (alphChunk) {
			const alpha = decodeAlphaChunk(alphChunk, decoded.width, decoded.height);
			for (let i = 0; i < alpha.length; i++) {
				decoded.data[i * 4 + 3] = alpha[i]!;
			}
		}
		return decoded;
	}

	throw new Error("WebP file contains no image bitstream");
}
