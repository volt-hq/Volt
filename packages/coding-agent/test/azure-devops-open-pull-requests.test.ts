import { afterEach, describe, expect, it, vi } from "vitest";
import { listOpenPullRequestsWithAzureDevOps } from "../src/core/code-host/azure-devops-open-pull-requests.ts";
import { azureDevOpsCodeHostProvider } from "../src/core/code-host/azure-devops-provider.ts";
import type { CodeHostOpenPullRequest } from "../src/core/code-host/index.ts";
import {
	AUTHORIZATION,
	azureRepository,
	disposeAzureRepositories,
	evaluation,
	type FakeAzureDevOps,
	HEAD,
	identity,
	installFakeAzureDevOps,
	isEvaluations,
	isList,
	isViewer,
	OTHER,
	OTHER_HEAD,
	OTHER_ID,
	PROJECT_ID,
	pullRequestJson,
	REPOSITORY_PATH,
	type RecordedRequest,
	reviewer,
	TEAM_ID,
	VIEWER,
	VIEWER_ID,
} from "./suite/azure-devops-fake.ts";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	disposeAzureRepositories();
});

const ALL_METHODS = [
	{ id: "merge", label: "Merge (No Fast Forward)" },
	{ id: "squash", label: "Squash Commit" },
	{ id: "rebase", label: "Rebase and Fast-Forward" },
	{ id: "rebase_merge", label: "Semi-Linear Merge" },
];
const NO_CHECKS = {
	state: "none",
	totalCount: 0,
	passedCount: 0,
	pendingCount: 0,
	failedCount: 0,
	neutralCount: 0,
	unknownCount: 0,
};

function sent(request: RecordedRequest): string {
	return `${request.method} ${request.url.pathname}${request.url.search}`;
}

async function list(state: FakeAzureDevOps, limit = 50) {
	const requests = installFakeAzureDevOps(state);
	const result = await listOpenPullRequestsWithAzureDevOps({ cwd: azureRepository(), limit });
	return { result, requests };
}

/** The one pull request a listing of `state` answers. */
async function only(state: FakeAzureDevOps): Promise<CodeHostOpenPullRequest> {
	const { result } = await list(state);
	if (!result.ok) throw new Error(result.reason);
	expect(result.pullRequests).toHaveLength(1);
	return result.pullRequests[0]!;
}

// Regression: #1399
describe("listOpenPullRequestsWithAzureDevOps", () => {
	it("is what the Azure DevOps provider lists with", () => {
		expect(azureDevOpsCodeHostProvider.listOpenPullRequests).toBe(listOpenPullRequestsWithAzureDevOps);
	});

	it("lists the repository's active pull requests with what Azure DevOps says of each", async () => {
		const { result, requests } = await list({
			pullRequests: [
				pullRequestJson(12, {
					title: "Retry settlement webhooks",
					sourceRefName: "refs/heads/feature/retry-webhooks",
					createdBy: VIEWER,
					reviewers: [reviewer(OTHER, 10)],
				}),
				pullRequestJson(11, {
					title: "Draft: ledger export",
					isDraft: true,
					lastMergeSourceCommit: { commitId: OTHER_HEAD.toUpperCase() },
					reviewers: [reviewer(VIEWER, 0, { isRequired: true })],
				}),
			],
			evaluations: {
				12: [
					evaluation("minimumReviewers", "approved"),
					evaluation("build", "approved"),
					evaluation("status", "running", { isBlocking: false }),
				],
			},
		});
		expect(result).toEqual({
			ok: true,
			repository: REPOSITORY_PATH,
			viewer: { login: "jordan@contoso.test" },
			mergeMethods: ALL_METHODS,
			pullRequests: [
				{
					number: 12,
					title: "Retry settlement webhooks",
					// The project and repository as Azure DevOps names them, not as the remote spells them.
					url: "https://dev.azure.com/contoso/Payments/_git/Api/pullrequest/12",
					headRefName: "feature/retry-webhooks",
					isDraft: false,
					author: "Jordan Hans",
					createdAt: Date.parse("2026-12-16T15:30:31.665Z"),
					baseRefName: "main",
					headRefOid: HEAD,
					// The reviewer policy is the review decision's to say, not a check.
					checks: { ...NO_CHECKS, state: "pending", totalCount: 2, passedCount: 1, pendingCount: 1 },
					reviewDecision: "approved",
					mergeState: "ready",
					viewerIsAuthor: true,
					viewerReviewRequested: false,
				},
				{
					number: 11,
					title: "Draft: ledger export",
					url: "https://dev.azure.com/contoso/Payments/_git/Api/pullrequest/11",
					headRefName: "topic-11",
					isDraft: true,
					author: "Maria Alvarez",
					createdAt: Date.parse("2026-12-16T15:30:31.665Z"),
					baseRefName: "main",
					headRefOid: OTHER_HEAD,
					reviewDecision: "review_required",
					mergeState: "blocked",
					mergeBlocker: "draft",
					viewerIsAuthor: false,
					viewerReviewRequested: true,
				},
			],
			truncated: false,
		});
		// One list, who is asking, and the policies of the one pull request that could complete. Reads only.
		expect(requests.map(sent).sort()).toEqual(
			[
				"GET /contoso/payments/_apis/git/repositories/api/pullrequests?searchCriteria.status=active&%24top=51&api-version=7.1",
				"GET /contoso/_apis/connectionData?api-version=7.1-preview.1",
				`GET /contoso/${PROJECT_ID}/_apis/policy/evaluations?artifactId=vstfs%3A%2F%2F%2FCodeReview%2FCodeReviewId%2F${PROJECT_ID}%2F12&api-version=7.1-preview.1`,
			].sort(),
		);
		expect(new Set(requests.map((request) => request.authorization))).toEqual(new Set([AUTHORIZATION]));
		// Never a pull request's description.
		expect(JSON.stringify(result)).not.toContain("Text a listing never carries");
	});

	it("files a pull request's policies under its code review, not its number", async () => {
		const { result, requests } = await list({
			pullRequests: [pullRequestJson(12, { codeReviewId: 40 })],
			evaluations: { 40: [evaluation("build", "rejected")] },
		});
		expect(result).toMatchObject({ pullRequests: [{ number: 12, mergeBlocker: "checks_failing" }] });
		expect(requests.find(isEvaluations)?.url.searchParams.get("artifactId")).toBe(
			`vstfs:///CodeReview/CodeReviewId/${PROJECT_ID}/40`,
		);
	});

	it.each<{
		name: string;
		pullRequest?: Record<string, unknown>;
		evaluations?: unknown[];
		expected: Partial<CodeHostOpenPullRequest>;
		checks?: Partial<NonNullable<CodeHostOpenPullRequest["checks"]>>;
	}>([
		{ name: "nothing in the way", expected: { mergeState: "ready" }, checks: {} },
		{
			name: "conflicts with its target",
			pullRequest: { mergeStatus: "conflicts" },
			expected: { mergeState: "blocked", mergeBlocker: "conflicts" },
			checks: {},
		},
		{
			name: "branches Azure DevOps is still merging",
			pullRequest: { mergeStatus: "queued" },
			evaluations: [evaluation("build", "approved")],
			expected: {},
			checks: { state: "passing", totalCount: 1, passedCount: 1 },
		},
		{
			name: "a completion Azure DevOps refused",
			pullRequest: { mergeStatus: "rejectedByPolicy" },
			expected: { mergeState: "blocked" },
			checks: {},
		},
		{
			// Waiting for reviewers is not a check that is running.
			name: "too few reviewers",
			evaluations: [evaluation("minimumReviewers", "queued")],
			expected: { reviewDecision: "review_required", mergeState: "blocked", mergeBlocker: "review_required" },
			checks: {},
		},
		{
			name: "a required reviewer who has not voted",
			pullRequest: { reviewers: [reviewer(OTHER, 0, { isRequired: true })] },
			evaluations: [evaluation("requiredReviewers", "rejected")],
			expected: { reviewDecision: "review_required", mergeState: "blocked", mergeBlocker: "review_required" },
			checks: {},
		},
		{
			name: "a reviewer who rejected it",
			pullRequest: { reviewers: [reviewer(OTHER, -10), reviewer(VIEWER, 10)] },
			evaluations: [evaluation("minimumReviewers", "rejected"), evaluation("build", "approved")],
			expected: {
				reviewDecision: "changes_requested",
				mergeState: "blocked",
				mergeBlocker: "changes_requested",
			},
			checks: { state: "passing", totalCount: 1, passedCount: 1 },
		},
		{
			// Azure DevOps completes it all the same where no reviewer policy says otherwise.
			name: "a reviewer waiting for the author, with no reviewer policy",
			pullRequest: { reviewers: [reviewer(OTHER, -5)] },
			expected: { reviewDecision: "changes_requested", mergeState: "ready" },
			checks: {},
		},
		{
			name: "a reviewer who declined",
			pullRequest: { reviewers: [reviewer(OTHER, -10, { hasDeclined: true }), reviewer(VIEWER, 5)] },
			expected: { reviewDecision: "approved", mergeState: "ready" },
			checks: {},
		},
		{
			name: "a failed build",
			evaluations: [evaluation("build", "rejected"), evaluation("status", "running")],
			expected: { mergeState: "blocked", mergeBlocker: "checks_failing" },
			checks: { state: "failing", totalCount: 2, failedCount: 1, pendingCount: 1 },
		},
		{
			name: "a failed build, its policy type in capitals",
			evaluations: [
				evaluation("build", "rejected", {
					type: { id: "0609B952-1397-4640-95EC-E00A01B2C241", displayName: "Build" },
				}),
			],
			expected: { mergeState: "blocked", mergeBlocker: "checks_failing" },
			checks: { state: "failing", totalCount: 1, failedCount: 1 },
		},
		{
			// What is in the way is the build: no reviewer policy makes the vote count.
			name: "a failed build and a reviewer waiting for the author",
			pullRequest: { reviewers: [reviewer(OTHER, -5)] },
			evaluations: [evaluation("build", "rejected")],
			expected: { reviewDecision: "changes_requested", mergeState: "blocked", mergeBlocker: "checks_failing" },
			checks: { state: "failing", totalCount: 1, failedCount: 1 },
		},
		{
			name: "a build that could not run",
			evaluations: [evaluation("build", "broken")],
			expected: { mergeState: "blocked", mergeBlocker: "checks_failing" },
			checks: { state: "failing", totalCount: 1, failedCount: 1 },
		},
		{
			name: "a status check still running",
			evaluations: [evaluation("status", "running"), evaluation("build", "approved")],
			expected: { mergeState: "blocked", mergeBlocker: "checks_pending" },
			checks: { state: "pending", totalCount: 2, passedCount: 1, pendingCount: 1 },
		},
		{
			name: "an optional build that failed",
			evaluations: [evaluation("build", "rejected", { isBlocking: false })],
			expected: { mergeState: "ready" },
			checks: { state: "failing", totalCount: 1, failedCount: 1 },
		},
		{
			name: "unresolved comments",
			evaluations: [evaluation("comments", "rejected"), evaluation("workItems", "notApplicable")],
			// Azure DevOps names no kind of blocker the protocol has.
			expected: { mergeState: "blocked" },
			checks: { state: "failing", totalCount: 2, failedCount: 1, neutralCount: 1 },
		},
		{
			name: "a reviewer policy unmet beside a failed build",
			evaluations: [evaluation("build", "rejected"), evaluation("minimumReviewers", "rejected")],
			expected: { reviewDecision: "review_required", mergeState: "blocked", mergeBlocker: "review_required" },
			checks: { state: "failing", totalCount: 1, failedCount: 1 },
		},
		{
			name: "a policy status Azure DevOps added since",
			evaluations: [evaluation("build", "deferred")],
			// In the way, and not said to be failing or pending.
			expected: { mergeState: "blocked" },
			checks: { state: "unknown", totalCount: 1, unknownCount: 1 },
		},
		{
			name: "policies that are disabled or deleted",
			evaluations: [
				evaluation("build", "rejected", { isEnabled: false }),
				evaluation("minimumReviewers", "rejected", { isDeleted: true }),
			],
			expected: { mergeState: "ready" },
			checks: {},
		},
	])("says where a pull request with $name stands", async ({ pullRequest, evaluations, expected, checks }) => {
		const listed = await only({
			pullRequests: [pullRequestJson(7, pullRequest)],
			...(evaluations === undefined ? {} : { evaluations: { 7: evaluations } }),
		});
		expect({
			reviewDecision: listed.reviewDecision,
			mergeState: listed.mergeState,
			mergeBlocker: listed.mergeBlocker,
		}).toEqual({ reviewDecision: undefined, mergeState: undefined, mergeBlocker: undefined, ...expected });
		expect(listed.checks).toEqual(checks === undefined ? undefined : { ...NO_CHECKS, ...checks });
		expect(listed.mergeMethods).toBeUndefined();
	});

	it.each<{ name: string; settings: Array<Record<string, unknown>>; methods?: string[]; blocked?: true }>([
		{
			name: "squash only",
			settings: [{ allowSquash: true, allowNoFastForward: false, allowRebase: false, allowRebaseMerge: false }],
			methods: ["squash"],
		},
		{
			// A setting Azure DevOps leaves out is one it does not allow.
			name: "squash and semi-linear, in menu order",
			settings: [{ allowRebaseMerge: true, allowSquash: true }],
			methods: ["squash", "rebase_merge"],
		},
		{ name: "the older squash setting", settings: [{ useSquashMerge: true }], methods: ["squash"] },
		{ name: "the older no-squash setting", settings: [{ useSquashMerge: false }], methods: ["merge"] },
		{
			name: "two policies that agree on one",
			settings: [
				{ allowSquash: true, allowRebase: true },
				{ allowSquash: true, allowNoFastForward: true },
			],
			methods: ["squash"],
		},
		{
			// Nothing narrower to say than the list's own methods.
			name: "every strategy",
			settings: [{ allowSquash: true, allowNoFastForward: true, allowRebase: true, allowRebaseMerge: true }],
		},
		{
			name: "two policies that agree on none",
			settings: [{ allowSquash: true }, { allowRebase: true }],
			blocked: true,
		},
	])("narrows a pull request's merge methods to $name", async ({ settings, methods, blocked }) => {
		const listed = await only({
			pullRequests: [pullRequestJson(7)],
			evaluations: {
				// Azure DevOps reports the policy unmet until a completion names a strategy.
				7: settings.map((entry) =>
					evaluation("mergeStrategy", "queued", {
						settings: { ...entry, scope: [{ refName: "refs/heads/main" }] },
					}),
				),
			},
		});
		// How it may complete, not whether: neither a check nor in the way.
		expect(listed.checks).toEqual(NO_CHECKS);
		expect(listed.mergeBlocker).toBeUndefined();
		expect(listed.mergeState).toBe(blocked ? "blocked" : "ready");
		expect(listed.mergeMethods?.map((method) => method.id)).toEqual(methods);
		for (const method of listed.mergeMethods ?? []) expect(ALL_METHODS).toContainEqual(method);
	});

	it("ignores a merge strategy policy that is optional, and does not guess at one it cannot read", async () => {
		const optional = await only({
			pullRequests: [pullRequestJson(7)],
			evaluations: {
				7: [evaluation("mergeStrategy", "queued", { isBlocking: false, settings: { allowSquash: true } })],
			},
		});
		expect(optional).toMatchObject({ mergeState: "ready", checks: NO_CHECKS });
		expect(optional.mergeMethods).toBeUndefined();

		const unread = await only({
			pullRequests: [pullRequestJson(7)],
			evaluations: {
				7: [
					evaluation("mergeStrategy", "queued", { settings: { strategy: "squash" } }),
					evaluation("build", "approved"),
				],
			},
		});
		// Listed, and not as something a tap could complete.
		expect(unread).toMatchObject({ number: 7, headRefOid: HEAD });
		expect(unread.mergeState).toBeUndefined();
		expect(unread.checks).toBeUndefined();
		expect(unread.mergeMethods).toBeUndefined();
	});

	it("lists a pull request without its policies when they cannot be read", async () => {
		for (const override of [
			{ status: 500 },
			{ status: 403 },
			{ error: true as const },
			{ status: 200, body: { value: "none" } },
			{ status: 200, body: { value: [{ status: "approved" }] } },
		]) {
			const { result, requests } = await list({
				pullRequests: [
					pullRequestJson(8, { reviewers: [reviewer(OTHER, 10)] }),
					pullRequestJson(7, { mergeStatus: "conflicts" }),
				],
				overrides: [
					{ match: (request) => isEvaluations(request) && request.url.search.includes("%2F8&"), ...override },
				],
			});
			if (!result.ok) throw new Error(result.reason);
			const [unread, read] = result.pullRequests;
			expect(unread, JSON.stringify(override)).toMatchObject({ number: 8, reviewDecision: "approved" });
			expect(unread?.mergeState).toBeUndefined();
			expect(unread?.checks).toBeUndefined();
			expect(read).toMatchObject({ number: 7, mergeBlocker: "conflicts", checks: NO_CHECKS });
			expect(requests.filter(isEvaluations)).toHaveLength(2);
			vi.restoreAllMocks();
		}
	});

	it("says who is asking, and what each pull request is to them", async () => {
		const state: FakeAzureDevOps = {
			pullRequests: [
				pullRequestJson(5, { reviewers: [reviewer(VIEWER, 0), reviewer(OTHER, 10)] }),
				pullRequestJson(4, { reviewers: [reviewer(VIEWER, 5)] }),
				pullRequestJson(3, { reviewers: [reviewer(VIEWER, 0, { hasDeclined: true })] }),
				// Asked of a team the viewer is in: Azure DevOps lists the team, and their vote through it.
				pullRequestJson(2, {
					reviewers: [
						reviewer(identity(TEAM_ID, "[Payments]\\Reviewers", "vstfs:///x"), 0, { isContainer: true }),
					],
				}),
				// Azure DevOps does not spell an id the same way everywhere.
				pullRequestJson(1, {
					createdBy: identity(VIEWER_ID.toUpperCase(), "Jordan Hans", "jordan@contoso.test"),
					reviewers: [reviewer(OTHER, 0)],
				}),
			],
		};
		const { result } = await list(state);
		if (!result.ok) throw new Error(result.reason);
		expect(result.viewer).toEqual({ login: "jordan@contoso.test" });
		expect(result.pullRequests.map((item) => [item.number, item.viewerIsAuthor, item.viewerReviewRequested])).toEqual(
			[
				[5, false, true],
				[4, false, false],
				[3, false, false],
				[2, false, false],
				[1, true, false],
			],
		);
		vi.restoreAllMocks();

		const capitals = await list({
			viewer: identity(VIEWER_ID.toUpperCase(), "Jordan Hans", "jordan@contoso.test"),
			pullRequests: [pullRequestJson(1, { createdBy: VIEWER, reviewers: [reviewer(VIEWER, 0)] })],
		});
		expect(capitals.result).toMatchObject({
			ok: true,
			pullRequests: [{ viewerIsAuthor: true, viewerReviewRequested: true }],
		});
	});

	it("leaves out who is asking when Azure DevOps does not say", async () => {
		for (const [viewer, overrides] of [
			[null, []],
			[VIEWER, [{ match: isViewer, status: 500 }]],
			[VIEWER, [{ match: isViewer, error: true as const }]],
			[{ ...VIEWER, id: "not-an-id" }, []],
		] as const) {
			const { result } = await list({
				viewer,
				overrides: [...overrides],
				pullRequests: [pullRequestJson(5, { createdBy: VIEWER, reviewers: [reviewer(VIEWER, 0)] })],
			});
			if (!result.ok) throw new Error(result.reason);
			expect(result.viewer).toBeUndefined();
			const [item] = result.pullRequests;
			expect(item).toMatchObject({ number: 5, mergeState: "ready" });
			expect(item).not.toHaveProperty("viewerIsAuthor");
			expect(item).not.toHaveProperty("viewerReviewRequested");
			vi.restoreAllMocks();
		}
		// An account with no name to show is still known by its id.
		const { result } = await list({
			viewer: { id: VIEWER_ID, displayName: "", uniqueName: "line\nbreak" },
			pullRequests: [pullRequestJson(5, { createdBy: VIEWER })],
		});
		expect(result).toMatchObject({ ok: true, pullRequests: [{ viewerIsAuthor: true }] });
		expect(result).not.toHaveProperty("viewer");
	});

	it("leaves out what a review could not check out or show, and any detail Azure DevOps did not give", async () => {
		const { result, requests } = await list({
			pullRequests: [
				pullRequestJson(9, { forkSource: { repository: { id: OTHER_ID, name: "Api.fork" } } }),
				pullRequestJson(8, { title: "Line\nbreak" }),
				pullRequestJson(7, { title: "" }),
				pullRequestJson(6, { title: "x".repeat(513) }),
				pullRequestJson(5, { sourceRefName: "refs/pull/5/merge" }),
				pullRequestJson(4, { sourceRefName: "refs/heads/-option" }),
				pullRequestJson(3, {
					createdBy: { id: OTHER_ID, displayName: "", uniqueName: "m.alvarez@contoso.test" },
					creationDate: "yesterday",
					targetRefName: "refs/tags/v1",
					lastMergeSourceCommit: { commitId: "abc" },
					mergeStatus: "notSet",
					reviewers: "none",
				}),
				pullRequestJson(2, { createdBy: null, creationDate: undefined, lastMergeSourceCommit: undefined }),
			],
		});
		expect(result).toEqual({
			ok: true,
			repository: REPOSITORY_PATH,
			viewer: { login: "jordan@contoso.test" },
			mergeMethods: ALL_METHODS,
			pullRequests: [
				{
					number: 3,
					title: "Pull request 3",
					url: "https://dev.azure.com/contoso/Payments/_git/Api/pullrequest/3",
					headRefName: "topic-3",
					isDraft: false,
					author: "m.alvarez@contoso.test",
					checks: NO_CHECKS,
					viewerIsAuthor: false,
					viewerReviewRequested: false,
				},
				{
					number: 2,
					title: "Pull request 2",
					url: "https://dev.azure.com/contoso/Payments/_git/Api/pullrequest/2",
					headRefName: "topic-2",
					isDraft: false,
					baseRefName: "main",
					checks: NO_CHECKS,
					mergeState: "ready",
					viewerIsAuthor: false,
					viewerReviewRequested: false,
				},
			],
			truncated: false,
		});
		// Policies are read only for what is listed.
		expect(requests.filter(isEvaluations).map((request) => request.url.searchParams.get("artifactId"))).toEqual([
			`vstfs:///CodeReview/CodeReviewId/${PROJECT_ID}/3`,
			`vstfs:///CodeReview/CodeReviewId/${PROJECT_ID}/2`,
		]);
	});

	it("asks for one more than the limit to say whether there are more", async () => {
		const pullRequests = [pullRequestJson(3), pullRequestJson(2), pullRequestJson(1)];
		const more = await list({ pullRequests }, 2);
		expect(more.result).toMatchObject({ ok: true, truncated: true, pullRequests: [{ number: 3 }, { number: 2 }] });
		expect(more.requests.find(isList)?.url.searchParams.get("$top")).toBe("3");
		expect(more.requests.filter(isEvaluations)).toHaveLength(2);
		vi.restoreAllMocks();
		const all = await list({ pullRequests }, 3);
		expect(all.result).toMatchObject({ ok: true, truncated: false });
		expect(all.result.ok && all.result.pullRequests).toHaveLength(3);
	});

	it("reads the policies of many pull requests a few at a time", async () => {
		const pullRequests = Array.from({ length: 20 }, (_, index) => pullRequestJson(20 - index));
		const requests = installFakeAzureDevOps({ pullRequests });
		let reading = 0;
		let most = 0;
		const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
		vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
			if (!String(input).includes("/policy/evaluations")) return answer(input, init);
			most = Math.max(most, ++reading);
			await new Promise((resolve) => setTimeout(resolve, 5));
			reading--;
			return answer(input, init);
		});
		const result = await listOpenPullRequestsWithAzureDevOps({ cwd: azureRepository(), limit: 50 });
		expect(result.ok && result.pullRequests.map((item) => item.mergeState)).toEqual(Array(20).fill("ready"));
		expect(requests.filter(isEvaluations)).toHaveLength(20);
		expect(most).toBe(6);
	});

	it.each<[string, Record<string, unknown>[] | unknown]>([
		[
			"a pull request in another repository",
			[
				pullRequestJson(2),
				pullRequestJson(1, {
					repository: { id: "x", name: "Other", project: { id: PROJECT_ID, name: "Payments" } },
				}),
			],
		],
		[
			"a pull request in another project",
			[pullRequestJson(1, { repository: { id: "x", name: "Api", project: { id: PROJECT_ID, name: "Billing" } } })],
		],
		[
			"a project without an id",
			[pullRequestJson(1, { repository: { id: "x", name: "Api", project: { name: "Payments" } } })],
		],
		["the same pull request twice", [pullRequestJson(1), pullRequestJson(1)]],
		["a pull request without a number", [pullRequestJson(1, { pullRequestId: "1" })]],
		["a number no pull request has", [pullRequestJson(1, { pullRequestId: 0 })]],
		["a pull request without a title", [pullRequestJson(1, { title: undefined })]],
		["a pull request without a source", [pullRequestJson(1, { sourceRefName: undefined })]],
		["something that is not a pull request", [pullRequestJson(2), "pull request"]],
		["no list", { count: 0 }],
	])("fails the whole list for %s", async (_name, value) => {
		const { result, requests } = await list({
			pullRequests: [],
			overrides: [
				{ match: isList, status: 200, body: Array.isArray(value) ? { value, count: value.length } : value },
			],
		});
		expect(result).toEqual({ ok: false, reason: "invalid_response" });
		expect(requests.filter(isEvaluations)).toEqual([]);
	});

	it("fails the list for a pull request that is not active, or more than it asked for", async () => {
		const closed = await list({
			pullRequests: [],
			overrides: [{ match: isList, status: 200, body: { value: [pullRequestJson(1, { status: "completed" })] } }],
		});
		expect(closed.result).toEqual({ ok: false, reason: "invalid_response" });
		vi.restoreAllMocks();
		const flooded = await list(
			{
				pullRequests: [],
				overrides: [
					{
						match: isList,
						status: 200,
						body: { value: [pullRequestJson(3), pullRequestJson(2), pullRequestJson(1)] },
					},
				],
			},
			1,
		);
		expect(flooded.result).toEqual({ ok: false, reason: "invalid_response" });
	});

	it.each([
		[{ status: 401 }, "not_authenticated"],
		[{ status: 403 }, "not_authenticated"],
		// The sign-in page Azure DevOps serves for credentials it does not accept.
		[{ status: 203 }, "not_authenticated"],
		[{ status: 404 }, "provider_error"],
		[{ status: 429 }, "rate_limited"],
		[{ status: 500 }, "provider_error"],
		[{ error: true as const }, "network"],
	])("answers a list Azure DevOps refuses with %j as %s, without its message", async (override, reason) => {
		const { result } = await list({
			pullRequests: [pullRequestJson(1)],
			overrides: [
				{ match: isList, body: { message: "TF400813: jordan@contoso.test is not authorized." }, ...override },
			],
		});
		expect(result).toEqual({ ok: false, reason });
	});

	it("answers not_authenticated without credentials, and reads nothing", async () => {
		const requests = installFakeAzureDevOps({ pullRequests: [pullRequestJson(1)] });
		const cwd = azureRepository();
		vi.stubEnv("VOLT_ADO_PAT", "");
		expect(await listOpenPullRequestsWithAzureDevOps({ cwd, limit: 50 })).toEqual({
			ok: false,
			reason: "not_authenticated",
		});
		expect(requests).toEqual([]);
	});

	it("answers unsupported_repository where no remote names an Azure DevOps repository", async () => {
		const requests = installFakeAzureDevOps({ pullRequests: [pullRequestJson(1)] });
		for (const origin of [
			"https://github.com/Owner/Repo.git",
			"https://secret@dev.azure.com/Contoso/Payments/_git/Api",
			"/srv/git/api.git",
		]) {
			expect(await listOpenPullRequestsWithAzureDevOps({ cwd: azureRepository(origin), limit: 50 }), origin).toEqual(
				{
					ok: false,
					reason: "unsupported_repository",
				},
			);
		}
		expect(requests).toEqual([]);
	});

	it("refuses a limit it could not honor, and stops when cancelled", async () => {
		const requests = installFakeAzureDevOps({ pullRequests: [pullRequestJson(1)] });
		const cwd = azureRepository();
		for (const limit of [0, 101, 1.5, Number.NaN]) {
			expect(await listOpenPullRequestsWithAzureDevOps({ cwd, limit })).toEqual({
				ok: false,
				reason: "provider_error",
			});
		}
		const cancelled = new AbortController();
		cancelled.abort();
		expect(await listOpenPullRequestsWithAzureDevOps({ cwd, limit: 50, signal: cancelled.signal })).toEqual({
			ok: false,
			reason: "cancelled",
		});
		expect(requests).toEqual([]);

		// Cancelled while the policies are read: the list is not answered from what was read so far.
		const during = new AbortController();
		const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
		vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
			if (String(input).includes("/policy/evaluations")) during.abort();
			return answer(input, init);
		});
		expect(await listOpenPullRequestsWithAzureDevOps({ cwd, limit: 50, signal: during.signal })).toEqual({
			ok: false,
			reason: "cancelled",
		});
	});
});
