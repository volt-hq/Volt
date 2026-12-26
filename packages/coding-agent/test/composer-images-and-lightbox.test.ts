import { mkdtemp, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { emptyLiveFold, type ProjectedEntry } from "@hansjm10/volt-protocol";
import {
	Container,
	resetCapabilitiesCache,
	setCapabilities,
	setKeybindings,
	type TUI,
	visibleWidth,
} from "@hansjm10/volt-tui";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { getMarkdownTheme, initTheme } from "../src/core/theme/runtime.ts";
import { TranscriptRows } from "../src/modes/interactive/client/transcript-rows.ts";
import { type TranscriptSource, TranscriptView } from "../src/modes/interactive/client/transcript-view.ts";
import { AttachmentStripComponent } from "../src/modes/interactive/components/attachment-strip.ts";
import {
	ImageViewerOverlayComponent,
	type InspectableImage,
} from "../src/modes/interactive/components/image-viewer-overlay.ts";
import {
	ComposerImageStore,
	removeImageMarkerFromText,
	sniffImageFileSync,
} from "../src/modes/interactive/composer-images.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const TINY_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACAQMAAABIeJ9nAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGUExURf8AAP///0EdNBEAAAABYktHRAH/Ai3eAAAAB3RJTUUH6gEOADM5Ddoh/wAAAAxJREFUCNdjYGBgAAAABAABJzQnCgAAACV0RVh0ZGF0ZTpjcmVhdGUAMjAyNi0wMS0xNFQwMDo1MTo1NyswMDowMOnKzHgAAAAldEVYdGRhdGU6bW9kaWZ5ADIwMjYtMDEtMTRUMDA6NTE6NTcrMDA6MDCYl3TEAAAAKHRFWHRkYXRlOnRpbWVzdGFtcAAyMDI2LTAxLTE0VDAwOjUxOjU3KzAwOjAwz4JVGwAAAABJRU5ErkJggg==";
const TINY_WEBP = "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";

let tempDir: string;

beforeAll(async () => {
	initTheme("dark");
	tempDir = await mkdtemp(path.join(os.tmpdir(), "volt-composer-images-"));
	await writeFile(path.join(tempDir, "shot.png"), Buffer.from(TINY_PNG, "base64"));
	await writeFile(path.join(tempDir, "pic.webp"), Buffer.from(TINY_WEBP, "base64"));
	await writeFile(path.join(tempDir, "readme.txt"), "plain text");
});

beforeEach(() => {
	setKeybindings(new KeybindingsManager());
});

afterEach(() => {
	resetCapabilitiesCache();
});

afterAll(async () => {
	await rm(tempDir, { recursive: true, force: true });
});

describe("ComposerImageStore", () => {
	it("sniffs supported image files synchronously and rejects text files", () => {
		const png = sniffImageFileSync(path.join(tempDir, "shot.png"));
		expect(png).toMatchObject({ mimeType: "image/png", widthPx: 2, heightPx: 2 });

		const webp = sniffImageFileSync(path.join(tempDir, "pic.webp"));
		expect(webp).toMatchObject({ mimeType: "image/webp", widthPx: 1, heightPx: 1 });

		expect(sniffImageFileSync(path.join(tempDir, "readme.txt"))).toBeNull();
		expect(sniffImageFileSync(path.join(tempDir, "missing.png"))).toBeNull();
	});

	it("tracks marker order, supports undo restoration after removal, and handles image-only submits", () => {
		const store = new ComposerImageStore();
		const first = store.addFile(path.join(tempDir, "shot.png"), "image/png", { widthPx: 2, heightPx: 2 });
		const second = store.addClipboard(Buffer.from(TINY_PNG, "base64"), "image/png");
		expect(first?.marker).toBe("[Image #1]");
		expect(second?.marker).toBe("[Image #2]");
		expect(second?.label).toBe("clipboard.png");
		expect(second?.widthPx).toBe(2);

		// Reorder in text -> active order follows text order.
		store.syncText("compare [Image #2] with [Image #1]");
		expect(store.active().map((item) => item.id)).toEqual([2, 1]);

		// Deleting `[Image #1]` hides it from active(), while Undo restores it cleanly.
		const afterDelete = removeImageMarkerFromText("compare [Image #2] with [Image #1]", 1);
		expect(afterDelete).toBe("compare [Image #2] with");
		store.syncText(afterDelete);
		expect(store.active().map((item) => item.id)).toEqual([2]);

		store.syncText("compare [Image #2] with [Image #1]");
		expect(store.active().map((item) => item.id)).toEqual([2, 1]);

		// Submitting mixed text keeps markers in promptText and strips them from historyText.
		const mixed = store.takeForSubmit("compare [Image #2] with [Image #1]");
		expect(mixed.attachments.map((item) => item.id)).toEqual([2, 1]);
		expect(mixed.promptText).toBe("compare [Image #2] with [Image #1]");
		expect(mixed.historyText).toBe("compare with");
		expect(store.activeCount()).toBe(0);

		// Submitting marker-only text produces empty promptText and empty historyText.
		const only = store.addEncoded({ type: "image", mimeType: "image/png", data: TINY_PNG });
		expect(only?.id).toBe(1);
		const imageOnly = store.takeForSubmit("[Image #1] ");
		expect(imageOnly.attachments).toHaveLength(1);
		expect(imageOnly.promptText).toBe("");
		expect(imageOnly.historyText).toBe("");
	});
});

describe("AttachmentStripComponent", () => {
	it("renders empty when no attachments exist and routes mouse clicks to inspect or remove", () => {
		const store = new ComposerImageStore();
		const removed: number[] = [];
		const inspected: number[] = [];
		let visible = true;

		const strip = new AttachmentStripComponent({
			getAttachments: () => store.active(),
			isVisible: () => visible,
			getInspectHint: () => "alt+i to inspect",
			onRemove: (id) => removed.push(id),
			onInspect: (id) => inspected.push(id),
		});

		expect(strip.render(80).lines).toEqual([]);

		store.addFile(path.join(tempDir, "shot.png"), "image/png", { widthPx: 1920, heightPx: 1080 });
		const frame = strip.render(80);
		expect(frame.lines).toHaveLength(1);
		const plain = stripAnsi(frame.lines[0]!);
		expect(plain).toContain("[Image #1] shot.png 1920x1080 ×");
		expect(plain).toContain("alt+i to inspect");
		expect(visibleWidth(frame.lines[0]!)).toBeLessThanOrEqual(80);

		// Click pill body -> inspect.
		const badgeX = plain.indexOf("[Image #1]");
		expect(
			strip.handleMouse({
				kind: "down",
				button: "left",
				x: badgeX + 2,
				y: 0,
				screenX: badgeX + 2,
				screenY: 0,
				shift: false,
				ctrl: false,
				alt: false,
			}),
		).toBe(true);
		expect(inspected).toEqual([1]);

		// Click `×` -> remove.
		const removeX = plain.indexOf("×");
		expect(
			strip.handleMouse({
				kind: "down",
				button: "left",
				x: removeX,
				y: 0,
				screenX: removeX,
				screenY: 0,
				shift: false,
				ctrl: false,
				alt: false,
			}),
		).toBe(true);
		expect(removed).toEqual([1]);

		visible = false;
		expect(strip.render(80).lines).toEqual([]);
	});
});

describe("ImageViewerOverlayComponent", () => {
	it("navigates images, converts WebP on Kitty, opens externally, and closes on Escape", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		const requestRender = vi.fn();
		const onClose = vi.fn();
		const opened: InspectableImage[] = [];
		const ui = { requestRender, terminal: { columns: 100, rows: 30 } } as unknown as TUI;

		const viewer = new ImageViewerOverlayComponent({
			images: [
				{ label: "User image #1", source: "user", mimeType: "image/png", data: TINY_PNG },
				{
					id: 1,
					label: "[Image #1] pic.webp",
					source: "draft",
					mimeType: "image/webp",
					sourcePath: path.join(tempDir, "pic.webp"),
				},
			],
			initialIndex: 1,
			ui,
			trueColorFallback: true,
			onClose,
			onOpenExternal: (image) => {
				opened.push(image);
				return "Opened in system viewer";
			},
		});

		try {
			await vi.waitFor(() => expect(viewer.render(100).images).toHaveLength(1));
			const draftFrame = viewer.render(100);
			const draftText = draftFrame.lines.map(stripAnsi).join("\n");
			expect(draftText).toContain("Image 2/2");
			expect(draftText).toContain("[Image #1] pic.webp");
			expect(draftText).toContain("[draft]");

			// Enter opens in OS viewer.
			viewer.handleInput("\r");
			expect(opened).toHaveLength(1);
			expect(opened[0]?.label).toBe("[Image #1] pic.webp");

			// Left arrow navigates to image 1/2.
			viewer.handleInput("\x1b[D");
			expect(viewer.selectedIndex).toBe(0);
			const userFrame = viewer.render(100);
			expect(userFrame.lines.map(stripAnsi).join("\n")).toContain("Image 1/2");
			expect(userFrame.images).toHaveLength(1);

			// Escape closes overlay.
			viewer.handleInput("\x1b");
			expect(onClose).toHaveBeenCalledTimes(1);
		} finally {
			viewer.dispose();
		}
	});
});

describe("TranscriptView user message images", () => {
	it("renders text+image and image-only user messages inline and exposes collectImages()", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		const entries: ProjectedEntry[] = [
			{
				id: "u1",
				parentId: null,
				ordinal: 1,
				type: "message",
				timestamp: new Date(1_000).toISOString(),
				payload: {
					message: {
						role: "user",
						timestamp: 1_000,
						content: [
							{ type: "text", text: "look at [Image #1]" },
							{ type: "image", mimeType: "image/png", data: TINY_PNG },
						],
					},
				},
			},
			{
				id: "u2",
				parentId: "u1",
				ordinal: 2,
				type: "message",
				timestamp: new Date(2_000).toISOString(),
				payload: {
					message: {
						role: "user",
						timestamp: 2_000,
						content: [{ type: "image", mimeType: "image/png", data: TINY_PNG }],
					},
				},
			},
		];

		const store: TranscriptSource = {
			transcript: () => entries,
			live: emptyLiveFold(0),
			phase: undefined,
		};
		const ui = { requestRender: vi.fn(), terminal: { columns: 80, rows: 24 } } as unknown as TUI;
		const rows = new TranscriptRows(new Container());
		const view = new TranscriptView(store, rows, {
			ui,
			markdownTheme: () => getMarkdownTheme(),
			hideThinkingBlock: () => false,
			toolsExpanded: () => false,
			showImages: () => true,
			imageWidthCells: () => "auto",
			imageFallback: () => "halfblock",
			toolCallWork: () => [],
			pendingShellRows: new Container(),
			workNoticeShown: () => {},
			collapseFinishedTurns: () => false,
		});

		try {
			view.show();
			const frame = rows.render(80);
			expect(frame.images).toHaveLength(2);
			const plain = frame.lines.map(stripAnsi).join("\n");
			expect(plain).toContain("look at [Image #1]");
			expect(plain).toContain("1 attached image");

			const collected = view.collectImages();
			expect(collected).toHaveLength(2);
			expect(collected[0]).toMatchObject({ label: "User image #1", source: "user", mimeType: "image/png" });
			expect(collected[1]).toMatchObject({ label: "User image #2", source: "user", mimeType: "image/png" });

			view.forEachImageRow((row) => row.setShowImages(false));
			expect(rows.render(80).images).toHaveLength(0);
		} finally {
			view.dispose();
		}
	});
});
