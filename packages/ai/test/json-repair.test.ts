import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseStreamingJson, repairJson } from "../src/utils/json-parse.ts";

const PROPERTY_SEED = 1_269;

/** Characters that exercise every branch: quotes, backslashes, escapes, raw control characters, and non-ASCII. */
const unit = fc.constantFrom(
	'"',
	"\\",
	"u",
	"0",
	"a",
	"F",
	"g",
	"n",
	"q",
	"/",
	"\n",
	"\t",
	"\r",
	"\b",
	"\f",
	"\u0001",
	"\u001f",
	" ",
	"{",
	"}",
	":",
	",",
	"é",
	"😀",
);
const adversarialText = fc.array(unit, { maxLength: 40 }).map((units) => units.join(""));

/** A JSON string literal for `value` whose control characters are left raw, as some providers send them. */
function literalWithRawControlCharacters(value: string): string {
	return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

describe("repairJson", () => {
	it("escapes raw control characters inside strings", () => {
		expect(repairJson('{"a":"line one\nline two\tend"}')).toBe('{"a":"line one\\nline two\\tend"}');
		expect(repairJson('"\b\f\r"')).toBe('"\\b\\f\\r"');
		expect(repairJson('"\u0001\u001f"')).toBe('"\\u0001\\u001f"');
	});

	it("leaves whitespace outside strings alone", () => {
		const pretty = '{\n\t"a": 1,\r\n\t"b": [true, null]\n}';
		expect(repairJson(pretty)).toBe(pretty);
	});

	it("doubles a backslash before a character that is not a JSON escape", () => {
		expect(repairJson('"C:\\Users\\q"')).toBe('"C:\\\\Users\\\\q"');
		expect(JSON.parse(repairJson('"a\\qb"'))).toBe("a\\qb");
	});

	it("keeps valid escapes, including unicode escapes", () => {
		const valid = '"\\"\\\\\\/\\b\\f\\n\\r\\t\\u00e9\\uD83D\\uDE00"';
		expect(repairJson(valid)).toBe(valid);
	});

	it("doubles a backslash that ends the text inside a string", () => {
		expect(repairJson('{"path":"C:\\')).toBe('{"path":"C:\\\\');
	});

	it("returns valid JSON text unchanged", () => {
		fc.assert(
			fc.property(fc.jsonValue(), (value) => {
				const text = JSON.stringify(value);
				expect(repairJson(text)).toBe(text);
			}),
			{ seed: PROPERTY_SEED },
		);
	});

	it("repairs a string whose control characters were sent raw to JSON for the same string", () => {
		fc.assert(
			fc.property(adversarialText, (value) => {
				expect(JSON.parse(repairJson(literalWithRawControlCharacters(value)))).toBe(value);
			}),
			{ seed: PROPERTY_SEED },
		);
	});

	it("changes nothing when applied a second time", () => {
		fc.assert(
			fc.property(adversarialText, (text) => {
				const repaired = repairJson(text);
				expect(repairJson(repaired)).toBe(repaired);
			}),
			{ seed: PROPERTY_SEED },
		);
	});
});

describe("parseStreamingJson", () => {
	it("parses a tool argument that is cut off inside a string", () => {
		const complete = JSON.stringify({ path: "src/file.ts", content: 'const text = "quoted";\n' });
		expect(parseStreamingJson(complete.slice(0, -6))).toEqual({
			path: "src/file.ts",
			content: 'const text = "quoted',
		});
	});

	it("parses every prefix of a complete argument to an object", () => {
		fc.assert(
			fc.property(
				fc.record({ path: fc.string(), content: fc.string(), replaceAll: fc.boolean() }),
				fc.nat(),
				(value, cut) => {
					const text = JSON.stringify(value);
					const parsed = parseStreamingJson(text.slice(0, cut % (text.length + 1)));
					expect(parsed).toBeTypeOf("object");
					expect(parsed).not.toBeNull();
					// A completed prefix value never disagrees with the final one.
					if (typeof parsed.replaceAll === "boolean") expect(parsed.replaceAll).toBe(value.replaceAll);
				},
			),
			{ seed: PROPERTY_SEED },
		);
	});

	it("parses the complete argument exactly", () => {
		fc.assert(
			fc.property(fc.dictionary(fc.string(), fc.jsonValue()), (value) => {
				expect(parseStreamingJson(JSON.stringify(value))).toEqual(JSON.parse(JSON.stringify(value)));
			}),
			{ seed: PROPERTY_SEED },
		);
	});
});
