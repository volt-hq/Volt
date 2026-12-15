import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { ProbeRow } from "../../src/core/review-probe/compare.ts";
import type { ProbeHelperResult } from "../../src/core/review-probe/frames.ts";
import { createHelperProbeRunner } from "../../src/core/review-probe/helper-runner.ts";
import { createProbePlan, type ProbePlan } from "../../src/core/review-probe/plan.ts";
import type { ProbeInputFile } from "../../src/core/review-probe/runner.ts";
import type { ReviewSnapshotSide } from "../../src/core/review-snapshot.ts";
import { FakeProbeHelper } from "./probe-helper.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export const identity = { projectId: "example-project", packId: "swift-linux-1", principal: { uid: 501 } };
export const files: ProbeInputFile[] = [
	{
		path: "Sources/ExampleKit/ProviderRecord.swift",
		role: "subject",
		oid: "a".repeat(40),
		sha256: hash("struct ProviderRecord {}"),
		content: Buffer.from("struct ProviderRecord {}"),
	},
];

export function probePlan(expected = true, scope: ProbePlan["recipe"]["scope"] = "linux-slice") {
	return createProbePlan({
		runId: "run",
		round: 1,
		passId: 1,
		trustedRoot: "/project",
		hunkId: "change",
		snapshot: { baseTree: "a".repeat(40), headTree: "b".repeat(40) },
		baseBlob: files[0].oid,
		headBlob: "b".repeat(40),
		selector: {
			path: files[0].path,
			subject: "ProviderRecord",
			recipe: "swift-decode",
			fixture: "provider-id",
			base: { startLine: 1, endLine: 3 },
			head: { startLine: 2, endLine: 3 },
		},
		digests: {
			policy: hash("policy"),
			pack: hash("pack"),
			image: hash("image"),
			adapter: hash("adapter"),
			recipe: hash("recipe"),
			environment: hash("environment"),
			fixture: hash("fixture"),
			dependencies: hash("deps"),
			limits: hash("limits"),
			baseInput: hash("base"),
			headInput: hash("head"),
		},
		recipe: {
			id: "swift-decode",
			fixture: "provider-id",
			scope,
			primary: { expected, inputDigest: hash("primary") },
			positive: { expected: true, inputDigest: hash("positive") },
			negative: { expected: false, inputDigest: hash("negative") },
		},
	});
}

export function success(
	plan: ProbePlan,
	side: ReviewSnapshotSide,
	first: ProbeRow = [true, true, false],
	second = first,
): ProbeHelperResult {
	return {
		type: "result",
		lifecycle: "replied",
		reply: {
			side,
			nonce: plan.nonces[side],
			planDigest: plan.digest,
			status: "success",
			rows: [first, second],
		},
	};
}

export function client(plan = probePlan()) {
	const helper = new FakeProbeHelper();
	const control = new AbortController();
	const signal: AbortSignal = control.signal;
	const runner = createHelperProbeRunner(helper.start, helper.clock);
	const open = () => runner.open(plan, signal, identity);
	async function ready() {
		const opening = open();
		await helper.request(0);
		helper.reply({ type: "ready" });
		const pair = await opening;
		if ("refused" in pair) throw new Error("Expected admission");
		return pair;
	}
	return { helper, clock: helper.clock, plan, control, signal, open, ready };
}

export function release(helper: FakeProbeHelper) {
	helper.reply({ type: "finished", outcome: "released" });
	helper.eof();
	helper.exit();
}
