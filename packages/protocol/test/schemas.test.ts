import { ApiSchema } from "@hansjm10/volt-ai/schemas";
import type { TSchema } from "typebox";
import { Compile } from "typebox/compile";
import { describe, expect, test } from "vitest";
import {
	CONTROL_RESPONSE_SCHEMAS,
	ControlClientStatusSchema,
	ControlRevokedClientStatusSchema,
	ControlWorktreeStatusSchema,
} from "../src/daemon-control.ts";
import { type RpcGitContext, RpcGitContextSchema } from "../src/git-context.ts";
import { INTENT_SCHEMAS, IntentPresentationSchema } from "../src/intents.ts";
import { RpcPlanningStateSchema } from "../src/planning.ts";
import { RpcIssueListItemSchema } from "../src/pr-review.ts";
import { RpcEpochMillisecondsSchema } from "../src/primitives.ts";
import {
	RpcReviewAcknowledgmentResponseSchema,
	RpcReviewRunDescriptorSchema,
	RpcReviewWorkflowResultResponseSchema,
} from "../src/projections.ts";
import {
	RpcActiveAgentRunSchema,
	RpcActiveCompactionSchema,
	RpcActiveRetrySchema,
	RpcPromptCacheStatusSchema,
} from "../src/session.ts";
import { RpcSubscriptionUsageReportSchema } from "../src/subscription-usage.ts";
import {
	RPC_GOAL_ASSUMPTIONS_MAX,
	RPC_GOAL_ITEM_TEXT_MAX_CHARS,
	RPC_GOAL_ITEMS_MAX,
	RPC_GOAL_NOTE_MAX_CHARS,
	RPC_GOAL_OBJECTIVE_MAX_CHARS,
	RPC_WIRE_MAX_SAFE_INTEGER,
} from "../src/wire-limits.ts";
import { IrohRemoteWorktreeSummarySchema } from "../src/workspace.ts";

function check(schema: TSchema, value: unknown): boolean {
	return Compile(schema).Check(value);
}

describe("shared schemas", () => {
	test("open string enums accept novel values", () => {
		for (const schema of [ApiSchema, IntentPresentationSchema.properties.kind]) {
			expect(check(schema, "some-novel-value.v9")).toBe(true);
			expect(check(schema, 7)).toBe(false);
		}
	});

	test("subscription usage reports are strict and normalized", () => {
		const report = {
			status: "providers",
			providers: [
				{
					providerId: "openai-codex",
					result: {
						status: "success",
						snapshot: {
							providerId: "openai-codex",
							fetchedAt: 1_800_000_000_000,
							plan: "plus",
							limits: [
								{
									id: "weekly",
									label: "Weekly",
									usedPercent: 25.5,
									resetsAt: 1_800_086_400_000,
									windowDurationMs: 604_800_000,
									limitReached: false,
								},
							],
						},
					},
				},
			],
		};
		expect(check(RpcSubscriptionUsageReportSchema, report)).toBe(true);
		expect(check(RpcSubscriptionUsageReportSchema, { status: "no_subscription" })).toBe(true);
		expect(check(RpcSubscriptionUsageReportSchema, { status: "unsupported" })).toBe(true);
		expect(check(RpcSubscriptionUsageReportSchema, { ...report, rawPayload: {} })).toBe(false);
		expect(
			check(RpcSubscriptionUsageReportSchema, {
				...report,
				providers: [
					{
						...report.providers[0],
						result: {
							...report.providers[0].result,
							snapshot: { ...report.providers[0].result.snapshot, accountEmail: "private@example.com" },
						},
					},
				],
			}),
		).toBe(false);
		expect(
			check(RpcSubscriptionUsageReportSchema, {
				status: "providers",
				providers: [
					{
						providerId: "anthropic",
						result: { status: "error", error: { code: "rate_limited", message: "Try again later." } },
					},
				],
			}),
		).toBe(true);
	});

	test("Git context keeps path-free bounded fields", () => {
		const gitContext: RpcGitContext = {
			repository: "workspace",
			head: { kind: "branch", name: "main", oid: "0123456789abcdef0123456789abcdef01234567" },
			upstream: { ref: "origin/main", ahead: 2, behind: 1 },
			base: { ref: "main", ahead: 3, behind: 0 },
			status: {
				staged: { added: 1, modified: 2, deleted: 3, renamed: 4 },
				unstaged: { added: 4, modified: 3, deleted: 2, renamed: 1 },
				untracked: 5,
				conflicted: 1,
				total: 12,
				clean: false,
			},
			operation: { kind: "rebase", step: 2, total: 4 },
			revision: 7,
			observedAt: "2026-07-29T00:00:00.000Z",
			stale: false,
		};
		expect(check(RpcGitContextSchema, gitContext)).toBe(true);
		expect(check(RpcGitContextSchema, { ...gitContext, repository: "r".repeat(257) })).toBe(false);
		expect(check(RpcGitContextSchema, { ...gitContext, head: { kind: "detached", oid: "not-an-object-id" } })).toBe(
			false,
		);
	});

	test("issue labels require a display name and accept only an optional six-digit RGB color", () => {
		const issue = { number: 1, title: "Issue", url: "https://github.com/owner/repo/issues/1" };
		const validator = Compile(RpcIssueListItemSchema);
		expect(validator.Check({ ...issue, labels: [{ name: "bug", color: "00BfFF" }, { name: "triage" }] })).toBe(true);
		for (const label of [
			"bug",
			{ color: "abcdef" },
			{ name: "x".repeat(129) },
			{ name: "bug", description: "extra" },
			{ name: "bug", color: "#abcdef" },
			{ name: "bug", color: "abc" },
			{ name: "bug", color: "abcdeg" },
			{ name: "bug", color: "abcdef\n" },
		]) {
			expect(validator.Check({ ...issue, labels: [label] }), JSON.stringify(label)).toBe(false);
		}
	});

	test("planning state is a complete phase-consistent snapshot", () => {
		const planning = {
			mode: "build",
			plan: {
				id: "plan-1",
				revision: 3,
				phase: "active",
				title: "Ship Plan mode",
				summary: "Implement and verify the native workflow.",
				steps: [
					{
						id: "step-1",
						text: "Implement",
						status: "in_progress",
						substeps: [
							{ id: "substep-1", text: "Persist", status: "completed" },
							{ id: "substep-2", text: "Render", status: "in_progress" },
						],
					},
				],
				execution: {
					id: "execution-1",
					approvedRevision: 2,
					strategy: "retain_context",
					sourceSessionId: "session-1",
					targetSessionId: "session-1",
				},
			},
		};
		const validator = Compile(RpcPlanningStateSchema);
		expect(validator.Errors(planning)).toEqual([]);
		expect(validator.Check({ ...planning, plan: { ...planning.plan, execution: undefined } })).toBe(false);
		expect(validator.Check({ ...planning, plan: { ...planning.plan, phase: "ready" } })).toBe(false);
		expect(
			validator.Check({
				...planning,
				plan: {
					...planning.plan,
					steps: [{ ...planning.plan.steps[0], note: "Groups cannot carry execution notes" }],
				},
			}),
		).toBe(false);
		// An outcome and a substep may each carry a detail, which is never empty.
		const detailed = (detail: string) => ({
			...planning,
			plan: {
				...planning.plan,
				steps: [
					{
						...planning.plan.steps[0],
						detail: "What the outcome delivers",
						substeps: [
							{ id: "substep-1", text: "Persist", detail, status: "completed" },
							{ id: "substep-2", text: "Render", status: "in_progress" },
						],
					},
					{ id: "step-2", text: "Verify", detail: "How it is verified", status: "pending" },
				],
			},
		});
		expect(validator.Errors(detailed("Where and how"))).toEqual([]);
		expect(validator.Check(detailed(""))).toBe(false);
		expect(validator.Check({ ...planning, unexpected: true })).toBe(false);
	});

	test("planning state carries an optional bounded goal", () => {
		const item = { id: "1", text: "The export has tests", status: "done", note: "export.test.ts passes" };
		const goal = {
			id: "goal-1",
			sessionId: "session-1",
			objective: "Complete the CSV export",
			status: "active",
			items: [item, { id: "2", text: "The docs describe it", status: "open" }],
			assumptions: ["The separator stays a comma"],
			checks: 1,
		};
		const validator = Compile(RpcPlanningStateSchema);
		const accepts = (fields: Record<string, unknown>) =>
			validator.Check({ mode: "build", plan: null, goal: { ...goal, ...fields } });
		expect(validator.Check({ mode: "build", plan: null })).toBe(true);
		expect(validator.Errors({ mode: "build", plan: null, goal })).toEqual([]);
		expect(validator.Check({ mode: "build", plan: null, goal: null })).toBe(false);
		for (const status of ["active", "stopped", "complete", "incomplete"]) expect(accepts({ status })).toBe(true);
		expect(accepts({ status: "paused" })).toBe(false);
		expect(accepts({ items: [{ ...item, status: "pending" }] })).toBe(false);
		expect(accepts({ unexpected: true })).toBe(false);
		expect(accepts({ items: [{ ...item, unexpected: true }] })).toBe(false);

		const bounded: Array<[limit: number, fields: (size: number) => Record<string, unknown>]> = [
			[RPC_GOAL_OBJECTIVE_MAX_CHARS, (size) => ({ objective: "x".repeat(size) })],
			[
				RPC_GOAL_ITEMS_MAX,
				(size) => ({ items: Array.from({ length: size }, (_, id) => ({ ...item, id: `${id}` })) }),
			],
			[RPC_GOAL_ITEM_TEXT_MAX_CHARS, (size) => ({ items: [{ ...item, text: "x".repeat(size) }] })],
			[RPC_GOAL_NOTE_MAX_CHARS, (size) => ({ items: [{ ...item, note: "x".repeat(size) }] })],
			[RPC_GOAL_ASSUMPTIONS_MAX, (size) => ({ assumptions: Array.from({ length: size }, () => "Assumed") })],
			[RPC_GOAL_NOTE_MAX_CHARS, (size) => ({ assumptions: ["x".repeat(size)] })],
			[RPC_GOAL_NOTE_MAX_CHARS, (size) => ({ status: "incomplete", reason: "x".repeat(size) })],
		];
		for (const [limit, fields] of bounded) {
			expect(accepts(fields(limit))).toBe(true);
			expect(accepts(fields(limit + 1))).toBe(false);
		}
	});

	test("host-authoritative timestamps are safe non-negative epoch milliseconds", () => {
		const startedAt = 1_800_000_000_000;
		const run = {
			runId: "run-1",
			workflowAction: "review",
			engine: "standard",
			engineLabel: "Standard",
			status: "completed",
			startedAt,
			endedAt: startedAt + 60_000,
			usageUpdatedAt: startedAt + 60_000,
			acknowledgedAt: startedAt + 120_000,
			target: {
				description: "Uncommitted changes",
				diffCommand: "git diff HEAD",
				identity: { kind: "uncommitted", baseTree: "base-tree", headTree: "head-tree" },
				files: {
					totalCount: 0,
					projectedCount: 0,
					omittedCount: 0,
					additions: 0,
					deletions: 0,
					isComplete: true,
					items: [],
				},
			},
			options: { scope: [], effort: "standard", includeOptional: false, scopeMode: "full" },
		};
		const runTimestamps = ["startedAt", "endedAt", "usageUpdatedAt", "acknowledgedAt"];
		const cases: Array<[TSchema, Record<string, unknown>, string[]]> = [
			[RpcReviewRunDescriptorSchema, run, runTimestamps],
			[RpcReviewWorkflowResultResponseSchema, run, runTimestamps],
			[RpcReviewAcknowledgmentResponseSchema, { runId: "run-1", acknowledgedAt: startedAt }, ["acknowledgedAt"]],
			[RpcActiveAgentRunSchema, { startedAt }, ["startedAt"]],
			[RpcActiveCompactionSchema, { reason: "manual", startedAt }, ["startedAt"]],
			[RpcActiveRetrySchema, { attempt: 1, maxAttempts: 3, retryAt: startedAt + 2_000 }, ["retryAt"]],
			[
				RpcPromptCacheStatusSchema,
				{
					kind: "retained",
					lastRequestAt: startedAt,
					expiresAt: startedAt + 300_000,
					keepAliveUntil: startedAt + 600_000,
				},
				["lastRequestAt", "expiresAt", "keepAliveUntil"],
			],
			[
				IrohRemoteWorktreeSummarySchema,
				{ id: "wt-1", branch: "volt/wt-1", createdAt: startedAt, sessionIds: [] },
				["createdAt"],
			],
			[
				INTENT_SCHEMAS.review_record_finding_outcome.output,
				{ runId: "run-1", findingId: "finding-1", status: "accepted", createdAt: startedAt },
				["createdAt"],
			],
			[
				ControlWorktreeStatusSchema,
				{
					id: "wt-1",
					workspaceName: "volt",
					path: "/tmp/wt-1",
					branch: "volt/wt-1",
					createdAt: startedAt,
					sessionIds: [],
				},
				["createdAt"],
			],
			[
				ControlClientStatusSchema,
				{
					clientNodeId: "node-1",
					pairedAtMs: startedAt,
					lastSeenAtMs: startedAt + 60_000,
					allowedTools: [],
					usesDefaultTools: false,
					rpcGrant: { schemaVersion: 1, revision: 1, capabilities: [] },
				},
				["pairedAtMs", "lastSeenAtMs"],
			],
			[
				ControlRevokedClientStatusSchema,
				{
					clientNodeId: "node-2",
					pairedAtMs: startedAt,
					lastSeenAtMs: startedAt + 60_000,
					revokedAtMs: startedAt + 120_000,
					rePairApprovedAtMs: startedAt + 180_000,
					rpcGrant: { schemaVersion: 1, revision: 1, capabilities: [] },
				},
				["pairedAtMs", "lastSeenAtMs", "revokedAtMs", "rePairApprovedAtMs"],
			],
			[
				CONTROL_RESPONSE_SCHEMAS.status_result,
				{
					type: "status_result",
					id: "1",
					version: "1.0.0",
					protocolVersion: 8,
					pid: 42,
					startedAtMs: startedAt,
					environment: { source: "inherited" },
					phoneConnections: 0,
					workspaces: [],
					clients: [],
					revokedClients: [],
					remoteTransport: { state: "ready" },
					remotePolicy: { denyTools: [], toolsBlockedBy: [], detachedRuntimeTtlMs: 1_800_000 },
					keepAwake: { enabled: false, state: "disabled" },
					workers: [],
				},
				["startedAtMs"],
			],
		];
		for (const value of [0, startedAt, RPC_WIRE_MAX_SAFE_INTEGER]) {
			expect(check(RpcEpochMillisecondsSchema, value), `${value}`).toBe(true);
		}
		for (const value of [-1, 1.5, RPC_WIRE_MAX_SAFE_INTEGER + 1, Number.MAX_VALUE, "1800000000000"]) {
			expect(check(RpcEpochMillisecondsSchema, value), `${value}`).toBe(false);
		}
		for (const [schema, record, fields] of cases) {
			const validator = Compile(schema);
			expect(validator.Errors(record)).toEqual([]);
			for (const field of fields) {
				for (const value of [0, RPC_WIRE_MAX_SAFE_INTEGER]) {
					expect(validator.Check({ ...record, [field]: value }), `${field}=${value}`).toBe(true);
				}
				for (const value of [-1, startedAt + 0.5, RPC_WIRE_MAX_SAFE_INTEGER + 1]) {
					expect(validator.Check({ ...record, [field]: value }), `${field}=${value}`).toBe(false);
				}
			}
		}
	});
});
