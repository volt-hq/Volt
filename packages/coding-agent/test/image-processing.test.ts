/**
 * Tests for native image processing utilities backed by `@hansjm10/volt-image`.
 */

import { describe, expect, it } from "vitest";
import { convertImageBytesToPng, convertToPng } from "../src/utils/image-convert.ts";
import { formatDimensionNote, resizeImage } from "../src/utils/image-resize.ts";
import { encodeRgbaPng } from "../src/utils/png-encode.ts";
import {
	decodeRgbaPng,
	encodeAnimatedGif,
	encodeSolidPng,
	injectJpegExifOrientation,
} from "./utilities/test-images.ts";

// Small 2x2 red PNG image (base64) - generated with ImageMagick
const TINY_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACAQMAAABIeJ9nAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGUExURf8AAP///0EdNBEAAAABYktHRAH/Ai3eAAAAB3RJTUUH6gEOADM5Ddoh/wAAAAxJREFUCNdjYGBgAAAABAABJzQnCgAAACV0RVh0ZGF0ZTpjcmVhdGUAMjAyNi0wMS0xNFQwMDo1MTo1NyswMDowMOnKzHgAAAAldEVYdGRhdGU6bW9kaWZ5ADIwMjYtMDEtMTRUMDA6NTE6NTcrMDA6MDCYl3TEAAAAKHRFWHRkYXRlOnRpbWVzdGFtcAAyMDI2LTAxLTE0VDAwOjUxOjU3KzAwOjAwz4JVGwAAAABJRU5ErkJggg==";

// Small 2x2 blue JPEG image (base64) - generated with ImageMagick
const TINY_JPEG =
	"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAACAAIDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAGCf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AD3VTB3/2Q==";

const MALFORMED_JPEG =
	"/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRQBAwQEBQQFCQUFCRQNCw0UFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFP/AABEIAAIAAgMBEQACEQEDEQH/xAGiAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgsQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+gEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoLEQACAQIEBAMEBwUEBAABAncAAQIDEQQFITEGEkFRB2FxEyIygQgUQpGhscEJIzNS8BVictEKFiQ04SXxFxgZGiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqCg4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo6ery8/T19vf4+fr/2gAMAwEAAhEDEQA/APz3r/VM+HP/2Q==";

// Small valid 1x1 WebP image.
const TINY_WEBP = "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";

// Small valid 1x1 GIF image.
const TINY_GIF = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";

// 100x100 gray PNG
const MEDIUM_PNG_100x100 =
	"iVBORw0KGgoAAAANSUhEUgAAAGQAAABkCAAAAABVicqIAAAAAmJLR0QA/4ePzL8AAAAHdElNRQfqAQ4AMzkN2iH/AAAAP0lEQVRo3u3NQQEAAAQEMASXXYrz2gqst/Lm4ZBIJBKJRCKRSCQSiUQikUgkEolEIpFIJBKJRCKRSCQSiSTsAP1cAUZeKtreAAAAJXRFWHRkYXRlOmNyZWF0ZQAyMDI2LTAxLTE0VDAwOjUxOjU3KzAwOjAw6crMeAAAACV0RVh0ZGF0ZTptb2RpZnkAMjAyNi0wMS0xNFQwMDo1MTo1NyswMDowMJiXdMQAAAAodEVYdGRhdGU6dGltZXN0YW1wADIwMjYtMDEtMTRUMDA6NTE6NTcrMDA6MDDPglUbAAAAAElFTkSuQmCC";

// 200x200 colored PNG
const LARGE_PNG_200x200 =
	"iVBORw0KGgoAAAANSUhEUgAAAMgAAADIEAIAAAByquWKAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGYktHRP///////wlY99wAAAAHdElNRQfqAQ4AMzqU03BFAAAEEElEQVR42u3dvWqUURSF4XXMRAyIhSAWQvwnWtjaWusFx9bW1kKD/wELESxEiBjDjJdwysOC57mCXW32+zGcGbtdACpsdi+T8Xz1GABzm91xMl6sHgNgblzcT/Y+rh4DYG6cv0/2H64eA2BOEgI1fHQHaoyzbXIwVo8BMCcJgRqSEKgxft9Lrn5aPQbA3Ph1klw7Wj0GwJwkBGpYWECN8fMiub63egyAORcWUMPCAmqMH3eTG59XjwEwN76/S24+Wj0GwJwkBGpYWECN8e1fcmuzegyAORcWUMPCAmqM09vJ4dfVYwDMjS9vkzuPV48BMCcJgRqeSAZqjA/nyYP91WMAzElCoIYkBGqMk8Pk6HT1GABzm+3L5JIkBApIQqCGj+5AjfHmb/Lk8uoxAOYkIVBDEgI1LCygxmZ7nFyShEABFxZQw8ICaozXf5KnV1aPATDnwgJqWFhADQsLqOFnDUANFxZQw8ICaoxXZ8mzg9VjAMy5sIAaFhZQw3tYQA1/QgHUkIRADUkI1JCEQA1JCNSQhEANFxZQwzcsoIYkBGpIQqCGJARqSEKghiQEalhYQA1/QgHUcGEBNSwsoIYkBGq4sIAaFhZQw8ICaviGBdRwYQE1LCyghiQEariwgBoWFlDDe1hADS+OAjUkIVBDEgI1JCFQQxICNSQhUMOFBdTwDQuoIQmBGpIQqCEJgRqSEKghCYEaFhZQw4ujQA0XFlDDwgJqSEKghgsLqGFhATUsLKCGb1hADRcWUMPCAmpIQqCGCwuoYWEBNbyHBdTw4ihQQxICNSQhUEMSAjUkIVBDEgI1XFhADd+wgBqSEKghCYEakhCoIQmBGpIQqGFhATW8OArUcGEBNSwsoIYkBGq4sIAaFhZQw8ICaviGBdRwYQE1LCyghiQEariwgBoWFlDDe1hADS+OAjUkIVBDEgI1JCFQQxICNSQhUMOFBdTwDQuoIQmBGpIQqCEJgRqSEKghCYEa49lB8ups9RgAc14cBWpIQqCGhQXUkIRADRcWUMPCAmqMp1eS139WjwEw5xsWUEMSAjUsLKCGJARquLCAGhYWUGM8uZy8+bt6DIA5L44CNSQhUMMTyUCNcXSanByuHgNgThICNSQhUGM82E8+nK8eA2DOzxqAGpIQqDHuPE6+vF09BsDcOPyanN5ePQbAnCQEavgdFlBj3Nok3/6tHgNgzoujQA1JCNQYNx8l39+tHgNgbtz4nPy4u3oMgDlJCNSwsIAa4/pe8vNi9RgAc37WANSQhECNce0o+XWyegyAuXH1U/L73uoxAOYkIVDDwgJqjIORnG1XjwEw508ogBqSEKgx9h8m5+9XjwEwN/Y+Jhf3V48BMCcJgRpjPE+2x6vHAJgbSbLbrR4DYO4/GqiSgXN+ksgAAAAldEVYdGRhdGU6Y3JlYXRlADIwMjYtMDEtMTRUMDA6NTE6NTcrMDA6MDDpysx4AAAAJXRFWHRkYXRlOm1vZGlmeQAyMDI2LTAxLTE0VDAwOjUxOjU3KzAwOjAwmJd0xAAAACh0RVh0ZGF0ZTp0aW1lc3RhbXAAMjAyNi0wMS0xNFQwMDo1MTo1NyswMDowMM+CVRsAAAAASUVORK5CYII=";

function imageBytes(base64Data: string): Uint8Array {
	return Buffer.from(base64Data, "base64");
}

describe("convertToPng", () => {
	it("should return original data for PNG input", async () => {
		const result = await convertToPng(TINY_PNG, "image/png");
		expect(result).not.toBeNull();
		expect(result!.data).toBe(TINY_PNG);
		expect(result!.mimeType).toBe("image/png");
	});

	it("should convert JPEG to PNG", async () => {
		const result = await convertToPng(TINY_JPEG, "image/jpeg");
		expect(result).not.toBeNull();
		expect(result!.mimeType).toBe("image/png");
		// Result should be valid base64
		expect(() => Buffer.from(result!.data, "base64")).not.toThrow();
		// PNG magic bytes
		const buffer = Buffer.from(result!.data, "base64");
		expect(buffer[0]).toBe(0x89);
		expect(buffer[1]).toBe(0x50); // 'P'
		expect(buffer[2]).toBe(0x4e); // 'N'
		expect(buffer[3]).toBe(0x47); // 'G'
	});

	it("converts WebP to PNG", async () => {
		const result = await convertToPng(TINY_WEBP, "image/webp");
		expect(result?.mimeType).toBe("image/png");
		expect(Buffer.from(result?.data ?? "", "base64").subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
	});

	it("converts GIF to PNG", async () => {
		const result = await convertToPng(TINY_GIF, "image/gif");
		expect(result?.mimeType).toBe("image/png");
		expect(Buffer.from(result?.data ?? "", "base64").subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
	});
});

describe("resizeImage", () => {
	it("should keep caller input bytes intact", async () => {
		const input = new Uint8Array(imageBytes(TINY_PNG));
		const originalByteLength = input.byteLength;
		const originalFirstByte = input[0];

		const result = await resizeImage(input, "image/png", {
			maxWidth: 100,
			maxHeight: 100,
			maxBytes: 1024 * 1024,
		});

		expect(result).not.toBeNull();
		expect(input.byteLength).toBe(originalByteLength);
		expect(input[0]).toBe(originalFirstByte);
	});

	it("should return original image if within limits", async () => {
		const result = await resizeImage(imageBytes(TINY_PNG), "image/png", {
			maxWidth: 100,
			maxHeight: 100,
			maxBytes: 1024 * 1024,
		});

		expect(result).not.toBeNull();
		expect(result!.wasResized).toBe(false);
		expect(result!.data).toBe(TINY_PNG);
		expect(result!.originalWidth).toBe(2);
		expect(result!.originalHeight).toBe(2);
		expect(result!.width).toBe(2);
		expect(result!.height).toBe(2);
	});

	it("should resize image exceeding dimension limits", async () => {
		const result = await resizeImage(imageBytes(MEDIUM_PNG_100x100), "image/png", {
			maxWidth: 50,
			maxHeight: 50,
			maxBytes: 1024 * 1024,
		});

		expect(result).not.toBeNull();
		expect(result!.wasResized).toBe(true);
		expect(result!.originalWidth).toBe(100);
		expect(result!.originalHeight).toBe(100);
		expect(result!.width).toBeLessThanOrEqual(50);
		expect(result!.height).toBeLessThanOrEqual(50);
	});

	it("should resize image exceeding byte limit", async () => {
		const originalBuffer = Buffer.from(LARGE_PNG_200x200, "base64");
		const originalSize = originalBuffer.length;

		// Set maxBytes to less than the original encoded image size
		const result = await resizeImage(imageBytes(LARGE_PNG_200x200), "image/png", {
			maxWidth: 2000,
			maxHeight: 2000,
			maxBytes: Math.floor(LARGE_PNG_200x200.length * 0.9),
		});

		// Should have tried to reduce size
		expect(result).not.toBeNull();
		const resultBuffer = Buffer.from(result!.data, "base64");
		expect(resultBuffer.length).toBeLessThan(originalSize);
		expect(result!.data.length).toBeLessThan(LARGE_PNG_200x200.length);
	});

	it("should return null when image cannot be resized below maxBytes", async () => {
		const result = await resizeImage(imageBytes(LARGE_PNG_200x200), "image/png", {
			maxWidth: 2000,
			maxHeight: 2000,
			maxBytes: 1,
		});

		expect(result).toBeNull();
	});

	it("should handle JPEG input", async () => {
		const result = await resizeImage(imageBytes(TINY_JPEG), "image/jpeg", {
			maxWidth: 100,
			maxHeight: 100,
			maxBytes: 1024 * 1024,
		});

		expect(result).not.toBeNull();
		expect(result!.wasResized).toBe(false);
		expect(result!.originalWidth).toBe(2);
		expect(result!.originalHeight).toBe(2);
	});

	it("rejects malformed JPEG input", async () => {
		await expect(resizeImage(imageBytes(MALFORMED_JPEG), "image/jpeg")).resolves.toBeNull();
	});

	it("rejects truncated PNG input even when its header fits limits", async () => {
		const truncatedPng = imageBytes(LARGE_PNG_200x200).subarray(0, 40);
		await expect(resizeImage(truncatedPng, "image/png")).resolves.toBeNull();
	});

	it("rejects in-limit PNG and JPEG inputs with truncated trailing containers", async () => {
		const validPng = imageBytes(TINY_PNG);
		const missingIend = validPng.subarray(0, validPng.length - 4);
		await expect(resizeImage(missingIend, "image/png")).resolves.toBeNull();
		await expect(convertImageBytesToPng(missingIend)).resolves.toBeNull();

		const corruptIend = Buffer.from(validPng);
		corruptIend[corruptIend.length - 1] ^= 0xff;
		await expect(resizeImage(corruptIend, "image/png")).resolves.toBeNull();
		await expect(convertImageBytesToPng(corruptIend)).resolves.toBeNull();

		const validJpeg = imageBytes(TINY_JPEG);
		const missingEoi = validJpeg.subarray(0, validJpeg.length - 2);
		await expect(resizeImage(missingEoi, "image/jpeg")).resolves.toBeNull();
	});

	it("applies defaults when optional SDK resize options are explicitly undefined", async () => {
		const result = await resizeImage(imageBytes(MEDIUM_PNG_100x100), "image/png", {
			maxWidth: undefined,
			maxHeight: undefined,
			maxBytes: undefined,
			jpegQuality: undefined,
		});

		expect(result).not.toBeNull();
		expect(result!.wasResized).toBe(false);
		expect(result!.width).toBe(100);
		expect(result!.height).toBe(100);
	});

	it("preserves JPEG EXIF orientation and pixel placement when resizing and converting to PNG", async () => {
		// Build a 40x20 image with top-left quadrant red and the other three quadrants blue,
		// with slight deterministic pixel variation so PNG stays larger than JPEG.
		const width = 40;
		const height = 20;
		const pixels = Buffer.allocUnsafe(width * height * 4);
		let seed = 0x123456;
		for (let y = 0; y < height; y++) {
			for (let x = 0; x < width; x++) {
				seed = (seed * 1664525 + 1013904223) >>> 0;
				const jitter = ((seed >>> 24) & 0x1f) - 16;
				const inTopLeft = x < 20 && y < 10;
				const off = (y * width + x) * 4;
				pixels[off] = Math.min(255, Math.max(0, (inTopLeft ? 225 : 20) + jitter));
				pixels[off + 1] = Math.min(255, Math.max(0, 20 + jitter));
				pixels[off + 2] = Math.min(255, Math.max(0, (inTopLeft ? 20 : 225) + jitter));
				pixels[off + 3] = 255;
			}
		}
		const sourcePng = encodeRgbaPng(width, height, pixels);
		const jpegResult = await resizeImage(sourcePng, "image/png", {
			maxWidth: width,
			maxHeight: height,
			maxBytes: Math.ceil(sourcePng.length / 3) * 4 - 4,
			jpegQuality: 90,
		});
		expect(jpegResult?.mimeType).toBe("image/jpeg");
		const rotatedJpeg = injectJpegExifOrientation(Buffer.from(jpegResult!.data, "base64"), 6); // 90 deg CW -> upright 20x40

		const expectTopRightRed = (decoded: { data: Buffer; width: number; height: number }): void => {
			const px = (x: number, y: number): [number, number, number] => {
				const off = (y * decoded.width + x) * 4;
				return [decoded.data[off]!, decoded.data[off + 1]!, decoded.data[off + 2]!];
			};
			const [trR, , trB] = px(Math.floor(decoded.width * 0.75), Math.floor(decoded.height * 0.25));
			const [tlR, , tlB] = px(Math.floor(decoded.width * 0.25), Math.floor(decoded.height * 0.25));
			const [blR, , blB] = px(Math.floor(decoded.width * 0.25), Math.floor(decoded.height * 0.75));
			const [brR, , brB] = px(Math.floor(decoded.width * 0.75), Math.floor(decoded.height * 0.75));
			// Raw top-left rotates 90 deg CW to upright top-right; the other three quadrants remain blue.
			expect(trR).toBeGreaterThan(150);
			expect(trB).toBeLessThan(80);
			for (const [r, b] of [
				[tlR, tlB],
				[blR, blB],
				[brR, brB],
			]) {
				expect(b).toBeGreaterThan(150);
				expect(r).toBeLessThan(80);
			}
		};

		const converted = await convertToPng(rotatedJpeg.toString("base64"), "image/jpeg");
		expect(converted?.mimeType).toBe("image/png");
		const decodedPng = decodeRgbaPng(Buffer.from(converted!.data, "base64"));
		expect({ width: decodedPng.width, height: decodedPng.height }).toEqual({ width: 20, height: 40 });
		expectTopRightRed(decodedPng);

		const resized = await resizeImage(rotatedJpeg, "image/jpeg", { maxWidth: 20, maxHeight: 20 });
		expect(resized).not.toBeNull();
		expect(resized!.wasResized).toBe(true);
		expect({ originalWidth: resized!.originalWidth, originalHeight: resized!.originalHeight }).toEqual({
			originalWidth: 20,
			originalHeight: 40,
		});
		expect({ width: resized!.width, height: resized!.height }).toEqual({ width: 10, height: 20 });
		const resizedPng = await convertImageBytesToPng(Buffer.from(resized!.data, "base64"));
		expect(resizedPng).not.toBeNull();
		const decodedResized = decodeRgbaPng(resizedPng!);
		expect({ width: decodedResized.width, height: decodedResized.height }).toEqual({ width: 10, height: 20 });
		expectTopRightRed(decodedResized);
	});

	it("prefers lossless PNG with alpha when a resized transparent PNG fits the byte budget", async () => {
		const transparentPng = encodeSolidPng(300, 200, [40, 120, 200, 0]);
		const resized = await resizeImage(transparentPng, "image/png", {
			maxWidth: 150,
			maxHeight: 150,
			maxBytes: 1024 * 1024,
		});

		expect(resized).not.toBeNull();
		expect(resized!.wasResized).toBe(true);
		expect(resized!.mimeType).toBe("image/png");
		const decoded = decodeRgbaPng(Buffer.from(resized!.data, "base64"));
		expect(decoded.data[3]).toBe(0);
	});

	it("retains a still-image fallback when an animated GIF exceeds limits", async () => {
		const animatedGif = encodeAnimatedGif(80, 40);
		const passthrough = await resizeImage(animatedGif, "image/gif", { maxWidth: 200, maxHeight: 200 });
		expect(passthrough).not.toBeNull();
		expect(passthrough!.wasResized).toBe(false);
		expect(passthrough!.mimeType).toBe("image/gif");

		const resized = await resizeImage(animatedGif, "image/gif", { maxWidth: 40, maxHeight: 40 });
		expect(resized).not.toBeNull();
		expect(resized!.wasResized).toBe(true);
		expect(resized!.mimeType).toBe("image/png");
		expect(resized!.data).not.toBe(animatedGif.toString("base64"));
		expect({ width: resized!.width, height: resized!.height }).toEqual({ width: 40, height: 20 });
		const decodedStill = decodeRgbaPng(Buffer.from(resized!.data, "base64"));
		expect({ width: decodedStill.width, height: decodedStill.height }).toEqual({ width: 40, height: 20 });
		// Frame 0 of encodeAnimatedGif is solid red [255, 0, 0, 255].
		expect(decodedStill.data[0]).toBeGreaterThan(200);
		expect(decodedStill.data[1]).toBeLessThan(50);
		expect(decodedStill.data[2]).toBeLessThan(50);
	});

	it("passes through an in-limit WebP", async () => {
		const result = await resizeImage(imageBytes(TINY_WEBP), "image/webp", {
			maxWidth: 100,
			maxHeight: 100,
			maxBytes: 1024 * 1024,
		});

		expect(result).toEqual({
			data: TINY_WEBP,
			mimeType: "image/webp",
			originalWidth: 1,
			originalHeight: 1,
			width: 1,
			height: 1,
			wasResized: false,
		});
	});

	it("resizes an oversized static WebP within limits", async () => {
		const tinyWebp = imageBytes(TINY_WEBP);
		const paddedWebp = Buffer.alloc(4096);
		Buffer.from(tinyWebp).copy(paddedWebp);
		paddedWebp.writeUInt32LE(paddedWebp.length - 8, 4);
		paddedWebp.write("JUNK", tinyWebp.length);
		paddedWebp.writeUInt32LE(paddedWebp.length - tinyWebp.length - 8, tinyWebp.length + 4);

		const result = await resizeImage(paddedWebp, "image/webp", {
			maxWidth: 100,
			maxHeight: 100,
			maxBytes: 512,
		});

		expect(result).not.toBeNull();
		expect(result!.wasResized).toBe(true);
		expect(result!.originalWidth).toBe(1);
		expect(result!.originalHeight).toBe(1);
		expect(result!.data.length).toBeLessThan(512);
	});

	it("fails cleanly when WebP exceeds the byte limit", async () => {
		const result = await resizeImage(imageBytes(TINY_WEBP), "image/webp", {
			maxWidth: 100,
			maxHeight: 100,
			maxBytes: 1,
		});

		expect(result).toBeNull();
	});

	it("rejects malformed WebP input", async () => {
		const result = await resizeImage(Buffer.from("not a webp"), "image/webp");
		expect(result).toBeNull();
	});
});

describe("formatDimensionNote", () => {
	it("should return undefined for non-resized images", () => {
		const note = formatDimensionNote({
			data: "",
			mimeType: "image/png",
			originalWidth: 100,
			originalHeight: 100,
			width: 100,
			height: 100,
			wasResized: false,
		});
		expect(note).toBeUndefined();
	});

	it("should return formatted note for resized images", () => {
		const note = formatDimensionNote({
			data: "",
			mimeType: "image/png",
			originalWidth: 2000,
			originalHeight: 1000,
			width: 1000,
			height: 500,
			wasResized: true,
		});
		expect(note).toContain("original 2000x1000");
		expect(note).toContain("displayed at 1000x500");
		expect(note).toContain("2.00"); // scale factor
	});
});
