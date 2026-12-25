import { Conversation, type ConversationLogAppend } from "@hansjm10/volt-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { afterEach, expect, test, vi } from "vitest";
import { AgentSession } from "../../../src/core/agent-session.ts";
import * as review from "../../../src/core/review.ts";
import {
	followUpReviewPlan,
	getReviewRun,
	REVIEW_FINDING_TRANSITION_CUSTOM_ENTRY_TYPE,
	REVIEW_RUN_CUSTOM_ENTRY_TYPE,
} from "../../../src/core/review-state.ts";
import { ReviewUsageCollector } from "../../../src/core/review-usage.ts";
import { lose } from "../../utilities/faulty-log.ts";
import { supportsProbeGit } from "../../utilities/probe-host.ts";
import { probeFixture } from "../probe-fixture.ts";

/** A review gets its native probe only on a Git that knows `--no-lazy-fetch`. */
const it = test.runIf(supportsProbeGit);

type Fixture = Awaited<ReturnType<typeof probeFixture>>;

afterEach(() => vi.restoreAllMocks());

function custom(type: string) {
	return (batch: ConversationLogAppend) =>
		batch.entries.some(
			(entry) => entry.type === "custom" && (entry.payload as { customType: string }).customType === type,
		);
}
const terminal = custom(REVIEW_RUN_CUSTOM_ENTRY_TYPE);
const transition = custom(REVIEW_FINDING_TRANSITION_CUSTOM_ENTRY_TYPE);

/** Observe submission, not handoff: a preceding log append still owns the commit lane. */
function watchQueue(customType: string, status?: string) {
	const append = vi.spyOn(Conversation.prototype, "append");
	return () =>
		vi.waitFor(() =>
			expect(append).toHaveBeenCalledWith(
				[
					{
						type: customType === "review" ? "custom_message" : "custom",
						payload: expect.objectContaining({
							customType,
							...(status ? { data: expect.objectContaining({ status }) } : {}),
						}),
					},
				],
				expect.any(Function),
			),
		);
}

function pauseAccounting() {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const finish = ReviewUsageCollector.prototype.finish;
	vi.spyOn(ReviewUsageCollector.prototype, "finish").mockImplementationOnce(async function (
		this: ReviewUsageCollector,
	) {
		const usage = await finish.call(this);
		started.resolve();
		await release.promise;
		return usage;
	});
	return { started: started.promise, release: release.resolve };
}

function entries(f: Fixture) {
	const all = f.source.session.sessionManager.getEntries();
	return {
		runs: all.filter((entry) => entry.type === "custom" && entry.customType === REVIEW_RUN_CUSTOM_ENTRY_TYPE),
		notices: all.filter((entry) => entry.type === "custom_message" && entry.customType === "review"),
		transitions: all.filter(
			(entry) => entry.type === "custom" && entry.customType === REVIEW_FINDING_TRANSITION_CUSTOM_ENTRY_TYPE,
		),
	};
}

async function expectCancelled(f: Fixture, id: string) {
	await f.source.work.settled(id);
	expect(f.source.work.get(id)?.outcome).toBe("cancelled");
	const record = getReviewRun(f.source.session.sessionManager, id);
	expect(record).toMatchObject({ status: "cancelled", usage: { finalized: true } });
	expect(record?.usage?.summary.requests).toBeGreaterThan(0);
	expect(record?.result).toBeUndefined();
	expect(record?.errorMessage).toBeUndefined();
	const { runs, notices, transitions } = entries(f);
	expect(runs).toHaveLength(1);
	expect(notices).toMatchObject([
		{ details: { kind: "accounting", runId: id, status: "cancelled", usage: record?.usage } },
	]);
	expect(transitions).toHaveLength(0);
}

function reports(f: Fixture, complete: boolean, fixed: string[] = []) {
	const candidate = {
		candidateId: "candidate-1",
		title: "Unexpected new value",
		body: "The exported constant changed.",
		trigger: "Read value.",
		impact: "Callers see a different value.",
		category: "correctness",
		rootCauseKey: "changed-value",
		priority: 2,
		confidence: 0.9,
		changeLocation: { path: "value.ts", side: "head", startLine: 1, endLine: 1 },
		evidenceLocations: [],
	};
	const rationale = { method: "Read the diff.", rationale: "The value changed.", confidence: 0.9 };
	const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
		fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
	f.harness.faux.setResponses([
		call("report_review_candidates", {
			summary: "Discovery",
			candidates: fixed.length ? [] : [candidate],
			limitations: [],
		}),
		call("review_changed_files", {}),
		...(complete ? [call("review_diff", { path: "value.ts" })] : []),
		call("report_review_verification", {
			summary: "Verified",
			assessment: "complete",
			limitations: [],
			decisions: fixed.length ? [] : [{ candidateId: candidate.candidateId, outcome: "accept", ...rationale }],
			priorFindingDecisions: fixed.map((findingId) => ({ findingId, outcome: "fixed", ...rationale })),
		}),
	]);
}

it.each([
	["initial checkpoint", "explicit revocation"],
	["candidate validation", "explicit revocation"],
	["initial checkpoint", "detached authority loss"],
	["candidate validation", "detached authority loss"],
])("stops prompts during %s on %s", async (stage, reason) => {
	let revoked = false;
	const f = await probeFixture("remote", { authority: () => (revoked ? "revoked" : undefined) });
	const paused = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	if (stage === "initial checkpoint") {
		const checkpoint = ReviewUsageCollector.prototype.checkpoint;
		vi.spyOn(ReviewUsageCollector.prototype, "checkpoint").mockImplementationOnce(async function (
			this: ReviewUsageCollector,
		) {
			await checkpoint.call(this);
			paused.resolve();
			await release.promise;
		});
	} else {
		reports(f, true);
		const prepare = review.prepareReviewWorkflow;
		vi.spyOn(review, "prepareReviewWorkflow").mockImplementationOnce(async (options) => {
			const prepared = await prepare(options);
			const snapshot = prepared.resolution;
			const read = snapshot.readFile.bind(snapshot);
			vi.spyOn(snapshot, "readFile").mockImplementation(async (side, path) => {
				if (path !== "value.ts") return read(side, path);
				paused.resolve();
				await release.promise;
				return undefined; // The candidate needs a repair.
			});
			return prepared;
		});
	}
	const id = await f.start();
	await paused.promise;
	try {
		if (reason === "explicit revocation") {
			const abort = vi.spyOn(AgentSession.prototype, "abort");
			await f.connection.close({ code: "revoked" });
			await abort.mock.results[0].value; // The idle pass can accept prompts again.
		} else {
			await f.connection.close();
			revoked = true; // No client frames or polling tick to signal the loss before the next prompt.
		}
	} finally {
		release.resolve();
	}
	await f.source.work.settled(id);
	const requests = stage === "initial checkpoint" ? 0 : 1;
	expect(f.harness.faux.state.callCount).toBe(requests);
	expect(getReviewRun(f.source.session.sessionManager, id)).toMatchObject({
		status: "cancelled",
		usage: { finalized: true, summary: { requests } },
	});
});

it("observes synchronous authority loss after the remote starter disconnects", async () => {
	let revoked = false;
	const f = await probeFixture("remote", { authority: () => (revoked ? "revoked" : undefined) });
	const pause = pauseAccounting();
	const id = await f.start();
	await pause.started;
	try {
		await f.connection.close();
		revoked = true;
	} finally {
		pause.release();
	}
	await expectCancelled(f, id);
});

it("drops late findings but retains usage on distrust during final accounting", async () => {
	const f = await probeFixture("remote");
	reports(f, true);
	const pause = pauseAccounting();
	const id = await f.start();
	await pause.started;
	try {
		await f.expectLiveProgress(id);
		f.decisions.set(f.root, false);
	} finally {
		pause.release();
	}
	await expectCancelled(f, id);
	expect(JSON.stringify(f.frames)).not.toContain("Unexpected new value");
});

it.each(["completed", "incomplete", "failed"])("vetoes a queued %s record before log handoff", async (status) => {
	const f = await probeFixture();
	if (status === "failed")
		f.harness.faux.setResponses([fauxAssistantMessage("No report"), fauxAssistantMessage("Still no report")]);
	else reports(f, status === "completed");
	const pause = pauseAccounting();
	const id = await f.start();
	await pause.started;
	const earlier = f.log.holdNext(custom("earlier"));
	const blocking = f.source.session.sessionWriter.appendCustomEntry("earlier");
	await earlier.started;
	const queued = watchQueue(REVIEW_RUN_CUSTOM_ENTRY_TYPE, status);
	pause.release();
	try {
		await queued();
		f.project.allowLocal = false;
	} finally {
		earlier.release();
	}
	await blocking;
	await expectCancelled(f, id);
});

it("never writes results or cancellation accounting to a replacement source generation", async () => {
	const f = await probeFixture();
	const manager = f.source.session.sessionManager;
	const ref = manager.getSessionRef();
	if (!ref) throw new Error("Expected a persisted source");
	const pause = pauseAccounting();
	const id = await f.start();
	await pause.started;
	const earlier = f.log.holdNext(custom("earlier"));
	const blocking = f.source.session.sessionWriter.appendCustomEntry("earlier");
	await earlier.started;
	const queued = watchQueue(REVIEW_RUN_CUSTOM_ENTRY_TYPE, "completed");
	pause.release();
	try {
		await queued();
		vi.spyOn(manager, "getSessionRef").mockReturnValue({ ...ref, sessionGeneration: "replacement" });
	} finally {
		earlier.release();
	}
	await blocking;
	await f.source.work.settled(id);
	expect(f.source.work.get(id)?.outcome).toBe("cancelled");
	expect(entries(f)).toEqual({ runs: [], notices: [], transitions: [] });
});

// Public reruns never get a grant. Supply a follow-up plan internally to exercise the independent closure fence.
async function following() {
	const f = await probeFixture();
	reports(f, true);
	const prior = await f.start();
	await f.source.work.settled(prior);
	const run = getReviewRun(f.source.session.sessionManager, prior);
	if (!run?.result?.findings.length) throw new Error("Missing prior findings");
	const prepare = review.prepareReviewWorkflow;
	vi.spyOn(review, "prepareReviewWorkflow").mockImplementationOnce(async (options) => {
		const prepared = await prepare(options);
		return { ...prepared, incrementalPlan: followUpReviewPlan(run, prepared.resolution, []) };
	});
	reports(
		f,
		true,
		run.result.findings.map((finding) => finding.id),
	);
	return { f, prior };
}

it.each(["retained", "revoked"])("keeps the authorized record with authority %s during log handoff", async (state) => {
	const { f, prior } = await following();
	const held = f.log.holdNext(terminal);
	const id = await f.start();
	await held.started;
	expect(entries(f).transitions).toHaveLength(0);
	if (state === "revoked") f.project.allowLocal = false;
	held.release();
	await f.source.work.settled(id);
	const manager = f.source.session.sessionManager;
	expect(getReviewRun(manager, id)).toMatchObject({ status: "completed", parentRunId: prior });
	expect(getReviewRun(manager, prior)?.result?.findings[0].status).toBe(state === "retained" ? "fixed" : "open");
	expect(entries(f).runs).toHaveLength(2);
	expect(entries(f).transitions).toHaveLength(state === "retained" ? 1 : 0);
});

it("guards a finding transition queued after a committed review", async () => {
	const { f, prior } = await following();
	const held = f.log.holdNext(terminal);
	const earlier = f.log.holdNext(custom("earlier"));
	const id = await f.start();
	await held.started;
	const blocking = f.source.session.sessionWriter.appendCustomEntry("earlier");
	const queued = watchQueue(REVIEW_FINDING_TRANSITION_CUSTOM_ENTRY_TYPE);
	held.release();
	await earlier.started;
	try {
		await queued();
		f.decisions.clear();
	} finally {
		earlier.release();
	}
	await blocking;
	await f.source.work.settled(id);
	expect(entries(f).transitions).toHaveLength(0);
	expect(getReviewRun(f.source.session.sessionManager, prior)?.result?.findings[0].status).toBe("open");
});

test("does not substitute a cancellation for a rollback or a lost commit acknowledgment", async () => {
	for (const fault of ["rolled_back" as const, lose("uncertain_commit", { committed: true })]) {
		const f = await probeFixture();
		const held = f.log.holdNext(terminal);
		f.log.failNext(fault, terminal);
		const append = vi.spyOn(f.log, "append");
		const id = await f.start();
		await held.started;
		f.project.allowLocal = false;
		held.release();
		await f.source.work.settled(id);
		expect(f.log.faulted).toHaveLength(1);
		expect(append.mock.calls.filter(([batch]) => terminal(batch) || transition(batch))).toHaveLength(1);
		expect(entries(f).notices).toHaveLength(0);
	}
});

it("does not append a queued cancellation notice after work starts closing", async () => {
	const f = await probeFixture();
	const pause = pauseAccounting();
	const held = f.log.holdNext(terminal);
	const earlier = f.log.holdNext(custom("earlier"));
	const id = await f.start();
	await pause.started;
	f.decisions.clear();
	pause.release();
	await held.started;
	const blocking = f.source.session.sessionWriter.appendCustomEntry("earlier");
	const queued = watchQueue("review");
	held.release();
	await earlier.started;
	try {
		await queued();
		const closed = f.source.work.cancelAll("closed");
		earlier.release();
		await closed;
	} finally {
		earlier.release();
	}
	await blocking;
	expect(getReviewRun(f.source.session.sessionManager, id)?.status).toBe("cancelled");
	expect(entries(f).runs).toHaveLength(1);
	expect(entries(f).notices).toHaveLength(0);
});

it("leaves interruption to work reconciliation when accounting outlives shutdown grace", async () => {
	const f = await probeFixture();
	const execute = vi.spyOn(review, "executeReviewWorkflow");
	const pause = pauseAccounting();
	const id = await f.start();
	await pause.started;
	await f.source.work.cancelAll("closed");
	expect(f.source.work.get(id)?.outcome).toBe("interrupted");
	const append = vi.spyOn(f.log, "append");
	pause.release();
	await expect(execute.mock.results[0].value).resolves.toEqual({ status: "cancelled" });
	expect(append).not.toHaveBeenCalled();
	expect(entries(f)).toEqual({ runs: [], notices: [], transitions: [] });
});
