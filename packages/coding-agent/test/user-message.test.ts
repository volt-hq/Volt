import { emptyLiveFold, type ProjectedEntry } from "@hansjm10/volt-protocol";
import { Container, getCapabilities, resetCapabilitiesCache, setCapabilities, type TUI } from "@hansjm10/volt-tui";
import { afterEach, describe, expect, test, vi } from "vitest";
import { getMarkdownTheme, initTheme } from "../src/core/theme/runtime.ts";
import { TranscriptRows } from "../src/modes/interactive/client/transcript-rows.ts";
import { type TranscriptSource, TranscriptView } from "../src/modes/interactive/client/transcript-view.ts";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

const TINY_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACAQMAAABIeJ9nAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGUExURf8AAP///0EdNBEAAAABYktHRAH/Ai3eAAAAB3RJTUUH6gEOADM5Ddoh/wAAAAxJREFUCNdjYGBgAAAABAABJzQnCgAAACV0RVh0ZGF0ZTpjcmVhdGUAMjAyNi0wMS0xNFQwMDo1MTo1NyswMDowMOnKzHgAAAAldEVYdGRhdGU6bW9kaWZ5ADIwMjYtMDEtMTRUMDA6NTE6NTcrMDA6MDCYl3TEAAAAKHRFWHRkYXRlOnRpbWVzdGFtcAAyMDI2LTAxLTE0VDAwOjUxOjU3KzAwOjAwz4JVGwAAAABJRU5ErkJggg==";

afterEach(() => {
	resetCapabilitiesCache();
});

describe("UserMessageComponent", () => {
	test("marks a prompt under its rule while preserving OSC 133 zones", () => {
		initTheme("dark");

		const component = new UserMessageComponent("hello");
		const lines = component.render(20).lines;

		expect(lines).toHaveLength(2);
		expect(lines[0]).toContain(OSC133_ZONE_START);
		expect(lines[0]).not.toContain(OSC133_ZONE_END);
		expect(stripAnsi(lines[1])).toContain("⡱ hello");
		expect(stripAnsi(lines[1])).not.toContain("YOU");
		expect(lines[1].startsWith(OSC133_ZONE_END + OSC133_ZONE_FINAL)).toBe(true);
	});

	test("marks only the first line of a prompt, with its other lines aligned under it", () => {
		initTheme("dark");

		const lines = new UserMessageComponent("first\n\nsecond").render(20).lines;

		expect(lines.slice(1).map((line) => stripAnsi(line).trimEnd())).toEqual(["⡱ first", "", "  second"]);
	});

	test.each([80, 20, 5])("draws a rule across %i columns above the prompt", (width) => {
		initTheme("dark");

		const lines = new UserMessageComponent("hi").render(width).lines;

		expect(lines).toHaveLength(2);
		expect(stripAnsi(lines[0])).toBe("─".repeat(width));
		expect(stripAnsi(lines[1]).trimEnd()).toBe("⡱ hi");
	});

	test.each(["dark", "light"])("colors the rule apart from the prompt's mark in the %s theme", (name) => {
		initTheme(name);
		const foreground = (line: string) => line.match(/\x1b\[38;[\d;]+m/)?.[0];

		const [rule, prompt] = new UserMessageComponent("hi").render(20).lines;

		expect(foreground(rule)).toBeDefined();
		expect(foreground(rule)).not.toBe(foreground(prompt));
	});

	test("sets the prompt's text in bold", () => {
		initTheme("dark");
		const tagged = { ...getMarkdownTheme(), bold: (text: string) => `<b>${text}</b>` };

		const lines = new UserMessageComponent("hello", tagged).render(40).lines;

		expect(stripAnsi(lines[1]).trimEnd()).toBe("⡱ <b>hello</b>");
	});

	test("renders attached user images inline when supported and falls back when disabled", () => {
		initTheme("dark");
		setCapabilities({ ...getCapabilities(), images: "kitty", trueColor: true });

		const component = new UserMessageComponent("describe [Image #1]", getMarkdownTheme(), {
			images: [{ type: "image", mimeType: "image/png", data: TINY_PNG }],
			showImages: true,
			imageWidthCells: 40,
		});

		const frame = component.render(60);
		expect(frame.images).toHaveLength(1);
		expect(frame.images[0]!.top).toBe(2);
		expect(frame.images[0]!.left).toBe(2);
		expect(frame.lines[0]).toContain(OSC133_ZONE_START);
		expect(frame.lines.at(-1)).toContain(OSC133_ZONE_END + OSC133_ZONE_FINAL);

		component.setShowImages(false);
		const fallbackFrame = component.render(60);
		expect(fallbackFrame.images).toHaveLength(0);
		expect(stripAnsi(fallbackFrame.lines[2]!).trimEnd()).toBe("  [Image: [image/png] 2x2]");
		component.dispose();
	});

	test("renders image-only user messages with the leading prompt mark", () => {
		initTheme("dark");
		setCapabilities({ ...getCapabilities(), images: "kitty", trueColor: true });

		const component = new UserMessageComponent("", getMarkdownTheme(), {
			images: [{ type: "image", mimeType: "image/png", data: TINY_PNG }],
			showImages: true,
		});
		const frame = component.render(60);
		expect(frame.images).toHaveLength(1);
		expect(frame.images[0]!.top).toBe(1);
		expect(frame.images[0]!.left).toBe(2);
		expect(stripAnsi(frame.lines[1]!)).toMatch(/^⡱ /);
		component.dispose();
	});

	test("TranscriptView renders user images and updates them on applyDisplaySettings", () => {
		initTheme("dark");
		setCapabilities({ ...getCapabilities(), images: "kitty", trueColor: true });
		let showImages = true;
		let imageWidthCells = 40;

		const entry: ProjectedEntry = {
			ordinal: 1,
			id: "u1",
			parentId: null,
			type: "message",
			timestamp: "2026-01-01T00:00:00.000Z",
			payload: {
				message: {
					role: "user",
					content: [{ type: "image", mimeType: "image/png", data: TINY_PNG }],
					timestamp: Date.now(),
				},
			},
		};
		const store: TranscriptSource = {
			transcript: () => [entry],
			live: emptyLiveFold(0),
			phase: undefined,
		};
		const container = new TranscriptRows(new Container());
		const view = new TranscriptView(store, container, {
			ui: { requestRender: vi.fn() } as unknown as TUI,
			markdownTheme: () => getMarkdownTheme(),
			hideThinkingBlock: () => false,
			toolsExpanded: () => false,
			showImages: () => showImages,
			imageWidthCells: () => imageWidthCells,
			toolCallWork: () => [],
			pendingShellRows: new Container(),
			workNoticeShown: () => {},
			collapseFinishedTurns: () => false,
		});

		view.show();
		expect(container.render(80).images).toHaveLength(1);

		showImages = false;
		expect(view.applyDisplaySettings()).toBe(true);
		const hidden = container.render(80);
		expect(hidden.images).toHaveLength(0);
		expect(hidden.lines.map((line) => stripAnsi(line)).join("\n")).toContain("[Image: [image/png] 2x2]");

		showImages = true;
		imageWidthCells = 20;
		expect(view.applyDisplaySettings()).toBe(true);
		expect(container.render(80).images).toHaveLength(1);
		view.dispose();
	});
});
