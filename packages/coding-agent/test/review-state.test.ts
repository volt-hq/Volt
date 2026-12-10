import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { convertToLlm } from "../src/core/messages.ts";
import { createReviewSeedMessage, STATIC_REVIEW_LIMITATION } from "../src/core/review-presentation.ts";
import { type ParsedReview, type ReviewFinding, settleReviewVerdict } from "../src/core/review-report.ts";
import type { ReviewSnapshot } from "../src/core/review-snapshot.ts";
import {
	acknowledgeReviewRun,
	appendReviewFindingTransition,
	appendReviewPublication,
	appendReviewRun,
	appendReviewRunDurably,
	applyPreviousFindingDecisions,
	assertFollowsReviewOf,
	captureReviewStateForHandoff,
	closeFixedFindings,
	createReviewRunRecord,
	decidesPreviousFindings,
	dismissedFingerprintsOfFollowedRuns,
	exportReviewFeedback,
	followUpReviewPlan,
	getReviewRun,
	listReviewRuns,
	MAX_HYDRATED_REVIEW_RUNS,
	MAX_REVIEW_INVENTORY_FILES,
	MAX_REVIEW_STATE_RECORD_BYTES,
	planCanonicalIncrementalReview,
	REVIEW_ACKNOWLEDGMENT_CUSTOM_ENTRY_TYPE,
	REVIEW_RUN_CUSTOM_ENTRY_TYPE,
	type ReviewRunRecord,
	reconcileFindingIdentities,
	restoreReviewStateFromHandoff,
	reviewRunEngine,
	reviewRunEngineLabel,
	STANDARD_REVIEW_ENGINE,
	STANDARD_REVIEW_ENGINE_LABEL,
	settlePreviousFindings,
} from "../src/core/review-state.ts";
import { createReviewFileMetadata } from "../src/core/review-target-metadata.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { createSessionManagerTestOwner } from "./session-manager-owner.ts";

function finding(overrides: Partial<ReviewFinding> = {}): ReviewFinding {
	return {
		id: "finding-1",
		fingerprint: "a".repeat(64),
		status: "open",
		title: "Broken guard",
		body: "The guard returns the wrong value.",
		trigger: "Call the function with zero.",
		impact: "A wrong value is returned.",
		category: "correctness",
		rootCauseKey: "wrong-zero-guard",
		priority: 2,
		confidence: 0.9,
		changeLocation: { path: "src/value.ts", side: "head", startLine: 2, endLine: 2 },
		evidenceLocations: [],
		verification: {
			outcome: "accepted",
			method: "Compared exact blobs.",
			rationale: "The branch is present.",
			confidence: 0.95,
		},
		...overrides,
	};
}

function result(findings: ReviewFinding[] = [finding()]): ParsedReview {
	return {
		completionStatus: "complete",
		summary: "One verified finding.",
		findings,
		coverage: {
			changedFileInventoryComplete: true,
			filesInspected: ["src/value.ts"],
			hunksInspected: ["hunk-1"],
			commandsRun: [],
			failedVerificationAttempts: [],
			exclusions: [],
			uncheckedAreas: [],
			residualRisk: [],
			modelReportedLimitations: [],
		},
		overallCorrectness: "incorrect",
		overallExplanation: "A verified P2 finding remains open.",
	};
}

function record(runId: string, endedAt: number, findings: ReviewFinding[] = [finding()]): ReviewRunRecord {
	return {
		schemaVersion: 2,
		runId,
		workflowAction: "review.branch",
		status: "completed",
		startedAt: endedAt,
		endedAt,
		target: {
			description: "current branch against main",
			diffCommand: "git diff base..head",
			identity: {
				kind: "branch",
				baseTree: "base-tree",
				headTree: `head-${runId}`,
				baseCommit: "base",
				headCommit: `head-${runId}`,
			},
			branchBase: { kind: "remote", remote: "origin", remoteRef: "refs/heads/main" },
			files: [
				{
					path: "src/value.ts",
					status: "modified",
					baseOid: "base-blob",
					baseMode: "100644",
					baseType: "blob",
					headOid: `blob-${runId}`,
					headMode: "100644",
					headType: "blob",
					hunkIds: ["hunk-1"],
					reviewable: true,
				},
			],
		},
		options: { scope: [], effort: "standard", includeOptional: false, scopeMode: "incremental" },
		result: result(findings),
	};
}

function snapshot(headOid: string, hunkId = "hunk-1"): ReviewSnapshot {
	return {
		description: "current branch against main",
		diffCommand: "git diff base..head",
		identity: {
			kind: "branch",
			baseTree: "base-tree",
			headTree: `tree-${headOid}`,
			baseCommit: "base",
			headCommit: `commit-${headOid}`,
		},
		branchBase: { kind: "remote", remote: "origin", remoteRef: "refs/heads/main" },
		changedFiles: [
			{
				path: "src/value.ts",
				status: "modified",
				base: { path: "src/value.ts", mode: "100644", type: "blob", oid: "base-blob" },
				head: { path: "src/value.ts", mode: "100644", type: "blob", oid: headOid },
				hunks: [
					{
						id: hunkId,
						path: "src/value.ts",
						header: "@@",
						oldStart: 1,
						oldCount: 1,
						newStart: 1,
						newCount: 1,
						baseChangedLines: [{ startLine: 1, endLine: 1 }],
						headChangedLines: [{ startLine: 1, endLine: 1 }],
						patch: "+value",
					},
				],
				binary: false,
				reviewable: true,
			},
		],
		root: "/tmp/review",
		commonDirectory: "/tmp/review/.git",
		readFile: async () => undefined,
		listFiles: async () => [],
		search: async () => ({ matches: [], complete: true }),
		materializeHead: async () => "/tmp/review-materialized",
		resetHead: async () => {},
		dispose: async () => {},
	};
}

function prSnapshot(
	headOid: string,
	fingerprint: string,
	rawMarker: string,
	pullRequestHeadOid = "b".repeat(40),
): ReviewSnapshot {
	const value = snapshot(headOid);
	value.description = "PR #7 (Context)";
	value.diffCommand = "gh pr diff 7";
	value.identity = {
		...value.identity,
		kind: "pr",
		pullRequest: {
			providerId: "github",
			number: 7,
			title: "Context",
			body: "Bounded identity body",
			url: "https://example.test/pr/7",
			baseRefName: "main",
			headRefName: "feature",
			baseRefOid: "a".repeat(40),
			headRefOid: pullRequestHeadOid,
		},
	};
	delete value.branchBase;
	value.codeHostContext = {
		manifest: {
			status: "complete",
			capturedAt: "2026-01-01T00:00:00Z",
			linkedIssueCount: 1,
			discussionEntryCount: 1,
			renderedLinkedIssueCount: 1,
			renderedDiscussionEntryCount: 1,
			renderedBytes: 100,
			limitations: [],
			fingerprint,
		},
		linkedIssues: [
			{
				id: "issue-1",
				repository: "volt/example",
				number: 1,
				title: rawMarker,
				body: rawMarker,
				url: "https://example.test/issues/1",
				state: "OPEN",
				relationship: "closing",
			},
		],
		discussionEntries: [{ id: "comment-1", kind: "pr-comment", body: rawMarker }],
		rendered: rawMarker,
	};
	return value;
}

describe("durable review state", () => {
	const directories: string[] = [];
	const managerOwner = createSessionManagerTestOwner();

	beforeEach(() => managerOwner.start());

	afterEach(async () => {
		await managerOwner.drain();
		for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
	});

	it("hydrates paginated runs and applies branch-local finding transitions", async () => {
		const manager = SessionManager.inMemory("/tmp/review-state");
		const branchPoint = await manager.logWriter.appendCustomEntry("test.branch-point", { value: true });
		await appendReviewRun(manager.logWriter, record("run-1", 1));
		await appendReviewFindingTransition(manager.logWriter, {
			runId: "run-1",
			findingId: "finding-1",
			status: "dismissed",
			reason: "false_positive",
		});
		expect(listReviewRuns(manager).runs[0]?.result?.findings[0]?.status).toBe("dismissed");
		expect(exportReviewFeedback(manager).outcomes).toHaveLength(1);
		await appendReviewPublication(manager.logWriter, {
			runId: "run-1",
			reviewId: 42,
			url: "https://example.test/review/42",
			inlineFindingIds: ["finding-1"],
			summaryOnlyFindingIds: [],
		});
		expect(manager.getBranch().at(-1)).toMatchObject({
			type: "custom",
			customType: "volt.review.publication",
			data: { runId: "run-1", reviewId: 42 },
		});
		expect(exportReviewFeedback(manager).outcomes).toHaveLength(1);

		await manager.logWriter.branch(branchPoint);
		await appendReviewRun(manager.logWriter, record("run-2", 2));
		expect(listReviewRuns(manager).runs.map((run) => run.runId)).toEqual(["run-2"]);
	});

	it("keeps the worktree a run was reviewed in, and drops a malformed one without dropping the run", async () => {
		const manager = SessionManager.inMemory("/tmp/review-state");
		const workDirectory = { path: "/tmp/feature", worktreeRoot: "/tmp/feature", managed: false };
		await appendReviewRun(manager.logWriter, { ...record("run-1", 1), workDirectory });
		for (const [runId, malformed] of [
			["run-2", { path: "/tmp/feature", managed: "no" }],
			// Home is never recorded: a run reviewed there has no work directory.
			["run-3", { path: "/tmp/review-state", managed: false }],
			["run-4", "/tmp/feature"],
		] as const) {
			await manager.logWriter.appendCustomEntry(REVIEW_RUN_CUSTOM_ENTRY_TYPE, {
				...record(runId, 2),
				workDirectory: malformed,
			} as never);
		}

		expect(getReviewRun(manager, "run-1")?.workDirectory).toEqual(workDirectory);
		for (const runId of ["run-2", "run-3", "run-4"]) {
			const run = getReviewRun(manager, runId);
			expect(run?.runId).toBe(runId);
			expect(run).not.toHaveProperty("workDirectory");
		}
	});

	it("captures bounded effective review state without copying model context", async () => {
		const source = SessionManager.inMemory("/tmp/review-handoff-source");
		await source.logWriter.appendMessage({ role: "user", content: "SOURCE_ONLY_DISCUSSION", timestamp: 1 });
		for (let index = 0; index < MAX_HYDRATED_REVIEW_RUNS + 2; index++) {
			await appendReviewRun(source.logWriter, record(`run-${index}`, index));
		}
		const retainedRunId = `run-${MAX_HYDRATED_REVIEW_RUNS + 1}`;
		await acknowledgeReviewRun(source.logWriter, retainedRunId, 123);
		await appendReviewFindingTransition(source.logWriter, {
			runId: retainedRunId,
			findingId: "finding-1",
			status: "accepted",
			createdAt: 10,
		});
		await appendReviewFindingTransition(source.logWriter, {
			runId: retainedRunId,
			findingId: "finding-1",
			status: "dismissed",
			reason: "false_positive",
			note: "Verified against the current branch.",
			createdAt: 20,
		});
		await appendReviewFindingTransition(source.logWriter, {
			runId: "run-0",
			findingId: "finding-1",
			status: "fixed",
			createdAt: 30,
		});
		await source.logWriter.appendCustomEntry(REVIEW_ACKNOWLEDGMENT_CUSTOM_ENTRY_TYPE, {
			schemaVersion: 1,
			runId: retainedRunId,
			acknowledgedAt: "invalid",
		});
		const sourceBranch = structuredClone(source.getBranch());

		const snapshot = captureReviewStateForHandoff(source);

		expect(source.getBranch()).toEqual(sourceBranch);
		expect(snapshot.runs).toHaveLength(MAX_HYDRATED_REVIEW_RUNS);
		expect(snapshot.runs[0]?.runId).toBe(retainedRunId);
		expect(snapshot.runs.at(-1)?.runId).toBe("run-2");
		expect(snapshot.acknowledgments).toEqual([{ schemaVersion: 1, runId: retainedRunId, acknowledgedAt: 123 }]);
		expect(snapshot.transitions).toEqual([
			{
				schemaVersion: 1,
				runId: retainedRunId,
				findingId: "finding-1",
				status: "dismissed",
				reason: "false_positive",
				note: "Verified against the current branch.",
				createdAt: 20,
			},
		]);

		const target = SessionManager.inMemory("/tmp/review-handoff-target");
		await restoreReviewStateFromHandoff(target.logWriter, snapshot);

		expect(listReviewRuns(target, { limit: 50 }).runs).toHaveLength(MAX_HYDRATED_REVIEW_RUNS);
		expect(getReviewRun(target, "run-0")).toBeUndefined();
		expect(getReviewRun(target, retainedRunId)).toMatchObject({
			acknowledgedAt: 123,
			result: { findings: [{ id: "finding-1", status: "dismissed" }] },
		});
		expect(exportReviewFeedback(target).outcomes).toEqual(snapshot.transitions);
		expect(target.getConversationState().context.messages).toEqual([]);
		expect(JSON.stringify(target.getBranch())).not.toContain("SOURCE_ONLY_DISCUSSION");
	});

	it("hydrates only terminal run records: a record without an end is not a run", async () => {
		const manager = SessionManager.inMemory("/workspace");
		const { endedAt: _endedAt, ...open } = record("run-open", 5);
		await manager.logWriter.appendCustomEntry(REVIEW_RUN_CUSTOM_ENTRY_TYPE, { ...open, status: "unfinished" });
		await manager.logWriter.appendCustomEntry(REVIEW_RUN_CUSTOM_ENTRY_TYPE, open);
		await appendReviewRun(manager.logWriter, record("run-ended", 3));
		expect(listReviewRuns(manager).runs.map((run) => run.runId)).toEqual(["run-ended"]);
		expect(getReviewRun(manager, "run-open")).toBeUndefined();
	});

	it("durably records a review before any prompt and recovers it after restart", async () => {
		const root = join(tmpdir(), `volt-review-state-empty-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(root, { recursive: true });
		directories.push(root);
		const manager = await SessionManager.create(root, join(root, "sessions"));
		await appendReviewRunDurably(manager.logWriter, record("run-before-prompt", 1));

		const ref = manager.getSessionRef();
		if (!ref) throw new Error("Expected a persisted session reference");
		const reopened = await SessionManager.openReadOnly(ref);
		expect(listReviewRuns(reopened).runs).toMatchObject([{ runId: "run-before-prompt", status: "completed" }]);
	});

	it.each([false, true])(
		"persists full review seeds and compact metadata through restart (bounded=%s)",
		async (bounded) => {
			const root = join(tmpdir(), `volt-review-seed-${Date.now()}-${Math.random().toString(36).slice(2)}`);
			mkdirSync(root, { recursive: true });
			directories.push(root);
			const manager = await SessionManager.create(root, join(root, "sessions"));
			const parsed = result();
			parsed.coverage.residualRisk = [STATIC_REVIEW_LIMITATION];
			if (bounded)
				parsed.coverage.filesInspected = Array.from(
					{ length: 600 },
					(_, index) => `src/${index}-${"x".repeat(1_000)}`,
				);
			const run = createReviewRunRecord({
				workflowId: "review:persisted-seed",
				workflowAction: "review.pr",
				startedAt: 1,
				endedAt: 2,
				snapshot: prSnapshot("new-blob", "c".repeat(64), "PRIVATE_CONTEXT_MARKER"),
				controls: { scope: [], effort: "standard", includeOptional: false, scopeMode: "full" },
				status: "completed",
				result: parsed,
			});
			await appendReviewRunDurably(manager.logWriter, run);
			const seed = createReviewSeedMessage(run);
			await manager.logWriter.appendCustomMessageEntry(seed.customType, seed.content, seed.display, seed.details);
			const ref = manager.getSessionRef()!;
			await manager.closePersistence();
			const reopened = await SessionManager.open(ref);
			const restored = getReviewRun(reopened, run.runId)!;
			expect(restored.result!.coverage).toEqual(run.result!.coverage);
			expect(restored.result!.coverage.residualRisk).toContain(STATIC_REVIEW_LIMITATION);
			expect(createReviewSeedMessage(restored)).toEqual(seed);
			const messages = reopened.getConversationState().context.messages;
			expect(messages).toContainEqual(
				expect.objectContaining({ role: "custom", content: seed.content, details: seed.details }),
			);
			const modelContent = JSON.stringify(convertToLlm([...messages]));
			expect(modelContent).toContain("Original review conclusion");
			expect(modelContent).toContain("When asked to fix findings");
			expect(modelContent).not.toContain("PRIVATE_CONTEXT_MARKER");
			if (bounded) {
				expect(restored.result!.coverage.filesInspected.length).toBeLessThan(600);
				expect(seed.content).toContain("Durable coverage details were compacted");
			}
		},
	);

	it.each([
		{ limit: "file count", count: MAX_REVIEW_INVENTORY_FILES + 1, padding: 0 },
		{ limit: "serialized bytes", count: 300, padding: 200 },
	])("preserves totals after the $limit inventory limit and restart", async ({ count, padding }) => {
		const root = join(tmpdir(), `volt-review-inventory-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(root, { recursive: true });
		directories.push(root);
		const manager = await SessionManager.create(root, join(root, "sessions"));
		const source = snapshot("inventory-blob");
		const file = source.changedFiles[0]!;
		source.changedFiles = Array.from({ length: count }, (_, index) => ({
			...file,
			path: `src/${"x".repeat(padding)}file-${index}.ts`,
			additions: 2,
			deletions: 1,
		}));
		const controls = {
			scope: [],
			effort: "standard" as const,
			includeOptional: false,
			scopeMode: "incremental" as const,
		};
		await appendReviewRunDurably(
			manager.logWriter,
			createReviewRunRecord({
				workflowId: "review:inventory-limit",
				workflowAction: "review.branch",
				startedAt: 1,
				snapshot: source,
				controls,
				status: "completed",
				result: result(),
			}),
		);
		const ref = manager.getSessionRef();
		if (!ref) throw new Error("Expected a persisted session reference");
		const reopened = await SessionManager.openReadOnly(ref);
		const restored = getReviewRun(reopened, "review:inventory-limit");
		if (!restored) throw new Error("Expected a restored review run");
		expect(restored.target.files).toEqual([]);
		expect(restored.target.fileSummary).toEqual({
			totalCount: count,
			additions: count * 2,
			deletions: count,
			inventoryComplete: false,
		});
		expect(createReviewFileMetadata(restored.target.files, restored.target.fileSummary)).toEqual({
			totalCount: count,
			projectedCount: 0,
			omittedCount: count,
			additions: count * 2,
			deletions: count,
			isComplete: false,
			items: [],
		});
		expect(await planCanonicalIncrementalReview(reopened, source, controls)).toMatchObject({
			mode: "full",
			fallbackReason: "The prior changed-file inventory exceeded its persistence bound.",
		});
	});

	it("persists branch-local review acknowledgment idempotently and ignores malformed entries", async () => {
		const root = join(tmpdir(), `volt-review-ack-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(root, { recursive: true });
		directories.push(root);
		const manager = await SessionManager.create(root, join(root, "sessions"));
		await appendReviewRunDurably(manager.logWriter, record("run-acknowledged", 1));
		const branchPoint = await manager.logWriter.appendCustomEntry("test.branch-point", { value: true });
		await manager.logWriter.appendCustomEntry(REVIEW_ACKNOWLEDGMENT_CUSTOM_ENTRY_TYPE, {
			schemaVersion: 1,
			runId: "run-acknowledged",
			acknowledgedAt: "not-a-number",
		});
		expect(getReviewRun(manager, "run-acknowledged")?.acknowledgedAt).toBeUndefined();

		expect(await acknowledgeReviewRun(manager.logWriter, "run-acknowledged", 123)).toEqual({
			schemaVersion: 1,
			runId: "run-acknowledged",
			acknowledgedAt: 123,
		});
		expect((await acknowledgeReviewRun(manager.logWriter, "run-acknowledged", 456)).acknowledgedAt).toBe(123);
		expect(
			manager
				.getBranch()
				.filter(
					(entry) =>
						entry.type === "custom" &&
						entry.customType === REVIEW_ACKNOWLEDGMENT_CUSTOM_ENTRY_TYPE &&
						typeof (entry.data as { acknowledgedAt?: unknown } | undefined)?.acknowledgedAt === "number",
				).length,
		).toBe(1);

		const ref = manager.getSessionRef();
		if (!ref) throw new Error("Expected a persisted session reference");
		const reopened = await SessionManager.openReadOnly(ref);
		expect(getReviewRun(reopened, "run-acknowledged")).toMatchObject({
			runId: "run-acknowledged",
			acknowledgedAt: 123,
			result: { findings: [{ id: "finding-1" }] },
		});

		const copied = SessionManager.inMemory("/tmp/review-ack-copy");
		await appendReviewRun(copied.logWriter, getReviewRun(reopened, "run-acknowledged")!);
		expect(getReviewRun(copied, "run-acknowledged")?.acknowledgedAt).toBeUndefined();

		await manager.logWriter.branch(branchPoint);
		expect(getReviewRun(manager, "run-acknowledged")?.acknowledgedAt).toBeUndefined();
		await expect(acknowledgeReviewRun(manager.logWriter, "missing", 789)).rejects.toThrow(
			"Unknown durable review run",
		);
	});

	it("survives session-manager restart and paginates with opaque cursors", async () => {
		const root = join(tmpdir(), `volt-review-state-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(root, { recursive: true });
		directories.push(root);
		mkdirSync(join(root, "sessions"), { recursive: true });
		const manager = await SessionManager.create(root, join(root, "sessions"));
		const messageTimestamp = Date.now();
		await manager.logWriter.appendMessage({
			role: "user",
			content: "Review the branch",
			timestamp: messageTimestamp,
		});
		await manager.logWriter.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "Starting review" }],
			api: "openai-responses",
			provider: "openai",
			model: "faux",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: messageTimestamp + 1,
		});
		await appendReviewRun(manager.logWriter, record("run-1", 1));
		await appendReviewRun(manager.logWriter, record("run-2", 2));
		const ref = manager.getSessionRef();
		if (!ref) throw new Error("Expected a persisted session reference");
		const reopened = await SessionManager.openReadOnly(ref);
		const first = listReviewRuns(reopened, { limit: 1 });
		expect(first.runs[0]?.runId).toBe("run-2");
		expect(first.nextCursor).toBeTruthy();
		expect(listReviewRuns(reopened, { cursor: first.nextCursor, limit: 1 }).runs[0]?.runId).toBe("run-1");
	});

	it("plans compatible incremental scope and reconciles durable finding ids", async () => {
		const manager = SessionManager.inMemory("/tmp/review-state");
		await appendReviewRun(manager.logWriter, record("run-1", 1, [finding({ status: "accepted" })]));
		const unchanged = await planCanonicalIncrementalReview(manager, snapshot("blob-run-1"), {
			scope: [],
			effort: "standard",
			includeOptional: false,
			scopeMode: "incremental",
		});
		expect(unchanged).toMatchObject({
			mode: "incremental",
			changedPaths: [],
			priorOpenFindings: [{ id: "finding-1", status: "accepted" }],
		});
		const rediscovered = finding({ id: "new-random-id" });
		expect(reconcileFindingIdentities([rediscovered], unchanged)[0]).toMatchObject({
			id: "finding-1",
			status: "accepted",
		});

		const changed = await planCanonicalIncrementalReview(manager, snapshot("new-blob", "new-hunk"), {
			scope: [],
			effort: "standard",
			includeOptional: false,
			scopeMode: "incremental",
		});
		expect(changed).toMatchObject({ changedPaths: ["src/value.ts"], priorOpenFindings: [] });

		const boundedInventory = record("run-2", 2);
		boundedInventory.target.files = [];
		await appendReviewRun(manager.logWriter, boundedInventory);
		expect(
			await planCanonicalIncrementalReview(manager, snapshot("newer-blob", "newer-hunk"), {
				scope: [],
				effort: "standard",
				includeOptional: false,
				scopeMode: "incremental",
			}),
		).toMatchObject({ mode: "full", fallbackReason: expect.stringContaining("inventory exceeded") });
	});

	it("persists only PR context metadata and preserves incremental continuity until that context changes", async () => {
		const manager = SessionManager.inMemory("/tmp/review-state");
		const rawMarker = "PRIVATE_LINKED_ISSUE_AND_REVIEW_TEXT";
		const firstSnapshot = prSnapshot("blob-context", "1".repeat(64), rawMarker);
		const controls = {
			scope: [],
			effort: "standard" as const,
			includeOptional: false,
			scopeMode: "incremental" as const,
		};
		const firstRecord = createReviewRunRecord({
			workflowId: "review:pr-context",
			workflowAction: "review.pr",
			startedAt: 1,
			snapshot: firstSnapshot,
			controls,
			status: "completed",
			result: result(),
		});
		expect(firstRecord.target.context).toEqual({
			captureStatus: "complete",
			linkedIssueCount: 1,
			discussionEntryCount: 1,
			renderedLinkedIssueCount: 1,
			renderedDiscussionEntryCount: 1,
			renderedBytes: 100,
			limitationCodes: [],
			fingerprint: "1".repeat(64),
		});
		expect(JSON.stringify(firstRecord)).not.toContain(rawMarker);
		await appendReviewRun(manager.logWriter, firstRecord);

		expect(
			await planCanonicalIncrementalReview(
				manager,
				prSnapshot("blob-context", "1".repeat(64), "other", "c".repeat(40)),
				controls,
			),
		).toMatchObject({
			mode: "incremental",
			changedPaths: [],
			priorOpenFindings: [{ id: "finding-1" }],
		});
		expect(
			await planCanonicalIncrementalReview(manager, prSnapshot("blob-context", "2".repeat(64), "changed"), controls),
		).toMatchObject({
			mode: "full",
			fallbackReason: "The pull request code-host context changed since the prior review.",
		});
	});

	it("honors an explicitly requested incremental parent instead of the newest run", async () => {
		const manager = SessionManager.inMemory("/tmp/review-state");
		await appendReviewRun(manager.logWriter, record("run-1", 1));
		await appendReviewRun(manager.logWriter, record("run-2", 2));
		const plan = await planCanonicalIncrementalReview(
			manager,
			snapshot("blob-run-1"),
			{
				scope: [],
				effort: "standard",
				includeOptional: false,
				scopeMode: "incremental",
			},
			{ parentRunId: "run-1" },
		);
		expect(plan).toMatchObject({
			mode: "incremental",
			previousRun: { runId: "run-1" },
			changedPaths: [],
		});
	});

	it("builds an incremental review only on a run of the checkout it is started in", async () => {
		const manager = SessionManager.inMemory("/tmp/review-state");
		const controls = {
			scope: [],
			effort: "standard" as const,
			includeOptional: false,
			scopeMode: "incremental" as const,
		};
		const feature = { path: "/tmp/feature/src", worktreeRoot: "/tmp/feature", managed: false };
		await appendReviewRun(manager.logWriter, record("run-home", 1));
		// The newest run reviewed a worktree; both runs have the same target and base tree.
		await appendReviewRun(manager.logWriter, { ...record("run-feature", 2), workDirectory: feature });

		// At home, the newest run of the home checkout continues.
		expect(await planCanonicalIncrementalReview(manager, snapshot("blob-run-home"), controls)).toMatchObject({
			mode: "incremental",
			previousRun: { runId: "run-home" },
		});
		// In the worktree, from any directory of it, its own run does.
		expect(
			await planCanonicalIncrementalReview(manager, snapshot("blob-run-feature"), controls, {
				workDirectory: { ...feature, path: "/tmp/feature" },
			}),
		).toMatchObject({ mode: "incremental", previousRun: { runId: "run-feature" } });
		// A checkout with no run of its own reviews in full.
		const other = { path: "/tmp/other", worktreeRoot: "/tmp/other", managed: false };
		const first = await planCanonicalIncrementalReview(manager, snapshot("blob-run-feature"), controls, {
			workDirectory: other,
		});
		expect(first).toMatchObject({ mode: "full", fallbackReason: "No compatible prior completed review exists." });
		expect(first.previousRun).toBeUndefined();
		// A run of another checkout is no prior run, even when named.
		for (const [parentRunId, workDirectory] of [
			["run-home", feature],
			["run-feature", undefined],
			["run-feature", other],
		] as const) {
			const plan = await planCanonicalIncrementalReview(manager, snapshot(`blob-${parentRunId}`), controls, {
				parentRunId,
				...(workDirectory === undefined ? {} : { workDirectory }),
			});
			expect(plan).toMatchObject({ mode: "full", fallbackReason: "The prior review reviewed another worktree." });
			expect(plan.previousRun).toBeUndefined();
		}
	});

	it("builds an incremental review of a pull request only on a run of that pull request", async () => {
		const manager = SessionManager.inMemory("/tmp/review-state");
		const controls = {
			scope: [],
			effort: "standard" as const,
			includeOptional: false,
			scopeMode: "incremental" as const,
		};
		const reviewed = prSnapshot("blob-pr", "1".repeat(64), "context");
		await appendReviewRun(
			manager.logWriter,
			createReviewRunRecord({
				workflowId: "review:pr-7",
				workflowAction: "review.pr",
				startedAt: 1,
				snapshot: reviewed,
				controls,
				status: "completed",
				result: result(),
			}),
		);
		expect(await planCanonicalIncrementalReview(manager, reviewed, controls)).toMatchObject({ mode: "incremental" });
		// Another pull request with the same base tree and code-host context.
		const another = prSnapshot("blob-pr", "1".repeat(64), "context");
		another.identity.pullRequest = { ...another.identity.pullRequest!, number: 8, url: "https://example.test/pr/8" };
		expect(await planCanonicalIncrementalReview(manager, another, controls)).toMatchObject({
			mode: "full",
			fallbackReason: "The prior review target or base tree is incompatible.",
		});
	});

	describe("a review that follows an earlier run", () => {
		const decision = (findingId: string, outcome: "open" | "fixed" | "uncertain", candidateId?: string) => ({
			findingId,
			outcome,
			...(candidateId === undefined ? {} : { candidateId }),
			method: "Read the head.",
			rationale: `It is ${outcome}.`,
			confidence: 0.9,
		});

		it("reviews every changed path and decides the findings that run left open", async () => {
			const previous = record("run-1", 1, [
				finding({ id: "open-1" }),
				finding({ id: "fixed-1", status: "fixed", fingerprint: "b".repeat(64) }),
				finding({ id: "dismissed-1", status: "dismissed", fingerprint: "c".repeat(64) }),
			]);
			const plan = followUpReviewPlan(previous, snapshot("blob-2"), []);
			expect(plan).toMatchObject({
				mode: "full",
				previousRun: { runId: "run-1" },
				changedPaths: ["src/value.ts"],
				suppressedDismissedFingerprints: ["c".repeat(64)],
			});
			expect(plan.priorOpenFindings.map((open) => open.id)).toEqual(["open-1"]);
			expect(decidesPreviousFindings(plan)).toBe(true);
			const manager = SessionManager.inMemory("/tmp/review-state");
			expect(
				decidesPreviousFindings(
					await planCanonicalIncrementalReview(manager, snapshot("blob-2"), {
						scope: [],
						effort: "standard",
						includeOptional: false,
						scopeMode: "incremental",
					}),
				),
			).toBe(false);
		});

		it("does not report again a finding dismissed in a run the previous run followed", async () => {
			const manager = SessionManager.inMemory("/tmp/review-state");
			await appendReviewRun(
				manager.logWriter,
				record("run-1", 1, [finding({ id: "x" }), finding({ id: "y", fingerprint: "b".repeat(64) })]),
			);
			await appendReviewFindingTransition(manager.logWriter, {
				runId: "run-1",
				findingId: "x",
				status: "dismissed",
				reason: "intentional",
			});
			// The round that followed it left the dismissed finding out.
			await appendReviewRun(manager.logWriter, {
				...record("run-2", 2, [finding({ id: "y", fingerprint: "b".repeat(64) })]),
				parentRunId: "run-1",
			});
			const previous = getReviewRun(manager, "run-2");
			if (!previous) throw new Error("Expected run-2");

			const dismissedEarlier = await dismissedFingerprintsOfFollowedRuns(manager, previous);
			expect(dismissedEarlier).toEqual(["a".repeat(64)]);
			const plan = followUpReviewPlan(previous, snapshot("blob-2"), dismissedEarlier);
			expect(plan.suppressedDismissedFingerprints).toEqual(["a".repeat(64)]);
			expect(plan.priorOpenFindings.map((open) => open.id)).toEqual(["y"]);
			expect(reconcileFindingIdentities([finding({ id: "new-1" })], plan)).toEqual([]);

			// A run the conversation does not hold ends the walk.
			await expect(
				dismissedFingerprintsOfFollowedRuns(manager, { ...previous, parentRunId: "run-missing" }),
			).resolves.toEqual([]);
		});

		it("follows only a review of its own target", () => {
			expect(() => assertFollowsReviewOf(record("run-1", 1), snapshot("blob-2"))).not.toThrow();
			expect(() => assertFollowsReviewOf(record("run-1", 1), prSnapshot("blob-2", "f".repeat(64), "x"))).toThrow(
				"Review run-1 reviewed another target",
			);
		});

		it("follows only a review of the worktree it is started in", () => {
			const feature = { path: "/tmp/feature/src", worktreeRoot: "/tmp/feature", managed: false };
			const inFeature = { ...record("run-1", 1), workDirectory: feature };
			expect(() => assertFollowsReviewOf(inFeature, snapshot("blob-2"), feature)).not.toThrow();
			// Another directory of the same worktree is the same worktree.
			expect(() =>
				assertFollowsReviewOf(inFeature, snapshot("blob-2"), { ...feature, path: "/tmp/feature" }),
			).not.toThrow();
			const another = { path: "/tmp/other", worktreeRoot: "/tmp/other", managed: false };
			for (const [previous, current] of [
				[inFeature, another],
				[inFeature, undefined],
				[record("run-1", 1), feature],
			] as const) {
				expect(() => assertFollowsReviewOf(previous, snapshot("blob-2"), current)).toThrow(
					"Review run-1 reviewed another worktree",
				);
			}
		});

		it("keeps the id of a finding still open, carries one no candidate reports or no decision settles, and returns the fixed ones", () => {
			const current = finding({ id: "new-1", fingerprint: "d".repeat(64), title: "Moved guard" });
			const decided = applyPreviousFindingDecisions(
				[current],
				[
					finding({ id: "kept-1" }),
					finding({ id: "fixed-1", fingerprint: "b".repeat(64) }),
					finding({ id: "carried-1", fingerprint: "c".repeat(64) }),
					finding({ id: "uncertain-1", fingerprint: "e".repeat(64) }),
					finding({ id: "undecided-1", fingerprint: "f".repeat(64) }),
				],
				[
					decision("kept-1", "open", "c1"),
					decision("fixed-1", "fixed"),
					decision("carried-1", "open"),
					decision("uncertain-1", "uncertain"),
				],
				new Map([["c1", "d".repeat(64)]]),
			);
			expect(decided.findings.map(({ id, status, title }) => ({ id, status, title }))).toEqual([
				{ id: "kept-1", status: "open", title: "Moved guard" },
				{ id: "carried-1", status: "open", title: "Broken guard" },
				{ id: "uncertain-1", status: "uncertain", title: "Broken guard" },
				{ id: "undecided-1", status: "open", title: "Broken guard" },
			]);
			expect(decided.fixed).toEqual([decision("fixed-1", "fixed")]);
			// The current findings it was given are left as they were.
			expect(current.id).toBe("new-1");
		});

		it("settles as open an uncertain finding reported again with its anchor", () => {
			const plan = followUpReviewPlan(
				record("run-1", 1, [finding({ id: "uncertain-1", status: "uncertain" })]),
				snapshot("blob-2"),
				[],
			);
			// Reported again with the same anchor, the finding takes the earlier id and status.
			const reported = reconcileFindingIdentities([finding({ id: "new-1" })], plan);
			expect(reported).toEqual([expect.objectContaining({ id: "uncertain-1", status: "uncertain" })]);
			const decided = applyPreviousFindingDecisions(
				reported,
				plan.priorOpenFindings,
				[decision("uncertain-1", "open", "c1")],
				new Map([["c1", "a".repeat(64)]]),
			);
			expect(decided.findings.map(({ id, status }) => ({ id, status }))).toEqual([
				{ id: "uncertain-1", status: "open" },
			]);
			const review = result(decided.findings);
			settleReviewVerdict(review);
			expect(review).toMatchObject({ completionStatus: "complete", overallCorrectness: "incorrect" });
		});

		it("settles as uncertain an open finding reported again with its anchor", () => {
			const plan = followUpReviewPlan(record("run-1", 1, [finding({ id: "open-1" })]), snapshot("blob-2"), []);
			const decided = applyPreviousFindingDecisions(
				reconcileFindingIdentities([finding({ id: "new-1" })], plan),
				plan.priorOpenFindings,
				[decision("open-1", "uncertain")],
				new Map(),
			);
			expect(decided.findings.map(({ id, status }) => ({ id, status }))).toEqual([
				{ id: "open-1", status: "uncertain" },
			]);
			const review = result(decided.findings);
			settleReviewVerdict(review);
			expect(review.completionStatus).toBe("incomplete");
		});

		it("leaves one finding with a decided finding's id when the decision names another candidate", () => {
			const plan = followUpReviewPlan(record("run-1", 1, [finding({ id: "open-1" })]), snapshot("blob-2"), []);
			const decided = applyPreviousFindingDecisions(
				reconcileFindingIdentities(
					[finding({ id: "new-1" }), finding({ id: "new-2", fingerprint: "d".repeat(64) })],
					plan,
				),
				plan.priorOpenFindings,
				[decision("open-1", "open", "c2")],
				new Map([["c2", "d".repeat(64)]]),
			);
			expect(decided.findings.map(({ id, status }) => ({ id, status }))).toEqual([
				{ id: "open-1", status: "open" },
				{ id: "new-2", status: "open" },
			]);
		});

		it("carries a finding without a decision as it was", () => {
			const priors = [
				finding({ id: "accepted-1", status: "accepted" }),
				finding({ id: "uncertain-1", status: "uncertain", fingerprint: "b".repeat(64) }),
			];
			const decided = applyPreviousFindingDecisions([], priors, [], new Map());
			expect(decided.findings).toEqual(priors);
			expect(decided.fixed).toEqual([]);
		});

		it("gives the id and status of a finding without a decision to the finding reported again with its anchor", () => {
			const decided = applyPreviousFindingDecisions(
				[finding({ id: "new-1", title: "Reported again" }), finding({ id: "new-2", fingerprint: "d".repeat(64) })],
				[finding({ id: "accepted-1", status: "accepted" })],
				[],
				new Map(),
			);
			expect(decided.findings.map(({ id, status, title }) => ({ id, status, title }))).toEqual([
				{ id: "accepted-1", status: "accepted", title: "Reported again" },
				{ id: "new-2", status: "open", title: "Broken guard" },
			]);
		});

		it("carries a finding without a decision rather than take the finding a decision gave another id", () => {
			const decided = applyPreviousFindingDecisions(
				[finding({ id: "new-1" })],
				[finding({ id: "undecided-1" }), finding({ id: "moved-1", fingerprint: "b".repeat(64) })],
				[decision("moved-1", "open", "c1")],
				new Map([["c1", "a".repeat(64)]]),
			);
			expect(decided.findings.map(({ id, status }) => ({ id, status }))).toEqual([
				{ id: "moved-1", status: "open" },
				{ id: "undecided-1", status: "open" },
			]);
		});

		it("returns what a complete review decided fixed to close, and leaves it out of the review", () => {
			const review = result([]);
			const fixed = settlePreviousFindings(
				review,
				[finding({ id: "fixed-1" })],
				[decision("fixed-1", "fixed")],
				new Map(),
			);
			expect(fixed).toEqual([decision("fixed-1", "fixed")]);
			expect(review.findings).toEqual([]);
			expect(review).toMatchObject({ completionStatus: "complete", overallCorrectness: "correct" });
		});

		it("carries what an incomplete review decided fixed as it was, for the round that follows it to decide", () => {
			const review: ParsedReview = { ...result([]), completionStatus: "incomplete" };
			const priors = [finding({ id: "fixed-1", status: "accepted" })];
			const fixed = settlePreviousFindings(review, priors, [decision("fixed-1", "fixed")], new Map());
			expect(fixed).toEqual([]);
			expect(review.findings).toEqual(priors);
			const next = followUpReviewPlan(
				{ ...record("run-2", 2), status: "incomplete", result: review },
				snapshot("blob-3"),
				[],
			);
			expect(next.priorOpenFindings.map(({ id }) => id)).toEqual(["fixed-1"]);
		});

		it("carries what a review an uncertain finding leaves incomplete decided fixed", () => {
			const review = result([]);
			const fixed = settlePreviousFindings(
				review,
				[finding({ id: "fixed-1" }), finding({ id: "uncertain-1", fingerprint: "b".repeat(64) })],
				[decision("fixed-1", "fixed"), decision("uncertain-1", "uncertain")],
				new Map(),
			);
			expect(fixed).toEqual([]);
			expect(review.completionStatus).toBe("incomplete");
			expect(review.findings.map(({ id, status }) => ({ id, status }))).toEqual([
				{ id: "uncertain-1", status: "uncertain" },
				{ id: "fixed-1", status: "open" },
			]);
		});

		it("closes a fixed finding in the run it follows and in each run that run followed", async () => {
			const manager = SessionManager.inMemory("/tmp/review-state");
			await appendReviewRun(
				manager.logWriter,
				record("run-1", 1, [finding({ id: "x" }), finding({ id: "y", fingerprint: "b".repeat(64) })]),
			);
			await appendReviewRun(manager.logWriter, {
				...record("run-2", 2, [finding({ id: "x" })]),
				parentRunId: "run-1",
			});
			await appendReviewFindingTransition(manager.logWriter, {
				runId: "run-1",
				findingId: "y",
				status: "dismissed",
				reason: "intentional",
			});
			await closeFixedFindings(manager.logWriter, "run-2", "run-3", [
				decision("x", "fixed"),
				decision("y", "fixed"),
			]);
			expect(getReviewRun(manager, "run-2")?.result?.findings).toEqual([
				expect.objectContaining({ id: "x", status: "fixed" }),
			]);
			expect(getReviewRun(manager, "run-1")?.result?.findings).toEqual([
				expect.objectContaining({ id: "x", status: "fixed" }),
				// A finding someone dismissed stays dismissed.
				expect.objectContaining({ id: "y", status: "dismissed" }),
			]);
			expect(exportReviewFeedback(manager).outcomes).toContainEqual(
				expect.objectContaining({
					runId: "run-1",
					findingId: "x",
					note: "Review run-3 found it fixed: It is fixed.",
				}),
			);
		});
	});

	describe("review engines", () => {
		const SWARM = "ext:swarm-review/swarm";
		const controls = {
			scope: [],
			effort: "standard" as const,
			includeOptional: false,
			scopeMode: "incremental" as const,
		};

		function engineRecord(runId: string, endedAt: number, engine = SWARM): ReviewRunRecord {
			return { ...record(runId, endedAt), engine, engineLabel: "Swarm" };
		}

		it("names the built-in pipeline when a run records no engine, and writes none for it", () => {
			expect(reviewRunEngine(record("run-1", 1))).toBe(STANDARD_REVIEW_ENGINE);
			expect(reviewRunEngine(engineRecord("run-2", 2))).toBe(SWARM);
			expect(reviewRunEngineLabel(record("run-1", 1))).toBe(STANDARD_REVIEW_ENGINE_LABEL);
			expect(reviewRunEngineLabel(engineRecord("run-2", 2))).toBe("Swarm");
			const built = (engine?: { id: string; label: string }) =>
				createReviewRunRecord({
					workflowId: "review:engine",
					workflowAction: "review.branch",
					...(engine === undefined ? {} : { engine }),
					startedAt: 1,
					snapshot: snapshot("new-blob"),
					controls,
					status: "completed",
					result: result(),
				});
			expect(built()).not.toHaveProperty("engine");
			expect(built()).not.toHaveProperty("engineLabel");
			expect(built({ id: SWARM, label: "Swarm" })).toMatchObject({ engine: SWARM, engineLabel: "Swarm" });
			for (const invalid of [STANDARD_REVIEW_ENGINE, "swarm", "ext:swarm-review", "ext:/swarm", "ext:a/b/c", ""]) {
				expect(() => built({ id: invalid, label: "Swarm" })).toThrow("Invalid review engine");
			}
			for (const blank of ["", "  "]) {
				expect(() => built({ id: SWARM, label: blank })).toThrow(`Review engine ${SWARM} needs a label`);
			}
		});

		it("keeps an engine's runs with their label and drops a record naming a malformed engine", async () => {
			const manager = SessionManager.inMemory("/tmp/review-state");
			await appendReviewRun(manager.logWriter, engineRecord("run-engine", 2));
			await appendReviewRun(manager.logWriter, { ...record("run-standard", 1) });
			await appendReviewRun(manager.logWriter, {
				...record("run-forged", 3),
				engine: "standard",
				engineLabel: "Standard",
			});
			await appendReviewRun(manager.logWriter, {
				...record("run-garbled", 4),
				engine: "ext:",
				engineLabel: "Swarm",
			});
			// The label goes with the engine: a record with one and not the other is malformed.
			await appendReviewRun(manager.logWriter, { ...record("run-unlabeled", 5), engine: SWARM });
			await appendReviewRun(manager.logWriter, { ...record("run-blank", 6), engine: SWARM, engineLabel: " " });
			await appendReviewRun(manager.logWriter, { ...record("run-label-only", 7), engineLabel: "Swarm" });
			expect(
				listReviewRuns(manager, { limit: 10 }).runs.map((run) => [
					run.runId,
					reviewRunEngine(run),
					reviewRunEngineLabel(run),
				]),
			).toEqual([
				["run-engine", SWARM, "Swarm"],
				["run-standard", STANDARD_REVIEW_ENGINE, STANDARD_REVIEW_ENGINE_LABEL],
			]);
		});

		it("lists the runs of one engine", async () => {
			const manager = SessionManager.inMemory("/tmp/review-state");
			await appendReviewRun(manager.logWriter, record("run-1", 1));
			await appendReviewRun(manager.logWriter, engineRecord("run-2", 2));
			await appendReviewRun(manager.logWriter, record("run-3", 3));
			await appendReviewRun(manager.logWriter, engineRecord("run-4", 4));
			const ids = (engine?: string) =>
				listReviewRuns(manager, { limit: 10, ...(engine === undefined ? {} : { engine }) }).runs.map(
					(run) => run.runId,
				);
			expect(ids()).toEqual(["run-4", "run-3", "run-2", "run-1"]);
			expect(ids(STANDARD_REVIEW_ENGINE)).toEqual(["run-3", "run-1"]);
			expect(ids(SWARM)).toEqual(["run-4", "run-2"]);
			expect(ids("ext:other/engine")).toEqual([]);
			const page = listReviewRuns(manager, { limit: 1, engine: SWARM });
			expect(page.runs.map((run) => run.runId)).toEqual(["run-4"]);
			expect(listReviewRuns(manager, { limit: 1, engine: SWARM, cursor: page.nextCursor }).runs[0]?.runId).toBe(
				"run-2",
			);
		});

		it("never builds an incremental review on another engine's run", async () => {
			const manager = SessionManager.inMemory("/tmp/review-state");
			await appendReviewRun(manager.logWriter, record("run-standard", 1));
			// The newest run is the engine's: the built-in pipeline still continues its own.
			await appendReviewRun(manager.logWriter, engineRecord("run-engine", 2));
			expect(await planCanonicalIncrementalReview(manager, snapshot("blob-run-standard"), controls)).toMatchObject({
				mode: "incremental",
				previousRun: { runId: "run-standard" },
			});
			expect(
				await planCanonicalIncrementalReview(manager, snapshot("blob-run-engine"), controls, { engine: SWARM }),
			).toMatchObject({ mode: "incremental", previousRun: { runId: "run-engine" } });
			// A parent run of another engine is no prior run, even when named.
			expect(
				await planCanonicalIncrementalReview(manager, snapshot("blob-run-engine"), controls, {
					parentRunId: "run-engine",
				}),
			).toMatchObject({ mode: "full", fallbackReason: "The prior review came from another review engine." });
			expect(
				await planCanonicalIncrementalReview(manager, snapshot("blob-run-standard"), controls, {
					parentRunId: "run-standard",
					engine: SWARM,
				}),
			).toMatchObject({ mode: "full", fallbackReason: "The prior review came from another review engine." });
			// With no run of its own, an engine reviews in full.
			const alone = SessionManager.inMemory("/tmp/review-state");
			await appendReviewRun(alone.logWriter, record("run-standard", 1));
			expect(
				await planCanonicalIncrementalReview(alone, snapshot("blob-run-standard"), controls, { engine: SWARM }),
			).toMatchObject({
				mode: "full",
			});
		});
	});

	it("re-reviews files when Git metadata changes", async () => {
		const manager = SessionManager.inMemory("/tmp/review-state");
		await appendReviewRun(manager.logWriter, record("run-1", 1));
		const controls = {
			scope: [],
			effort: "standard" as const,
			includeOptional: false,
			scopeMode: "incremental" as const,
		};

		const modeChanged = snapshot("blob-run-1");
		modeChanged.changedFiles[0]!.head!.mode = "100755";
		expect(
			(await planCanonicalIncrementalReview(manager, modeChanged, controls, { parentRunId: "run-1" })).changedPaths,
		).toEqual(["src/value.ts"]);

		const renamed = snapshot("blob-run-1");
		renamed.changedFiles[0]!.status = "renamed";
		renamed.changedFiles[0]!.previousPath = "src/old-value.ts";
		expect(
			(await planCanonicalIncrementalReview(manager, renamed, controls, { parentRunId: "run-1" })).changedPaths,
		).toEqual(["src/value.ts"]);
	});

	it("does not inherit findings across prior-to-current rename lineages", async () => {
		const manager = SessionManager.inMemory("/tmp/review-state");
		const previous = record("renamed-run", 1, [
			finding({ changeLocation: { path: "src/intermediate-value.ts", side: "head", startLine: 2, endLine: 2 } }),
		]);
		previous.target.files[0] = {
			...previous.target.files[0]!,
			path: "src/intermediate-value.ts",
			previousPath: "src/value.ts",
			status: "renamed",
		};
		await appendReviewRun(manager.logWriter, previous);
		const controls = {
			scope: [],
			effort: "standard" as const,
			includeOptional: false,
			scopeMode: "incremental" as const,
		};
		const plan = (current: ReviewSnapshot) =>
			planCanonicalIncrementalReview(manager, current, controls, { parentRunId: previous.runId });

		const renamedAgain = snapshot("renamed-blob", "renamed-hunk");
		renamedAgain.changedFiles[0] = {
			...renamedAgain.changedFiles[0]!,
			path: "src/final-value.ts",
			previousPath: "src/value.ts",
			status: "renamed",
			head: { ...renamedAgain.changedFiles[0]!.head!, path: "src/final-value.ts" },
		};
		expect(await plan(renamedAgain)).toMatchObject({
			changedPaths: ["src/final-value.ts"],
			priorOpenFindings: [],
		});

		const deletedSource = snapshot("deleted-blob", "deleted-hunk");
		deletedSource.changedFiles[0] = {
			...deletedSource.changedFiles[0]!,
			status: "deleted",
			head: undefined,
		};
		expect(await plan(deletedSource)).toMatchObject({ changedPaths: ["src/value.ts"], priorOpenFindings: [] });

		const typeChangedSource = snapshot("type-changed-blob", "type-changed-hunk");
		typeChangedSource.changedFiles[0] = {
			...typeChangedSource.changedFiles[0]!,
			status: "type-changed",
			head: { ...typeChangedSource.changedFiles[0]!.head!, mode: "120000" },
		};
		expect(await plan(typeChangedSource)).toMatchObject({ changedPaths: ["src/value.ts"], priorOpenFindings: [] });
	});

	it("falls back to full coverage for incomplete, narrower, or uncovered parents", async () => {
		const manager = SessionManager.inMemory("/tmp/review-state");
		const controls = {
			scope: [],
			effort: "standard" as const,
			includeOptional: false,
			scopeMode: "incremental" as const,
		};

		const incomplete = record("incomplete", 1);
		incomplete.status = "incomplete";
		await appendReviewRun(manager.logWriter, incomplete);
		expect(
			await planCanonicalIncrementalReview(manager, snapshot("blob-incomplete"), controls, {
				parentRunId: incomplete.runId,
			}),
		).toMatchObject({ mode: "full", fallbackReason: expect.stringContaining("did not complete") });

		const narrower = record("narrower", 2);
		narrower.options.scope = ["src/value.ts"];
		await appendReviewRun(manager.logWriter, narrower);
		expect(
			await planCanonicalIncrementalReview(manager, snapshot("blob-narrower"), controls, {
				parentRunId: narrower.runId,
			}),
		).toMatchObject({ mode: "full", fallbackReason: expect.stringContaining("controls") });

		const uncovered = record("uncovered", 3);
		uncovered.result!.coverage.exclusions = [{ path: "src/value.ts", reason: "Excluded by prior scope." }];
		await appendReviewRun(manager.logWriter, uncovered);
		expect(
			await planCanonicalIncrementalReview(manager, snapshot("blob-uncovered"), controls, {
				parentRunId: uncovered.runId,
			}),
		).toMatchObject({ mode: "full", fallbackReason: expect.stringContaining("lacks verified coverage") });
	});

	it("preserves encoded rename and collision identity through restart and incremental planning", async () => {
		const root = join(tmpdir(), `volt-byte-state-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(root);
		directories.push(root);
		const manager = await SessionManager.create(root, join(root, "sessions"));
		const source = snapshot("same-blob");
		const paths = ["collision-%FE.txt", "collision-%FF.txt", "new-%FF.txt"];
		source.changedFiles = paths.map((path, index) => ({
			...source.changedFiles[0]!,
			path,
			...(index === 2 ? { previousPath: "old-%FE.txt", status: "renamed" as const } : {}),
			base: { ...source.changedFiles[0]!.base!, path: index === 2 ? "old-%FE.txt" : path },
			head: { ...source.changedFiles[0]!.head!, path },
			hunks: [{ ...source.changedFiles[0]!.hunks[0]!, path, id: `byte-hunk-${index}` }],
		}));
		const parsed = result(
			paths.map((path, index) =>
				finding({
					id: `byte-finding-${index}`,
					fingerprint: String(index).repeat(64),
					changeLocation: { path, side: "head", startLine: 1, endLine: 1 },
				}),
			),
		);
		parsed.coverage.filesInspected = paths;
		parsed.coverage.hunksInspected = source.changedFiles.flatMap((file) => file.hunks.map((hunk) => hunk.id));
		const controls = {
			scope: [],
			effort: "standard" as const,
			includeOptional: false,
			scopeMode: "incremental" as const,
		};
		const run = createReviewRunRecord({
			workflowId: "byte-state",
			workflowAction: "review.branch",
			startedAt: 1,
			endedAt: 2,
			snapshot: source,
			controls,
			status: "completed",
			result: parsed,
		});
		await appendReviewRun(manager.logWriter, run);
		const ref = manager.getSessionRef()!;
		await manager.closePersistence();
		const reopened = await SessionManager.open(ref);
		expect(getReviewRun(reopened, run.runId)).toEqual(run);
		expect(await planCanonicalIncrementalReview(reopened, source, controls)).toMatchObject({
			mode: "incremental",
			changedPaths: [],
			priorOpenFindings: parsed.findings,
		});
		const changed = structuredClone(source.changedFiles);
		changed[0]!.head!.oid = "changed-blob";
		changed[0]!.hunks[0]!.id = "changed-hunk";
		const next = await planCanonicalIncrementalReview(reopened, { ...source, changedFiles: changed }, controls);
		expect(next.changedPaths).toEqual([paths[0]]);
		expect(next.priorOpenFindings.map((finding) => finding.changeLocation.path)).toEqual(paths.slice(1));
	});

	it("refuses schema-1 or noncanonical runs as incremental path authority", async () => {
		const manager = SessionManager.inMemory("/workspace");
		await manager.logWriter.appendCustomEntry(REVIEW_RUN_CUSTOM_ENTRY_TYPE, {
			...record("old", 1),
			schemaVersion: 1,
		});
		const invalid = record("invalid", 2);
		invalid.target.files[0]!.path = "literal%name";
		await appendReviewRun(manager.logWriter, invalid);
		expect(listReviewRuns(manager).runs).toEqual([]);
		expect(await planCanonicalIncrementalReview(manager, snapshot("new"), invalid.options)).toMatchObject({
			mode: "full",
		});
	});

	it("omits whole long coverage references without truncating finding or inventory identities", () => {
		const long = `long-${"%FF".repeat(400)}`;
		const source = snapshot("long-blob");
		source.changedFiles[0]!.path = long;
		const parsed = result([finding({ changeLocation: { path: long, side: "head", startLine: 1, endLine: 1 } })]);
		parsed.coverage.filesInspected = ["kept-%FE", long];
		parsed.coverage.exclusions = [{ path: long, reason: "long exclusion" }];
		const run = createReviewRunRecord({
			workflowId: "long-path",
			workflowAction: "review.branch",
			startedAt: 1,
			snapshot: source,
			controls: { scope: [], effort: "standard", includeOptional: false, scopeMode: "full" },
			status: "completed",
			result: parsed,
		});
		expect(run.result?.coverage.filesInspected).toEqual(["kept-%FE"]);
		expect(run.result?.coverage.exclusions).toEqual([]);
		expect(run.result?.coverage.residualRisk).toContain(
			"Durable coverage details were compacted to the host persistence bound.",
		);
		expect(run.target.files[0]?.path).toBe(long);
		expect(run.result?.findings[0]?.changeLocation.path).toBe(long);
	});

	/** A finding at the report schemas' field limits: 4,000-character body, 12 evidence locations. */
	function schemaMaximalFinding(index: number): ReviewFinding {
		const marker = (label: string, length: number) => `${`${label}-${index}-`.padEnd(length - 4, "x")}-end`;
		return finding({
			id: `long-${index}`,
			fingerprint: String(index % 10).repeat(64),
			title: marker("title", 200),
			body: marker("body", 4_000),
			trigger: marker("trigger", 1_000),
			impact: marker("impact", 1_000),
			evidenceLocations: Array.from({ length: 12 }, (_, line) => ({
				path: "src/value.ts",
				side: "head" as const,
				startLine: line + 1,
				endLine: line + 1,
			})),
			verification: {
				outcome: "accepted",
				method: marker("method", 1_000),
				rationale: marker("rationale", 2_000),
				confidence: 0.9,
			},
		});
	}

	function recordOf(parsed: ParsedReview): ReviewRunRecord {
		return createReviewRunRecord({
			workflowId: "review:long-findings",
			workflowAction: "review.branch",
			startedAt: 1,
			endedAt: 2,
			snapshot: snapshot("long-findings-blob"),
			controls: { scope: [], effort: "standard", includeOptional: false, scopeMode: "full" },
			status: "completed",
			result: parsed,
		});
	}

	it("keeps schema-maximal findings and follow-ups verbatim through restart and into the fix conversation", async () => {
		const root = join(tmpdir(), `volt-review-long-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(root, { recursive: true });
		directories.push(root);
		const manager = await SessionManager.create(root, join(root, "sessions"));
		const parsed = result([schemaMaximalFinding(0)]);
		parsed.followUps = [
			{
				id: "follow-up-1",
				fingerprint: "f".repeat(64),
				title: "t".repeat(200),
				body: `${"f".repeat(3_996)}-end`,
				category: "correctness",
				priority: 2,
				location: { path: "src/value.ts", side: "head", startLine: 1, endLine: 1 },
				verification: { method: "m".repeat(1_000), rationale: "r".repeat(2_000), confidence: 0.8 },
			},
		];
		const run = recordOf(parsed);
		expect(run.result?.findings).toEqual(parsed.findings);
		expect(run.result?.followUps).toEqual(parsed.followUps);
		await appendReviewRunDurably(manager.logWriter, run);
		const ref = manager.getSessionRef()!;
		await manager.closePersistence();
		const restored = getReviewRun(await SessionManager.open(ref), run.runId)!;
		expect(restored.result?.findings).toEqual(parsed.findings);
		const { content, details } = createReviewSeedMessage(restored);
		const original = parsed.findings[0]!;
		for (const text of [
			original.body,
			original.trigger,
			original.impact,
			original.verification.method,
			original.verification.rationale,
		])
			expect(content).toContain(text);
		expect(content.match(/^Evidence: /gm)).toHaveLength(12);
		expect(details.findings).toEqual([original]);
	});

	it("compacts coverage before findings when a record exceeds its byte bound", () => {
		const parsed = result([schemaMaximalFinding(0)]);
		parsed.coverage.commandsRun = Array.from({ length: 500 }, (_, index) => `${index}-${"c".repeat(990)}`);
		parsed.coverage.uncheckedAreas = Array.from({ length: 500 }, (_, index) => `${index}-${"u".repeat(990)}`);
		const run = recordOf(parsed);
		expect(run.result?.findings).toEqual(parsed.findings);
		expect(run.result?.coverage.commandsRun).toHaveLength(10);
		expect(run.result?.coverage.residualRisk).toEqual([
			"Durable coverage details were compacted to the host persistence bound.",
		]);
	});

	it("truncates finding text only when findings alone exceed the byte bound, and says so", () => {
		const findings = Array.from({ length: 50 }, (_, index) => schemaMaximalFinding(index));
		for (const item of findings) item.body = `${"é".repeat(3_996)}-end`;
		const run = recordOf(result(findings));
		expect(run.result?.findings).toHaveLength(50);
		expect(run.result?.findings[0]?.body.endsWith("…")).toBe(true);
		expect(run.result?.findings[0]?.evidenceLocations).toEqual([]);
		expect(run.result?.coverage.residualRisk).toContain(
			"Durable finding text was compacted to the host persistence bound.",
		);
		expect(createReviewSeedMessage(run).content).toContain("Durable finding text was compacted");
	});

	it("records bounded run snapshots through the host record builder", () => {
		const built = createReviewRunRecord({
			workflowId: "review:test",
			workflowAction: "review.branch",
			startedAt: 1,
			snapshot: snapshot("new-blob"),
			controls: { scope: [], effort: "high", includeOptional: false, scopeMode: "full" },
			status: "completed",
			result: result(),
		});
		expect(built).toMatchObject({
			runId: "review:test",
			status: "completed",
			target: {
				branchBase: { kind: "remote", remote: "origin", remoteRef: "refs/heads/main" },
				files: [
					{
						status: "modified",
						baseMode: "100644",
						baseType: "blob",
						headOid: "new-blob",
						headMode: "100644",
						headType: "blob",
					},
				],
			},
		});
		expect(() =>
			createReviewRunRecord({
				workflowId: "review:oversized-controls",
				workflowAction: "review.branch",
				startedAt: 1,
				snapshot: snapshot("new-blob"),
				controls: {
					focus: "x".repeat(4_001),
					scope: [],
					effort: "high",
					includeOptional: false,
					scopeMode: "full",
				},
				status: "cancelled",
			}),
		).toThrow(/at most 4000 UTF-8 bytes/);

		const oversizedResult = result([
			finding({
				body: "🙂".repeat(2_000),
				evidenceLocations: Array.from({ length: 12 }, () => ({
					path: "src/value.ts",
					side: "head" as const,
					startLine: 1,
					endLine: 1,
				})),
			}),
		]);
		oversizedResult.coverage.filesInspected = Array.from(
			{ length: 600 },
			(_, index) => `src/${index}-${"x".repeat(1_000)}`,
		);
		const compacted = createReviewRunRecord({
			workflowId: "review:large",
			workflowAction: "review.branch",
			startedAt: 1,
			snapshot: snapshot("large-blob"),
			controls: { scope: [], effort: "high", includeOptional: false, scopeMode: "full" },
			status: "completed",
			result: oversizedResult,
		});
		expect(Buffer.byteLength(JSON.stringify(compacted), "utf8")).toBeLessThanOrEqual(MAX_REVIEW_STATE_RECORD_BYTES);
		expect(compacted.result?.coverage.residualRisk).toContain(
			"Durable coverage details were compacted to the host persistence bound.",
		);
	});
});
