import type { AssistantMessage } from "@hansjm10/volt-ai";
import { describe, expect, test } from "vitest";
import { getMarkdownTheme, initTheme, theme } from "../src/core/theme/runtime.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

function createAssistantMessage(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "gpt-4o-mini",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

describe("AssistantMessageComponent", () => {
	test("adds OSC 133 zone markers to assistant messages without tool calls", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(createAssistantMessage([{ type: "text", text: "hello" }]));
		const lines = component.render(40).lines;

		expect(lines).not.toHaveLength(0);
		expect(lines[0]).toContain(OSC133_ZONE_START);
		expect(lines[lines.length - 1].startsWith(OSC133_ZONE_END + OSC133_ZONE_FINAL)).toBe(true);
	});

	test("labels visible and hidden thinking blocks", () => {
		initTheme("dark");
		const message = createAssistantMessage([{ type: "thinking", thinking: "Check the render hierarchy" }]);

		const visible = new AssistantMessageComponent(message).render(60).lines;
		expect(visible.join("\n")).toContain(theme.italic(theme.fg("accent", "thinking")));
		expect(visible.map(stripAnsi)).toEqual(["⠔⠔ thinking Check the render hierarchy"]);
		expect(visible[0]).toContain(OSC133_ZONE_START);
		expect(visible[0]).toContain(OSC133_ZONE_END + OSC133_ZONE_FINAL);

		const hidden = stripAnsi(new AssistantMessageComponent(message, true).render(60).lines.join("\n"));
		expect(hidden).toContain("⠔⠔ Thinking...");
		expect(hidden).not.toContain("Check the render hierarchy");
	});

	test("keeps adjacent thoughts together and settles only stable rows as Markdown grows", () => {
		initTheme("dark");
		const component = new AssistantMessageComponent();
		const update = (thinking: string) =>
			component.updateContent(createAssistantMessage([{ type: "thinking", thinking }]));
		const lines = () => component.render(40).lines.map((line) => stripAnsi(line).trimEnd());
		update("Checking `files`");
		expect(lines()).toEqual(["⠔⠔ thinking Checking files"]);
		expect(component.settledLines(40)).toBe(0);
		update("Checking `files`\n\nNext paragraph");
		const settled = component.settledLines(40);
		expect(settled).toBeGreaterThan(1);
		const prefix = lines().slice(0, settled);
		expect(prefix.slice(0, 2)).toEqual(["⠔⠔ thinking", "   Checking files"]);
		update("Checking `files`\n\nNext paragraph grows");
		expect(lines().slice(0, settled)).toEqual(prefix);
		component.updateContent(
			createAssistantMessage([
				{ type: "text", text: "Starting" },
				{ type: "thinking", thinking: "First" },
				{ type: "thinking", thinking: "Second" },
				{ type: "text", text: "Done" },
			]),
		);
		expect(lines()).toEqual(["", " Starting", "", "⠔⠔ thinking First", "⠔⠔ thinking Second", "", " Done"]);
	});

	test("renders thinking markdown elements in the thinking text color only", () => {
		initTheme("dark");
		const thinking = [
			"## Plan",
			"",
			"Read `assistant-message.ts` and **the theme** via [docs](https://example.com).",
			"",
			"- first step",
			"",
			"> quoted note",
			"",
			"```ts",
			"const x = 1;",
			"```",
		].join("\n");
		const lines = new AssistantMessageComponent(createAssistantMessage([{ type: "thinking", thinking }])).render(
			80,
		).lines;
		const bodyLines = lines.filter((line) => !line.includes("⠔⠔"));
		const body = bodyLines.join("\n");

		const thinkingForeground = theme.fg("thinkingText", "\u0000").split("\u0000")[0];
		const foregrounds = new Set(body.match(/\x1b\[38;[0-9;]*m/g));
		expect(foregrounds).toEqual(new Set([thinkingForeground]));

		const plain = stripAnsi(body);
		expect(plain).toContain("Plan");
		expect(plain).not.toContain("## Plan");
		expect(plain).toContain("Read assistant-message.ts and the theme via docs");
		expect(plain).toContain("- first step");
		expect(plain).toContain("│ quoted note");
		expect(plain).toContain("const x = 1;");
		const codeLine = bodyLines.find((line) => stripAnsi(line).includes("const x = 1;"));
		expect(codeLine).toContain(theme.fg("thinkingText", "const x = 1;"));
	});

	test("keeps reply markdown colors for assistant text", () => {
		initTheme("dark");
		const rendered = new AssistantMessageComponent(
			createAssistantMessage([{ type: "text", text: "Read `assistant-message.ts`." }]),
		)
			.render(80)
			.lines.join("\n");

		expect(rendered).toContain(theme.fg("mdCode", "assistant-message.ts"));
	});

	test("renders only the latest content after multiple updates before a frame", () => {
		initTheme("dark");
		const component = new AssistantMessageComponent();

		component.updateContent(createAssistantMessage([{ type: "text", text: "stale first draft" }]));
		component.updateContent(createAssistantMessage([{ type: "text", text: "stale second draft" }]));
		component.updateContent(createAssistantMessage([{ type: "text", text: "latest response" }]));

		const rendered = stripAnsi(component.render(60).lines.join("\n"));
		expect(rendered).toContain("latest response");
		expect(rendered).not.toContain("stale first draft");
		expect(rendered).not.toContain("stale second draft");
	});

	test("renders failure state as text instead of relying on error color", () => {
		initTheme("dark");

		const message = createAssistantMessage([{ type: "text", text: "Partial response" }]);
		message.stopReason = "error";
		message.error = { kind: "network", retryable: true, message: "Provider disconnected" };
		const rendered = new AssistantMessageComponent(message).render(60).lines.join("\n");

		expect(rendered).toContain("[failure] Provider disconnected");
	});

	test.each([
		["error", "Provider disconnected", "[failure] Provider disconnected"],
		["error", "", "[failure] Unknown error"],
		["error", undefined, "[failure] Unknown error"],
		["aborted", "Request was aborted", "[aborted] Operation aborted"],
		["aborted", undefined, "[aborted] Operation aborted"],
		["aborted", "The host closed", "[aborted] The host closed"],
	] as const)(
		"ends a response that stopped with %s and %j with %s, unless it called a tool",
		(stopReason, reason, line) => {
			initTheme("dark");
			const lines = (content: AssistantMessage["content"]) => {
				const message = createAssistantMessage(content);
				message.stopReason = stopReason;
				if (reason !== undefined) message.error = { kind: "unknown", retryable: false, message: reason };
				return new AssistantMessageComponent(message).render(60).lines;
			};
			const plain = (content: AssistantMessage["content"]) => lines(content).map((row) => stripAnsi(row).trimEnd());
			const text = { type: "text" as const, text: "Partial response" };

			expect(plain([])).toEqual(["", ` ${line}`]);
			expect(plain([text])).toEqual(["", " Partial response", "", ` ${line}`]);
			expect(lines([]).at(-1)).toContain(theme.fg("error", line));
			// The row of the call says it there.
			expect(plain([text, { type: "toolCall", id: "tool-1", name: "read", arguments: {} }])).toEqual([
				"",
				" Partial response",
			]);
		},
	);

	test("does not add OSC 133 zone markers when assistant message contains tool calls", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "text", text: "calling tool" },
				{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "file.txt" } },
			]),
		);
		const rendered = component.render(60).lines.join("\n");

		expect(rendered.includes(OSC133_ZONE_START)).toBe(false);
		expect(rendered.includes(OSC133_ZONE_END)).toBe(false);
		expect(rendered.includes(OSC133_ZONE_FINAL)).toBe(false);
	});

	/** A markdown theme that counts the code blocks it is asked to highlight. */
	function countingMarkdownTheme() {
		let highlighted = 0;
		return {
			theme: {
				...getMarkdownTheme(),
				highlightCode: (code: string) => {
					highlighted += 1;
					return code.split("\n");
				},
			},
			highlighted: () => highlighted,
		};
	}

	// Issue #1269: every streaming update rebuilt the message and rendered all of it again.
	test("renders only what changed when a streaming message grows", () => {
		initTheme("dark");
		const counting = countingMarkdownTheme();
		const thinking = { type: "thinking" as const, thinking: "Considering the options." };
		// The code block is already followed by text: a block's spacing depends on what follows it,
		// so it renders once more when its first follower arrives.
		let text = "Here is the code:\n\n```ts\nconst value = 1;\n```\n\nIt";
		const component = new AssistantMessageComponent(undefined, false, counting.theme);
		component.updateContent(createAssistantMessage([thinking, { type: "text", text }]));
		component.render(60);
		expect(counting.highlighted()).toBe(1);

		for (const delta of [" adds ", "nothing yet.\n\n", "A second paragraph follows."]) {
			text += delta;
			component.updateContent(createAssistantMessage([thinking, { type: "text", text }]));
			component.render(60);
		}
		// The finished code block is not highlighted again for the three later updates.
		expect(counting.highlighted()).toBe(1);

		const fresh = new AssistantMessageComponent(
			createAssistantMessage([thinking, { type: "text", text }]),
			false,
			countingMarkdownTheme().theme,
		);
		expect(component.render(60).lines).toEqual(fresh.render(60).lines);
	});

	test("renders a block again after a theme change invalidates the message", () => {
		initTheme("dark");
		const counting = countingMarkdownTheme();
		const message = createAssistantMessage([{ type: "text", text: "```ts\nconst value = 1;\n```" }]);
		const component = new AssistantMessageComponent(message, false, counting.theme);
		component.render(60);
		component.invalidate();
		component.render(60);
		expect(counting.highlighted()).toBe(2);
	});

	test("shows a block's new text when its content index is reused", () => {
		initTheme("dark");
		const component = new AssistantMessageComponent();
		component.updateContent(
			createAssistantMessage([
				{ type: "thinking", thinking: "first thought" },
				{ type: "text", text: "first answer" },
			]),
		);
		component.render(60);
		// A different message arrives with the kinds swapped and one block fewer.
		component.updateContent(createAssistantMessage([{ type: "text", text: "replacement answer" }]));
		const rendered = stripAnsi(component.render(60).lines.join("\n"));
		expect(rendered).toContain("replacement answer");
		expect(rendered).not.toContain("first thought");
		expect(rendered).not.toContain("first answer");
	});
});
