import { describe, expect, test, vi } from "vitest";
import type { HostedConversation } from "../../src/core/host/hosted-conversation.ts";
import type * as SessionIntents from "../../src/core/host/session-intents.ts";
import {
	type IntentContext,
	type IntentServices,
	intentRegistry,
	LOCAL_INTENT_PROFILE,
} from "../../src/core/protocol/intents/index.ts";
import { createIrohRemoteRpcGrant } from "../../src/core/remote/iroh/access-grant.ts";
import type { ReviewWorkflowResult } from "../../src/core/review.ts";
import { type ReviewEngineDeclaration, ReviewEngineRegistry } from "../../src/core/review-engine.ts";
import type { ParsedReview } from "../../src/core/review-report.ts";
import { checkReviewStart, type ReviewStartSession } from "../../src/core/review-start.ts";
import {
	acknowledgeReviewRun,
	appendReviewRun,
	getReviewRun,
	type ReviewRunRecord,
} from "../../src/core/review-state.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import type { SessionWriter } from "../../src/core/session-writer.ts";

const openNewSession = vi.hoisted(() => vi.fn());
vi.mock("../../src/core/host/session-intents.ts", async (importOriginal) => ({
	...(await importOriginal<typeof SessionIntents>()),
	openNewSession,
}));

function durableRecord(): ReviewRunRecord {
	const firstFinding: ParsedReview["findings"][number] = {
		id: "finding-1",
		fingerprint: "a".repeat(64),
		status: "open",
		title: "Wrong guard",
		body: "The guard returns the wrong value.",
		trigger: "Call with zero.",
		impact: "The caller receives incorrect data.",
		category: "correctness",
		rootCauseKey: "wrong-zero-guard",
		priority: 2,
		confidence: 0.9,
		changeLocation: { path: "src/value.ts", side: "head", startLine: 2, endLine: 2 },
		evidenceLocations: [{ path: "src/value.ts", side: "base", startLine: 1, endLine: 3 }],
		verification: {
			outcome: "accepted",
			method: "Exact blob comparison",
			rationale: "The added branch is present.",
			confidence: 0.95,
		},
	};
	return {
		schemaVersion: 2,
		runId: "review:test",
		workflowAction: "review.uncommitted",
		status: "completed",
		startedAt: 1,
		endedAt: 2,
		target: {
			description: "uncommitted changes",
			diffCommand: "git diff exact-base..exact-head",
			identity: { kind: "uncommitted", baseTree: "base-tree", headTree: "head-tree" },
			files: [
				{
					path: "src/value.ts",
					baseOid: "base-blob",
					headOid: "head-blob",
					hunkIds: ["hunk-1"],
					reviewable: true,
				},
			],
		},
		options: { scope: [], effort: "standard", includeOptional: false, scopeMode: "incremental" },
		result: {
			completionStatus: "complete",
			summary: "Two issues were independently verified.",
			findings: [
				firstFinding,
				{
					...firstFinding,
					id: "finding-2",
					fingerprint: "b".repeat(64),
					title: "Second issue",
				},
			],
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
			overallExplanation: "Two verified findings remain.",
		},
	};
}

function durableBranchRecord(runId = "review:branch"): ReviewRunRecord {
	const record = durableRecord();
	return {
		...record,
		runId,
		workflowAction: "review.branch",
		target: {
			...record.target,
			description: "branch changes vs origin/main",
			diffCommand: "git diff origin/main...HEAD",
			identity: {
				kind: "branch",
				baseTree: "base-tree",
				headTree: "head-tree",
				baseCommit: "base-commit",
				headCommit: "head-commit",
			},
			branchBase: { kind: "remote", remote: "origin", remoteRef: "refs/heads/main" },
		},
	};
}

/** An intent context on a conversation whose session reads and writes `manager`. */
function contextOf(
	manager: SessionManager,
	services: IntentServices = {},
	session: Record<string, unknown> = {},
): IntentContext {
	session = {
		sessionId: manager.getSessionId(),
		sessionManager: manager,
		sessionWriter: manager.logWriter,
		...session,
	};
	return {
		target: { session, conversation: {}, host: {}, client: {} } as unknown as IntentContext["target"],
		services,
		profile: LOCAL_INTENT_PROFILE,
	};
}

describe("durable review lifecycle intents", () => {
	test.each([{ acknowledgedAt: undefined }, { acknowledgedAt: 123 }])(
		"seeds all durable findings and preserves acknowledgment without selected ids (acknowledged: $acknowledgedAt)",
		async (testCase) => {
			const manager = SessionManager.inMemory("/workspace");
			await appendReviewRun(manager.logWriter, durableRecord());
			if (testCase.acknowledgedAt !== undefined) {
				await acknowledgeReviewRun(manager.logWriter, "review:test", testCase.acknowledgedAt);
			}
			const replacementManager = SessionManager.inMemory("/workspace");
			const ctx = contextOf(manager);
			openNewSession.mockImplementationOnce(
				async (
					_host: unknown,
					_client: unknown,
					options: {
						setup(writer: SessionWriter): Promise<void>;
						beforeMove(source: HostedConversation): Promise<void>;
					},
				) => {
					await options.setup(replacementManager.logWriter);
					// The source is still the current session, and open, when `beforeMove` runs.
					await options.beforeMove({ session: ctx.target?.session } as unknown as HostedConversation);
					return { cancelled: false, sessionId: replacementManager.getSessionId(), seeded: false };
				},
			);

			const opened = await intentRegistry.invoke(ctx, "review_open_session", { runId: "review:test" });
			expect(opened.conversation).toBe(replacementManager.getSessionId());
			const seedMessages = replacementManager.getBranch().filter((entry) => entry.type === "custom_message");
			expect(seedMessages).toMatchObject([
				{ customType: "review", display: true, details: { findings: [{ id: "finding-1" }, { id: "finding-2" }] } },
				{ customType: "review-fix-context", display: false },
			]);
			const sourceAcknowledgedAt = getReviewRun(manager, "review:test")?.acknowledgedAt;
			expect(sourceAcknowledgedAt).toEqual(expect.any(Number));
			if (testCase.acknowledgedAt !== undefined) expect(sourceAcknowledgedAt).toBe(testCase.acknowledgedAt);
			expect(getReviewRun(replacementManager, "review:test")?.acknowledgedAt).toBe(sourceAcknowledgedAt);
		},
	);

	test("reruns a durable branch through its stored locator and rejects missing locators", async () => {
		const manager = SessionManager.inMemory("/workspace");
		await appendReviewRun(manager.logWriter, durableBranchRecord());
		const runReview = vi.fn(async (): Promise<ReviewWorkflowResult> => ({ status: "cancelled" }));
		const ctx = contextOf(manager, { runReview });

		await expect(
			intentRegistry.invoke(ctx, "review_rerun", { runId: "review:branch", mode: "incremental" }),
		).resolves.toMatchObject({ outcome: { status: "cancelled" } });
		expect(runReview).toHaveBeenCalledWith(
			{
				kind: "branch",
				branchBase: { kind: "remote", remote: "origin", remoteRef: "refs/heads/main" },
			},
			expect.objectContaining({ parentRunId: "review:branch" }),
		);

		const missing = durableBranchRecord("review:missing-locator");
		delete missing.target.branchBase;
		await appendReviewRun(manager.logWriter, missing);
		await expect(intentRegistry.invoke(ctx, "review_rerun", { runId: missing.runId })).rejects.toThrow(
			"Durable branch review run does not retain a base locator.",
		);
	});
});

describe("review intent with an engine", () => {
	const SWARM = "ext:swarm-review/swarm";

	function swarm(overrides: Partial<ReviewEngineDeclaration> = {}): ReviewEngineDeclaration {
		return {
			id: SWARM,
			label: "Swarm",
			description: "Many reviewers.",
			targets: ["uncommitted", "branch"],
			remoteSafe: false,
			run: async () => {},
			...overrides,
		};
	}

	function setup(engine = swarm(), remote = false, trusted = true) {
		const manager = SessionManager.inMemory("/workspace");
		const reviewEngines = new ReviewEngineRegistry();
		reviewEngines.register(engine);
		const runReview = vi.fn<NonNullable<IntentServices["runReview"]>>(async () => ({
			status: "accepted",
			workId: "review:engine",
		}));
		const session = {
			reviewEngines,
			settingsManager: { isProjectTrusted: () => trusted },
			reviewableToolNames: () => ["bash"],
		};
		const ctx = {
			...contextOf(
				manager,
				{
					// As the host's service does: the start checks what was asked for before anything runs.
					runReview: async (target, options) => {
						checkReviewStart(session as unknown as ReviewStartSession, target, options);
						return await runReview(target, options);
					},
				},
				session,
			),
			...(remote
				? { profile: { name: "remote" as const, grant: createIrohRemoteRpcGrant(["conversation.control.v1"]) } }
				: {}),
		} satisfies IntentContext;
		return { ctx, runReview };
	}

	test("starts the built-in pipeline unless an extension's engine is named", async () => {
		const { ctx, runReview } = setup();
		await intentRegistry.invoke(ctx, "review", { target: "uncommitted" });
		await intentRegistry.invoke(ctx, "review", { target: "uncommitted", engine: "standard" });
		expect(runReview).toHaveBeenCalledTimes(2);
		for (const call of runReview.mock.calls) expect(call[1]).not.toHaveProperty("engine");
	});

	test("permits trusted streamlined verification without granting remote tools or changing controls", async () => {
		const local = setup();
		const input = { target: "pr", number: "42", engineParams: { streamlined: true } } as const;
		await intentRegistry.invoke(local.ctx, "review", input);
		expect(local.runReview).toHaveBeenCalledWith(
			{ kind: "pr", number: "42" },
			{
				remote: false,
				requireConfirmation: false,
				controls: {},
				engineParams: { streamlined: true },
			},
		);
		const invalid: Record<string, string | boolean>[] = [
			{ streamlined: "false" },
			{ streamlined: true, extra: true },
		];
		for (const engineParams of invalid) {
			await expect(intentRegistry.invoke(local.ctx, "review", { ...input, engineParams })).rejects.toMatchObject({
				code: "invalid_input",
			});
		}
		expect(local.runReview).toHaveBeenCalledTimes(1);
		const remote = setup(swarm(), true);
		await intentRegistry.invoke(remote.ctx, "review", { ...input, engine: "standard" });
		expect(remote.runReview).toHaveBeenCalledWith(
			{ kind: "pr", number: "42" },
			{ remote: true, requireConfirmation: true, controls: {}, engineParams: { streamlined: true } },
		);
		await expect(intentRegistry.invoke(remote.ctx, "review", { ...input, tools: ["bash"] })).rejects.toMatchObject({
			code: "not_allowed",
		});
		expect(remote.runReview).toHaveBeenCalledTimes(1);
		const untrusted = setup(swarm(), true, false);
		await expect(intentRegistry.invoke(untrusted.ctx, "review", input)).rejects.toMatchObject({
			code: "not_allowed",
		});
		expect(untrusted.runReview).not.toHaveBeenCalled();
	});

	test("hands the engine's id to the host that runs it", async () => {
		const { ctx, runReview } = setup();
		await expect(
			intentRegistry.invoke(ctx, "review", { target: "branch", base: "main", engine: SWARM, focus: "auth" }),
		).resolves.toMatchObject({ outcome: { status: "accepted", workId: "review:engine" } });
		expect(runReview).toHaveBeenCalledWith(
			{ kind: "branch", base: "main" },
			expect.objectContaining({ engine: SWARM, controls: expect.objectContaining({ focus: "auth" }) }),
		);
	});

	test.each([
		[
			"an engine the conversation does not have",
			{ engine: "ext:other/engine" },
			"Unknown review engine: ext:other/engine",
		],
		[
			"a target the engine does not review",
			{ target: "commit" as const, ref: "abc123", engine: SWARM },
			"The Swarm engine does not review a commit target",
		],
		[
			"a tool the conversation does not have",
			{ engine: SWARM, tools: ["python"] },
			"Not available to reviews: python",
		],
		["a workspace file tool", { tools: ["read"] }, "Not available to reviews: read"],
	])("refuses %s before anything starts", async (_name, input, message) => {
		const { ctx, runReview } = setup();
		await expect(
			intentRegistry.invoke(ctx, "review", { target: "uncommitted", ...input } as never),
		).rejects.toMatchObject({ code: "invalid_input", message });
		expect(runReview).not.toHaveBeenCalled();
	});

	test("grants an engine's review the auxiliary tools a local client names, as the built-in pipeline's", async () => {
		const { ctx, runReview } = setup();
		await intentRegistry.invoke(ctx, "review", { target: "uncommitted", engine: SWARM, tools: ["bash"] });
		expect(runReview).toHaveBeenCalledWith(
			{ kind: "uncommitted" },
			expect.objectContaining({ engine: SWARM, tools: ["bash"] }),
		);
	});

	test("hands the checkout setup of a review with tools on, refusing one without tools and a remote client's", async () => {
		const checkoutSetup = { command: "npm ci --ignore-scripts", timeoutMs: 900_000 };
		const { ctx, runReview } = setup();
		await intentRegistry.invoke(ctx, "review", {
			target: "uncommitted",
			engine: SWARM,
			tools: ["bash"],
			setup: checkoutSetup,
		});
		expect(runReview).toHaveBeenCalledWith(
			{ kind: "uncommitted" },
			expect.objectContaining({ engine: SWARM, tools: ["bash"], setup: checkoutSetup }),
		);
		await expect(
			intentRegistry.invoke(ctx, "review", { target: "uncommitted", setup: checkoutSetup }),
		).rejects.toMatchObject({
			code: "invalid_input",
			message: "A review's setup applies with auxiliary tools: name them in tools",
		});
		const remote = setup(swarm({ remoteSafe: true }), true);
		await expect(
			intentRegistry.invoke(remote.ctx, "review", { target: "uncommitted", engine: SWARM, setup: checkoutSetup }),
		).rejects.toMatchObject({ code: "not_allowed" });
		expect(runReview).toHaveBeenCalledTimes(1);
		expect(remote.runReview).not.toHaveBeenCalled();
	});

	test("lets a remote client name only an engine that allows it", async () => {
		const refused = setup(swarm(), true);
		await expect(
			intentRegistry.invoke(refused.ctx, "review", { target: "uncommitted", engine: SWARM }),
		).rejects.toMatchObject({ code: "not_allowed", message: "The Swarm engine is not available to remote clients" });
		expect(refused.runReview).not.toHaveBeenCalled();

		const allowed = setup(swarm({ remoteSafe: true }), true);
		await intentRegistry.invoke(allowed.ctx, "review", { target: "uncommitted", engine: SWARM });
		expect(allowed.runReview).toHaveBeenCalledWith(
			{ kind: "uncommitted" },
			expect.objectContaining({ engine: SWARM, remote: true }),
		);
	});

	test("hands the engine its checked parameters, and keeps a remote client from a local-only one", async () => {
		const engine = swarm({
			remoteSafe: true,
			parameters: {
				type: "object",
				properties: {
					workers: { type: "integer", minimum: 1, maximum: 32, default: 30 },
					exec: { type: "boolean", default: false },
				},
			},
			localOnly: ["exec"],
		});
		const local = setup(engine);
		await intentRegistry.invoke(local.ctx, "review", {
			target: "uncommitted",
			engine: SWARM,
			engineParams: { workers: 4, exec: true },
		});
		expect(local.runReview).toHaveBeenCalledWith(
			{ kind: "uncommitted" },
			expect.objectContaining({ engine: SWARM, engineParams: { workers: 4, exec: true } }),
		);

		const remote = setup(engine, true);
		await intentRegistry.invoke(remote.ctx, "review", {
			target: "uncommitted",
			engine: SWARM,
			engineParams: { workers: 4 },
		});
		expect(remote.runReview).toHaveBeenCalledWith(
			{ kind: "uncommitted" },
			// The start fills in the defaults.
			expect.objectContaining({ engineParams: { workers: 4 } }),
		);
		remote.runReview.mockClear();
		await expect(
			intentRegistry.invoke(remote.ctx, "review", {
				target: "uncommitted",
				engine: SWARM,
				engineParams: { exec: true },
			}),
		).rejects.toMatchObject({ code: "not_allowed", message: "exec can only be set by a client at the host" });
		await expect(
			intentRegistry.invoke(remote.ctx, "review", {
				target: "uncommitted",
				engine: SWARM,
				engineParams: { workers: 0 },
			}),
		).rejects.toMatchObject({ code: "invalid_input", message: "workers must be at least 1" });
		expect(remote.runReview).not.toHaveBeenCalled();
	});
});
