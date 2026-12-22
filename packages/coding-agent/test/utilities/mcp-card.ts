import {
	PRESENTATION_MAX_SERIALIZED_BYTES,
	type ToolPresentation,
	type UiNode,
	type UiNodeStyledText,
} from "@hansjm10/volt-protocol";
import { expect } from "vitest";
import { presentMcp } from "../../src/core/tools/query-presenters.ts";
import { stripTerminalControls } from "../../src/core/ui/ansi-tokens.ts";
import {
	genericToolPresentation,
	HOST_UI_POLICY,
	presentToolCall,
	serializedBytes,
	type ToolPresentInput,
	type ToolPresentResult,
} from "../../src/core/ui/presentation.ts";

/** A finished `mcp` call's card as clients receive it, never the generic fallback. */
export function mcpCard(
	args: Record<string, unknown>,
	result: Pick<ToolPresentResult, "content" | "details"> & { isError?: boolean },
	maxBytes = PRESENTATION_MAX_SERIALIZED_BYTES,
): ToolPresentation {
	const input: ToolPresentInput = {
		args,
		argsComplete: true,
		state: "done",
		result: { content: result.content, details: result.details, isError: result.isError === true, partial: false },
		cwd: "/workspace",
	};
	const card = presentToolCall({ present: presentMcp, policy: HOST_UI_POLICY }, "mcp", input, maxBytes);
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
 * Fails unless the card's expanded body holds everything `text`, a JSON object, does: its `content` readable, without
 * the terminal controls no client may draw, and every other field exactly.
 */
export function expectCompleteBody(card: ToolPresentation, text: string): void {
	const { content, ...fields } = JSON.parse(text) as Record<string, unknown>;
	const readable = typeof content === "string" ? stripTerminalControls(content) : "";
	const shown = codeOf(card.body, "fields");
	if (readable.trim() === "") {
		expect(JSON.stringify(JSON.parse(shown ?? ""))).toBe(text);
		return;
	}
	expect(codeOf(card.body, "output")).toBe(readable);
	expect(JSON.stringify(JSON.parse(shown ?? "{}"))).toBe(JSON.stringify(fields));
}
