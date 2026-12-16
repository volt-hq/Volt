import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	AZURE_DEVOPS_COMPLETION_POLL_DELAYS_MS,
	AZURE_DEVOPS_MERGEABILITY_RETRY_DELAY_MS,
	mergePullRequestWithAzureDevOps,
} from "../src/core/code-host/azure-devops-merge-pull-request.ts";
import { azureDevOpsCodeHostProvider } from "../src/core/code-host/azure-devops-provider.ts";
import type { CodeHostPullRequestMergeRequest } from "../src/core/code-host/index.ts";
import { sleep } from "../src/utils/sleep.ts";
import {
	AUTHORIZATION,
	azureRepository,
	disposeAzureRepositories,
	evaluation,
	type FakeAzureDevOps,
	HEAD,
	installFakeAzureDevOps,
	isEvaluations,
	isPullRequest,
	OTHER_HEAD,
	OTHER_ID,
	PROJECT_ID,
	pullRequestJson,
	REPOSITORY_PATH,
	type RecordedRequest,
} from "./suite/azure-devops-fake.ts";

vi.mock("../src/utils/sleep.ts", () => ({ sleep: vi.fn(async () => {}) }));

beforeEach(() => {
	vi.mocked(sleep).mockClear();
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	disposeAzureRepositories();
});

const PULL_REQUEST = "/contoso/payments/_apis/git/repositories/api/pullrequests/7?api-version=7.1";
const EVALUATIONS = `/contoso/${PROJECT_ID}/_apis/policy/evaluations?artifactId=vstfs%3A%2F%2F%2FCodeReview%2FCodeReviewId%2F${PROJECT_ID}%2F7&api-version=7.1-preview.1`;
const MERGED = { ok: true, repository: REPOSITORY_PATH };

function sent(request: RecordedRequest): string {
	return `${request.method} ${request.url.pathname}${request.url.search}`;
}
function completions(requests: readonly RecordedRequest[]): RecordedRequest[] {
	return requests.filter((request) => request.method !== "GET");
}
/** The waits a merge made, in order. */
function waits(): number[] {
	return vi.mocked(sleep).mock.calls.map(([ms]) => ms);
}

async function merge(state: FakeAzureDevOps, overrides: Partial<CodeHostPullRequestMergeRequest> = {}) {
	const requests = installFakeAzureDevOps(state);
	const result = await mergePullRequestWithAzureDevOps({
		cwd: azureRepository(),
		number: 7,
		headRefOid: HEAD,
		method: "squash",
		...overrides,
	});
	return { result, requests };
}

/** A completion Azure DevOps accepts and carries out later, after `reads` reads of the pull request. */
function completingAfter(reads: number, done: Record<string, unknown> = { status: "completed" }) {
	let left = reads;
	let asked = false;
	const state: FakeAzureDevOps = {
		pullRequests: [pullRequestJson(7)],
		onComplete: (pullRequest) => {
			asked = true;
			Object.assign(pullRequest, { completionQueueTime: "2026-12-16T16:00:00Z" });
		},
		overrides: [],
	};
	state.overrides?.push({
		// Never answers: it only counts the reads made after the completion was asked for.
		match: (request) => {
			if (asked && isPullRequest(request) && left-- === 0) Object.assign(state.pullRequests[0]!, done);
			return false;
		},
	});
	return state;
}

// Regression: #1399
describe("mergePullRequestWithAzureDevOps", () => {
	it("is what the Azure DevOps provider merges with", () => {
		expect(azureDevOpsCodeHostProvider.mergePullRequest).toBe(mergePullRequestWithAzureDevOps);
	});

	it("completes a pull request Azure DevOps reports nothing in the way of, at the head it read", async () => {
		const { result, requests } = await merge({
			pullRequests: [pullRequestJson(7)],
			evaluations: {
				7: [
					evaluation("minimumReviewers", "approved"),
					evaluation("build", "approved"),
					evaluation("status", "rejected", { isBlocking: false }),
					evaluation("workItems", "notApplicable"),
					evaluation("comments", "rejected", { isEnabled: false }),
					evaluation("mergeStrategy", "queued", { settings: { allowSquash: true, allowRebase: true } }),
				],
			},
		});
		expect(result).toEqual(MERGED);
		expect(requests.map(sent)).toEqual([`GET ${PULL_REQUEST}`, `GET ${EVALUATIONS}`, `PATCH ${PULL_REQUEST}`]);
		expect(new Set(requests.map((request) => request.authorization))).toEqual(new Set([AUTHORIZATION]));
		// A merge and nothing else: the source branch is kept, and work items are not transitioned.
		expect(requests[2]?.body).toEqual({
			status: "completed",
			lastMergeSourceCommit: { commitId: HEAD },
			completionOptions: { mergeStrategy: "squash", bypassPolicy: false },
		});
		expect(waits()).toEqual([]);
	});

	it.each([
		["merge", "noFastForward"],
		["squash", "squash"],
		["rebase", "rebase"],
		["rebase_merge", "rebaseMerge"],
	])("completes with the method %s as the strategy %s", async (method, mergeStrategy) => {
		const { result, requests } = await merge({ pullRequests: [pullRequestJson(7)] }, { method });
		expect(result).toEqual(MERGED);
		expect(completions(requests).map((request) => request.body)).toEqual([
			{
				status: "completed",
				lastMergeSourceCommit: { commitId: HEAD },
				completionOptions: { mergeStrategy, bypassPolicy: false },
			},
		]);
	});

	it("names the head as Azure DevOps spells it, whatever the caller's case", async () => {
		const { result, requests } = await merge(
			{ pullRequests: [pullRequestJson(7, { lastMergeSourceCommit: { commitId: HEAD.toUpperCase() } })] },
			{ headRefOid: HEAD },
		);
		expect(result).toEqual(MERGED);
		expect(completions(requests)[0]?.body).toMatchObject({ lastMergeSourceCommit: { commitId: HEAD.toUpperCase() } });
	});

	it("waits for a completion Azure DevOps carries out in the background", async () => {
		const { result, requests } = await merge(completingAfter(2));
		expect(result).toEqual(MERGED);
		expect(requests.map(sent)).toEqual([
			`GET ${PULL_REQUEST}`,
			`GET ${EVALUATIONS}`,
			`PATCH ${PULL_REQUEST}`,
			`GET ${PULL_REQUEST}`,
			`GET ${PULL_REQUEST}`,
			`GET ${PULL_REQUEST}`,
		]);
		expect(waits()).toEqual(AZURE_DEVOPS_COMPLETION_POLL_DELAYS_MS.slice(0, 3));
	});

	it.each([
		[{ status: "active", mergeStatus: "rejectedByPolicy" }, "blocked"],
		[{ status: "active", mergeStatus: "conflicts" }, "blocked"],
		[{ status: "active", mergeStatus: "failure" }, "blocked"],
		[{ status: "abandoned" }, "not_open"],
	])("says what became of a completion that ended as %j", async (done, reason) => {
		const { result, requests } = await merge(completingAfter(1, done));
		expect(result).toEqual({ ok: false, reason });
		expect(completions(requests)).toHaveLength(1);
	});

	it("reports a completion Azure DevOps never settles as not known, after a bounded wait", async () => {
		const { result, requests } = await merge(completingAfter(Number.POSITIVE_INFINITY));
		expect(result).toEqual({ ok: false, reason: "failed" });
		expect(waits()).toEqual(AZURE_DEVOPS_COMPLETION_POLL_DELAYS_MS);
		// Under the 90 seconds a client waits for a merge, with the reads before it.
		expect(AZURE_DEVOPS_COMPLETION_POLL_DELAYS_MS.reduce((total, delay) => total + delay, 0)).toBeLessThanOrEqual(
			25_000,
		);
		// Asked once, however long it took.
		expect(completions(requests)).toHaveLength(1);
	});

	it.each([
		["no answer", { error: true as const }],
		["a server error", { status: 500 }],
		["an answer that is not a pull request", { status: 200, body: { message: "Accepted." } }],
		["an answer for another pull request", { status: 200, body: pullRequestJson(8, { status: "completed" }) }],
	])("reads what became of a completion answered with %s", async (_name, override) => {
		const completed = completingAfter(1);
		completed.overrides?.push({ match: (request) => isPullRequest(request, "PATCH"), ...override });
		// The request reached Azure DevOps all the same.
		const reached = vi.fn(completed.onComplete!);
		completed.overrides?.unshift({
			match: (request) => {
				if (isPullRequest(request, "PATCH")) reached(completed.pullRequests[0]!, {});
				return false;
			},
		});
		const { result, requests } = await merge(completed);
		expect(result).toEqual(MERGED);
		expect(reached).toHaveBeenCalledTimes(1);
		expect(completions(requests)).toHaveLength(1);

		vi.restoreAllMocks();
		vi.mocked(sleep).mockClear();
		// It did not reach Azure DevOps, or did nothing there: the outcome is not known, and it is not asked again.
		const lost = await merge({
			pullRequests: [pullRequestJson(7)],
			overrides: [{ match: (request) => isPullRequest(request, "PATCH"), ...override }],
		});
		expect(lost.result).toEqual({ ok: false, reason: "failed" });
		expect(completions(lost.requests)).toHaveLength(1);
		expect(waits()).toEqual(AZURE_DEVOPS_COMPLETION_POLL_DELAYS_MS);
	});

	it("waits once for branches Azure DevOps is still merging", async () => {
		for (const mergeStatus of ["queued", "notSet"]) {
			const state: FakeAzureDevOps = { pullRequests: [pullRequestJson(7, { mergeStatus })] };
			vi.mocked(sleep).mockImplementationOnce(async () => {
				Object.assign(state.pullRequests[0]!, { mergeStatus: "succeeded" });
			});
			const { result, requests } = await merge(state);
			expect(result, mergeStatus).toEqual(MERGED);
			expect(requests.map(sent)).toEqual([
				`GET ${PULL_REQUEST}`,
				`GET ${PULL_REQUEST}`,
				`GET ${EVALUATIONS}`,
				`PATCH ${PULL_REQUEST}`,
			]);
			expect(waits()).toEqual([AZURE_DEVOPS_MERGEABILITY_RETRY_DELAY_MS]);
			vi.restoreAllMocks();
			vi.mocked(sleep).mockClear();
		}

		// Still not known after the wait: not completed on a guess.
		const unknown = await merge({ pullRequests: [pullRequestJson(7, { mergeStatus: "queued" })] });
		expect(unknown.result).toEqual({ ok: false, reason: "blocked" });
		expect(unknown.requests.map(sent)).toEqual([`GET ${PULL_REQUEST}`, `GET ${PULL_REQUEST}`]);
		vi.restoreAllMocks();

		// The head moved during the wait.
		const moved: FakeAzureDevOps = { pullRequests: [pullRequestJson(7, { mergeStatus: "queued" })] };
		vi.mocked(sleep).mockImplementationOnce(async () => {
			Object.assign(moved.pullRequests[0]!, { lastMergeSourceCommit: { commitId: OTHER_HEAD } });
		});
		const after = await merge(moved);
		expect(after.result).toEqual({ ok: false, reason: "head_moved" });
		expect(completions(after.requests)).toEqual([]);
	});

	it.each<{ name: string; pullRequest?: Record<string, unknown>; evaluations?: unknown[]; reason: string }>([
		{ name: "completed already", pullRequest: { status: "completed" }, reason: "not_open" },
		{ name: "abandoned", pullRequest: { status: "abandoned" }, reason: "not_open" },
		{
			name: "on another head",
			pullRequest: { lastMergeSourceCommit: { commitId: OTHER_HEAD } },
			reason: "head_moved",
		},
		{ name: "without a head", pullRequest: { lastMergeSourceCommit: undefined }, reason: "head_moved" },
		{ name: "a draft", pullRequest: { isDraft: true }, reason: "blocked" },
		{
			name: "from a fork",
			pullRequest: { forkSource: { repository: { id: OTHER_ID, name: "Api.fork" } } },
			reason: "blocked",
		},
		{ name: "in conflict", pullRequest: { mergeStatus: "conflicts" }, reason: "blocked" },
		{ name: "refused by policy before", pullRequest: { mergeStatus: "rejectedByPolicy" }, reason: "blocked" },
		{ name: "short of reviewers", evaluations: [evaluation("minimumReviewers", "queued")], reason: "blocked" },
		{ name: "failing a required build", evaluations: [evaluation("build", "rejected")], reason: "blocked" },
		{ name: "waiting on a required status", evaluations: [evaluation("status", "running")], reason: "blocked" },
		{
			name: "under a policy status not understood",
			evaluations: [evaluation("comments", "deferred")],
			reason: "blocked",
		},
		{
			name: "on a branch that does not allow the strategy",
			evaluations: [evaluation("mergeStrategy", "queued", { settings: { allowNoFastForward: true } })],
			reason: "method_not_allowed",
		},
		{
			// The strategy is refused before the policies: another strategy would not complete it either, yet.
			name: "on a branch that does not allow the strategy, with a policy unmet",
			evaluations: [
				evaluation("build", "rejected"),
				evaluation("mergeStrategy", "queued", { settings: { useSquashMerge: false } }),
			],
			reason: "method_not_allowed",
		},
		{
			name: "under a merge strategy policy that cannot be read",
			evaluations: [evaluation("mergeStrategy", "queued", { settings: { strategy: "squash" } })],
			reason: "failed",
		},
	])("does not complete a pull request that is $name", async ({ pullRequest, evaluations, reason }) => {
		const { result, requests } = await merge({
			pullRequests: [pullRequestJson(7, pullRequest)],
			...(evaluations === undefined ? {} : { evaluations: { 7: evaluations } }),
		});
		expect(result).toEqual({ ok: false, reason });
		expect(completions(requests)).toEqual([]);
	});

	it.each([
		[{ status: 500 }, "failed"],
		[{ error: true as const }, "failed"],
		[{ status: 404 }, "failed"],
		[{ status: 401 }, "not_authenticated"],
		[{ status: 200, body: { count: 0 } }, "failed"],
	])("does not complete a pull request whose policies answer %j", async (override, reason) => {
		const { result, requests } = await merge({
			pullRequests: [pullRequestJson(7)],
			overrides: [{ match: isEvaluations, ...override }],
		});
		expect(result).toEqual({ ok: false, reason });
		expect(completions(requests)).toEqual([]);
	});

	it.each([
		[{ status: 404 }, "not_open"],
		[{ status: 401 }, "not_authenticated"],
		[{ status: 403 }, "not_authenticated"],
		[{ status: 429 }, "failed"],
		[{ status: 500 }, "failed"],
		[{ error: true as const }, "failed"],
		[{ status: 200, body: pullRequestJson(8) }, "failed"],
		[{ status: 200, body: { pullRequestId: 7 } }, "failed"],
	])("does not complete a pull request it reads as %j", async (override, reason) => {
		const { result, requests } = await merge({
			pullRequests: [pullRequestJson(7)],
			overrides: [{ match: (request) => isPullRequest(request), ...override }],
		});
		expect(result).toEqual({ ok: false, reason });
		// Nothing further is read of it, and nothing is asked.
		expect(requests.filter(isEvaluations)).toEqual([]);
		expect(completions(requests)).toEqual([]);
	});

	it.each([
		[{ status: 403 }, "not_permitted"],
		[{ status: 401 }, "not_permitted"],
		[{ status: 400 }, "blocked"],
		[{ status: 409 }, "blocked"],
		[{ status: 404 }, "blocked"],
	])("says a completion Azure DevOps refuses with %j is %s", async (override, reason) => {
		const { result, requests } = await merge({
			pullRequests: [pullRequestJson(7)],
			overrides: [
				{
					match: (request) => isPullRequest(request, "PATCH"),
					body: { message: "TF401181: The pull request cannot be edited due to its state." },
					...override,
				},
			],
		});
		expect(result).toEqual({ ok: false, reason });
		// Refused is refused: not asked again, and not waited on.
		expect(completions(requests)).toHaveLength(1);
		expect(waits()).toEqual([]);
	});

	it("says what changed when Azure DevOps refuses a completion", async () => {
		for (const [change, reason] of [
			[{ lastMergeSourceCommit: { commitId: OTHER_HEAD } }, "head_moved"],
			[{ status: "abandoned" }, "not_open"],
			[{ status: "completed" }, "not_open"],
		] as const) {
			const state: FakeAzureDevOps = { pullRequests: [pullRequestJson(7)] };
			state.overrides = [
				{
					match: (request) => {
						if (!isPullRequest(request, "PATCH")) return false;
						// Someone pushed, or closed it, between the read and the completion.
						Object.assign(state.pullRequests[0]!, change);
						return true;
					},
					status: 409,
				},
			];
			const { result, requests } = await merge(state);
			expect(result, JSON.stringify(change)).toEqual({ ok: false, reason });
			expect(requests.map(sent)).toEqual([
				`GET ${PULL_REQUEST}`,
				`GET ${EVALUATIONS}`,
				`PATCH ${PULL_REQUEST}`,
				`GET ${PULL_REQUEST}`,
			]);
			vi.restoreAllMocks();
		}
	});

	it("does not wait on a completion Azure DevOps turned away unread", async () => {
		const { result, requests } = await merge({
			pullRequests: [pullRequestJson(7)],
			overrides: [{ match: (request) => isPullRequest(request, "PATCH"), status: 429 }],
		});
		expect(result).toEqual({ ok: false, reason: "failed" });
		expect(completions(requests)).toHaveLength(1);
		expect(waits()).toEqual([]);
	});

	it("refuses a request it could not make, without asking Azure DevOps anything", async () => {
		const requests = installFakeAzureDevOps({ pullRequests: [pullRequestJson(7)] });
		const cwd = azureRepository();
		const request = { cwd, number: 7, headRefOid: HEAD, method: "squash" };
		for (const [overrides, reason] of [
			[{ method: "fast_forward" }, "method_not_allowed"],
			[{ method: "" }, "method_not_allowed"],
			[{ method: "SQUASH" }, "method_not_allowed"],
			[{ number: 0 }, "failed"],
			[{ number: 1.5 }, "failed"],
			[{ number: 2_147_483_648 }, "failed"],
			[{ headRefOid: "abc" }, "failed"],
			[{ headRefOid: `${HEAD}0` }, "failed"],
		] as const) {
			expect(await mergePullRequestWithAzureDevOps({ ...request, ...overrides }), JSON.stringify(overrides)).toEqual(
				{
					ok: false,
					reason,
				},
			);
		}
		for (const origin of ["https://github.com/Owner/Repo.git", "/srv/git/api.git"]) {
			expect(await mergePullRequestWithAzureDevOps({ ...request, cwd: azureRepository(origin) })).toEqual({
				ok: false,
				reason: "unsupported_repository",
			});
		}
		vi.stubEnv("VOLT_ADO_PAT", "");
		expect(await mergePullRequestWithAzureDevOps(request)).toEqual({ ok: false, reason: "not_authenticated" });
		expect(requests).toEqual([]);
	});

	it("stops when cancelled before asking, and not after", async () => {
		const before = new AbortController();
		before.abort();
		const unasked = await merge({ pullRequests: [pullRequestJson(7)] }, { signal: before.signal });
		expect(unasked.result).toEqual({ ok: false, reason: "cancelled" });
		expect(unasked.requests).toEqual([]);
		vi.restoreAllMocks();

		// Cancelled while the policies are read: nothing was asked, so nothing happened.
		const during = new AbortController();
		const reading = await merge(
			{
				pullRequests: [pullRequestJson(7)],
				overrides: [
					{
						match: (request) => {
							if (isEvaluations(request)) during.abort();
							return false;
						},
					},
				],
			},
			{ signal: during.signal },
		);
		expect(reading.result).toEqual({ ok: false, reason: "cancelled" });
		expect(completions(reading.requests)).toEqual([]);
		vi.restoreAllMocks();

		// Cancelled once Azure DevOps was asked: its answer is still read, because the merge may have happened.
		const after = new AbortController();
		const state = completingAfter(1);
		state.overrides?.push({
			match: (request) => {
				if (isPullRequest(request, "PATCH")) after.abort();
				return false;
			},
		});
		const asked = await merge(state, { signal: after.signal });
		expect(asked.result).toEqual(MERGED);
		expect(completions(asked.requests)).toHaveLength(1);
		vi.restoreAllMocks();

		// Whatever goes wrong once it was asked is not a cancellation either: the outcome is not known.
		const broken = new AbortController();
		const unsettled = completingAfter(Number.POSITIVE_INFINITY);
		unsettled.overrides?.push({
			match: (request) => {
				if (isPullRequest(request, "PATCH")) broken.abort();
				return false;
			},
		});
		vi.mocked(sleep).mockRejectedValueOnce(new Error("Aborted"));
		const lost = await merge(unsettled, { signal: broken.signal });
		expect(lost.result).toEqual({ ok: false, reason: "failed" });
	});
});
