import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSession } from "../../../src/core/agent-session.ts";
import type { ConversationHost } from "../../../src/core/host/conversation-host.ts";
import type { ConversationFactory } from "../../../src/core/host/hosted-conversation.ts";
import { type IntentContext, intentRegistry, LOCAL_INTENT_PROFILE } from "../../../src/core/protocol/intents/index.ts";
import { HostReviewDiscussionService, type ReviewDiscussionService } from "../../../src/core/review-discussions.ts";
import { appendReviewRunDurably, type ReviewRunRecord } from "../../../src/core/review-state.ts";
import { createAgentSession } from "../../../src/core/sdk.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { connectTestClient, openTestHost, type TestClient } from "../../utilities/host-client.ts";
import { anchorLiveReviewRun } from "../../utilities/review-runs.ts";
import { createHarness, getMessageText } from "../harness.ts";

const RUN = "review-1388";

type Owned = TestClient & { reviewDiscussions?: ReviewDiscussionService };

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function record(): ReviewRunRecord {
	return {
		schemaVersion: 2,
		runId: RUN,
		workflowAction: "review.uncommitted",
		status: "completed",
		startedAt: 1,
		endedAt: 2,
		target: {
			description: "selected revision",
			diffCommand: "git diff",
			identity: { kind: "uncommitted", baseTree: "base", headTree: "head" },
			files: [],
		},
		options: { scope: [], effort: "standard", includeOptional: false, scopeMode: "full" },
		result: {
			completionStatus: "complete",
			summary: "Findings",
			overallExplanation: "Evidence",
			findings: [1, 2].map((n) => ({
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
				changeLocation: { path: "src/value.ts", side: "head", startLine: 1, endLine: 2 },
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

/**
 * A hosted source of a finished review run with two findings, and the review
 * discussion service a daemon gives it. `runtimes` holds the source, then
 * each discussion child in the order it was opened.
 */
async function fixture() {
	const root = mkdtempSync(join(tmpdir(), "volt-1388-"));
	const harness = await createHarness({ settings: { lsp: { enabled: false }, compaction: { enabled: false } } });
	const runtimes: Owned[] = [];
	const hosts: ConversationHost[] = [];
	const gates: Array<() => void> = [];
	cleanups.push(async () => {
		for (const release of gates) release();
		await Promise.all(runtimes.map((runtime) => runtime.dispose()));
		await Promise.all(hosts.map((host) => host.dispose()));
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
	const opened = await openTestHost(factory, {
		sessionManager: await SessionManager.create(root, join(root, "sessions")),
		cwd: root,
		agentDir: root,
	});
	hosts.push(opened.host);
	const source: Owned = await connectTestClient(opened.host, opened.conversation);
	runtimes.push(source);
	await anchorLiveReviewRun(source.session, RUN);
	await appendReviewRunDurably(source.session.sessionWriter, record());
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
		createSibling: async (parent, ref, assertCurrent) => {
			const adopted = await opened.host.open({
				kind: "adopt",
				sessionManager: await SessionManager.open(ref),
				cwd: parent.cwd,
			});
			if (adopted.cancelled) throw new Error("Review sibling open was cancelled");
			const child: Owned = await connectTestClient(opened.host, adopted.conversation);
			runtimes.push(child);
			child.reviewDiscussions = service.forRuntime(child.conversation);
			assertCurrent();
			return child.conversation;
		},
	});
	source.reviewDiscussions = service.forRuntime(source.conversation);
	const context: IntentContext = {
		target: { session: source.session, conversation: source.conversation, host: source.host, client: source.client },
		services: { abortRun: (session: AgentSession) => session.abort(), reviewDiscussions: source.reviewDiscussions },
		profile: LOCAL_INTENT_PROFILE,
	};
	return { api: source.reviewDiscussions, context, harness, runtimes, gates };
}

/** What `session` was asked, in order. */
function requests(session: AgentSession): string[] {
	return session.messages.filter((message) => message.role === "user").map(getMessageText);
}

const ANALYSIS = /^Explain this finding/;
const FIX = /^Implement and verify a fix for this finding now/;

describe("#1388 asking a review finding's discussion for a fix", () => {
	it("makes the fix a new discussion's first turn and never asks the analysis after it", async () => {
		const { api, harness, runtimes } = await fixture();
		harness.setResponses([fauxAssistantMessage("Fixed")]);
		const started = await api.start(RUN, ["f1"], "fix-1", undefined, "fix");
		expect(started.results).toMatchObject([
			{ findingId: "f1", outcome: "created", discussion: { fixRequested: true } },
		]);
		const child = runtimes[1]!.session;
		await child.waitForIdle();
		expect(requests(child)).toEqual([expect.stringMatching(FIX)]);

		// Starting the discussion again asks nothing: its first turn was the fix.
		expect((await api.start(RUN, ["f1"], "start-1")).results).toMatchObject([
			{ outcome: "existing", discussion: { status: "completed", fixRequested: true } },
		]);
		expect(requests(child)).toHaveLength(1);
		expect((await api.list(RUN)).discussions).toMatchObject([{ status: "completed", fixRequested: true }]);
	});

	it("asks an existing discussion as its next input, once per request", async () => {
		const { api, harness, runtimes } = await fixture();
		harness.setResponses([
			fauxAssistantMessage("Analysis"),
			fauxAssistantMessage("Fixed"),
			fauxAssistantMessage("Again"),
		]);
		expect((await api.start(RUN, ["f1"], "start-1")).results).toMatchObject([
			{ outcome: "created", discussion: { fixRequested: false } },
		]);
		const child = runtimes[1]!.session;
		await child.waitForIdle();

		expect((await api.start(RUN, ["f1"], "fix-1", undefined, "fix")).results).toMatchObject([
			{ outcome: "existing", discussion: { fixRequested: true } },
		]);
		await child.waitForIdle();
		expect(requests(child)).toEqual([expect.stringMatching(ANALYSIS), expect.stringMatching(FIX)]);

		// The same request again finds its input; another request asks again.
		await api.start(RUN, ["f1"], "fix-1", undefined, "fix");
		await child.waitForIdle();
		expect(requests(child)).toHaveLength(2);
		await api.start(RUN, ["f1"], "fix-2", undefined, "fix");
		await child.waitForIdle();
		expect(requests(child)).toHaveLength(3);
		expect(runtimes).toHaveLength(2);
	});

	it("answers busy, asking nothing, while the discussion is working", async () => {
		const { api, harness, runtimes, gates } = await fixture();
		harness.setResponses([
			async () => {
				await new Promise<void>((resolve) => gates.push(resolve));
				return fauxAssistantMessage("Analysis");
			},
		]);
		await api.start(RUN, ["f1"], "start-1");
		const child = runtimes[1]!.session;
		expect((await api.start(RUN, ["f1", "f2"], "fix-1", undefined, "fix")).results).toMatchObject([
			{
				findingId: "f1",
				outcome: "failed",
				errorCode: "busy",
				discussion: { status: "running", fixRequested: false },
			},
			// The other finding of the request is unaffected.
			{ findingId: "f2", outcome: "created", discussion: { fixRequested: true } },
		]);
		for (const release of gates.splice(0)) release();
		await child.waitForIdle();
		expect(requests(child)).toEqual([expect.stringMatching(ANALYSIS)]);
		expect((await api.list(RUN)).discussions.find((discussion) => discussion.findingId === "f1")).toMatchObject({
			status: "completed",
			fixRequested: false,
		});
	});

	it("asks a reset discussion's new conversation, which reports only its own requests", async () => {
		const { api, harness, runtimes } = await fixture();
		harness.setResponses([fauxAssistantMessage("Fixed"), fauxAssistantMessage("Fixed again")]);
		const [started] = (await api.start(RUN, ["f1"], "fix-1", undefined, "fix")).results;
		await runtimes[1]!.session.waitForIdle();
		const reset = await api.reset(started!.discussion!.discussionId, started!.discussion!.sessionId, "reset-1");
		expect(reset).toMatchObject({ status: "reset", discussion: { status: "idle", fixRequested: false } });

		expect((await api.start(RUN, ["f1"], "fix-2", undefined, "fix")).results).toMatchObject([
			{ outcome: "existing", discussion: { sessionId: reset.discussion.sessionId, fixRequested: true } },
		]);
		const current = runtimes[2]!.session;
		await current.waitForIdle();
		expect(requests(current)).toEqual([expect.stringMatching(FIX)]);
		expect(requests(runtimes[1]!.session)).toHaveLength(1);
	});

	it("takes the request through the intent and rejects one it does not know", async () => {
		const { context, harness, runtimes } = await fixture();
		harness.setResponses([fauxAssistantMessage("Fixed")]);
		const input = { runId: RUN, findingIds: ["f1"], requestId: "fix-1" };
		const accepted = await intentRegistry.invokeFrame(context, "review_start_discussions", {
			...input,
			request: "fix",
		});
		expect(accepted.result).toMatchObject({ results: [{ outcome: "created", discussion: { fixRequested: true } }] });
		await runtimes[1]!.session.waitForIdle();
		expect(requests(runtimes[1]!.session)).toEqual([expect.stringMatching(FIX)]);
		await expect(
			intentRegistry.invokeFrame(context, "review_start_discussions", { ...input, request: "rewrite" }),
		).rejects.toThrow();
	});
});
