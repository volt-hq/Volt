import { describe, expect, it } from "vitest";
import { REVIEW_PATH_MAX_LENGTH } from "../src/core/review-path.ts";
import type { ProbeComparison } from "../src/core/review-probe/compare.ts";
import {
	createProbeSelectorGate,
	INVALID_PROBE_SELECTOR,
	PROBE_LIMIT_REACHED,
	probeResidualRisk,
	readProbeSelector,
} from "../src/core/review-probe/tool.ts";

const CANARY = "probe-selector-canary-7f3a";
const valid = () => ({
	path: "Sources/ExampleKit/ProviderRecord.swift",
	base: { startLine: 3, endLine: 18 },
	head: { startLine: 3, endLine: 18 },
	subject: "ProviderRecord",
	recipe: "swift-decode",
	fixture: "provider-id",
});

function rejects(input: unknown) {
	let message: string | undefined;
	try {
		readProbeSelector(input);
	} catch (error) {
		message = error instanceof Error ? error.message : String(error);
	}
	expect(message).toBe(INVALID_PROBE_SELECTOR);
}

describe("probe selector", () => {
	it("returns a fresh frozen copy of an exact selector", () => {
		const input = valid();
		const selector = readProbeSelector(input);
		expect(selector).toEqual(input);
		expect(selector).not.toBe(input);
		expect(selector.base).not.toBe(input.base);
		expect(Object.isFrozen(selector) && Object.isFrozen(selector.base) && Object.isFrozen(selector.head)).toBe(true);
		input.base.startLine = 1;
		expect(selector.base.startLine).toBe(3);
		expect(readProbeSelector(Object.assign(Object.create(null), valid()))).toEqual(valid());
	});

	const cases: [string, unknown][] = [
		["a non-object", CANARY],
		["an array", [valid()]],
		["null", null],
		["an extra top-level key", { ...valid(), note: CANARY }],
		["an extra range key", { ...valid(), base: { startLine: 3, endLine: 18, note: CANARY } }],
		["a missing key", (({ fixture: _fixture, ...rest }) => rest)(valid())],
		["a symbol key", { ...valid(), [Symbol(CANARY)]: 1 }],
		[
			"a getter",
			Object.defineProperty(valid(), "subject", {
				enumerable: true,
				get: () => {
					throw new Error(CANARY);
				},
			}),
		],
		["a non-enumerable field", Object.defineProperty(valid(), "path", { enumerable: false, value: valid().path })],
		["a class instance", Object.assign(new (class Selector {})(), valid())],
		[
			"an inherited field",
			Object.assign(Object.create({ fixture: "provider-id" }), (({ fixture: _f, ...rest }) => rest)(valid())),
		],
		["a numeric string line", { ...valid(), base: { startLine: "3", endLine: 18 } }],
		["a float line", { ...valid(), head: { startLine: 3.5, endLine: 18 } }],
		["an unsafe line", { ...valid(), head: { startLine: 3, endLine: Number.MAX_SAFE_INTEGER + 1 } }],
		["line zero", { ...valid(), base: { startLine: 0, endLine: 18 } }],
		["a reversed range", { ...valid(), base: { startLine: 18, endLine: 3 } }],
		["an array range", { ...valid(), head: [3, 18] }],
		["a Swift keyword", { ...valid(), subject: "struct" }],
		["a Python keyword", { ...valid(), subject: "lambda" }],
		["a C keyword", { ...valid(), subject: "_Generic" }],
		["a qualified subject", { ...valid(), subject: `ExampleKit.${CANARY}` }],
		["an 81-character subject", { ...valid(), subject: `A${"b".repeat(80)}` }],
		["a recipe with a slash", { ...valid(), recipe: `swift/${CANARY}` }],
		["an empty fixture", { ...valid(), fixture: "" }],
		["a number for a string", { ...valid(), recipe: 1 }],
		["an empty path", { ...valid(), path: "" }],
		["a NUL in the path", { ...valid(), path: `Sources/${CANARY}\0.swift` }],
		["a lone surrogate", { ...valid(), path: `Sources/\uD800${CANARY}.swift` }],
		["an oversized path", { ...valid(), path: `${CANARY}/${"a".repeat(REVIEW_PATH_MAX_LENGTH)}` }],
		["more than 16 KiB of UTF-8", { ...valid(), path: `${CANARY}/${"\u00e9".repeat(8200)}.swift` }],
		[
			"a proxy",
			new Proxy(valid(), {
				ownKeys: () => {
					throw new Error(CANARY);
				},
			}),
		],
	];
	it.each(cases)("rejects %s with fixed text", (_name, input) => rejects(input));

	it("charges every call, valid or not, and refuses the third with fixed text", () => {
		const gate = createProbeSelectorGate();
		expect(() => gate({ ...valid(), subject: CANARY.replaceAll("-", "/") })).toThrow(INVALID_PROBE_SELECTOR);
		expect(gate(valid())).toEqual(valid());
		let message: string | undefined;
		try {
			gate(valid());
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toBe(PROBE_LIMIT_REACHED);
		expect(() => gate({ note: CANARY })).toThrow(PROBE_LIMIT_REACHED);
	});
});

describe("probe residual risk", () => {
	const swift = { language: "swift" as const, scope: "linux-slice" as const };
	const stable = { controls: "stable", repeats: 2, advisory: true } as const;
	const lines: [ProbeComparison, string | undefined][] = [
		[
			{ kind: "difference", scope: "linux-slice", primary: [true, false], ...stable },
			"Isolated Swift slice (Linux) probe: repeated difference; advisory, not proof.",
		],
		[
			{ kind: "unchanged", scope: "linux-slice", primary: [true, true], ...stable },
			"Isolated Swift slice (Linux) probe: no difference on repeat; advisory, not proof.",
		],
		[
			{ kind: "unstable", advisory: true },
			"Isolated Swift slice (Linux) probe: unstable result; no runtime conclusion.",
		],
		[
			{ kind: "control_failed", advisory: true },
			"Isolated Swift slice (Linux) probe: control failed; no runtime conclusion.",
		],
		[
			{ kind: "baseline_failed", advisory: true },
			"Isolated Swift slice (Linux) probe: base did not match the expected result; no runtime conclusion.",
		],
		[{ kind: "inconclusive", reason: "busy", advisory: true }, "Native probe unavailable; no runtime conclusion."],
		[
			{ kind: "inconclusive", reason: "unavailable", advisory: true },
			"Native probe unavailable; no runtime conclusion.",
		],
		[{ kind: "inconclusive", reason: "budget", advisory: true }, "Native probe unavailable; no runtime conclusion."],
		[
			{ kind: "inconclusive", reason: "cleanup", advisory: true },
			"Native probe inconclusive; no runtime conclusion.",
		],
		[
			{ kind: "inconclusive", reason: "protocol", advisory: true },
			"Native probe inconclusive; no runtime conclusion.",
		],
		[{ kind: "cancelled" }, undefined],
	];
	it.each(lines)("describes %j", (comparison, line) => {
		expect(probeResidualRisk(comparison, swift, false)).toBe(line);
		expect(probeResidualRisk(comparison, swift, true)).toBe(
			line === undefined ? undefined : "Native probes: 1 advisory result; no proof or coverage.",
		);
	});

	it("names the macOS consumer scope and the recipe language", () => {
		const comparison: ProbeComparison = {
			kind: "difference",
			scope: "darwin-product",
			primary: [true, false],
			...stable,
		};
		expect(probeResidualRisk(comparison, { language: "swift", scope: "darwin-product" }, false)).toBe(
			"Isolated Swift consumer (macOS) probe: repeated difference; advisory, not proof.",
		);
		expect(probeResidualRisk(comparison, { language: "c", scope: "linux-slice" }, false)).toBe(
			"Isolated C slice (Linux) probe: repeated difference; advisory, not proof.",
		);
	});
});
