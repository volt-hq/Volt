import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveReviewTarget } from "../src/core/review.ts";
import { createReviewReplay } from "../src/core/review-replay.ts";
import {
	type ReviewCandidate,
	type ReviewVerificationReport,
	validateReviewVerification,
} from "../src/core/review-report.ts";
import type { ReviewSnapshot } from "../src/core/review-snapshot.ts";
import { createReviewSnapshotTools, ReviewCoverageTracker } from "../src/core/review-tools.ts";

const path = "guard.ts";
const first = { startLine: 1, endLine: 1 };
const probe = {
	path,
	base: first,
	head: first,
	args: "[0]",
	expected: "true",
	controlArgs: "[1]",
	expectedControl: "true",
};
const candidate: ReviewCandidate = {
	candidateId: "zero",
	title: "Keep zero valid",
	body: "A zero value no longer passes the guard.",
	trigger: "Validate zero",
	impact: "Rejects valid input",
	category: "validation",
	rootCauseKey: "zero-guard",
	priority: 2,
	confidence: 0.9,
	changeLocation: { path, side: "head", ...first },
	evidenceLocations: [],
};
const empty: ReviewVerificationReport = {
	summary: "Checked",
	assessment: "complete",
	decisions: [],
	priorFindingDecisions: [],
	limitations: [],
};

describe("sandboxed differential verification", () => {
	let cwd: string;
	let snapshot: ReviewSnapshot;
	beforeAll(async () => {
		cwd = mkdtempSync(join(tmpdir(), "volt-replay-"));
		const source = (comparison: string) =>
			[
				`export const valid = (n: number) => n ${comparison} 0;`,
				`export function other(n: number) { return n ${comparison} 0; }`,
				`export function isolated(n: number) { if (typeof process !== 'undefined' || typeof require !== 'undefined' || typeof fetch !== 'undefined' || Object.keys(tools).length || load('seen')) throw Error(); store('seen',true); return n ${comparison} 0; }`,
				`export function malformed(n: number) { return n ${comparison} 0 ? true : undefined; }`,
				`export function loop(n: number) { while (n ${comparison} 0) {} }`,
			].join("\n");
		const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
		git("init", "--initial-branch=main");
		writeFileSync(join(cwd, path), source(">="));
		git("add", path);
		git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "base");
		writeFileSync(join(cwd, path), source(">"));
		const result = await resolveReviewTarget({ kind: "uncommitted" }, cwd);
		if ("error" in result) throw new Error(result.error);
		snapshot = result;
	});
	afterAll(async () => {
		await snapshot?.dispose();
		rmSync(cwd, { recursive: true, force: true });
	});

	async function verifier(options: { inspect?: boolean; exclude?: boolean; trusted?: () => boolean } = {}) {
		const tracker = new ReviewCoverageTracker();
		const scope = new Set(
			options.exclude ? [] : snapshot.changedFiles.flatMap((file) => file.hunks.map((hunk) => hunk.id)),
		);
		const replay = createReviewReplay(snapshot, scope, tracker, options.trusted ?? (() => true));
		if (options.inspect !== false) {
			const diff = createReviewSnapshotTools(snapshot, tracker).find((tool) => tool.name === "review_diff")!;
			await diff.execute("read", { path }, undefined, undefined, {} as never);
		}
		return {
			combine: replay.combine,
			async run(params = probe, signal?: AbortSignal) {
				const result = await replay.tool.execute("call", params, signal, undefined, {} as never);
				const content = result.content[0];
				if (content?.type !== "text") throw new Error("Missing observations");
				return JSON.parse(content.text.slice(content.text.indexOf("{"))) as {
					proofId?: string;
					head: { actual: string };
					reason?: string;
				};
			},
		};
	}

	it("isolates calls from the host, tool bindings, and even previous sandbox writes", async () => {
		const replay = await verifier();
		const lines = { startLine: 3, endLine: 3 };
		const result = await replay.run({ ...probe, head: lines, base: lines });
		expect(result).toMatchObject({
			proofId: expect.any(String),
			base: { actual: "true" },
			head: { actual: "false" },
		});
	});

	it("requires trust, in-scope coverage by this verifier, and a live signal", async () => {
		for (const options of [{ inspect: false }, { exclude: true }, { trusted: () => false }]) {
			await expect((await verifier(options)).run()).rejects.toThrow(/inspected|trusted/);
		}
		const replay = await verifier();
		await expect(replay.run(probe, AbortSignal.abort())).rejects.toThrow(/abort/i);
		const lines = { startLine: 5, endLine: 5 };
		await expect(replay.run({ ...probe, head: lines, base: lines })).rejects.toThrow(/compute_budget|timeout/);
	});

	it("does not certify a failing baseline, unchanged behavior, bad control, or malformed observations", async () => {
		const replay = await verifier();
		for (const changes of [{ expected: "false" }, { args: "[2]" }, { expectedControl: "false" }]) {
			expect((await replay.run({ ...probe, ...changes })).proofId).toBeUndefined();
		}
		const lines = { startLine: 4, endLine: 4 };
		await expect(replay.run({ ...probe, head: lines, base: lines })).rejects.toThrow(/JSON/);
		await expect(replay.run()).rejects.toThrow(/limit/);
	});

	it("binds proof to the observation, pass and function, preserves prior decisions and rejects duplicate claims", async () => {
		let trusted = true;
		const replay = await verifier({ trusted: () => trusted });
		const result = await replay.run();
		expect(result.proofId).toBeDefined();
		const item = {
			candidate,
			actual: result.head.actual,
			proofId: result.proofId!,
			rationale: "The stricter comparison rejects zero.",
		};
		const submission = { ...empty, reproduced: [item] };
		const confirmed = await replay.combine([], submission);
		expect(confirmed.candidates).toHaveLength(1);
		expect(confirmed.report).not.toHaveProperty("reproduced");
		expect(confirmed.report.decisions).toMatchObject([{ candidateId: "zero", outcome: "accept" }]);
		const prior = {
			id: "previous",
			...candidate,
			fingerprint: confirmed.candidates[0]!.fingerprint,
			status: "open" as const,
			verification: { outcome: "accepted" as const, confidence: 1, method: "review", rationale: "checked" },
		};
		expect(validateReviewVerification(confirmed.candidates, confirmed.report, [prior])).toHaveLength(1);
		const linked = await replay.combine([], {
			...submission,
			priorFindingDecisions: [
				{
					findingId: prior.id,
					outcome: "open",
					candidateId: "zero",
					confidence: 1,
					method: "review",
					rationale: "same",
				},
			],
		});
		expect(validateReviewVerification(linked.candidates, linked.report, [prior], { reportedAgain: true })).toEqual(
			[],
		);
		expect(
			(await replay.combine([], { ...empty, reproduced: [{ ...item, candidate: { ...candidate, priority: 3 } }] }))
				.error,
		).toContain("P3");
		const another = { ...candidate, candidateId: "other", rootCauseKey: "other-guard" };
		const repeated = await replay.combine([], { ...empty, reproduced: [item, { ...item, candidate: another }] });
		expect(repeated.candidates).toHaveLength(1);
		expect(repeated.report.assessment).toBe("incomplete");
		const duplicate = await replay.combine(confirmed.candidates, {
			...empty,
			reproduced: [{ ...item, candidate: { ...candidate, candidateId: "dup" } }],
		});
		expect(duplicate.candidates).toHaveLength(1);
		expect(duplicate.report.assessment).toBe("incomplete");
		const misplaced = { ...candidate, changeLocation: { ...candidate.changeLocation, startLine: 2, endLine: 2 } };
		const rejected = [
			await (await verifier()).combine([], submission),
			await replay.combine([], { ...empty, reproduced: [{ ...item, actual: "wrong" }] }),
			await replay.combine([], { ...empty, reproduced: [{ ...item, candidate: misplaced }] }),
		];
		trusted = false;
		rejected.push(await replay.combine([], submission));
		for (const pair of rejected) {
			expect(pair.candidates).toEqual([]);
			expect(pair.report).toMatchObject({ assessment: "incomplete", decisions: [], challenge: expect.any(String) });
		}
	});
});
