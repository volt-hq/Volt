import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { LspDiagnostic } from "../src/core/lsp/client.ts";
import { compareWithBaseline } from "../src/core/lsp/diagnostic-baseline.ts";
import { type DiagnosticFeedbackSnapshot, LspDiagnosticFeedback } from "../src/core/lsp/diagnostic-feedback.ts";

function finding(line: number, message = "problem", character = 0): LspDiagnostic {
	return {
		message,
		range: { start: { line, character }, end: { line, character: character + 3 } },
		severity: 1,
		code: "E1",
		source: "fixture",
	};
}

const lines = (count: number, prefix = "line") => Array.from({ length: count }, (_, i) => `${prefix} ${i}`);

describe("compareWithBaseline", () => {
	it("treats findings shifted by inserted or removed lines as pre-existing", () => {
		const before = lines(10).join("\n");
		const inserted = ["added a", "added b", ...lines(10)].join("\n");
		expect(compareWithBaseline([finding(5)], before, [finding(7)], inserted)).toEqual({
			introduced: [],
			preexisting: 1,
			resolved: 0,
		});
		const removed = lines(10).slice(2).join("\n");
		expect(compareWithBaseline([finding(5)], before, [finding(3)], removed).introduced).toEqual([]);
	});

	it("matches a finding that stays in the edited region, even at a new column", () => {
		const before = ["a", "import x", "b"].join("\n");
		const after = ["a", "import { x, y }", "b"].join("\n");
		expect(compareWithBaseline([finding(1)], before, [finding(1, "problem", 9)], after).introduced).toEqual([]);
	});

	it("reports a finding the edit introduced on an unchanged line, even with a matching message elsewhere", () => {
		const before = lines(6).join("\n");
		const after = ["inserted", ...lines(6)].join("\n");
		const introduced = finding(4);
		// line 0 shifts to 1; line 4 was clean before the insertion (old line 3).
		const comparison = compareWithBaseline([finding(0)], before, [finding(1), introduced], after);
		expect(comparison).toEqual({ introduced: [introduced], preexisting: 1, resolved: 0 });
	});

	it("matches one to one, so a duplicate is new and a missing finding is resolved", () => {
		const text = lines(4).join("\n");
		const duplicate = finding(2);
		expect(compareWithBaseline([finding(2)], text, [finding(2), duplicate], text)).toEqual({
			introduced: [duplicate],
			preexisting: 1,
			resolved: 0,
		});
		expect(compareWithBaseline([finding(1), finding(2, "other")], text, [finding(1)], text)).toEqual({
			introduced: [],
			preexisting: 1,
			resolved: 1,
		});
	});

	it("distinguishes message, code, source, and severity", () => {
		const text = lines(3).join("\n");
		for (const change of [{ message: "changed" }, { code: "E2" }, { source: "other" }, { severity: 2 }]) {
			const current = { ...finding(1), ...change };
			expect(compareWithBaseline([finding(1)], text, [current], text).introduced).toEqual([current]);
		}
		// Missing severity is the LSP error default.
		expect(compareWithBaseline([finding(1)], text, [{ ...finding(1), severity: undefined }], text).preexisting).toBe(
			1,
		);
	});

	it("maps end-of-file positions one past the last line", () => {
		const before = "a\nb";
		const after = "new\na\nb";
		expect(compareWithBaseline([finding(2)], before, [finding(3)], after).introduced).toEqual([]);
	});

	it("never reports unchanged findings as new when lines are inserted anywhere", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 40 }),
				fc.uniqueArray(fc.nat(39), { maxLength: 8 }),
				fc.nat(40),
				fc.integer({ min: 1, max: 5 }),
				(count, findingLines, insertAt, insertCount) => {
					const oldLines = lines(count);
					const at = Math.min(insertAt, count);
					const newLines = [...oldLines.slice(0, at), ...lines(insertCount, "inserted"), ...oldLines.slice(at)];
					const baseline = findingLines.filter((line) => line < count).map((line) => finding(line, `m${line}`));
					const current = baseline.map((item) =>
						finding(item.range.start.line + (item.range.start.line >= at ? insertCount : 0), item.message),
					);
					const comparison = compareWithBaseline(baseline, oldLines.join("\n"), current, newLines.join("\n"));
					expect(comparison).toEqual({ introduced: [], preexisting: baseline.length, resolved: 0 });
				},
			),
		);
	});
});

describe("baseline delivery", () => {
	const before = ["one", "two"].join("\n");
	function render(
		feedback: LspDiagnosticFeedback,
		sequence: number,
		diagnostics: LspDiagnostic[],
		baseline: LspDiagnostic[] | undefined,
		overrides: Partial<DiagnosticFeedbackSnapshot> = {},
	): string {
		return feedback.render(
			"fixture\u0000/root",
			sequence,
			[
				{
					path: "/a.foo",
					displayPath: "a.foo",
					diagnostics,
					freshness: "fresh",
					...(baseline ? { baseline: { diagnostics: baseline, before, after: before } } : {}),
					...overrides,
				},
			],
			1,
			20,
		);
	}

	it("summarizes pre-existing findings once and lists only introduced ones", () => {
		const feedback = new LspDiagnosticFeedback();
		const first = render(feedback, 1, [finding(0, "old")], [finding(0, "old")]);
		expect(first).toBe(
			"a.foo: 1 pre-existing diagnostic not shown (present before this edit; use lsp diagnostics for the full list).",
		);
		expect(render(feedback, 2, [finding(0, "old")], [finding(0, "old")])).toBe("");
		const introduced = render(feedback, 3, [finding(0, "old"), finding(1, "new")], [finding(0, "old")]);
		expect(introduced).toBe("New diagnostics (fresh):\na.foo(2,1): error: new [fixture E1]");
	});

	it("does not summarize findings an earlier report already listed", () => {
		const feedback = new LspDiagnosticFeedback();
		expect(render(feedback, 1, [finding(0)], [])).toContain("a.foo(1,1): error: problem");
		expect(render(feedback, 2, [finding(0)], [finding(0)])).toBe("");
		const unbaselined = new LspDiagnosticFeedback();
		render(unbaselined, 1, [finding(0)], undefined);
		expect(render(unbaselined, 2, [finding(0)], [finding(0)])).toBe("");
	});

	it("reports baseline findings the edit resolved only on fresh evidence", () => {
		const feedback = new LspDiagnosticFeedback();
		expect(render(feedback, 1, [], [finding(0)], { freshness: "unverified" })).toBe("");
		expect(render(feedback, 2, [], [finding(0), finding(1)])).toBe(
			"a.foo: 2 diagnostics present before this edit no longer reported (fresh snapshot; not a build check).",
		);
	});

	it("labels best-effort introduced findings and keeps the fallback labeled as unbaselined", () => {
		const feedback = new LspDiagnosticFeedback();
		expect(render(feedback, 1, [finding(0)], [], { freshness: "unverified" })).toContain(
			"New best-effort diagnostics (unversioned; freshness: unverified):",
		);
		const fallback = render(new LspDiagnosticFeedback(), 1, [finding(0)], undefined);
		expect(fallback).toContain(
			"Diagnostics (fresh; pre-edit baseline unavailable, may include pre-existing findings):",
		);
		expect(fallback).toContain("a.foo(1,1): error: problem");
	});

	it("does not repeat baselined findings when a later check has no baseline", () => {
		const feedback = new LspDiagnosticFeedback();
		render(feedback, 1, [finding(0)], [finding(0)]);
		expect(render(feedback, 2, [finding(0)], undefined)).toBe("");
		expect(render(feedback, 3, [finding(0), finding(1, "later")], undefined)).toContain("later");
	});
});
