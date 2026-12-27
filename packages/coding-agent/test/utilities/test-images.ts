import { Buffer } from "node:buffer";
import { inflateSync } from "node:zlib";
import { resizeImage } from "../../src/utils/image-resize.ts";
import { encodeRgbaPng } from "../../src/utils/png-encode.ts";

/** Valid 1x1 red JPEG image (base64). */
export const TINY_JPEG_1X1 =
	"/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAf/AABEIAAEAAQMBEQACEQEDEQH/xAGiAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgsQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+gEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoLEQACAQIEBAMEBwUEBAABAncAAQIDEQQFITEGEkFRB2FxEyIygQgUQpGhscEJIzNS8BVictEKFiQ04SXxFxgZGiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqCg4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo6ery8/T19vf4+fr/2gAMAwEAAhEDEQA/APxfr/Kc/wC/g//Z";

/** Valid 2x2 blue JPEG image (base64). */
export const TINY_JPEG_2X2 =
	"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAACAAIDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAGCf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AD3VTB3/2Q==";

export function encodeSolidPng(
	width: number,
	height: number,
	rgba: readonly [number, number, number, number] = [255, 255, 255, 255],
): Buffer {
	const pixels = Buffer.allocUnsafe(width * height * 4);
	for (let offset = 0; offset < pixels.length; offset += 4) {
		pixels[offset] = rgba[0];
		pixels[offset + 1] = rgba[1];
		pixels[offset + 2] = rgba[2];
		pixels[offset + 3] = rgba[3];
	}
	return encodeRgbaPng(width, height, pixels);
}

/** Deterministic, poorly compressible PNG fixture. */
export function encodeNoisePng(width: number, height: number, initialSeed = 123456): Buffer {
	const pixels = Buffer.allocUnsafe(width * height * 4);
	let seed = initialSeed;
	for (let index = 0; index < pixels.length; index++) {
		seed ^= seed << 13;
		seed ^= seed >>> 17;
		seed ^= seed << 5;
		pixels[index] = index % 4 === 3 ? 255 : seed & 255;
	}
	return encodeRgbaPng(width, height, pixels);
}

/**
 * Encode a deterministic JPEG fixture of exact dimensions `width x height` using the
 * native resize pipeline (noisy pixels guarantee JPEG compresses smaller than PNG).
 */
export async function encodeNoiseJpeg(width: number, height: number, jpegQuality = 80): Promise<Buffer> {
	const png = encodeNoisePng(width, height);
	const pngBase64Bytes = Math.ceil(png.length / 3) * 4;
	const resized = await resizeImage(png, "image/png", {
		maxWidth: width,
		maxHeight: height,
		maxBytes: pngBase64Bytes - 4,
		jpegQuality,
	});
	if (!resized || resized.mimeType !== "image/jpeg" || resized.width !== width || resized.height !== height) {
		throw new Error(`Failed to encode ${width}x${height} JPEG test fixture`);
	}
	return Buffer.from(resized.data, "base64");
}

function paethPredictor(a: number, b: number, c: number): number {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	if (pa <= pb && pa <= pc) return a;
	if (pb <= pc) return b;
	return c;
}

/** Minimal 8-bit RGB/RGBA PNG decoder supporting standard scanline filters (0..4). */
export function decodeRgbaPng(bytes: Uint8Array): { data: Buffer; width: number; height: number } {
	const buf = Buffer.from(bytes);
	if (buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) {
		throw new Error("Invalid PNG signature");
	}
	let width = 0;
	let height = 0;
	let bitDepth = 0;
	let colorType = 0;
	const idatChunks: Buffer[] = [];
	let offset = 8;
	while (offset + 12 <= buf.length) {
		const length = buf.readUInt32BE(offset);
		const type = buf.toString("ascii", offset + 4, offset + 8);
		const dataStart = offset + 8;
		const dataEnd = dataStart + length;
		if (dataEnd + 4 > buf.length) throw new Error("Truncated PNG chunk");
		if (type === "IHDR") {
			width = buf.readUInt32BE(dataStart);
			height = buf.readUInt32BE(dataStart + 4);
			bitDepth = buf[dataStart + 8]!;
			colorType = buf[dataStart + 9]!;
		} else if (type === "IDAT") {
			idatChunks.push(buf.subarray(dataStart, dataEnd));
		} else if (type === "IEND") {
			break;
		}
		offset = dataEnd + 4;
	}
	if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
		throw new Error(`Unsupported PNG format: bitDepth=${bitDepth}, colorType=${colorType}`);
	}
	const channels = colorType === 6 ? 4 : 3;
	const stride = width * channels;
	const inflated = inflateSync(Buffer.concat(idatChunks));
	const raw = Buffer.allocUnsafe(stride * height);

	for (let y = 0; y < height; y++) {
		const filter = inflated[y * (stride + 1)]!;
		const srcRow = y * (stride + 1) + 1;
		const dstRow = y * stride;
		const prevRow = (y - 1) * stride;
		for (let i = 0; i < stride; i++) {
			const x = inflated[srcRow + i]!;
			const a = i >= channels ? raw[dstRow + i - channels]! : 0;
			const b = y > 0 ? raw[prevRow + i]! : 0;
			const c = y > 0 && i >= channels ? raw[prevRow + i - channels]! : 0;
			let recon: number;
			if (filter === 0) recon = x;
			else if (filter === 1) recon = (x + a) & 0xff;
			else if (filter === 2) recon = (x + b) & 0xff;
			else if (filter === 3) recon = (x + ((a + b) >> 1)) & 0xff;
			else if (filter === 4) recon = (x + paethPredictor(a, b, c)) & 0xff;
			else throw new Error(`Unsupported PNG filter: ${filter}`);
			raw[dstRow + i] = recon;
		}
	}

	if (channels === 4) {
		return { data: raw, width, height };
	}
	const rgba = Buffer.allocUnsafe(width * height * 4);
	for (let i = 0, j = 0; i < raw.length; i += 3, j += 4) {
		rgba[j] = raw[i]!;
		rgba[j + 1] = raw[i + 1]!;
		rgba[j + 2] = raw[i + 2]!;
		rgba[j + 3] = 255;
	}
	return { data: rgba, width, height };
}

/** Inject a minimal valid EXIF APP1 segment with the given orientation tag (1..8) into a JPEG. */
export function injectJpegExifOrientation(jpegBytes: Uint8Array, orientation: number): Buffer {
	const buf = Buffer.from(jpegBytes);
	if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
		throw new Error("Expected a valid JPEG starting with FF D8");
	}
	const app1 = Buffer.from([
		0xff,
		0xe1,
		0x00,
		0x22,
		0x45,
		0x78,
		0x69,
		0x66,
		0x00,
		0x00,
		0x49,
		0x49,
		0x2a,
		0x00,
		0x08,
		0x00,
		0x00,
		0x00,
		0x01,
		0x00,
		0x12,
		0x01,
		0x03,
		0x00,
		0x01,
		0x00,
		0x00,
		0x00,
		orientation & 0xff,
		(orientation >> 8) & 0xff,
		0x00,
		0x00,
		0x00,
		0x00,
		0x00,
		0x00,
	]);
	return Buffer.concat([buf.subarray(0, 2), app1, buf.subarray(2)]);
}

/** Build a valid 2-frame animated GIF89a of `width x height` without external codecs. */
export function encodeAnimatedGif(width: number, height: number): Buffer {
	const encodeFrameData = (colorIndex: 0 | 1): Buffer => {
		// Emit 3-bit LZW codes (Clear=4 before each pixel so code width never exceeds 3 bits, ending with EOI=5).
		const pixelCount = width * height;
		const bytes: number[] = [];
		let bitBuf = 0;
		let bitCount = 0;
		const pushCode = (code: number): void => {
			bitBuf |= code << bitCount;
			bitCount += 3;
			while (bitCount >= 8) {
				bytes.push(bitBuf & 0xff);
				bitBuf >>>= 8;
				bitCount -= 8;
			}
		};
		for (let i = 0; i < pixelCount; i++) {
			pushCode(4);
			pushCode(colorIndex);
		}
		pushCode(5);
		if (bitCount > 0) bytes.push(bitBuf & 0xff);

		const subblocks: Buffer[] = [Buffer.from([2])]; // LZW min code size = 2
		for (let offset = 0; offset < bytes.length; offset += 255) {
			const chunk = bytes.slice(offset, offset + 255);
			subblocks.push(Buffer.from([chunk.length, ...chunk]));
		}
		subblocks.push(Buffer.from([0])); // block terminator
		return Buffer.concat(subblocks);
	};

	const header = Buffer.alloc(13);
	header.write("GIF89a", 0, "ascii");
	header.writeUInt16LE(width, 6);
	header.writeUInt16LE(height, 8);
	header[10] = 0x80; // Global Color Table flag, 2 entries
	const gct = Buffer.from([255, 0, 0, 0, 255, 0]);
	const descriptor = Buffer.alloc(10);
	descriptor[0] = 0x2c;
	descriptor.writeUInt16LE(width, 5);
	descriptor.writeUInt16LE(height, 7);

	return Buffer.concat([
		header,
		gct,
		descriptor,
		encodeFrameData(0),
		descriptor,
		encodeFrameData(1),
		Buffer.from([0x3b]),
	]);
}
