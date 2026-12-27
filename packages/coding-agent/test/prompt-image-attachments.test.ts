import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	RPC_CONVERSATION_INPUT_IMAGE_DATA_MAX_UTF8_BYTES,
	RPC_CONVERSATION_INPUT_IMAGES_MAX_UTF8_BYTES,
	RPC_CONVERSATION_INPUT_MAX_IMAGES,
} from "@hansjm10/volt-protocol/wire-limits";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { normalizeClientInputPayload } from "../src/core/session-entry-codec.ts";
import {
	collectPromptImageAttachments,
	extractPathTokens,
	mayAttachImages,
} from "../src/modes/interactive/prompt-image-attachments.ts";
import { convertImageBytesToPng } from "../src/utils/image-convert.ts";
import { decodeRgbaPng, encodeNoiseJpeg, encodeNoisePng } from "./utilities/test-images.ts";

async function decodeImageDimensions(base64Data: string): Promise<{ width: number; height: number }> {
	const png = await convertImageBytesToPng(Buffer.from(base64Data, "base64"));
	expect(png).not.toBeNull();
	const decoded = decodeRgbaPng(png!);
	return { width: decoded.width, height: decoded.height };
}

// Small 2x2 red PNG image (base64) - generated with ImageMagick
const TINY_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACAQMAAABIeJ9nAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGUExURf8AAP///0EdNBEAAAABYktHRAH/Ai3eAAAAB3RJTUUH6gEOADM5Ddoh/wAAAAxJREFUCNdjYGBgAAAABAABJzQnCgAAACV0RVh0ZGF0ZTpjcmVhdGUAMjAyNi0wMS0xNFQwMDo1MTo1NyswMDowMOnKzHgAAAAldEVYdGRhdGU6bW9kaWZ5ADIwMjYtMDEtMTRUMDA6NTE6NTcrMDA6MDCYl3TEAAAAKHRFWHRkYXRlOnRpbWVzdGFtcAAyMDI2LTAxLTE0VDAwOjUxOjU3KzAwOjAwz4JVGwAAAABJRU5ErkJggg==";

// Small 2x2 blue JPEG image (base64) - generated with ImageMagick
const TINY_JPEG =
	"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAACAAIDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAGCf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AD3VTB3/2Q==";

const TINY_GIF = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
const TINY_WEBP = "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";

const visionModel = { input: ["text", "image"] as ("text" | "image")[] };
const textOnlyModel = { input: ["text"] as ("text" | "image")[] };

let dir: string;
let noisyPng: Buffer;
let noisyJpeg: Buffer;

beforeAll(async () => {
	dir = await mkdtemp(path.join(os.tmpdir(), "volt-prompt-images-"));
	await writeFile(path.join(dir, "shot.png"), Buffer.from(TINY_PNG, "base64"));
	await writeFile(path.join(dir, "with space.png"), Buffer.from(TINY_PNG, "base64"));
	await writeFile(path.join(dir, "photo.jpeg"), Buffer.from(TINY_JPEG, "base64"));
	await writeFile(path.join(dir, "notes.txt"), "just text");
	await writeFile(path.join(dir, "fake.png"), "not actually an image");
	await writeFile(path.join(dir, "empty.png"), "");

	// Deterministic, poorly compressible pixels reproduce a screenshot that is
	// within the dimension limits but exceeds the prompt's base64 byte budget.
	noisyPng = encodeNoisePng(800, 600);
	noisyJpeg = await encodeNoiseJpeg(800, 600, 80);
	await writeFile(path.join(dir, "large.png"), noisyPng);
	await writeFile(path.join(dir, "large.jpeg"), noisyJpeg);
	await writeFile(path.join(dir, "large-copy.jpeg"), noisyJpeg);

	// A valid 1x1 WebP with a large ancillary chunk: static WebP is resized natively.
	const tinyWebp = Buffer.from(TINY_WEBP, "base64");
	const largeWebp = Buffer.alloc((RPC_CONVERSATION_INPUT_IMAGE_DATA_MAX_UTF8_BYTES * 3) / 4 + 64);
	tinyWebp.copy(largeWebp);
	largeWebp.writeUInt32LE(largeWebp.length - 8, 4);
	largeWebp.write("JUNK", tinyWebp.length);
	largeWebp.writeUInt32LE(largeWebp.length - tinyWebp.length - 8, tinyWebp.length + 4);
	await writeFile(path.join(dir, "large.webp"), largeWebp);

	// Valid PNG header with truncated IDAT body: passes MIME sniffing but fails decode/resize.
	await writeFile(path.join(dir, "corrupt.png"), noisyPng.subarray(0, 48));
});

afterAll(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe("extractPathTokens", () => {
	it("splits bare tokens on whitespace", () => {
		expect(extractPathTokens("describe shot.png please")).toEqual(["describe", "shot.png", "please"]);
	});

	it("keeps double-quoted segments with spaces as one token", () => {
		expect(extractPathTokens('look at "/tmp/my shot.png" now')).toEqual(["look", "at", "/tmp/my shot.png", "now"]);
	});

	it("keeps single-quoted segments as one token", () => {
		expect(extractPathTokens("see '/tmp/a b.png'")).toEqual(["see", "/tmp/a b.png"]);
	});

	it("strips the @ prefix from mentions", () => {
		expect(extractPathTokens("check @src/foo.png")).toEqual(["check", "src/foo.png"]);
	});

	it("handles @-prefixed quoted mentions", () => {
		expect(extractPathTokens('check @"my dir/a b.png" ok')).toEqual(["check", "my dir/a b.png", "ok"]);
	});

	it("treats an unterminated quote as a bare token", () => {
		expect(extractPathTokens('hello "world')).toEqual(["hello", '"world']);
	});
});

describe("#1896: pasted pictures in the middle of a token", () => {
	let first: string;
	let second: string;
	let third: string;
	let fourth: string;
	let foreign: string;
	let otherScratch: string;
	let pastedImagePaths: Set<string>;

	beforeAll(async () => {
		const parent = await mkdtemp(path.join(dir, "temp [folder] "));
		async function picture(folder: string, extension: string, data: string): Promise<string> {
			const directory = path.join(parent, folder);
			await mkdir(directory);
			const file = path.join(directory, `image.${extension}`);
			await writeFile(file, Buffer.from(data, "base64"));
			return file;
		}
		first = await picture("volt-clipboard-Ab12Cd", "png", TINY_PNG);
		second = await picture("volt-clipboard-Ef34Gh", "jpg", TINY_JPEG);
		third = await picture("volt-clipboard-Ij56Kl", "gif", TINY_GIF);
		fourth = await picture("volt-clipboard-Mn78Op", "webp", TINY_WEBP);
		foreign = await picture("volt-clipboard-Ab12Ce", "png", TINY_PNG);
		otherScratch = await picture("volt-editor-Ab12Cd", "png", TINY_PNG);
		pastedImagePaths = new Set([fourth, third, second, first]);
	});

	it("finds adjacent pasted paths even when no word looks like an image", async () => {
		const text = `before${first}${second}after`;
		expect(mayAttachImages(text)).toBe(false);
		expect(mayAttachImages(text, pastedImagePaths)).toBe(true);
		const result = await collectPromptImageAttachments(text, dir, visionModel, pastedImagePaths);
		expect(result?.attachedPaths).toEqual([first, second]);
		expect(result?.images.map((image) => image.data)).toEqual([TINY_PNG, TINY_JPEG]);
	});

	it("merges paste groups with ordinary references at their first eligible positions", async () => {
		const text = `shot.png (${first}${second}) @"with space.png" ${third}${fourth}again photo.jpeg "${first}" @shot.png`;
		const result = await collectPromptImageAttachments(text, dir, visionModel, pastedImagePaths);
		expect(result?.attachedPaths).toEqual([
			path.join(dir, "shot.png"),
			first,
			second,
			path.join(dir, "with space.png"),
			third,
			fourth,
			path.join(dir, "photo.jpeg"),
		]);
	});

	it("does not promote adjoining filenames, foreign pastes or other scratch files to attachments", async () => {
		const text = `see${foreign}here (${otherScratch}) shot.png${first}photo.jpeg`;
		const result = await collectPromptImageAttachments(text, dir, visionModel, pastedImagePaths);
		expect(result?.attachedPaths).toEqual([first]);
		const named = await collectPromptImageAttachments(
			`${text} shot.png "${foreign}"`,
			dir,
			visionModel,
			pastedImagePaths,
		);
		expect(named?.attachedPaths).toEqual([first, path.join(dir, "shot.png"), foreign]);
	});

	it("leaves embedded pastes as plain text for a text-only model", async () => {
		expect(await collectPromptImageAttachments(`(${first})`, dir, textOnlyModel, pastedImagePaths)).toBeNull();
	});
});

describe("collectPromptImageAttachments", () => {
	it("returns null for models without image support", async () => {
		const text = `describe ${dir}/shot.png`;
		expect(await collectPromptImageAttachments(text, dir, textOnlyModel)).toBeNull();
		expect(await collectPromptImageAttachments(text, dir, undefined)).toBeNull();
	});

	it("attaches an absolute image path for vision models", async () => {
		const result = await collectPromptImageAttachments(`describe ${dir}/shot.png please`, dir, visionModel);
		expect(result).not.toBeNull();
		expect(result!.images).toHaveLength(1);
		expect(result!.images[0].type).toBe("image");
		expect(result!.images[0].mimeType).toBe("image/png");
		expect(result!.attachedPaths).toEqual([path.join(dir, "shot.png")]);
	});

	it("attaches relative paths resolved from cwd", async () => {
		const result = await collectPromptImageAttachments("describe shot.png", dir, visionModel);
		expect(result).not.toBeNull();
		expect(result!.attachedPaths).toEqual([path.join(dir, "shot.png")]);
	});

	it("attaches @-mentioned paths", async () => {
		const result = await collectPromptImageAttachments(`check @${dir}/photo.jpeg`, dir, visionModel);
		expect(result).not.toBeNull();
		expect(result!.images[0].mimeType).toBe("image/jpeg");
	});

	it("attaches quoted paths containing spaces", async () => {
		const result = await collectPromptImageAttachments(`look at "${dir}/with space.png"`, dir, visionModel);
		expect(result).not.toBeNull();
		expect(result!.attachedPaths).toEqual([path.join(dir, "with space.png")]);
	});

	it("expands tilde paths", async () => {
		const fileName = `volt-prompt-images-test-${process.pid}.png`;
		const homePath = path.join(os.homedir(), fileName);
		await writeFile(homePath, Buffer.from(TINY_PNG, "base64"));
		try {
			const result = await collectPromptImageAttachments(`describe ~/${fileName}`, dir, visionModel);
			expect(result).not.toBeNull();
			expect(result!.attachedPaths).toEqual([homePath]);
		} finally {
			await rm(homePath, { force: true });
		}
	});

	it("ignores nonexistent files", async () => {
		expect(await collectPromptImageAttachments(`describe ${dir}/missing.png`, dir, visionModel)).toBeNull();
	});

	it("ignores non-image and mislabeled files", async () => {
		expect(await collectPromptImageAttachments(`read ${dir}/notes.txt`, dir, visionModel)).toBeNull();
		expect(await collectPromptImageAttachments(`see ${dir}/fake.png`, dir, visionModel)).toBeNull();
		expect(await collectPromptImageAttachments(`see ${dir}/empty.png`, dir, visionModel)).toBeNull();
	});

	it("ignores plain prose without path-like tokens", async () => {
		expect(await collectPromptImageAttachments("hello there, how are you today?", dir, visionModel)).toBeNull();
	});

	it("dedupes repeated paths", async () => {
		const result = await collectPromptImageAttachments(
			`compare ${dir}/shot.png with shot.png and @${dir}/shot.png`,
			dir,
			visionModel,
		);
		expect(result).not.toBeNull();
		expect(result!.images).toHaveLength(1);
	});

	it("resizes screenshots to the prompt's base64 byte limit", async () => {
		expect(noisyPng.toString("base64").length).toBeGreaterThan(RPC_CONVERSATION_INPUT_IMAGE_DATA_MAX_UTF8_BYTES);
		const message = "describe large.png";
		const result = await collectPromptImageAttachments(message, dir, visionModel);
		expect(result?.attachedPaths).toEqual([path.join(dir, "large.png")]);
		expect(result?.failedPaths).toEqual([]);
		expect(result?.images).toHaveLength(1);
		const attachment = result!.images[0];
		expect(Buffer.byteLength(attachment.data, "utf8")).toBeLessThanOrEqual(
			RPC_CONVERSATION_INPUT_IMAGE_DATA_MAX_UTF8_BYTES,
		);
		expect(await decodeImageDimensions(attachment.data)).toEqual({ width: 800, height: 600 });
		expect(() => normalizeClientInputPayload("prompt", { message, images: result!.images })).not.toThrow();
	});

	it("fits multiple images within the combined budget even when each already fits individually", async () => {
		const encodedBytes = noisyJpeg.toString("base64").length;
		expect(encodedBytes).toBeLessThanOrEqual(RPC_CONVERSATION_INPUT_IMAGE_DATA_MAX_UTF8_BYTES);
		expect(encodedBytes * 2).toBeGreaterThan(RPC_CONVERSATION_INPUT_IMAGES_MAX_UTF8_BYTES);
		const message = "compare large.jpeg large-copy.jpeg";
		const result = await collectPromptImageAttachments(message, dir, visionModel);
		expect(result?.attachedPaths).toEqual([path.join(dir, "large.jpeg"), path.join(dir, "large-copy.jpeg")]);
		expect(result?.failedPaths).toEqual([]);
		expect(result?.images).toHaveLength(2);
		let totalBytes = 0;
		for (const image of result!.images) {
			const dataBytes = Buffer.byteLength(image.data, "utf8");
			expect(dataBytes).toBeLessThanOrEqual(RPC_CONVERSATION_INPUT_IMAGE_DATA_MAX_UTF8_BYTES);
			totalBytes += dataBytes + Buffer.byteLength(image.mimeType, "utf8");
			expect(await decodeImageDimensions(image.data)).toEqual({ width: 800, height: 600 });
		}
		expect(totalBytes).toBeLessThanOrEqual(RPC_CONVERSATION_INPUT_IMAGES_MAX_UTF8_BYTES);
		for (const command of ["prompt", "steer", "follow_up"] as const) {
			expect(() => normalizeClientInputPayload(command, { message, images: result!.images })).not.toThrow();
		}
	});

	it.each(["large.jpeg shot.png", "shot.png large.jpeg"])(
		"keeps images unchanged when their combined size already fits: %s",
		async (message) => {
			const result = await collectPromptImageAttachments(message, dir, visionModel);
			expect(result?.failedPaths).toEqual([]);
			expect(result?.images).toHaveLength(2);
			expect(result!.images.map((image) => image.data)).toEqual(
				message.startsWith("large.jpeg")
					? [noisyJpeg.toString("base64"), TINY_PNG]
					: [TINY_PNG, noisyJpeg.toString("base64")],
			);
			expect(() => normalizeClientInputPayload("prompt", { message, images: result!.images })).not.toThrow();
		},
	);

	it("resizes oversized static WebP attachments natively", async () => {
		const message = "inspect large.webp";
		const result = await collectPromptImageAttachments(message, dir, visionModel);
		expect(result?.failedPaths).toEqual([]);
		expect(result?.attachedPaths).toEqual([path.join(dir, "large.webp")]);
		expect(result?.images).toHaveLength(1);
		expect(Buffer.byteLength(result!.images[0].data, "utf8")).toBeLessThanOrEqual(
			RPC_CONVERSATION_INPUT_IMAGE_DATA_MAX_UTF8_BYTES,
		);
		expect(() => normalizeClientInputPayload("prompt", { message, images: result!.images })).not.toThrow();
	});

	it("reports an image that cannot fit without blocking other attachments", async () => {
		const message = "compare corrupt.png shot.png";
		const result = await collectPromptImageAttachments(message, dir, visionModel);
		expect(result?.failedPaths).toEqual([path.join(dir, "corrupt.png")]);
		expect(result?.attachedPaths).toEqual([path.join(dir, "shot.png")]);
		expect(result?.images).toEqual([{ type: "image", mimeType: "image/png", data: TINY_PNG }]);
		expect(() => normalizeClientInputPayload("prompt", { message, images: result!.images })).not.toThrow();
	});

	it("caps the number of attachments at the protocol limit and reports the overflow", async () => {
		const capDir = await mkdtemp(path.join(os.tmpdir(), "volt-prompt-images-cap-"));
		try {
			const names: string[] = [];
			for (let i = 0; i < RPC_CONVERSATION_INPUT_MAX_IMAGES + 2; i++) {
				const name = `img-${String(i).padStart(2, "0")}.png`;
				await writeFile(path.join(capDir, name), Buffer.from(TINY_PNG, "base64"));
				names.push(name);
			}
			const result = await collectPromptImageAttachments(names.join(" "), capDir, visionModel);
			expect(result).not.toBeNull();
			expect(result!.images).toHaveLength(RPC_CONVERSATION_INPUT_MAX_IMAGES);
			expect(result!.cappedPaths).toEqual(
				names.slice(RPC_CONVERSATION_INPUT_MAX_IMAGES).map((name) => path.join(capDir, name)),
			);
			expect(() =>
				normalizeClientInputPayload("prompt", { message: names.join(" "), images: result!.images }),
			).not.toThrow();
		} finally {
			await rm(capDir, { recursive: true, force: true });
		}
	});
});
