import { resetCapabilitiesCache, setCapabilities, type TUI } from "@hansjm10/volt-tui";
import { afterEach, describe, expect, test, vi } from "vitest";
import { getMarkdownTheme, initTheme } from "../src/core/theme/runtime.ts";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";
const TINY_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACAQMAAABIeJ9nAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGUExURf8AAP///0EdNBEAAAABYktHRAH/Ai3eAAAAB3RJTUUH6gEOADM5Ddoh/wAAAAxJREFUCNdjYGBgAAAABAABJzQnCgAAACV0RVh0ZGF0ZTpjcmVhdGUAMjAyNi0wMS0xNFQwMDo1MTo1NyswMDowMOnKzHgAAAAldEVYdGRhdGU6bW9kaWZ5ADIwMjYtMDEtMTRUMDA6NTE6NTcrMDA6MDCYl3TEAAAAKHRFWHRkYXRlOnRpbWVzdGFtcAAyMDI2LTAxLTE0VDAwOjUxOjU3KzAwOjAwz4JVGwAAAABJRU5ErkJggg==";
const TINY_WEBP = "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";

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

	test("renders user-attached images inline under the prompt text and preserves OSC 133 markers", async () => {
		initTheme("dark");
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		const requestRender = vi.fn();
		const component = new UserMessageComponent("describe [Image #1]", getMarkdownTheme(), {
			images: [
				{ type: "image", mimeType: "image/png", data: TINY_PNG },
				{ type: "image", mimeType: "image/webp", data: TINY_WEBP },
			],
			ui: { requestRender } as unknown as TUI,
			showImages: true,
			imageWidthCells: "auto",
		});
		try {
			await vi.waitFor(() => expect(component.settled).toBe(true));
			const frame = component.render(80);
			expect(frame.images).toHaveLength(2);
			expect(frame.lines[0]).toContain(OSC133_ZONE_START);
			expect(frame.lines.at(-1)?.startsWith(OSC133_ZONE_END + OSC133_ZONE_FINAL)).toBe(true);
			expect(stripAnsi(frame.lines[1]!)).toContain("⡱ describe [Image #1]");

			component.setShowImages(false);
			expect(component.render(80).images).toHaveLength(0);
		} finally {
			component.dispose();
		}
	});

	test("renders image-only user prompts with a caption and half-block fallback when enabled", () => {
		initTheme("dark");
		setCapabilities({ images: null, trueColor: true, hyperlinks: false });
		const component = new UserMessageComponent("", getMarkdownTheme(), {
			images: [{ type: "image", mimeType: "image/png", data: TINY_PNG }],
			showImages: true,
			trueColorFallback: true,
		});
		try {
			const lines = component.render(40).lines;
			expect(stripAnsi(lines[1]!)).toContain("1 attached image");
			expect(lines.some((line) => line.includes("\x1b[38;2;") || line.includes("\x1b[48;2;"))).toBe(true);
		} finally {
			component.dispose();
		}
	});
});
