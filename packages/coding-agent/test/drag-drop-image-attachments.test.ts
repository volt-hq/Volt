import { mkdtemp, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { getKeybindings, setKeybindings } from "@hansjm10/volt-tui";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { initTheme } from "../src/core/theme/runtime.ts";
import { ImageAttachmentStrip } from "../src/modes/interactive/components/image-attachment-strip.ts";
import {
	DraftImageStore,
	parseDroppedPathTokens,
	resolveDroppedImageFiles,
} from "../src/modes/interactive/draft-image-attachments.ts";
import {
	collectPromptImageAttachments,
	MAX_PROMPT_IMAGE_ATTACHMENTS,
	mayAttachImages,
} from "../src/modes/interactive/prompt-image-attachments.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const TINY_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACAQMAAABIeJ9nAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGUExURf8AAP///0EdNBEAAAABYktHRAH/Ai3eAAAAB3RJTUUH6gEOADM5Ddoh/wAAAAxJREFUCNdjYGBgAAAABAABJzQnCgAAACV0RVh0ZGF0ZTpjcmVhdGUAMjAyNi0wMS0xNFQwMDo1MTo1NyswMDowMOnKzHgAAAAldEVYdGRhdGU6bW9kaWZ5ADIwMjYtMDEtMTRUMDA6NTE6NTcrMDA6MDCYl3TEAAAAKHRFWHRkYXRlOnRpbWVzdGFtcAAyMDI2LTAxLTE0VDAwOjUxOjU3KzAwOjAwz4JVGwAAAABJRU5ErkJggg==";

const TINY_JPEG =
	"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAACAAIDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAGCf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AD3VTB3/2Q==";

const TINY_WEBP = "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";

const visionModel = { input: ["text", "image"] as ("text" | "image")[] };

let dir: string;
let pngPath: string;
let spacedPngPath: string;
let jpegPath: string;
let webpPath: string;
let textPath: string;
let fakePngPath: string;

beforeAll(async () => {
	dir = await mkdtemp(path.join(os.tmpdir(), "volt-drag-drop-"));
	pngPath = path.join(dir, "shot.png");
	spacedPngPath = path.join(dir, "my photo (1).png");
	jpegPath = path.join(dir, "pic.jpg");
	webpPath = path.join(dir, "clip.webp");
	textPath = path.join(dir, "notes.txt");
	fakePngPath = path.join(dir, "fake.png");

	await writeFile(pngPath, Buffer.from(TINY_PNG, "base64"));
	await writeFile(spacedPngPath, Buffer.from(TINY_PNG, "base64"));
	await writeFile(jpegPath, Buffer.from(TINY_JPEG, "base64"));
	await writeFile(webpPath, Buffer.from(TINY_WEBP, "base64"));
	await writeFile(textPath, "hello world");
	await writeFile(fakePngPath, "not actually an image");
});

afterAll(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe("parseDroppedPathTokens", () => {
	it("parses PowerShell drag-drop syntax and quoted paths", () => {
		expect(parseDroppedPathTokens(`& 'C:\\Users\\me\\my photo.png'`)).toEqual(["C:\\Users\\me\\my photo.png"]);
		expect(parseDroppedPathTokens(`& "C:\\Users\\me\\my photo.png"`)).toEqual(["C:\\Users\\me\\my photo.png"]);
		expect(parseDroppedPathTokens(`'C:\\Users\\it''s.png'`)).toEqual(["C:\\Users\\it's.png"]);
	});

	it("unescapes POSIX backslash escapes while preserving Windows backslashes", () => {
		expect(parseDroppedPathTokens("/Users/me/My\\ Photo\\ \\(1\\).png")).toEqual(["/Users/me/My Photo (1).png"]);
		expect(parseDroppedPathTokens("C:\\Users\\me\\shot.png")).toEqual(["C:\\Users\\me\\shot.png"]);
	});

	it("parses multiple space- or newline-separated paths", () => {
		expect(parseDroppedPathTokens(`"${pngPath}" '${jpegPath}'`)).toEqual([pngPath, jpegPath]);
		expect(parseDroppedPathTokens(`${pngPath}\n${webpPath}`)).toEqual([pngPath, webpPath]);
	});

	it("rejects empty strings and unterminated quotes", () => {
		expect(parseDroppedPathTokens("   ")).toBeNull();
		expect(parseDroppedPathTokens('"/tmp/unclosed.png')).toBeNull();
	});
});

describe("resolveDroppedImageFiles", () => {
	it("resolves single and multi-file drops across PNG, JPEG, and WebP", () => {
		const single = resolveDroppedImageFiles(`"${spacedPngPath}"`, dir);
		expect(single).toHaveLength(1);
		expect(single![0]).toMatchObject({
			filePath: spacedPngPath,
			label: "my photo (1).png",
			mimeType: "image/png",
		});

		const multi = resolveDroppedImageFiles(`& '${spacedPngPath}' "${jpegPath}"\n${webpPath}`, dir);
		expect(multi?.map((file) => [file.filePath, file.mimeType])).toEqual([
			[spacedPngPath, "image/png"],
			[jpegPath, "image/jpeg"],
			[webpPath, "image/webp"],
		]);
	});

	it("resolves file:// URIs and single unquoted paths with spaces", () => {
		const uri = pathToFileURL(spacedPngPath).href;
		const fromUri = resolveDroppedImageFiles(uri, dir);
		expect(fromUri?.map((file) => file.filePath)).toEqual([spacedPngPath]);

		const fromUnquoted = resolveDroppedImageFiles(spacedPngPath, dir);
		expect(fromUnquoted?.map((file) => file.filePath)).toEqual([spacedPngPath]);

		const fromMultiLineUnquoted = resolveDroppedImageFiles(`${spacedPngPath}\n${jpegPath}`, dir);
		expect(fromMultiLineUnquoted?.map((file) => file.filePath)).toEqual([spacedPngPath, jpegPath]);
	});

	it("returns null for prose, URLs, non-images, mislabeled images, or mixed drops", () => {
		expect(resolveDroppedImageFiles(`look at ${pngPath}`, dir)).toBeNull();
		expect(resolveDroppedImageFiles("https://example.com/image.png", dir)).toBeNull();
		expect(resolveDroppedImageFiles(textPath, dir)).toBeNull();
		expect(resolveDroppedImageFiles(fakePngPath, dir)).toBeNull();
		expect(resolveDroppedImageFiles(`${pngPath} ${textPath}`, dir)).toBeNull();
		expect(resolveDroppedImageFiles(path.join(dir, "missing.png"), dir)).toBeNull();
	});
});

describe("DraftImageStore and prompt attachment collection", () => {
	it("tracks active markers in text order and survives delete + undo", () => {
		const store = new DraftImageStore();
		const first = store.addFile({ filePath: pngPath, label: "shot.png", mimeType: "image/png", sizeBytes: 100 });
		const second = store.addFile({ filePath: jpegPath, label: "pic.jpg", mimeType: "image/jpeg", sizeBytes: 80 });

		expect(first.marker).toBe("[Image #1]");
		expect(second.marker).toBe("[Image #2]");
		expect(store.activeInText("compare [Image #2] with [Image #1]").map((a) => a.id)).toEqual([2, 1]);

		// Deleting #2 hides it from active list, while undo brings it back.
		expect(store.activeInText("compare with [Image #1]").map((a) => a.id)).toEqual([1]);
		expect(store.activeInText("compare [Image #2] with [Image #1]").map((a) => a.id)).toEqual([2, 1]);
	});

	it("expands markers to paths in a single pass for text-only models", () => {
		const store = new DraftImageStore();
		store.addFile({ filePath: spacedPngPath, label: "my photo (1).png", mimeType: "image/png", sizeBytes: 100 });
		const dollarPath = path.join(dir, "$special.png");
		store.addFile({ filePath: dollarPath, label: "$special.png", mimeType: "image/png", sizeBytes: 100 });

		const expanded = store.expandMarkersToPaths("check [Image #1] and [Image #2]");
		expect(expanded).toBe(`check "${spacedPngPath}" and ${dollarPath}`);
	});

	it("collects draft markers and ordinary paths in prompt order", async () => {
		const store = new DraftImageStore();
		store.addFile({ filePath: jpegPath, label: "pic.jpg", mimeType: "image/jpeg", sizeBytes: 80 });
		const memoryImage = store.addMemoryImage(
			{ type: "image", mimeType: "image/png", data: TINY_PNG },
			"restored.png",
		);

		const text = `first ${pngPath} then [Image #1] and ${memoryImage.marker}`;
		const snapshot = store.snapshotForText(text);
		expect(mayAttachImages(text, undefined, snapshot)).toBe(true);

		const result = await collectPromptImageAttachments(text, dir, visionModel, undefined, snapshot);
		expect(result).not.toBeNull();
		expect(result!.images).toHaveLength(3);
		expect(result!.images.map((img) => img.mimeType)).toEqual(["image/png", "image/jpeg", "image/png"]);
		expect(result!.attachedPaths).toEqual([pngPath, jpegPath, "restored.png"]);
	});

	it("reports deleted draft files in failedPaths without blocking valid ones", async () => {
		const store = new DraftImageStore();
		const gonePath = path.join(dir, "deleted-after-drop.png");
		store.addFile({ filePath: gonePath, label: "deleted-after-drop.png", mimeType: "image/png", sizeBytes: 50 });
		store.addFile({ filePath: pngPath, label: "shot.png", mimeType: "image/png", sizeBytes: 50 });

		const text = "inspect [Image #1] and [Image #2]";
		const result = await collectPromptImageAttachments(
			text,
			dir,
			visionModel,
			undefined,
			store.snapshotForText(text),
		);
		expect(result?.failedPaths).toEqual([gonePath]);
		expect(result?.attachedPaths).toEqual([pngPath]);
		expect(result?.images).toHaveLength(1);
	});
});

describe("ImageAttachmentStrip", () => {
	const previousBindings = getKeybindings();

	beforeEach(() => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());
	});

	afterEach(() => {
		setKeybindings(previousBindings);
	});

	it("renders empty when no attachments are active or hidden", () => {
		const strip = new ImageAttachmentStrip({ getAttachments: () => [] });
		expect(strip.hasAttachments()).toBe(false);
		expect(strip.render(80).lines).toEqual([]);

		const hidden = new ImageAttachmentStrip({
			getAttachments: () => [
				{ id: 1, marker: "[Image #1]", label: "shot.png", mimeType: "image/png", sizeBytes: 1200 },
			],
			isVisible: () => false,
		});
		expect(hidden.hasAttachments()).toBe(false);
		expect(hidden.render(80).lines).toEqual([]);
	});

	it("renders attachment chips with dimensions, inspect hint, and max warning", () => {
		const strip = new ImageAttachmentStrip({
			getAttachments: () => [
				{
					id: 1,
					marker: "[Image #1]",
					label: "shot.png",
					mimeType: "image/png",
					sizeBytes: 2048,
					dimensions: { widthPx: 1280, heightPx: 720 },
				},
				{ id: 2, marker: "[Image #2]", label: "pic.jpg", mimeType: "image/jpeg", sizeBytes: 4096 },
			],
		});
		const text = strip
			.render(100)
			.lines.map((line) => stripAnsi(line))
			.join("\n");
		expect(text).toContain("[Image #1] shot.png (1280×720)");
		expect(text).toContain("[Image #2] pic.jpg (4 KB)");
		expect(text).toContain("to inspect");

		const many = Array.from({ length: MAX_PROMPT_IMAGE_ATTACHMENTS + 1 }, (_, index) => ({
			id: index + 1,
			marker: `[Image #${index + 1}]`,
			label: `img-${index + 1}.png`,
			mimeType: "image/png",
			sizeBytes: 1024,
		}));
		const cappedStrip = new ImageAttachmentStrip({ getAttachments: () => many });
		const cappedLines = cappedStrip.render(120).lines.map((line) => stripAnsi(line));
		expect(cappedLines.length).toBeGreaterThan(0);
		expect(cappedLines.length).toBeLessThanOrEqual(3);
	});
});
