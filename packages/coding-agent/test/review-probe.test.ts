import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { checkProbeBase, type ProbeObservation } from "../src/core/review-probe/compare.ts";
import { createProbePlan, type ProbePlan, type ProbePlanInput } from "../src/core/review-probe/plan.ts";
import type { ReviewSnapshotSide } from "../src/core/review-snapshot.ts";

function digest(value: string) {
	return createHash("sha256").update(value).digest("hex");
}

function planInput(expected = true) {
	return {
		selector: {
			path: "Sources/ProviderRecord.swift",
			base: { startLine: 3, endLine: 18 },
			head: { startLine: 4, endLine: 20 },
			subject: "ProviderRecord",
			recipe: "swift-decode",
			fixture: "provider-id",
		},
		runId: "run-1",
		round: 1,
		passId: 2,
		trustedRoot: "/review/example",
		hunkId: "hunk-1",
		snapshot: {
			baseTree: "a".repeat(40),
			headTree: "b".repeat(40),
			baseCommit: "c".repeat(40),
			headCommit: "d".repeat(40),
		},
		baseBlob: "e".repeat(40),
		headBlob: "f".repeat(40),
		digests: {
			policy: digest("policy"),
			pack: digest("pack"),
			image: digest("image"),
			adapter: digest("adapter"),
			recipe: digest("recipe"),
			environment: digest("environment"),
			fixture: digest("fixture"),
			dependencies: digest("dependencies"),
			limits: digest("limits"),
			baseInput: digest("base"),
			headInput: digest("head"),
		},
		recipe: {
			id: "swift-decode",
			fixture: "provider-id",
			scope: "linux-slice",
			primary: { inputDigest: digest("example-ci"), expected },
			positive: { inputDigest: digest("local"), expected: true },
			negative: { inputDigest: digest("bad name"), expected: false },
		},
	} satisfies ProbePlanInput;
}

describe("frozen native review plan", () => {
	it("copies host data without freezing the caller or allowing nested plan mutations", () => {
		const input = planInput();
		const plan = createProbePlan(input);
		input.selector.head.startLine++;
		input.snapshot.headTree = input.snapshot.baseTree;
		input.digests.adapter = digest("new");
		input.recipe.primary.expected = false;
		input.recipe.negative.inputDigest = digest("changed");
		expect(plan).toMatchObject(planInput());
		for (const part of [
			plan,
			plan.selector,
			plan.selector.base,
			plan.selector.head,
			plan.snapshot,
			plan.digests,
			plan.recipe,
			plan.recipe.primary,
			plan.recipe.positive,
			plan.recipe.negative,
			plan.nonces,
		]) {
			expect(Object.isFrozen(part)).toBe(true);
		}
	});

	it("gives equivalent plans the same digest but fresh independent 128-bit side nonces", () => {
		const input = planInput();
		const first = createProbePlan(input);
		const { headInput, ...rest } = input.digests;
		const second = createProbePlan({ ...input, digests: { headInput, ...rest } });
		expect(first.digest).toMatch(/^[0-9a-f]{64}$/);
		expect(second.digest).toBe(first.digest);
		const nonces = [...Object.values(first.nonces), ...Object.values(second.nonces)];
		for (const nonce of nonces) expect(nonce).toMatch(/^[0-9a-f]{32}$/);
		expect(new Set(nonces).size).toBe(4);
	});

	it("binds review, snapshot, declaration, fixture and build identities in fixed slots", () => {
		const input = planInput();
		const { selector, recipe, snapshot, digests } = input;
		const oid = "1".repeat(40);
		const changes: Partial<ProbePlanInput>[] = [
			{ runId: "run-2" },
			{ round: 2 },
			{ passId: 3 },
			{ trustedRoot: "/other" },
			{ hunkId: "hunk-2" },
			{ baseBlob: oid },
			{ headBlob: oid },
			...Object.keys(snapshot).map((key) => ({ snapshot: { ...snapshot, [key]: oid } })),
			{ snapshot: { ...snapshot, mergeBaseCommit: oid } },
			{ snapshot: { ...snapshot, headCommit: undefined } },
			{ selector: { ...selector, path: "Another.swift" } },
			{ selector: { ...selector, subject: "Other" } },
			{ selector: { ...selector, base: { ...selector.base, startLine: 1 } } },
			{ selector: { ...selector, head: { ...selector.head, endLine: 21 } } },
			{ selector: { ...selector, recipe: "other" }, recipe: { ...recipe, id: "other" } },
			{ selector: { ...selector, fixture: "other" }, recipe: { ...recipe, fixture: "other" } },
			{ recipe: { ...recipe, scope: "darwin-product" } },
			{ recipe: planInput(false).recipe },
			...(["primary", "positive", "negative"] as const).map((key) => ({
				recipe: { ...recipe, [key]: { ...recipe[key], inputDigest: digest("changed") } },
			})),
			...Object.keys(digests).map((key) => ({ digests: { ...digests, [key]: digest("changed") } })),
		];
		const hashes = [input, ...changes].map((change) => createProbePlan({ ...input, ...change }).digest);
		expect(new Set(hashes).size).toBe(hashes.length);
	});

	it("distinguishes adjacent fields even when concatenation would be ambiguous", () => {
		const input = planInput();
		const first = createProbePlan({ ...input, trustedRoot: "/é", hunkId: "ab" });
		const second = createProbePlan({ ...input, trustedRoot: "/éa", hunkId: "b" });
		expect(first.digest).not.toBe(second.digest);
	});

	it("rejects aliases, invalid ranges, selector overrides and mismatched or incomplete host pins", () => {
		const input = planInput();
		const { selector, recipe } = input;
		const invalid = [
			{ selector: { ...selector, path: "./Alias.swift" } },
			{ selector: { ...selector, subject: "foo()" } },
			{ selector: { ...selector, expected: false } },
			{ selector: { ...selector, base: { startLine: 3, endLine: 2 } } },
			{ selector: { ...selector, head: { startLine: 0, endLine: 1 } } },
			{ selector: { ...selector, head: { startLine: 1, endLine: 1.5 } } },
			{ selector: { ...selector, head: { ...selector.head, code: "extra" } } },
			{ selector: { ...selector, fixture: "unapproved" } },
			{ recipe: { ...recipe, id: "other" } },
			{ digests: { ...input.digests, environment: "" } },
			{ snapshot: { ...input.snapshot, headTree: "short" } },
			{ baseBlob: "" },
			{ runId: "" },
			{ round: 0 },
			{ passId: NaN },
		];
		for (const change of invalid) expect(() => createProbePlan({ ...input, ...change })).toThrow();
	});

	it("rejects reused case bytes and invalid expectations regardless of the case labels", () => {
		const input = planInput();
		const { primary, positive, negative } = input.recipe;
		for (const change of [
			{ primary: { ...primary, inputDigest: positive.inputDigest } },
			{ primary: { ...primary, inputDigest: negative.inputDigest } },
			{ negative: { ...negative, inputDigest: positive.inputDigest } },
			{ primary: { ...primary, expected: 1 } },
			{ positive: { ...positive, expected: false } },
			{ negative: { ...negative, expected: true } },
		]) {
			const recipe = Object.assign({}, input.recipe, change);
			expect(() => createProbePlan({ ...input, recipe })).toThrow();
		}
	});
});

function success(plan: ProbePlan, side: ReviewSnapshotSide, primary = true) {
	return {
		side,
		planDigest: plan.digest,
		nonce: plan.nonces[side],
		status: "success",
		rows: [
			[primary, true, false],
			[primary, true, false],
		],
	} satisfies ProbeObservation;
}

describe("advisory native comparison", () => {
	it.each([
		[true, false, "difference"],
		[false, true, "difference"],
		[true, true, "unchanged"],
		[false, false, "unchanged"],
	] as const)("expected base %s, observed head %s: %s", (expected, head, kind) => {
		const plan = createProbePlan(planInput(expected));
		const before = success(plan, "base", expected);
		const base = checkProbeBase(plan, before);
		if (base.kind !== "ready") throw new Error("Expected a valid baseline");
		// The caller can reuse its own buffers without changing the accepted base.
		before.rows[0][0] = !expected;
		expect(base.compareHead(success(plan, "head", head))).toStrictEqual({
			kind,
			scope: "linux-slice",
			primary: [expected, head],
			controls: "stable",
			repeats: 2,
			advisory: true,
		});
	});

	it.each([true, false])("stops before head when the base contradicts expected %s, even for a fix", (expected) => {
		const plan = createProbePlan(planInput(expected));
		expect(checkProbeBase(plan, success(plan, "base", !expected))).toStrictEqual({
			kind: "baseline_failed",
			advisory: true,
		});
	});
});

describe.each(["base", "head"] as const)("native %s gates", (side) => {
	const plan = createProbePlan(planInput());
	const valid = success(plan, side, side === "base");
	const protocol = { kind: "inconclusive", reason: "protocol", advisory: true };

	function check(observation: unknown) {
		if (side === "base") return checkProbeBase(plan, observation);
		const base = checkProbeBase(plan, success(plan, "base"));
		if (base.kind !== "ready") throw new Error("Expected a valid baseline");
		return base.compareHead(observation);
	}

	it("rejects stale revisions, swapped sides and reused nonces before interpreting results", () => {
		const otherSide = side === "base" ? "head" : "base";
		const previous = createProbePlan(planInput());
		const revised = createProbePlan({ ...planInput(), headBlob: "9".repeat(40) });
		for (const change of [
			{ side: otherSide },
			{ nonce: plan.nonces[otherSide] },
			{ nonce: previous.nonces[side] },
			{ planDigest: revised.digest },
			{ nonce: undefined },
			{ planDigest: undefined },
		]) {
			expect(check({ ...valid, ...change })).toStrictEqual(protocol);
		}
	});

	it.each([
		["unavailable", "unavailable"],
		["unsupported", "unsupported"],
		["busy", "busy"],
		["budget", "budget"],
		["timeout", "budget"],
		["limit", "budget"],
		["build", "build"],
		["runtime", "runtime"],
		["crash", "runtime"],
		["cleanup", "cleanup"],
		["protocol", "protocol"],
		["unknown guest text", "protocol"],
	])("treats %s as inconclusive even with convincing rows", (status, reason) => {
		expect(check({ ...valid, status, diagnostic: "private failure" })).toStrictEqual({
			kind: "inconclusive",
			reason,
			advisory: true,
		});
	});

	it("keeps cancellation separate even when late results are present", () => {
		expect(check({ status: "cancelled" })).toStrictEqual({ kind: "cancelled" });
		expect(check({ ...valid, status: "cancelled" })).toStrictEqual({ kind: "cancelled" });
	});

	it("requires a successful, closed observation with two dense rows of three literal booleans", () => {
		const [row] = valid.rows;
		const hole = new Array(3);
		hole[0] = true;
		hole[1] = true;
		const accessor = Object.defineProperty([...row], 0, {
			get() {
				throw new Error("must not read");
			},
		});
		for (const rows of [
			undefined,
			null,
			{},
			[],
			[row],
			[row, row, row],
			new Array(2),
			[row, null],
			[[true, true], row],
			[row, [...row, false]],
			[hole, hole],
			[row, accessor],
			[[0, true, false], row],
			[row, ["false", true, false]],
			[row, [false, null, false]],
			[
				[false, false, false],
				[false, false, undefined],
			],
		]) {
			expect(check({ ...valid, rows })).toStrictEqual(protocol);
		}
		for (const invalid of [null, undefined, {}, { ...valid, status: undefined }, { ...valid, error: "crash" }]) {
			expect(check(invalid)).toStrictEqual(protocol);
		}
	});

	it.each([
		["primary", [true, true, false], [false, true, false]],
		["positive control", [false, false, false], [false, true, false]],
		["negative control", [false, true, true], [false, true, false]],
	])("checks stability of the %s before controls or expectations", (_name, one, two) => {
		expect(check({ ...valid, rows: [one, two] })).toStrictEqual({ kind: "unstable", advisory: true });
	});

	it.each([
		[false, false],
		[true, true],
		[false, true],
	])("rejects stable controls (%s, %s) before interpreting the primary", (positive, negative) => {
		const row = [false, positive, negative];
		expect(check({ ...valid, rows: [row, row] })).toStrictEqual({ kind: "control_failed", advisory: true });
	});
});
