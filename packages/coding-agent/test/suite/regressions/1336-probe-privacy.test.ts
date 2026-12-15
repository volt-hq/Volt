import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@hansjm10/volt-ai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ReviewPasses } from "../../../src/core/review-passes.ts";
import {
	getReviewPrivateDiagnosticsDirectory,
	REVIEW_PRIVATE_DIAGNOSTICS_ENV,
} from "../../../src/core/review-private-diagnostics.ts";
import { INVALID_PROBE_SELECTOR, PROBE_LIMIT_REACHED, PROBE_TOOL_NAME } from "../../../src/core/review-probe/tool.ts";
import { getReviewRun } from "../../../src/core/review-state.ts";
import { PROBE_SELECTOR, PROBE_SUBJECT_PATH, supportsProbeGit } from "../../utilities/probe-host.ts";
import { getMessageText } from "../harness.ts";
import { probeFixture } from "../probe-fixture.ts";

const CANARY = "native_probe_canary_1336";
const native = { target: "uncommitted", engineParams: { streamlined: true } } as const;
const call = (name: string, args: JsonObject) =>
	fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
const verdict = {
	summary: "Checked.",
	assessment: "complete",
	decisions: [],
	priorFindingDecisions: [],
	limitations: [],
};

beforeEach(() => {
	vi.stubEnv(REVIEW_PRIVATE_DIAGNOSTICS_ENV, "1");
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

/** Each pass's adoption: whether it could run the native probe, and whether only local clients may see it. */
function watchPasses() {
	const passes: { probe: boolean; localOnly: boolean }[] = [];
	const adopt = ReviewPasses.prototype.adopt;
	vi.spyOn(ReviewPasses.prototype, "adopt").mockImplementation(function (this: ReviewPasses, created, options) {
		passes.push({
			probe: created.session.getActiveToolNames().includes(PROBE_TOOL_NAME),
			localOnly: options.localOnly,
		});
		return adopt.call(this, created, options);
	});
	return passes;
}

function diagnostics(agentDir: string) {
	const directory = getReviewPrivateDiagnosticsDirectory(agentDir);
	if (!existsSync(directory)) return [];
	return readdirSync(directory).flatMap((name) =>
		readFileSync(join(directory, name), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>),
	);
}

it.runIf(supportsProbeGit).each(["local", "remote"] as const)(
	"keeps streamed and rejected selectors and probe output out of %s clients, records and diagnostics",
	async (profile) => {
		const f = await probeFixture(profile, { swift: true });
		const passes = watchPasses();
		const results: string[] = [];
		const record = (step: ReturnType<typeof call>) => (context: { messages: readonly unknown[] }) => {
			const last = context.messages.at(-1) as { role?: string; toolName?: string } | undefined;
			if (last?.role === "toolResult" && last.toolName === PROBE_TOOL_NAME) results.push(getMessageText(last));
			return step;
		};
		f.harness.faux.setResponses([
			call("review_changed_files", {}),
			call("review_diff", { path: PROBE_SUBJECT_PATH }),
			call("report_review_candidates", { summary: "None.", candidates: [], limitations: [] }),
			call("review_changed_files", {}),
			call("review_diff", { path: PROBE_SUBJECT_PATH }),
			// Coerced: a string line and the canary as the subject.
			call(PROBE_TOOL_NAME, { ...PROBE_SELECTOR, base: { startLine: "3", endLine: 16 }, subject: CANARY }),
			record(call(PROBE_TOOL_NAME, PROBE_SELECTOR)),
			// Oversized and extra: refused by the pass budget before any validation could echo it.
			record(
				call(PROBE_TOOL_NAME, {
					...PROBE_SELECTOR,
					path: `Sources/${CANARY}/${"a".repeat(20_000)}.swift`,
					note: CANARY,
				}),
			),
			record(call("report_review_verification", verdict)),
		]);
		const workId = await f.start(native);
		await f.source.work.settled(workId);

		// Discovery is ordinary; only the verifier could run a native probe, and only local clients see it.
		expect(passes).toEqual([
			{ probe: false, localOnly: false },
			{ probe: true, localOnly: true },
		]);
		expect(f.probes.opens).toHaveLength(1);
		expect(results).toEqual([
			INVALID_PROBE_SELECTOR,
			expect.stringContaining('"kind":"difference"'),
			PROBE_LIMIT_REACHED,
		]);

		const run = getReviewRun(f.source.session.sessionManager, workId);
		// Incomplete only because the fixture's other changed file is never paged.
		expect(run?.status).toBe("incomplete");
		expect(run?.result?.coverage.residualRisk).toContain(
			"Isolated Swift slice (Linux) probe: repeated difference; advisory, not proof.",
		);
		expect(run?.result?.coverage.failedVerificationAttempts).toEqual([]);

		const records = diagnostics(f.source.services.agentDir);
		const verification = records.filter((entry) => entry.phase === "verification");
		expect(verification).toEqual([expect.objectContaining({ kind: "pass_end", contentWithheld: true })]);
		expect(records.some((entry) => entry.phase === "discovery" && entry.kind === "pass_message")).toBe(true);

		const observed = {
			frames: JSON.stringify(f.frames),
			entries: JSON.stringify(f.source.session.sessionManager.getEntries()),
			diagnostics: JSON.stringify(records),
		};
		for (const [surface, text] of Object.entries(observed)) {
			expect(text, surface).not.toContain(CANARY);
			expect(text, surface).not.toContain("Untrusted advisory probe result");
			expect(text, surface).not.toContain('"kind":"difference"');
		}
	},
);

it.runIf(supportsProbeGit)("gives a remote start without remote consent an ordinary, observable verifier", async () => {
	const f = await probeFixture("remote", { swift: true });
	f.project.allowRemote = false;
	const passes = watchPasses();
	f.harness.faux.setResponses([
		call("review_changed_files", {}),
		call("review_diff", { path: PROBE_SUBJECT_PATH }),
		call("report_review_candidates", { summary: "None.", candidates: [], limitations: [] }),
		call("review_changed_files", {}),
		call("review_diff", { path: PROBE_SUBJECT_PATH }),
		call("report_review_verification", verdict),
	]);
	const workId = await f.start(native);
	await f.source.work.settled(workId);
	expect(passes).toEqual([
		{ probe: false, localOnly: false },
		{ probe: false, localOnly: false },
	]);
	expect(f.probes.opens).toHaveLength(0);
	const run = getReviewRun(f.source.session.sessionManager, workId);
	// Incomplete only because the fixture's other changed file is never paged.
	expect(run?.status).toBe("incomplete");
	expect(run?.result?.coverage.residualRisk.join("\n")).not.toMatch(/probe/i);
});
