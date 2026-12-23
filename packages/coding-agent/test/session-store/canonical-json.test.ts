import { deepStrictEqual } from "node:assert/strict";
import * as fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
	cloneCanonicalSessionStoreJson,
	parseCanonicalSessionStoreJson,
	stringifyCanonicalSessionStoreJson,
} from "../../src/core/session-store/canonical-json.ts";

const PROPERTY_SEED = 1_465;
const DESCRIPTION = "Stored value";

/** The parser as it was when it made one canonical value to compare and another to return. */
function parseInTwoPasses(text: string, description: string): unknown {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new TypeError(`${description} is not valid JSON`, { cause: error });
	}
	const canonical = stringifyCanonicalSessionStoreJson(parsed, description);
	if (canonical !== text) throw new TypeError(`${description} is not encoded as canonical JSON`);
	return cloneCanonicalSessionStoreJson(parsed, description);
}

type Outcome = { value: unknown; text: string } | { errorClass: unknown; message: string };

function outcome(parse: (text: string, description: string) => unknown, text: string): Outcome {
	try {
		const value = parse(text, DESCRIPTION);
		// The text tells the order of the keys, which an equality check ignores.
		return { value, text: JSON.stringify(value) };
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		return { errorClass: error.constructor, message: error.message };
	}
}

const spelledString = fc.oneof(
	fc.string({ unit: "binary", maxLength: 6 }).map((value) => JSON.stringify(value)),
	fc.constantFrom('"\\u0061"', '"\\/"', '"\\n"', '"\\u000a"', '"\\ud800"', '"\ud800"', '"\\ud83d\\ude00"'),
);
const spelledKey = fc.oneof(
	fc.constantFrom('"__proto__"', '"toJSON"', '"constructor"', '"10"', '"9"', '"a"', '"b"', '"\\u0061"'),
	spelledString,
);
const spelledNumber = fc.oneof(
	fc.double({ noNaN: true, noDefaultInfinity: true }).map((value) => JSON.stringify(value)),
	fc.constantFrom("0", "-0", "-0.0", "1.0", "1e2", "1e400", "-1e400", "1e-400", "12345678901234567890"),
);
const gap = fc.constantFrom("", "", "", " ", "\n", "\t");

/** Valid JSON in any spelling: keys in any order and repeated, whitespace, escapes and number forms. */
const spelledJson = fc.letrec<{ value: string; array: string; object: string }>((tie) => ({
	value: fc.oneof(
		{ depthSize: "small" },
		fc.constantFrom("null", "true", "false"),
		spelledNumber,
		spelledString,
		tie("array"),
		tie("object"),
	),
	array: fc
		.tuple(fc.array(tie("value"), { maxLength: 4 }), gap)
		.map(([items, space]) => `[${space}${items.join(`,${space}`)}]`),
	object: fc
		.tuple(fc.array(fc.tuple(spelledKey, tie("value")), { maxLength: 4 }), gap)
		.map(([members, space]) => `{${members.map(([key, value]) => `${key}:${space}${value}`).join(",")}${space}}`),
})).value;

/** The canonical text of such JSON, where it has one. */
const canonicalJson = spelledJson.map((text) => {
	try {
		return stringifyCanonicalSessionStoreJson(JSON.parse(text), DESCRIPTION);
	} catch {
		return text;
	}
});

describe("canonical session store JSON parser", () => {
	it(`returns or rejects what the two-pass parser does (seed ${PROPERTY_SEED})`, () => {
		let accepted = 0;
		let rejected = 0;
		fc.assert(
			fc.property(fc.oneof(canonicalJson, spelledJson, fc.string()), (text) => {
				const expected = outcome(parseInTwoPasses, text);
				if ("value" in expected) accepted += 1;
				else rejected += 1;
				// Not toStrictEqual: it takes a "constructor" key, which is data here, for the type of the object.
				deepStrictEqual(outcome(parseCanonicalSessionStoreJson, text), expected);
			}),
			{ seed: PROPERTY_SEED, numRuns: 1_000 },
		);
		expect(accepted).toBeGreaterThan(100);
		expect(rejected).toBeGreaterThan(100);
	});

	it.each([
		['{"a":1,"b":[true,null,"x"]}', { a: 1, b: [true, null, "x"] }],
		['{"9":2,"10":1}', { 9: 2, 10: 1 }],
	])("accepts %s", (text, value) => {
		expect(parseCanonicalSessionStoreJson(text, DESCRIPTION)).toStrictEqual(value);
	});

	it("keeps __proto__ an own property of an ordinary object", () => {
		const value = parseCanonicalSessionStoreJson('{"__proto__":{"a":1}}', DESCRIPTION);
		expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
		expect(Object.entries(value as object)).toEqual([["__proto__", { a: 1 }]]);
	});

	it.each([
		["unsorted keys", '{"b":1,"a":2}', "is not encoded as canonical JSON"],
		["leading whitespace", ' {"a":1}', "is not encoded as canonical JSON"],
		["duplicate keys", '{"a":1,"a":2}', "is not encoded as canonical JSON"],
		["integer keys out of order", '{"10":1,"9":2}', "is not encoded as canonical JSON"],
		["negative zero", "-0", "contains invalid JSON data at $: negative zero is not canonical JSON"],
		["a number beyond the finite range", "1e400", "contains invalid JSON data at $: numbers must be finite"],
		["incomplete JSON", "{", "is not valid JSON"],
	])("rejects %s", (_case, text, reason) => {
		expect(outcome(parseCanonicalSessionStoreJson, text)).toStrictEqual({
			errorClass: TypeError,
			message: `${DESCRIPTION} ${reason}`,
		});
	});

	it("canonicalizes the value once per parse", () => {
		const data = { a: [1, { b: "x" }], c: { d: null } };
		const text = JSON.stringify(data);
		// Canonicalizing reads the properties of each object and array once.
		const reads = vi.spyOn(Object, "getOwnPropertyDescriptors");
		try {
			reads.mockClear();
			cloneCanonicalSessionStoreJson(data, DESCRIPTION);
			const onePass = reads.mock.calls.length;
			reads.mockClear();
			parseCanonicalSessionStoreJson(text, DESCRIPTION);
			const parse = reads.mock.calls.length;
			expect(onePass).toBeGreaterThan(0);
			expect(parse).toBe(onePass);
		} finally {
			reads.mockRestore();
		}
	});

	it("returns a value its caller may change", () => {
		const text = '{"list":[1,{"b":"x"}],"nested":{"c":null}}';
		const original = JSON.parse(text);
		const first = parseCanonicalSessionStoreJson(text, DESCRIPTION) as {
			list: [number, { b?: string }, ...unknown[]];
			nested: Record<string, unknown>;
			added?: boolean;
		};
		const second = parseCanonicalSessionStoreJson(text, DESCRIPTION);

		first.list[0] = 2;
		first.list.push("more");
		delete first.list[1].b;
		first.nested.c = "changed";
		first.added = true;

		expect(first).toEqual({ list: [2, {}, "more"], nested: { c: "changed" }, added: true });
		expect(second).toStrictEqual(original);
		expect(parseCanonicalSessionStoreJson(text, DESCRIPTION)).toStrictEqual(original);
	});
});
