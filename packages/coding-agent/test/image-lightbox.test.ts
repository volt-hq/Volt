import { mkdtemp, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ProjectedEntry } from "@hansjm10/volt-protocol";
import {
	getCapabilities,
	getKeybindings,
	resetCapabilitiesCache,
	setCapabilities,
	setKeybindings,
} from "@hansjm10/volt-tui";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { initTheme } from "../src/core/theme/runtime.ts";
import { collectLightboxImages, ImageLightbox } from "../src/modes/interactive/components/image-lightbox.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { encodeNoisePng } from "./utilities/test-images.ts";

const TINY_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACAQMAAABIeJ9nAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGUExURf8AAP///0EdNBEAAAABYktHRAH/Ai3eAAAAB3RJTUUH6gEOADM5Ddoh/wAAAAxJREFUCNdjYGBgAAAABAABJzQnCgAAACV0RVh0ZGF0ZTpjcmVhdGUAMjAyNi0wMS0xNFQwMDo1MTo1NyswMDowMOnKzHgAAAAldEVYdGRhdGU6bW9kaWZ5ADIwMjYtMDEtMTRUMDA6NTE6NTcrMDA6MDCYl3TEAAAAKHRFWHRkYXRlOnRpbWVzdGFtcAAyMDI2LTAxLTE0VDAwOjUxOjU3KzAwOjAwz4JVGwAAAABJRU5ErkJggg==";

const TINY_JPEG =
	"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAACAAIDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAGCf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AD3VTB3/2Q==";

let dir: string;
let draftPath: string;

beforeAll(async () => {
	dir = await mkdtemp(path.join(os.tmpdir(), "volt-lightbox-"));
	draftPath = path.join(dir, "draft.png");
	await writeFile(draftPath, Buffer.from(TINY_PNG, "base64"));
});

afterAll(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe("collectLightboxImages", () => {
	it("collects user images, tool result images, and draft attachments in chronological order", () => {
		const entries: ProjectedEntry[] = [
			{
				ordinal: 1,
				id: "u1",
				parentId: null,
				type: "message",
				timestamp: "2026-01-01T00:00:00.000Z",
				payload: {
					message: {
						role: "user",
						content: [
							{ type: "text", text: "see [Image #1]" },
							{ type: "image", mimeType: "image/png", data: TINY_PNG },
						],
						timestamp: 1,
					},
				},
			},
			{
				ordinal: 2,
				id: "t1",
				parentId: "u1",
				type: "message",
				timestamp: "2026-01-01T00:00:01.000Z",
				payload: {
					message: {
						role: "toolResult",
						toolCallId: "call-1",
						toolName: "read",
						content: [{ type: "image", mimeType: "image/jpeg", data: TINY_JPEG }],
						isError: false,
						timestamp: 2,
					},
				},
				view: {
					role: "tool",
					text: "read logo.jpg",
					truncated: false,
					toolCallId: "call-1",
					toolName: "read",
					status: "completed",
					presentation: { title: "read logo.jpg" },
				},
			},
		];

		const items = collectLightboxImages(entries, [
			{
				id: 1,
				marker: "[Image #1]",
				label: "draft.png",
				mimeType: "image/png",
				filePath: draftPath,
				sizeBytes: 120,
			},
		]);

		expect(items.map((item) => item.label)).toEqual([
			"User message",
			"read logo.jpg",
			"[Image #1] draft.png (draft)",
		]);
		expect(items.map((item) => item.mimeType)).toEqual(["image/png", "image/jpeg", "image/png"]);
	});
});

describe("ImageLightbox", () => {
	const previousBindings = getKeybindings();

	beforeEach(() => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());
	});

	afterEach(() => {
		setKeybindings(previousBindings);
		resetCapabilitiesCache();
	});

	it("renders high-quality placements centered inside the overlay border", () => {
		setCapabilities({ ...getCapabilities(), images: "kitty", trueColor: true });
		const lightbox = new ImageLightbox({
			items: [
				{ label: "first.png", mimeType: "image/png", data: TINY_PNG },
				{ label: "second.jpg", mimeType: "image/jpeg", data: TINY_JPEG },
			],
			getMaxHeight: () => 20,
			requestRender: vi.fn(),
			onClose: vi.fn(),
		});

		expect(lightbox.currentIndex).toBe(1);
		const frame = lightbox.render(180);
		const plain = frame.lines.map((line) => stripAnsi(line));
		expect(plain[0]).toContain("Image 2/2 · second.jpg");
		expect(plain[1]).toContain("image/jpeg");
		expect(plain[1]).toContain("High quality");
		// Border adapts tightly to the image and chrome instead of spanning the full 180-column viewport.
		expect(plain[0]!.length).toBeLessThan(80);
		expect(plain.every((line) => line.length === plain[0]!.length)).toBe(true);
		expect(frame.images).toHaveLength(1);
		expect(frame.images[0]!.top).toBe(2);
		expect(frame.images[0]!.left).toBeGreaterThanOrEqual(2);
		expect(String(frame.images[0]!.contentKey)).toContain(":high:");
		lightbox.dispose();
	});

	it("uses truecolor half-block preview when no graphics protocol is available", () => {
		setCapabilities({ ...getCapabilities(), images: null, trueColor: true });
		const lightbox = new ImageLightbox({
			items: [{ label: "shot.png", mimeType: "image/png", data: encodeNoisePng(16, 16) }],
			getMaxHeight: () => 20,
			requestRender: vi.fn(),
			onClose: vi.fn(),
		});

		const frame = lightbox.render(60);
		expect(frame.images).toHaveLength(0);
		const plain = frame.lines.map((line) => stripAnsi(line));
		expect(plain[1]).toContain("Half-block preview");
		expect(frame.lines.some((line) => line.includes("▀") || line.includes("\x1b[48;2;"))).toBe(true);
		lightbox.dispose();
	});

	it("navigates images and closes using configurable keybindings", () => {
		setCapabilities({ ...getCapabilities(), images: null, trueColor: false });
		setKeybindings(
			new KeybindingsManager({
				"app.images.inspect": "alt+y",
			}),
		);
		const requestRender = vi.fn();
		const onClose = vi.fn();
		const lightbox = new ImageLightbox({
			items: [
				{ label: "one.png", mimeType: "image/png", data: TINY_PNG },
				{ label: "two.jpg", mimeType: "image/jpeg", data: TINY_JPEG },
			],
			getMaxHeight: () => 20,
			requestRender,
			onClose,
		});

		expect(lightbox.currentIndex).toBe(1);
		lightbox.handleInput("\x1b[D"); // Left
		expect(lightbox.currentIndex).toBe(0);
		lightbox.handleInput("\x1b[D"); // Wrap around to end
		expect(lightbox.currentIndex).toBe(1);
		lightbox.handleInput("\x1b[C"); // Right wraps to 0
		expect(lightbox.currentIndex).toBe(0);

		// Custom rebinding closes lightbox, while old default Alt+I does not.
		lightbox.handleInput("\x1bi");
		expect(onClose).not.toHaveBeenCalled();
		lightbox.handleInput("\x1by");
		expect(onClose).toHaveBeenCalledTimes(1);
		lightbox.dispose();
	});

	it("loads file-backed draft images lazily and reports missing files cleanly", async () => {
		setCapabilities({ ...getCapabilities(), images: "kitty", trueColor: true });
		let rendered: (() => void) | undefined;
		const waitForRender = () =>
			new Promise<void>((resolve) => {
				rendered = resolve;
			});

		const lightbox = new ImageLightbox({
			items: [
				{ label: "[Image #1] missing.png (draft)", mimeType: "image/png", filePath: path.join(dir, "nope.png") },
				{ label: "[Image #2] draft.png (draft)", mimeType: "image/png", filePath: draftPath },
			],
			getMaxHeight: () => 20,
			requestRender: () => rendered?.(),
			onClose: vi.fn(),
		});

		const pending = waitForRender();
		const initial = lightbox.render(60);
		expect(stripAnsi(initial.lines.join("\n"))).toContain("Loading");
		await pending;

		const loaded = lightbox.render(60);
		expect(loaded.images).toHaveLength(1);
		expect(stripAnsi(loaded.lines[1]!)).toContain("2×2");

		// Switch to missing file and confirm graceful error display.
		lightbox.handleInput("\x1b[D");
		const missingRender = waitForRender();
		lightbox.render(60);
		await missingRender;
		const errored = lightbox.render(60);
		expect(stripAnsi(errored.lines.join("\n"))).toContain("Failed to load image:");
		lightbox.dispose();
	});
});
