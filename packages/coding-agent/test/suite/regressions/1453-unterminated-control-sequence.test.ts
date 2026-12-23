/**
 * Regression #1453: a tool card dropped all output after a control sequence
 * that carries text, such as a window title, and has no end. Only MCP cards
 * kept it. Such a sequence is now unfinished at the end of its line: its start
 * shows as a visible escape and the output after it stays. While a call runs,
 * one on the line still being written is held back, because its end may be yet
 * to come.
 */

import { PRESENTATION_MAX_SERIALIZED_BYTES, type ToolPresentation, type UiNode } from "@hansjm10/volt-protocol";
import { describe, expect, it } from "vitest";
import { BUILTIN_PRESENTERS } from "../../../src/core/tools/presenters.ts";
import { genericToolPresentation, presentToolCall, type ToolPresentInput } from "../../../src/core/ui/presentation.ts";
import { plainText } from "../../utilities/mcp-card.ts";

/** A tool that has no presenter: its calls get the generic card. */
const GENERIC = "custom_tool";

const ARGS: Readonly<Record<string, Record<string, unknown>>> = {
	bash: { command: "./build.sh" },
	read: { path: "build.log" },
	grep: { pattern: "AFTER" },
	web_fetch: { url: "https://example.com/build.log" },
	mcp: { action: "call", server: "ci", tool: "build_log" },
	[GENERIC]: {},
};

function present(tool: string, text: string, result: { isError: boolean; partial: boolean }): ToolPresentation {
	const input: ToolPresentInput = {
		args: ARGS[tool],
		argsComplete: true,
		state: result.partial ? "running" : "done",
		result: { content: [{ type: "text", text }], ...result },
		cwd: "/workspace",
	};
	const presenter = BUILTIN_PRESENTERS.tool(tool);
	const card = presentToolCall(presenter, tool, input, PRESENTATION_MAX_SERIALIZED_BYTES);
	expect(presenter === undefined).toBe(tool === GENERIC);
	if (presenter) expect(card).not.toEqual(genericToolPresentation(tool, input, PRESENTATION_MAX_SERIALIZED_BYTES));
	return card;
}

/** The text of the nodes that hold output. Not the card as JSON: that spells a raw ESC as a visible escape too. */
function textOf(nodes: readonly UiNode[] | undefined): string {
	return (nodes ?? [])
		.flatMap((node) => {
			if (node.type === "text") return [plainText(node.text)];
			if (node.type === "code") return [node.code];
			return node.type === "terminal" ? node.lines.map(plainText) : [];
		})
		.join("\n");
}

/** What a running call shows after each character of `output`. */
function live(tool: string, output: string): string[] {
	return Array.from({ length: output.length + 1 }, (_, length) =>
		textOf(present(tool, output.slice(0, length), { isError: false, partial: true }).summary),
	);
}

describe("output after an unterminated control sequence (#1453)", () => {
	it.each(Object.keys(ARGS).flatMap((tool) => [false, true].map((isError) => ({ tool, isError }))))(
		"stays on the $tool card, isError $isError",
		({ tool, isError }) => {
			const card = present(tool, "before\n\u001b]0;title\nAFTER-1\nAFTER-2", { isError, partial: false });
			const shown = textOf([...(card.summary ?? []), ...(card.body ?? [])]);
			expect(shown).toContain("before\n\\u001b]0;title\nAFTER-1\nAFTER-2");
			expect(shown).not.toContain("\u001b");
		},
	);

	it.each(["bash", GENERIC])("is not hidden by a later complete sequence on the %s card", (tool) => {
		const output = "\u001b]0;title\nAFTER-1\n\u001b]0;done\u0007last";
		const card = present(tool, output, { isError: false, partial: false });
		expect(textOf(card.summary)).toBe("\\u001b]0;title\nAFTER-1\nlast");
	});

	describe.each(["bash", GENERIC])("while a %s call runs", (tool) => {
		it("never shows a part of a sequence that is still being written", () => {
			const shown = live(tool, "before\n\u001b]0;title\u0007after\n");
			for (const text of shown) expect("before\nafter".startsWith(text), JSON.stringify(text)).toBe(true);
			expect(shown).toContain("before");
			expect(shown.at(-1)).toBe("before\nafter");
		});

		it("keeps every line it has shown", () => {
			const unfinished = "before\n\u001b]0;title\nAFTER-1\n";
			const shown = live(tool, `${unfinished}\u001b]0;done\u0007last\n`);
			expect(shown[unfinished.length]).toBe("before\n\\u001b]0;title\nAFTER-1");
			for (const [index, text] of shown.entries()) {
				expect(text.startsWith(shown[index - 1] ?? ""), JSON.stringify(text)).toBe(true);
			}
			expect(shown.at(-1)).toBe("before\n\\u001b]0;title\nAFTER-1\nlast");
		});
	});
});
