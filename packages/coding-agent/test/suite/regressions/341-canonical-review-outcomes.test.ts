import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { INTENT_SCHEMAS, type IntentInput, REMOTE_CAPABILITIES, type RemoteGrant } from "@hansjm10/volt-protocol";
import { Compile } from "typebox/compile";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../../src/core/agent-session.ts";
import type { CodeHostProvider, ReviewCodeHostPublishRequest } from "../../../src/core/code-host/index.ts";
import type { ConversationHost } from "../../../src/core/host/conversation-host.ts";
import type { ConversationFactory, HostedConversation } from "../../../src/core/host/hosted-conversation.ts";
import {
	type IntentContext,
	type IntentTarget,
	intentRegistry,
	LOCAL_INTENT_PROFILE,
} from "../../../src/core/protocol/intents/index.ts";
import { queryRegistry } from "../../../src/core/protocol/queries/index.ts";
import { serveIrohRemoteConnection } from "../../../src/core/remote/iroh/connection.ts";
import { REVIEW_DISCUSSION_SOURCE_ACTION_MESSAGE } from "../../../src/core/review-discussion-policy.ts";
import { HostReviewDiscussionService, type ReviewDiscussionService } from "../../../src/core/review-discussions.ts";
import { registerReviewHandoffAliases, resolveCanonicalReviewSource } from "../../../src/core/review-links.ts";
import { publishReviewRun } from "../../../src/core/review-publish.ts";
import type { ReviewSnapshot } from "../../../src/core/review-snapshot.ts";
import {
	acknowledgeReviewRun,
	appendReviewFindingTransition,
	appendReviewRun,
	appendReviewRunDurably,
	closeFixedFindings,
	exportCanonicalReviewFeedback,
	exportReviewFeedback,
	getCanonicalReviewRun,
	getReviewRun,
	listCanonicalReviewRuns,
	planCanonicalIncrementalReview,
	type ReviewRunRecord,
	recordReviewFindingOutcome,
} from "../../../src/core/review-state.ts";
import { createAgentSession } from "../../../src/core/sdk.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { injectFaultyLog, lose } from "../../utilities/faulty-log.ts";
import { openTestHost } from "../../utilities/host-client.ts";
import { createIrohStreamPair } from "../../utilities/iroh-stream-pair.ts";
import { connectRemotePhone } from "../../utilities/remote-phone.ts";
import { anchorLiveReviewRun, anchorReviewRun } from "../../utilities/review-runs.ts";
import { createHarness } from "../harness.ts";

/** A conversation this test hosts, with the review discussion service a daemon would give it. */
interface Owned {
	readonly host: ConversationHost;
	readonly conversation: HostedConversation;
	readonly session: AgentSession;
	reviewDiscussions?: ReviewDiscussionService;
	dispose(): Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
});

function review(runId = "review:341", endedAt = 2): ReviewRunRecord {
	return {
		schemaVersion: 2,
		runId,
		workflowAction: "review.pr",
		status: "completed",
		startedAt: 1,
		endedAt,
		target: {
			description: "PR #341",
			diffCommand: "git diff base..head",
			identity: {
				kind: "pr",
				baseTree: "base",
				headTree: "head",
				pullRequest: {
					providerId: "test",
					number: 341,
					title: "Review",
					body: "",
					url: "https://example.test/pr/341",
					baseRefName: "main",
					headRefName: "topic",
					baseRefOid: "a".repeat(40),
					headRefOid: "b".repeat(40),
				},
			},
			files: [],
		},
		options: { scope: [], effort: "standard", includeOptional: false, scopeMode: "incremental" },
		result: {
			completionStatus: "complete",
			summary: "Verified findings",
			overallExplanation: "Evidence",
			findings: [1, 2, 3].map((n) => ({
				id: `f${n}`,
				fingerprint: `fingerprint-${n}`,
				status: "open",
				title: `Finding ${n}`,
				body: "Immutable evidence",
				trigger: "Input",
				impact: "Wrong result",
				category: "correctness",
				rootCauseKey: `cause-${n}`,
				priority: 2,
				confidence: 0.9,
				changeLocation: { path: "value.ts", side: "head", startLine: 1, endLine: 1 },
				evidenceLocations: [],
				verification: { outcome: "accepted", method: "inspection", rationale: "Evidence", confidence: 0.9 },
			})),
			coverage: {
				changedFileInventoryComplete: true,
				filesInspected: [],
				hunksInspected: [],
				commandsRun: [],
				failedVerificationAttempts: [],
				exclusions: [],
				uncheckedAreas: [],
				residualRisk: [],
				modelReportedLimitations: [],
			},
		},
	};
}

async function fixture() {
	const root = mkdtempSync(join(tmpdir(), "volt-341-outcomes-"));
	const directory = join(root, "sessions");
	const harness = await createHarness({ settings: { lsp: { enabled: false }, compaction: { enabled: false } } });
	const runtimes: Owned[] = [];
	const managers: SessionManager[] = [];
	cleanups.push(async () => {
		for (const runtime of runtimes) await runtime.dispose();
		for (const manager of managers) await manager.closePersistence();
		await harness.cleanup();
		rmSync(root, { recursive: true, force: true });
	});
	const factory: ConversationFactory = async ({ sessionManager, cwd, agentDir }) => {
		const created = await createAgentSession({
			sessionManager,
			cwd,
			agentDir,
			modelRegistry: harness.session.modelRegistry,
			authStorage: harness.authStorage,
			resourceLoader: harness.session.resourceLoader,
			settingsManager: harness.settingsManager,
			tools: ["read", "write", "bash"],
			disableMcp: true,
		});
		return {
			...created,
			services: {
				cwd,
				projectCwd: cwd,
				workRoot: cwd,
				agentDir,
				authStorage: harness.authStorage,
				modelRegistry: harness.session.modelRegistry,
				settingsManager: harness.settingsManager,
				resourceLoader: harness.session.resourceLoader,
				gitContextProvider: created.session.gitContext.provider,
				releaseGitContextProvider: () => {},
				diagnostics: [],
			},
			diagnostics: [],
		};
	};
	const service = new HostReviewDiscussionService({
		findRuntime: (ref) =>
			runtimes.find((runtime) => {
				const current = runtime.session.sessionRef;
				return (
					current?.storeId === ref.storeId &&
					current.sessionId === ref.sessionId &&
					current.sessionGeneration === ref.sessionGeneration
				);
			})?.conversation,
		assertCurrent: (conversation) => {
			if (!runtimes.some((runtime) => runtime.conversation === conversation)) throw new Error("retired");
		},
		// These isolated stores have no competing runtime. Exclusion by worker
		// claims is exercised separately by 341-review-sibling-claims.test.ts.
		withSourceWrite: (_requester, _source, write) => write(),
		createSibling: async () => {
			throw new Error("This test never launches a provider turn");
		},
	});
	async function own(manager: SessionManager): Promise<Owned> {
		const { host, conversation } = await openTestHost(factory, {
			sessionManager: manager,
			cwd: root,
			agentDir: root,
		});
		const runtime: Owned = {
			host,
			conversation,
			session: conversation.session,
			reviewDiscussions: service.forRuntime(conversation),
			dispose: () => host.dispose(),
		};
		runtimes.push(runtime);
		return runtime;
	}
	const source = await own(await SessionManager.create(root, directory));
	await anchorLiveReviewRun(source.session, "review:341");
	await appendReviewRunDurably(source.session.sessionWriter, review());
	const aliases: Owned[] = [];
	for (let index = 0; index < 2; index++) {
		const manager = await SessionManager.create(root, directory);
		await appendReviewRun(manager.logWriter, review());
		await registerReviewHandoffAliases(source.session.sessionManager, manager.logWriter, ["review:341"]);
		aliases.push(await own(manager));
	}
	return { root, directory, source, aliases, runtimes, managers, own, harness };
}

/** A local intent context on `runtime`'s conversation, with the review discussion service it was given. */
function contextOf(runtime: Owned): IntentContext {
	return {
		// No test client: these intents and queries act on the conversation alone.
		target: { session: runtime.session, conversation: runtime.conversation, host: runtime.host } as IntentTarget,
		services: runtime.reviewDiscussions === undefined ? {} : { reviewDiscussions: runtime.reviewDiscussions },
		profile: LOCAL_INTENT_PROFILE,
	};
}

function recordOutcome(runtime: Owned, input: IntentInput<"review_record_finding_outcome">) {
	return intentRegistry.invoke(contextOf(runtime), "review_record_finding_outcome", input);
}

/** Record `run` in `runtime`'s conversation as a review that ran there does. */
async function addOwnRun({ session }: Owned, run: ReviewRunRecord): Promise<void> {
	await anchorLiveReviewRun(session, run.runId);
	await appendReviewRunDurably(session.sessionWriter, run);
}

/** Record `run` in `source`'s conversation, and hand it off to `alias`'s. */
async function addHandedOffRun(source: Owned, alias: Owned, run: ReviewRunRecord): Promise<void> {
	await addOwnRun(source, run);
	await appendReviewRun(alias.session.sessionWriter, run);
	await registerReviewHandoffAliases(source.session.sessionManager, alias.session.sessionWriter, [run.runId]);
}

const SOURCE_UNAVAILABLE = { code: "review_source_unavailable" };

describe("Regression #341 canonical finding hydration and outcomes", () => {
	it("applies discussion code fixes without granting canonical outcome authority", async () => {
		const { source, directory, root, own, harness } = await fixture();
		const started = await source.reviewDiscussions!.start("review:341", ["f1"], "start");
		const ref = await SessionManager.findForResume(directory, started.results[0]!.discussion!.sessionId);
		const child = await own(await SessionManager.open(ref!));
		const path = join(root, "fix.txt");
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("write", { path, content: "fixed" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Fixed"),
		]);
		await child.session.prompt("Fix this finding");
		expect(readFileSync(path, "utf8")).toBe("fixed");
		const outcome = { runId: "review:341", findingId: "f1", status: "fixed" } as const;
		await expect(recordReviewFindingOutcome(child.session.sessionWriter, outcome)).rejects.toThrow(
			"Canonical finding outcomes belong to the source review",
		);
		await expect(child.reviewDiscussions!.recordOutcome(outcome)).rejects.toThrow("requires the source review");
		await expect(recordOutcome(child, outcome)).rejects.toMatchObject({
			code: "unavailable",
			message: REVIEW_DISCUSSION_SOURCE_ACTION_MESSAGE,
		});
		expect(
			(await getCanonicalReviewRun(source.session.sessionManager, "review:341"))!.result!.findings[0]!.status,
		).toBe("open");
		expect(exportReviewFeedback(child.session.sessionManager).outcomes).toEqual([]);
		expect((await recordOutcome(source, outcome)).result).toMatchObject({ status: "fixed" });
	});
	it("converges source and persisted aliases after every manual outcome, including reopened readers", async () => {
		const { source, aliases, managers } = await fixture();
		const sourceManager = source.session.sessionManager;
		const staleSource = await SessionManager.openReadOnly(sourceManager.getSessionRef()!);
		managers.push(staleSource);
		await acknowledgeReviewRun(aliases[0]!.session.sessionWriter, "review:341", 123);
		for (const [index, status] of (["accepted", "fixed", "dismissed"] as const).entries()) {
			const writer = [aliases[0]!, source, aliases[1]!][index]!;
			const { result } = await recordOutcome(writer, {
				runId: "review:341",
				findingId: "f1",
				status,
				...(status === "dismissed" ? { reason: "false_positive" as const, note: "Manually verified" } : {}),
			});
			expect(result).toMatchObject({ status });
			expect(Compile(INTENT_SCHEMAS.review_record_finding_outcome.output).Errors(result)).toEqual([]);
			const expected = (await getCanonicalReviewRun(sourceManager, "review:341"))!.result!.findings;
			for (const runtime of [source, ...aliases]) {
				expect(await queryRegistry.run(contextOf(runtime), "review.result", { runId: "review:341" })).toMatchObject(
					{
						findings: expected,
					},
				);
				expect((await listCanonicalReviewRuns(runtime.session.sessionManager)).runs[0]!.result!.findings).toEqual(
					expected,
				);
			}
			expect((await getCanonicalReviewRun(staleSource, "review:341"))!.result!.findings).toEqual(expected);
		}
		expect((await getCanonicalReviewRun(aliases[0]!.session.sessionManager, "review:341"))!.acknowledgedAt).toBe(123);
		for (const alias of aliases) {
			expect(exportReviewFeedback(alias.session.sessionManager).outcomes).toEqual([]);
			expect((await exportCanonicalReviewFeedback(alias.session.sessionManager)).outcomes).toEqual(
				exportReviewFeedback(sourceManager).outcomes,
			);
		}
		const reopened = await SessionManager.openReadOnly(aliases[0]!.session.sessionRef!);
		managers.push(reopened);
		expect((await getCanonicalReviewRun(reopened, "review:341"))!.result!.findings[0]!.status).toBe("dismissed");
	});

	it("hydrates canonical writes when the source runtime is no longer active", async () => {
		const { source, aliases, runtimes } = await fixture();
		const sourceManager = source.session.sessionManager;
		await source.dispose();
		runtimes.splice(runtimes.indexOf(source), 1);
		expect(
			(await recordOutcome(aliases[0]!, { runId: "review:341", findingId: "f1", status: "fixed" })).result,
		).toMatchObject({ status: "fixed" });
		for (const manager of [sourceManager, ...aliases.map((alias) => alias.session.sessionManager)]) {
			expect((await getCanonicalReviewRun(manager, "review:341"))!.result!.findings[0]!.status).toBe("fixed");
		}
	});

	it("uses canonical outcomes for incremental review and publishing, preserving local pagination", async () => {
		const { source, aliases } = await fixture();
		const alias = aliases[0]!.session.sessionManager;
		await appendReviewRun(aliases[0]!.session.sessionWriter, review("review:local", 1));
		for (const [findingId, status] of [
			["f1", "fixed"],
			["f2", "dismissed"],
			["f3", "accepted"],
		] as const) {
			expect(
				(
					await recordOutcome(source, {
						runId: "review:341",
						findingId,
						status,
						...(status === "dismissed" ? { reason: "intentional" as const } : {}),
					})
				).result,
			).toMatchObject({ status });
		}
		const first = await listCanonicalReviewRuns(alias, { limit: 1 });
		expect(first.runs[0]!.result!.findings.map((finding) => finding.status)).toEqual([
			"fixed",
			"dismissed",
			"accepted",
		]);
		expect((await listCanonicalReviewRuns(alias, { cursor: first.nextCursor, limit: 1 })).runs[0]!.runId).toBe(
			"review:local",
		);
		const snapshot: ReviewSnapshot = {
			...review().target,
			root: "/unused",
			commonDirectory: "/unused/.git",
			changedFiles: [],
			readFile: async () => undefined,
			listFiles: async () => [],
			search: async () => ({ matches: [], complete: true }),
			materializeHead: async () => "/unused",
			resetHead: async () => {},
			dispose: async () => {},
		};
		for (const options of [{}, { parentRunId: "review:341" }]) {
			expect(await planCanonicalIncrementalReview(alias, snapshot, review().options, options)).toMatchObject({
				mode: "incremental",
				priorOpenFindings: [{ id: "f3", status: "accepted" }],
				suppressedDismissedFingerprints: ["fingerprint-2"],
			});
		}
		let request: ReviewCodeHostPublishRequest | undefined;
		const provider: CodeHostProvider = {
			id: "test",
			displayName: "Test",
			canonicalizeRemoteUrl: () => null,
			parsePullRequestUrl: () => undefined,
			pullRequestUrl: () => undefined,
			isCanonicalPullRequestCheckout: () => false,
			probeCurrentPullRequest: async () => undefined,
			resolvePullRequestCheckout: async () => ({ ok: false, error: "unused" }),
			capturePullRequestContext: async () => ({ ok: false, error: "unused" }),
			capturePullRequestIdentity: async () => ({ ok: false, error: "unused" }),
			verifyPullRequestHead: async () => {},
			publishPullRequestReview: async (value) => {
				request = value;
				return {};
			},
		};
		const published = await publishReviewRun(
			alias.getCwd(),
			(await getCanonicalReviewRun(alias, "review:341"))!,
			provider,
		);
		expect(published.summaryOnlyFindingIds).toEqual(["f3"]);
		expect(request!.body).toContain("Volt finding: f3");
		expect(request!.body).not.toContain("Volt finding: f1");
		expect(request!.body).not.toContain("Volt finding: f2");
	});

	it("lists a page opening each source conversation once, however many of its runs the page holds", async () => {
		const { source, aliases } = await fixture();
		const { session } = aliases[0]!;
		const alias = session.sessionManager;
		// Three runs handed off from the source, two of the conversation's own, and two it only holds a copy of.
		const handedOff = ["review:341", "review:second", "review:third"];
		for (const [index, runId] of handedOff.slice(1).entries()) {
			await anchorLiveReviewRun(source.session, runId);
			await appendReviewRunDurably(source.session.sessionWriter, review(runId, 3 + index));
			await appendReviewRun(session.sessionWriter, review(runId, 3 + index));
		}
		await registerReviewHandoffAliases(source.session.sessionManager, session.sessionWriter, handedOff);
		for (const [index, runId] of ["review:own", "review:own-too"].entries()) {
			await anchorLiveReviewRun(session, runId);
			await appendReviewRunDurably(session.sessionWriter, review(runId, 5 + index));
		}
		for (const [index, runId] of ["review:copy", "review:copy-too"].entries()) {
			await appendReviewRun(session.sessionWriter, review(runId, 7 + index));
		}
		await recordOutcome(source, { runId: "review:second", findingId: "f1", status: "fixed" });
		await recordOutcome(aliases[0]!, { runId: "review:copy", findingId: "f2", status: "accepted" });
		// The asking conversation's acknowledgement wins; the source's stands where it has none.
		await acknowledgeReviewRun(source.session.sessionWriter, "review:341", 100);
		await acknowledgeReviewRun(source.session.sessionWriter, "review:second", 200);
		await acknowledgeReviewRun(session.sessionWriter, "review:second", 300);
		await acknowledgeReviewRun(session.sessionWriter, "review:own", 400);
		const ids = ["copy-too", "copy", "own-too", "own", "third", "second", "341"].map((id) => `review:${id}`);
		const expected: Array<Awaited<ReturnType<typeof getCanonicalReviewRun>>> = [];
		for (const runId of ids) expected.push(await getCanonicalReviewRun(alias, runId));

		const open = vi.spyOn(SessionManager, "openReadOnly");
		const opened = () => open.mock.calls.splice(0).map(([ref]) => ref.sessionId);
		const page = await listCanonicalReviewRuns(alias);
		expect(opened()).toEqual([source.session.sessionId]);
		expect(page).toEqual({ runs: expected });
		expect(page.runs.map((run) => [run.runId, run.acknowledgedAt])).toEqual(
			ids.map((runId, index) => [runId, [undefined, undefined, undefined, 400, undefined, 300, 100][index]]),
		);
		const status = (runId: string) =>
			page.runs.find((run) => run.runId === runId)!.result!.findings.map((finding) => finding.status);
		expect(status("review:second")).toEqual(["fixed", "open", "open"]);
		expect(status("review:copy")).toEqual(["open", "accepted", "open"]);

		// Two pages give the same runs, each opening only the sources of its own.
		const first = await listCanonicalReviewRuns(alias, { limit: 4 });
		expect(opened()).toEqual([]);
		const second = await listCanonicalReviewRuns(alias, { limit: 4, cursor: first.nextCursor });
		expect(opened()).toEqual([source.session.sessionId]);
		expect([...first.runs, ...second.runs]).toEqual(expected);
		expect(second.nextCursor).toBeUndefined();
	});

	it("reads a conversation's own runs from the log it holds, opening no conversation", async () => {
		const { source } = await fixture();
		const { sessionManager: manager, sessionWriter: writer } = source.session;
		await addOwnRun(source, { ...review("review:second", 3), parentRunId: "review:341" });
		const opens = [vi.spyOn(SessionManager, "openReadOnly"), vi.spyOn(SessionManager, "open")];

		await recordOutcome(source, { runId: "review:341", findingId: "f2", status: "accepted" });
		await closeFixedFindings(writer, "review:second", "review:third", [
			{ findingId: "f1", outcome: "fixed", method: "inspection", rationale: "Guarded", confidence: 0.9 },
		]);
		expect(await queryRegistry.run(contextOf(source), "review.result", { runId: "review:341" })).toMatchObject({
			findings: [{ status: "fixed" }, { status: "accepted" }, { status: "open" }],
		});
		expect(await queryRegistry.run(contextOf(source), "review.runs", {})).toMatchObject({
			runs: [{ runId: "review:second" }, { runId: "review:341" }],
		});
		expect(
			(await listCanonicalReviewRuns(manager)).runs.map((run) =>
				run.result!.findings.map((finding) => finding.status),
			),
		).toEqual([
			["fixed", "open", "open"],
			["fixed", "accepted", "open"],
		]);
		expect(await intentRegistry.invoke(contextOf(source), "review_export_feedback", {})).toMatchObject({
			result: {
				outcomes: [
					{ runId: "review:second", findingId: "f1", status: "fixed" },
					{ runId: "review:341", findingId: "f2", status: "accepted" },
					{ runId: "review:341", findingId: "f1", status: "fixed" },
				],
			},
		});
		for (const open of opens) expect(open).not.toHaveBeenCalled();
		// The reads left the conversation's log open.
		await recordOutcome(source, { runId: "review:341", findingId: "f3", status: "fixed" });
		expect((await getCanonicalReviewRun(manager, "review:341"))!.result!.findings[2]!.status).toBe("fixed");
	});

	it("exports each source's outcomes in run order, opening each other source once", async () => {
		const { source, aliases } = await fixture();
		const alias = aliases[0]!;
		const { session } = alias;
		// With the fixture's, three runs handed off from the source; two of the conversation's own, and two copies.
		await addHandedOffRun(source, alias, review("review:second", 3));
		await addHandedOffRun(source, alias, review("review:third", 4));
		await addOwnRun(alias, review("review:own", 5));
		await addOwnRun(alias, review("review:own-too", 6));
		await appendReviewRun(session.sessionWriter, review("review:copy", 7));
		await appendReviewRun(session.sessionWriter, review("review:copy-too", 8));
		for (const [runtime, runId, findingId, status] of [
			[alias, "review:copy", "f1", "accepted"],
			[source, "review:second", "f1", "accepted"],
			[alias, "review:own", "f1", "accepted"],
			[source, "review:341", "f3", "fixed"],
			[alias, "review:own-too", "f2", "accepted"],
			[alias, "review:copy-too", "f2", "fixed"],
			[source, "review:third", "f2", "accepted"],
			[alias, "review:own", "f3", "fixed"],
			[source, "review:second", "f1", "fixed"],
			[alias, "review:copy", "f1", "fixed"],
			[source, "review:341", "f1", "accepted"],
			[alias, "review:own-too", "f1", "fixed"],
		] as const) {
			await recordOutcome(runtime, { runId, findingId, status });
		}
		// An outcome the conversation's own log holds of a run handed off to it, which its source never recorded.
		await appendReviewFindingTransition(session.sessionWriter, {
			runId: "review:second",
			findingId: "f2",
			status: "fixed",
		});

		const open = vi.spyOn(SessionManager, "openReadOnly");
		const { outcomes } = await exportCanonicalReviewFeedback(session.sessionManager);
		expect(outcomes.map(({ runId, findingId, status }) => [runId, findingId, status])).toEqual([
			["review:copy", "f1", "accepted"],
			["review:copy-too", "f2", "fixed"],
			["review:copy", "f1", "fixed"],
			["review:own-too", "f2", "accepted"],
			["review:own-too", "f1", "fixed"],
			["review:own", "f1", "accepted"],
			["review:own", "f3", "fixed"],
			["review:third", "f2", "accepted"],
			["review:second", "f1", "accepted"],
			["review:second", "f1", "fixed"],
			["review:341", "f3", "fixed"],
			["review:341", "f1", "accepted"],
		]);
		expect(open.mock.calls.map(([ref]) => ref.sessionId)).toEqual([source.session.sessionId]);
	});

	it("walks each source's log as often for many runs as for one", async () => {
		const { source, aliases } = await fixture();
		const alias = aliases[0]!;
		await addOwnRun(alias, review("review:own", 5));
		const walk = vi.spyOn(SessionManager.prototype, "getBranch");
		const walks = async () => {
			walk.mockClear();
			await exportCanonicalReviewFeedback(alias.session.sessionManager);
			const walked = (walk.mock.contexts as SessionManager[]).map((manager) => manager.getSessionId());
			return [alias, source].map(({ session }) => walked.filter((id) => id === session.sessionId).length);
		};
		const forOne = await walks();
		expect(Math.min(...forOne)).toBeGreaterThan(0);
		for (const [index, name] of ["second", "third", "fourth"].entries()) {
			await addHandedOffRun(source, alias, review(`review:${name}`, 10 + index));
			await addOwnRun(alias, review(`review:own-${name}`, 20 + index));
		}
		expect(await walks()).toEqual(forOne);
	});

	it.each(["opened read-only", "closed", "lost"])(
		"reads the store for the own runs of a conversation whose log is %s",
		async (state) => {
			const { root, directory, managers } = await fixture();
			const manager = await SessionManager.create(root, directory);
			managers.push(manager);
			await anchorReviewRun(manager, "review:own");
			await appendReviewRun(manager.logWriter, review("review:own"));
			const ref = manager.getSessionRef()!;
			const outcome = { runId: "review:own", findingId: "f1", status: "fixed" } as const;
			let stale = manager;
			if (state === "opened read-only") {
				stale = await SessionManager.openReadOnly(ref);
				managers.push(stale);
				await recordReviewFindingOutcome(manager.logWriter, outcome);
			} else if (state === "closed") {
				await manager.closePersistence();
				const reopened = await SessionManager.open(ref);
				managers.push(reopened);
				await recordReviewFindingOutcome(reopened.logWriter, outcome);
			} else {
				// The outcome is committed, but the manager never learns of it.
				injectFaultyLog(manager).failNext(lose("uncertain_commit", { committed: true }));
				await expect(recordReviewFindingOutcome(manager.logWriter, outcome)).rejects.toMatchObject({
					reason: "uncertain_commit",
				});
			}
			expect(getReviewRun(stale, "review:own")!.result!.findings[0]!.status).toBe("open");
			expect((await getCanonicalReviewRun(stale, "review:own"))!.result!.findings[0]!.status).toBe("fixed");
			expect((await listCanonicalReviewRuns(stale)).runs[0]!.result!.findings[0]!.status).toBe("fixed");
			expect((await exportCanonicalReviewFeedback(stale)).outcomes).toMatchObject([outcome]);
		},
	);

	it("returns copies of the runs and outcomes it reads from the held log", async () => {
		const { source } = await fixture();
		const manager = source.session.sessionManager;
		await recordOutcome(source, {
			runId: "review:341",
			findingId: "f1",
			status: "dismissed",
			reason: "intentional",
			note: "As designed",
		});
		const entries = structuredClone(manager.getEntries());
		const run = (await getCanonicalReviewRun(manager, "review:341"))!;
		const { outcomes } = await exportCanonicalReviewFeedback(manager);
		const original = structuredClone({ run, outcomes });
		run.result!.findings[0]!.status = "open";
		run.target.files.push({ path: "other.ts", hunkIds: [], reviewable: true });
		outcomes[0]!.status = "open";
		outcomes[0]!.note = "Changed";
		outcomes.length = 0;
		expect(manager.getEntries()).toEqual(entries);
		expect(await getCanonicalReviewRun(manager, "review:341")).toEqual(original.run);
		expect((await exportCanonicalReviewFeedback(manager)).outcomes).toEqual(original.outcomes);
	});

	it.each(["the source", "the conversation"])("fails the list when %s changes while it is read", async (changed) => {
		const { source, aliases, runtimes } = await fixture();
		const alias = aliases[0]!.session.sessionManager;
		const ref = source.session.sessionRef!;
		// No conversation has the source open, so it can be deleted.
		await source.dispose();
		runtimes.splice(runtimes.indexOf(source), 1);
		const open = SessionManager.openReadOnly.bind(SessionManager);
		vi.spyOn(SessionManager, "openReadOnly").mockImplementationOnce(async (...args) => {
			const opened = await open(...args);
			if (changed === "the source") expect(await SessionManager.delete(ref)).toBe(true);
			else {
				const own = alias.getSessionRef()!;
				vi.spyOn(alias, "getSessionRef").mockReturnValue({ ...own, sessionGeneration: "replacement" });
			}
			return opened;
		});
		await expect(listCanonicalReviewRuns(alias)).rejects.toMatchObject(SOURCE_UNAVAILABLE);
	});

	it.each([
		["list", "the source is replaced"],
		["export", "the source is deleted"],
		["export", "the source is replaced"],
		["export", "the conversation changes"],
	])("fails the %s when %s while the source is opened", async (read, change) => {
		const { root, directory, source, aliases, runtimes, managers } = await fixture();
		const alias = aliases[0]!.session.sessionManager;
		const ref = source.session.sessionRef!;
		// No conversation has the source open, so it can be deleted.
		await source.dispose();
		runtimes.splice(runtimes.indexOf(source), 1);
		const open = SessionManager.openReadOnly.bind(SessionManager);
		vi.spyOn(SessionManager, "openReadOnly").mockImplementationOnce(async (...args) => {
			const opened = await open(...args);
			if (change === "the conversation changes") {
				const own = alias.getSessionRef()!;
				vi.spyOn(alias, "getSessionRef").mockReturnValue({ ...own, sessionGeneration: "replacement" });
				return opened;
			}
			expect(await SessionManager.delete(ref)).toBe(true);
			if (change === "the source is replaced") {
				const replacement = await SessionManager.create(root, directory, { id: ref.sessionId });
				managers.push(replacement);
				await appendReviewRun(replacement.logWriter, review());
			}
			return opened;
		});
		await expect(
			read === "list" ? listCanonicalReviewRuns(alias) : exportCanonicalReviewFeedback(alias),
		).rejects.toMatchObject(SOURCE_UNAVAILABLE);
	});

	it("fails the list and the export of own runs when the conversation changes meanwhile", async () => {
		const { source } = await fixture();
		const manager = source.session.sessionManager;
		const reads = Promise.allSettled([listCanonicalReviewRuns(manager), exportCanonicalReviewFeedback(manager)]);
		// Both now look up where the run is; the reads of the conversation itself follow.
		const own = manager.getSessionRef()!;
		vi.spyOn(manager, "getSessionRef").mockReturnValue({ ...own, sessionGeneration: "replacement" });
		expect(await reads).toMatchObject([
			{ status: "rejected", reason: SOURCE_UNAVAILABLE },
			{ status: "rejected", reason: SOURCE_UNAVAILABLE },
		]);
	});

	it("fails the list when the conversation's log no longer holds a run it lists", async () => {
		const { source, managers } = await fixture();
		const earlier = await SessionManager.openReadOnly(source.session.sessionRef!);
		managers.push(earlier);
		const [first] = source.session.sessionManager.getEntries();
		await source.session.navigateTree(first!.id);
		expect(getReviewRun(earlier, "review:341")).toBeDefined();
		await expect(listCanonicalReviewRuns(earlier)).rejects.toMatchObject({
			...SOURCE_UNAVAILABLE,
			message: "The review run changed during listing.",
		});
	});

	it("keeps ephemeral, unregistered, forked and imported reviews local even with a discussion backend", async () => {
		const { root, directory, source, managers, own } = await fixture();
		const ref = source.session.sessionRef!;
		const exported = join(root, "source.jsonl");
		await SessionManager.exportJsonlSnapshot(ref, exported);
		const local = await SessionManager.create(root, directory);
		await appendReviewRun(local.logWriter, review());
		const ephemeral = SessionManager.inMemory(root);
		await appendReviewRun(ephemeral.logWriter, review());
		const fork = await SessionManager.forkFrom(ref, root, directory);
		const imported = await SessionManager.importFromJsonl(exported, root, directory, { id: randomUUID() });
		const otherStore = await SessionManager.forkFrom(ref, root, join(root, "other-store"));
		for (const manager of [ephemeral, local, fork, imported, otherStore]) {
			const runtime = await own(manager);
			const writeCanonical = vi.spyOn(runtime.reviewDiscussions!, "recordOutcome");
			expect(await resolveCanonicalReviewSource(manager, "review:341")).toBeUndefined();
			expect(
				(await recordOutcome(runtime, { runId: "review:341", findingId: "f1", status: "fixed" })).result,
			).toMatchObject({ status: "fixed" });
			expect(writeCanonical).not.toHaveBeenCalled();
			expect((await getCanonicalReviewRun(manager, "review:341"))!.result!.findings[0]!.status).toBe("fixed");
		}
		expect(
			(await getCanonicalReviewRun(source.session.sessionManager, "review:341"))!.result!.findings[0]!.status,
		).toBe("open");
		const copied = await SessionManager.create(root, directory);
		managers.push(copied);
		await appendReviewRun(copied.logWriter, review());
		await registerReviewHandoffAliases(imported, copied.logWriter, ["review:341"]);
		expect(await resolveCanonicalReviewSource(copied, "review:341")).toBeUndefined();
	});

	it("preserves unanchored feedback ordering and rejects a canonical alias opened in another cwd", async () => {
		const { root, directory, aliases, managers } = await fixture();
		const local = await SessionManager.create(root, directory);
		managers.push(local);
		await appendReviewRun(local.logWriter, review());
		await appendReviewRun(local.logWriter, review("review:other", 3));
		await recordReviewFindingOutcome(local.logWriter, { runId: "review:341", findingId: "f1", status: "accepted" });
		await recordReviewFindingOutcome(local.logWriter, { runId: "review:other", findingId: "f2", status: "fixed" });
		await recordReviewFindingOutcome(local.logWriter, { runId: "review:341", findingId: "f1", status: "fixed" });
		expect((await exportCanonicalReviewFeedback(local)).outcomes).toEqual(exportReviewFeedback(local).outcomes);
		const moved = await SessionManager.openReadOnly(aliases[0]!.session.sessionRef!, join(root, "other-cwd"));
		managers.push(moved);
		await expect(getCanonicalReviewRun(moved, "review:341")).rejects.toMatchObject({
			code: "review_source_unavailable",
		});
		await expect(
			recordReviewFindingOutcome(moved.logWriter, { runId: "review:341", findingId: "f1", status: "fixed" }),
		).rejects.toMatchObject({ code: "review_source_unavailable" });
	});

	it("fails explicitly when the canonical run is no longer on the source branch", async () => {
		const { source, aliases } = await fixture();
		// Move the live source's branch back to its first entry, before the run was recorded.
		const [first] = source.session.sessionManager.getEntries();
		await source.session.navigateTree(first!.id);
		expect(getReviewRun(source.session.sessionManager, "review:341")).toBeUndefined();
		const alias = aliases[0]!;
		await expect(queryRegistry.run(contextOf(alias), "review.result", { runId: "review:341" })).rejects.toMatchObject(
			SOURCE_UNAVAILABLE,
		);
		await expect(queryRegistry.run(contextOf(alias), "review.runs", {})).rejects.toMatchObject(SOURCE_UNAVAILABLE);
		await expect(intentRegistry.invoke(contextOf(alias), "review_export_feedback", {})).rejects.toMatchObject(
			SOURCE_UNAVAILABLE,
		);
		await expect(
			recordOutcome(alias, { runId: "review:341", findingId: "f1", status: "fixed" }),
		).rejects.toMatchObject(SOURCE_UNAVAILABLE);
		expect(getReviewRun(alias.session.sessionManager, "review:341")!.result!.findings[0]!.status).toBe("open");
	});

	it("does not fall back to aliases after source deletion or same-id recreation", async () => {
		const { root, directory, source, aliases, runtimes, managers } = await fixture();
		const ref = source.session.sessionRef!;
		await source.dispose();
		runtimes.splice(runtimes.indexOf(source), 1);
		expect(await SessionManager.delete(ref)).toBe(true);
		const replacement = await SessionManager.create(root, directory, { id: ref.sessionId });
		managers.push(replacement);
		await appendReviewRun(replacement.logWriter, review());
		expect(replacement.getSessionRef()!.sessionGeneration).not.toBe(ref.sessionGeneration);
		for (const alias of aliases) {
			await expect(
				queryRegistry.run(contextOf(alias), "review.result", { runId: "review:341" }),
			).rejects.toMatchObject(SOURCE_UNAVAILABLE);
			await expect(queryRegistry.run(contextOf(alias), "review.runs", {})).rejects.toMatchObject(SOURCE_UNAVAILABLE);
			await expect(
				recordOutcome(alias, { runId: "review:341", findingId: "f1", status: "fixed" }),
			).rejects.toMatchObject(SOURCE_UNAVAILABLE);
		}
	});

	it("requires a canonical writer on aliases but permits direct source outcomes without the sibling backend", async () => {
		const { source, aliases } = await fixture();
		source.reviewDiscussions = undefined;
		aliases[0]!.reviewDiscussions = undefined;
		expect(
			(await recordOutcome(source, { runId: "review:341", findingId: "f1", status: "fixed" })).result,
		).toMatchObject({ status: "fixed" });
		await expect(
			recordOutcome(aliases[0]!, { runId: "review:341", findingId: "f1", status: "accepted" }),
		).rejects.toMatchObject(SOURCE_UNAVAILABLE);
		expect(exportReviewFeedback(aliases[0]!.session.sessionManager).outcomes).toEqual([]);
		expect(
			(await getCanonicalReviewRun(aliases[0]!.session.sessionManager, "review:341"))!.result!.findings[0]!.status,
		).toBe("fixed");
	});

	it("routes a paired device's review feedback intent through canonical state", async () => {
		const { aliases, source } = await fixture();
		const alias = aliases[0]!;
		const grant: RemoteGrant = { schemaVersion: 1, revision: 1, capabilities: [...REMOTE_CAPABILITIES] };
		const pair = createIrohStreamPair();
		const connection = serveIrohRemoteConnection({
			host: alias.host,
			conversation: alias.conversation,
			stream: pair.host,
			grant,
			redaction: { workspacePath: alias.conversation.cwd },
			redirect: {},
			services: () => (alias.reviewDiscussions === undefined ? {} : { reviewDiscussions: alias.reviewDiscussions }),
		});
		const phone = connectRemotePhone(pair.phone);
		try {
			await phone.hello();
			await phone.subscribe(alias.conversation.id);
			expect(
				await phone.intent("review_record_finding_outcome", {
					runId: "review:341",
					findingId: "f2",
					status: "dismissed",
					reason: "intentional",
				}),
			).toMatchObject({ type: "accepted", result: { findingId: "f2", status: "dismissed" } });
			expect(
				(await getCanonicalReviewRun(source.session.sessionManager, "review:341"))!.result!.findings[1]!.status,
			).toBe("dismissed");
			expect(exportReviewFeedback(aliases[0]!.session.sessionManager).outcomes).toEqual([]);
		} finally {
			await phone.close();
			await connection.close().catch(() => undefined);
		}
	});

	it("fails review discussion reads and canonical writes with stable review error codes", async () => {
		const { source } = await fixture();
		await expect(
			queryRegistry.run(contextOf(source), "review.discussions", { runId: "unknown" }),
		).rejects.toMatchObject(SOURCE_UNAVAILABLE);
		vi.spyOn(source.reviewDiscussions!, "recordOutcome").mockRejectedValueOnce(new Error("source retired"));
		await expect(
			recordOutcome(source, { runId: "review:341", findingId: "f1", status: "fixed" }),
		).rejects.toMatchObject(SOURCE_UNAVAILABLE);
		source.reviewDiscussions = undefined;
		await expect(queryRegistry.run(contextOf(source), "review.discussion_source", {})).rejects.toMatchObject({
			code: "review_discussions_unavailable",
		});
	});
});
