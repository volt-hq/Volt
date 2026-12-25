import { parse as partialParse } from "partial-json";

const VALID_JSON_ESCAPES = new Set(['"', "\\", "/", "b", "f", "n", "r", "t", "u"]);
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const LAST_CONTROL_CHARACTER = 0x1f;

function escapeControlCharacter(char: string): string {
	switch (char) {
		case "\b":
			return "\\b";
		case "\f":
			return "\\f";
		case "\n":
			return "\\n";
		case "\r":
			return "\\r";
		case "\t":
			return "\\t";
		default:
			return `\\u${char.codePointAt(0)?.toString(16).padStart(4, "0") ?? "0000"}`;
	}
}

/**
 * Repairs malformed JSON string literals by:
 * - escaping raw control characters inside strings
 * - doubling backslashes before invalid escape characters
 *
 * Text that needs no repair is returned as the same string, without being copied. Streamed tool
 * arguments are parsed again as they grow and almost never need repair, so the common case must
 * not rebuild the string.
 *
 * `onRepair` receives the code unit of each character that was escaped or, for a backslash, doubled.
 */
export function repairJson(json: string, onRepair?: (codeUnit: number) => void): string {
	/** The repaired text so far, in pieces; empty until the first repair. */
	const pieces: string[] = [];
	let copiedUntil = 0;
	let inString = false;
	const replace = (index: number, replacement: string): void => {
		pieces.push(json.slice(copiedUntil, index), replacement);
		copiedUntil = index + 1;
		onRepair?.(json.charCodeAt(index));
	};

	for (let index = 0; index < json.length; index++) {
		const code = json.charCodeAt(index);

		if (!inString) {
			if (code === QUOTE) {
				inString = true;
			}
			continue;
		}

		if (code === QUOTE) {
			inString = false;
			continue;
		}

		if (code === BACKSLASH) {
			const nextChar = json[index + 1];
			if (nextChar === undefined) {
				replace(index, "\\\\");
				continue;
			}

			if (nextChar === "u" && /^[0-9a-fA-F]{4}$/.test(json.slice(index + 2, index + 6))) {
				index += 5;
				continue;
			}

			if (VALID_JSON_ESCAPES.has(nextChar)) {
				index += 1;
				continue;
			}

			replace(index, "\\\\");
			continue;
		}

		if (code <= LAST_CONTROL_CHARACTER) {
			replace(index, escapeControlCharacter(json.charAt(index)));
		}
	}

	if (pieces.length === 0) return json;
	pieces.push(json.slice(copiedUntil));
	return pieces.join("");
}

export function parseJsonWithRepair<T>(json: string): T {
	try {
		return JSON.parse(json) as T;
	} catch (error) {
		const repairedJson = repairJson(json);
		if (repairedJson !== json) {
			return JSON.parse(repairedJson) as T;
		}
		throw error;
	}
}

/**
 * Attempts to parse potentially incomplete JSON during streaming.
 * Always returns a valid object, even if the JSON is incomplete.
 *
 * @param partialJson The partial JSON string from streaming
 * @returns Parsed object or empty object if parsing fails
 */
export function parseStreamingJson<T = Record<string, unknown>>(partialJson: string | undefined): T {
	if (!partialJson || partialJson.trim() === "") {
		return {} as T;
	}

	try {
		return parseJsonWithRepair<T>(partialJson);
	} catch {
		try {
			const result = partialParse(partialJson);
			return (result ?? {}) as T;
		} catch {
			try {
				const result = partialParse(repairJson(partialJson));
				return (result ?? {}) as T;
			} catch {
				return {} as T;
			}
		}
	}
}
