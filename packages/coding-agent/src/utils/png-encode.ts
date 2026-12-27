import { Buffer } from "node:buffer";
import { deflateSync } from "node:zlib";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let crcTable: Uint32Array | undefined;

function getCrcTable(): Uint32Array {
	if (crcTable) return crcTable;
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	crcTable = table;
	return table;
}

function crc32(bytes: Uint8Array): number {
	const table = getCrcTable();
	let c = 0xffffffff;
	for (let i = 0; i < bytes.length; i++) {
		c = table[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
	}
	return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
	const out = Buffer.allocUnsafe(12 + data.length);
	out.writeUInt32BE(data.length, 0);
	out.write(type, 4, 4, "ascii");
	out.set(data, 8);
	out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
	return out;
}

/** Encode raw 8-bit RGBA pixels as a valid PNG buffer using Node's built-in zlib. */
export function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Buffer {
	if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
		throw new RangeError(`Invalid PNG dimensions: ${width}x${height}`);
	}
	const rowBytes = width * 4;
	if (rgba.byteLength !== rowBytes * height) {
		throw new RangeError(`Expected ${rowBytes * height} RGBA bytes for ${width}x${height}, got ${rgba.byteLength}`);
	}

	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // 8-bit depth
	ihdr[9] = 6; // RGBA color type

	const scanlines = Buffer.allocUnsafe((rowBytes + 1) * height);
	for (let y = 0; y < height; y++) {
		const dst = y * (rowBytes + 1);
		scanlines[dst] = 0; // Filter type 0 (None)
		scanlines.set(rgba.subarray(y * rowBytes, (y + 1) * rowBytes), dst + 1);
	}

	const idat = deflateSync(scanlines);
	return Buffer.concat([
		PNG_SIGNATURE,
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", idat),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}
