import type { AssistantMessage, UserMessage } from "../types.ts";
import { repairJson } from "../utils/json-parse.ts";
import type { JsonObject } from "../utils/json-value.ts";

/** Content-free cause of a rejected JSON argument payload. */
export interface UnescapedControlCharacter {
	reason: "unescaped_control_character";
	codePoint: number;
}

const CONTROL_CHARACTER_ESCAPES: Readonly<Record<number, readonly [name: string, escape: string]>> = {
	8: ["backspace", "\\b"],
	9: ["tab", "\\t"],
	10: ["line feed", "\\n"],
	12: ["form feed", "\\f"],
	13: ["carriage return", "\\r"],
};

/**
 * Parse a completed argument payload strictly, except that a raw control character inside a JSON string
 * stands for itself. Returns the distinct code points escaped to parse it, in order of first appearance.
 * Every other defect throws, including a backslash that starts no valid escape: its intended text is unknown.
 */
export function parseToolArguments(raw: string): { value: JsonObject; repairedCodePoints: number[] } {
	const repaired = new Set<number>();
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		const repairedText = repairJson(raw, (codeUnit) => repaired.add(codeUnit));
		if (repaired.has(0x5c)) throw new Error("Invalid escape in a JSON string");
		value = JSON.parse(repairedText);
	}
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("Expected a JSON object");
	}
	return { value: value as JsonObject, repairedCodePoints: [...repaired] };
}

/**
 * Find the first raw control character that directly follows an escaping backslash inside a JSON string.
 * {@link parseToolArguments} admits any other, so only this one can be why a payload was rejected.
 * Returns no payload text.
 */
export function findUnescapedControlCharacter(raw: string): UnescapedControlCharacter | undefined {
	let inString = false;
	let escaped = false;
	for (let index = 0; index < raw.length; index++) {
		const code = raw.charCodeAt(index);
		if (!inString) {
			if (code === 0x22) inString = true;
			continue;
		}
		if (escaped) {
			if (code < 0x20) return { reason: "unescaped_control_character", codePoint: code };
			escaped = false;
		} else if (code === 0x5c) escaped = true;
		else if (code === 0x22) inString = false;
	}
	return undefined;
}

/** Describe an unescaped control character with the JSON escape that encodes it. */
export function describeUnescapedControlCharacter(codePoint: number): string {
	const hex = codePoint.toString(16).toUpperCase().padStart(4, "0");
	const [name, encoded] = CONTROL_CHARACTER_ESCAPES[codePoint] ?? ["control character", `\\u${hex}`];
	return `an unescaped ${name} (U+${hex}) inside a JSON string; encode it as ${encoded}`;
}

/**
 * Explain a response rejected for invalid tool arguments. Provider replay omits the response itself,
 * which would otherwise hide why nothing ran; the explanation never includes the call or its arguments.
 */
export function createRejectedToolCallFeedback(message: AssistantMessage): UserMessage | undefined {
	if (message.stopReason !== "error") return undefined;
	const diagnostic = message.diagnostics?.find((entry) => entry.type === "invalid_tool_arguments");
	if (!diagnostic) return undefined;
	// A whitespace stall discarded the whole response. Only the corrective request should
	// explain it, even if another call was rejected before the stream stopped.
	if (
		message.error?.kind === "stream_limit" &&
		message.diagnostics?.some(
			(entry) =>
				entry.type === "tool_argument_generation_limit" && entry.details?.limit === "maxStructuralWhitespaceBytes",
		)
	)
		return undefined;
	const details = diagnostic.details ?? {};
	const block = typeof details.contentIndex === "number" ? message.content[details.contentIndex] : undefined;
	const target = block?.type === "toolCall" && block.name ? `the \`${block.name}\` tool call` : "a tool call";
	const codePoint = details.codePoint;
	let cause: string;
	if (
		details.reason === "unescaped_control_character" &&
		typeof codePoint === "number" &&
		Number.isInteger(codePoint) &&
		codePoint >= 0 &&
		codePoint < 0x20
	) {
		cause = `The arguments for ${target} contained ${describeUnescapedControlCharacter(codePoint)}.`;
	} else if (details.code === "length_limit") {
		cause = "It reached the output length limit before its tool calls were complete.";
	} else if (details.code === "missing_completion") {
		cause = `The provider did not complete ${target}.`;
	} else {
		cause = `The arguments for ${target} were not a complete, valid JSON object.`;
	}
	return {
		role: "user",
		content: [
			{
				type: "text",
				text: `Your previous response was discarded and none of its tool calls were executed. ${cause}`,
			},
		],
		timestamp: message.timestamp,
	};
}
