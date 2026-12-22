import {
	PRESENTATION_MAX_SERIALIZED_BYTES,
	type ToolPresentation,
	type UiNode,
	type UiNodeStyledText,
} from "@hansjm10/volt-protocol";
import { expect } from "vitest";
import { presentMcp } from "../../src/core/tools/query-presenters.ts";
import {
	genericToolPresentation,
	HOST_UI_POLICY,
	type HostToolPresenter,
	presentToolCall,
	serializedBytes,
	type ToolPresentInput,
	type ToolPresentResult,
} from "../../src/core/ui/presentation.ts";

/** A finished `mcp` call's card as clients receive it, or that of a tool `present` presents; never the generic fallback. */
export function mcpCard(
	args: Record<string, unknown>,
	result: Pick<ToolPresentResult, "content" | "details"> & { isError?: boolean },
	maxBytes = PRESENTATION_MAX_SERIALIZED_BYTES,
	present: HostToolPresenter = presentMcp,
): ToolPresentation {
	const input: ToolPresentInput = {
		args,
		argsComplete: true,
		state: "done",
		result: { content: result.content, details: result.details, isError: result.isError === true, partial: false },
		cwd: "/workspace",
	};
	const card = presentToolCall({ present, policy: HOST_UI_POLICY }, "mcp", input, maxBytes);
	expect(card).not.toEqual(genericToolPresentation("mcp", input, maxBytes));
	expect(serializedBytes(card)).toBeLessThanOrEqual(maxBytes);
	return card;
}

export function plainText(text: UiNodeStyledText | undefined): string {
	if (text === undefined) return "";
	return typeof text === "string" ? text : text.map((span) => span.text).join("");
}

/** The code of the node `key` names. */
export function codeOf(nodes: readonly UiNode[] | undefined, key: string): string | undefined {
	const node = nodes?.find((candidate) => candidate.key === key);
	return node?.type === "code" ? node.code : undefined;
}

/**
 * What of `text` a card must show, spelled out here rather than with the code under test: all but color, cursor and
 * other sequences that carry no text, single controls, and the `\u001b` escapes that stand for a control.
 */
function printable(text: string): string {
	const csi = "(?:\\u001b\\[|\\u009b)[0-?]*[ -/]*[@-~]?";
	const sequence = "\\u001b(?:[ -/]+[0-~]?|[0-OQ-WYZ\\\\`-~])?";
	const control = "[\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f\\u202a-\\u202e\\u2066-\\u2069]";
	return text.replace(new RegExp(`${csi}|${sequence}|${control}|\\\\u00[19][0-9a-f]`, "g"), "");
}

/**
 * Fails unless the card's expanded body holds everything `text`, a JSON object, does: all of its `content` that can be
 * printed, and every other field exactly.
 */
export function expectCompleteBody(card: ToolPresentation, text: string): void {
	const { content, ...fields } = JSON.parse(text) as Record<string, unknown>;
	const shown = codeOf(card.body, "fields");
	const output = codeOf(card.body, "output");
	if (output === undefined) {
		expect(JSON.stringify(JSON.parse(shown ?? ""))).toBe(text);
		return;
	}
	expect(printable(output)).toBe(printable(content as string));
	expect(JSON.stringify(JSON.parse(shown ?? "{}"))).toBe(JSON.stringify(fields));
}
