import { describe, expect, test } from "vitest";
import { getMarkdownTheme, initTheme } from "../src/core/theme/runtime.ts";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";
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

	test.each([80, 20, 5])("draws a dotted rule across %i columns above the prompt", (width) => {
		initTheme("dark");

		const lines = new UserMessageComponent("hi").render(width).lines;

		expect(lines).toHaveLength(2);
		expect(stripAnsi(lines[0])).toBe("⠒".repeat(width));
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
});
