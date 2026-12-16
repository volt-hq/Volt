import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type GitHubCliResult, runGitHubCli } from "../src/core/code-host/github-cli.ts";
import { listOpenPullRequestsWithGitHubCli } from "../src/core/code-host/github-cli-open-pull-requests.ts";
import { githubCliCodeHostProvider } from "../src/core/code-host/github-cli-provider.ts";
import { sleep } from "../src/utils/sleep.ts";

vi.mock("../src/core/code-host/github-cli.ts", () => ({ runGitHubCli: vi.fn() }));
vi.mock("../src/utils/sleep.ts", () => ({ sleep: vi.fn(async () => {}) }));

const roots: string[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
	vi.mocked(runGitHubCli).mockReset();
	vi.mocked(sleep).mockClear();
});

function git(cwd: string, ...args: string[]): void {
	execFileSync("git", args, { cwd, stdio: ["ignore", "ignore", "pipe"] });
}

/** A repository on an unborn `main` with the given remotes, and no global Git configuration. */
function repository(remotes: Record<string, string>, trackingRemote?: string): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "volt-open-prs-")));
	roots.push(root);
	const home = join(root, "home");
	mkdirSync(home);
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
	vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
	const cwd = join(root, "repo");
	mkdirSync(cwd);
	git(cwd, "init", "-q", "-b", "main");
	for (const [name, url] of Object.entries(remotes)) git(cwd, "remote", "add", name, url);
	if (trackingRemote) git(cwd, "config", "branch.main.remote", trackingRemote);
	return cwd;
}

function result(overrides: Partial<Omit<GitHubCliResult, "stdout">> & { stdout?: string } = {}): GitHubCliResult {
	return {
		ok: overrides.ok ?? true,
		stdout: Buffer.from(overrides.stdout ?? ""),
		stderr: overrides.stderr ?? "",
		outputLimited: overrides.outputLimited ?? false,
		timedOut: overrides.timedOut ?? false,
	};
}

/** GitHub's check counts by state, as its API lists them: every state, most at zero. */
function rollup(checkRuns: Record<string, number> = {}, statuses: Record<string, number> = {}) {
	const counts = (values: Record<string, number>) =>
		Object.entries(values).map(([state, count]) => ({ state, count }));
	const total = [...Object.values(checkRuns), ...Object.values(statuses)].reduce((sum, count) => sum + count, 0);
	return {
		contexts: {
			totalCount: total,
			checkRunCountsByState: counts({ QUEUED: 0, ...checkRuns }),
			statusContextCountsByState: counts({ EXPECTED: 0, ...statuses }),
		},
	};
}

/** A pull request GitHub would merge now, with nothing else said about it. */
function item(number: number, overrides: Record<string, unknown> = {}, base = "https://github.com/owner/repo") {
	return {
		number,
		title: `PR ${number}`,
		url: `${base}/pull/${number}`,
		isDraft: false,
		headRefName: `topic-${number}`,
		baseRefName: "main",
		updatedAt: "2026-11-20T10:00:00Z",
		author: { login: "octocat" },
		reviewDecision: null,
		mergeable: "MERGEABLE",
		mergeStateStatus: "CLEAN",
		viewerDidAuthor: false,
		reviewRequests: { nodes: [] },
		statusCheckRollup: null,
		...overrides,
	};
}

/** The plain listing of {@link item}. */
function listed(number: number, overrides: Record<string, unknown> = {}) {
	return {
		number,
		title: `PR ${number}`,
		url: `https://github.com/owner/repo/pull/${number}`,
		headRefName: `topic-${number}`,
		isDraft: false,
		author: "octocat",
		updatedAt: Date.parse("2026-11-20T10:00:00Z"),
		baseRefName: "main",
		checks: NO_CHECKS,
		mergeState: "ready",
		viewerIsAuthor: false,
		viewerReviewRequested: false,
		...overrides,
	};
}

const NO_CHECKS = {
	state: "none",
	totalCount: 0,
	passedCount: 0,
	pendingCount: 0,
	failedCount: 0,
	neutralCount: 0,
	unknownCount: 0,
};

function answer(
	nodes: unknown,
	overrides: {
		totalCount?: unknown;
		viewer?: unknown;
		viewerPermission?: unknown;
		repository?: unknown;
		/** The repository's merge settings, as GitHub names them. */
		settings?: Record<string, unknown>;
	} = {},
) {
	return {
		data: {
			viewer: "viewer" in overrides ? overrides.viewer : { login: "Hubot" },
			repository:
				"repository" in overrides
					? overrides.repository
					: {
							viewerPermission: "viewerPermission" in overrides ? overrides.viewerPermission : "WRITE",
							...overrides.settings,
							pullRequests: {
								totalCount:
									"totalCount" in overrides ? overrides.totalCount : Array.isArray(nodes) ? nodes.length : 0,
								nodes,
							},
						},
		},
	};
}

function respond(nodes: unknown, overrides: Parameters<typeof answer>[1] = {}): void {
	vi.mocked(runGitHubCli).mockResolvedValueOnce(result({ stdout: JSON.stringify(answer(nodes, overrides)) }));
}

async function list(cwd: string) {
	return listOpenPullRequestsWithGitHubCli({ cwd, limit: 50 });
}

/** The single listing of one pull request GitHub answered `overrides` for. */
async function listOne(overrides: Record<string, unknown>, options: Parameters<typeof answer>[1] = {}) {
	const cwd = repository({ origin: "https://github.com/owner/repo.git" });
	respond([item(1, overrides)], options);
	const outcome = await list(cwd);
	if (!outcome.ok) throw new Error(`Expected a listing, got ${outcome.reason}`);
	return { outcome, pullRequest: outcome.pullRequests[0]! };
}

describe("listing open GitHub pull requests", () => {
	it("lists origin's open pull requests, newest first, with what GitHub says of each", async () => {
		const cwd = repository({
			upstream: "https://github.com/other/fork.git",
			origin: "https://github.com/Owner/Repo.git",
		});
		respond([
			item(9, {
				isDraft: true,
				viewerDidAuthor: true,
				statusCheckRollup: rollup({ SUCCESS: 3, SKIPPED: 1, IN_PROGRESS: 2 }),
			}),
			item(7, {
				url: "https://github.com/Owner/Repo/pull/7",
				author: { login: "app/dependabot" },
				baseRefName: "release/1.x",
				reviewDecision: "CHANGES_REQUESTED",
				mergeStateStatus: "BLOCKED",
				reviewRequests: { nodes: [{ requestedReviewer: { __typename: "User", login: "hubot" } }] },
				statusCheckRollup: rollup({ SUCCESS: 4, FAILURE: 2 }, { SUCCESS: 1 }),
			}),
		]);

		const outcome = await list(cwd);

		expect(outcome).toEqual({
			ok: true,
			repository: "owner/repo",
			viewer: { login: "Hubot", canMerge: true },
			pullRequests: [
				listed(9, {
					isDraft: true,
					checks: {
						state: "pending",
						totalCount: 6,
						passedCount: 3,
						pendingCount: 2,
						failedCount: 0,
						neutralCount: 1,
						unknownCount: 0,
					},
					mergeState: "blocked",
					mergeBlocker: "draft",
					viewerIsAuthor: true,
				}),
				listed(7, {
					url: "https://github.com/Owner/Repo/pull/7",
					author: "app/dependabot",
					baseRefName: "release/1.x",
					checks: {
						state: "failing",
						totalCount: 7,
						passedCount: 5,
						pendingCount: 0,
						failedCount: 2,
						neutralCount: 0,
						unknownCount: 0,
					},
					reviewDecision: "changes_requested",
					mergeState: "blocked",
					mergeBlocker: "changes_requested",
					viewerReviewRequested: true,
				}),
			],
			truncated: false,
		});
		expect(runGitHubCli).toHaveBeenCalledTimes(1);
		const [args, options] = vi.mocked(runGitHubCli).mock.calls[0]!;
		expect(args).toEqual(["api", "graphql", "--hostname", "github.com", "--input", "-"]);
		expect(options.cwd).toBe(cwd);
		const input = JSON.parse(options.input ?? "") as { query: string; variables: unknown };
		// The repository travels as variables, never inside the query text.
		expect(input.variables).toEqual({ owner: "owner", name: "repo", first: 50 });
		expect(input.query).toContain("pullRequests(states: OPEN, first: $first");
		expect(input.query).not.toContain("owner/repo");
		expect(sleep).not.toHaveBeenCalled();
	});

	it("lists in the branch's tracking remote, as a numbered review resolves, including on GitHub Enterprise", async () => {
		const cwd = repository(
			{ origin: "https://github.com/owner/repo.git", enterprise: "git@ghe.example.com:Team/App.git" },
			"enterprise",
		);
		respond([item(3, {}, "https://ghe.example.com/team/app")]);

		const outcome = await list(cwd);

		expect(outcome).toMatchObject({ ok: true, repository: "team/app", pullRequests: [{ number: 3 }] });
		const [args, options] = vi.mocked(runGitHubCli).mock.calls[0]!;
		expect(args).toEqual(["api", "graphql", "--hostname", "ghe.example.com", "--input", "-"]);
		expect(JSON.parse(options.input ?? "")).toMatchObject({ variables: { owner: "team", name: "app" } });
	});

	it("is the GitHub provider's listing", () => {
		expect(githubCliCodeHostProvider.listOpenPullRequests).toBe(listOpenPullRequestsWithGitHubCli);
	});

	it("reports more open pull requests than it lists as truncated", async () => {
		const cwd = repository({ origin: "https://github.com/owner/repo.git" });
		const nodes = Array.from({ length: 50 }, (_, index) => item(100 - index));
		respond(nodes, { totalCount: 51 });
		const truncated = await list(cwd);
		expect(truncated).toMatchObject({ ok: true, truncated: true });
		expect(truncated.ok && truncated.pullRequests.map((pullRequest) => pullRequest.number)).toEqual(
			Array.from({ length: 50 }, (_, index) => 100 - index),
		);

		respond(nodes, { totalCount: 50 });
		const complete = await list(cwd);
		expect(complete).toMatchObject({ ok: true, truncated: false });
		expect(complete.ok && complete.pullRequests).toHaveLength(50);
	});

	it("leaves out pull requests a review could not check out or show, and details it cannot read", async () => {
		const cwd = repository({ origin: "https://github.com/owner/repo.git" });
		respond([
			item(20, { title: "bell\u0007title" }),
			item(19, { title: "x".repeat(513) }),
			item(18, { title: "" }),
			item(17, { headRefName: "bad..ref" }),
			item(16, { headRefName: "-option" }),
			item(15, { headRefName: "topic.lock" }),
			item(14, { headRefName: "with space" }),
			item(13, {
				author: null,
				updatedAt: "not a date",
				baseRefName: "line\nbreak",
				reviewDecision: "SOMETHING_NEW",
				viewerDidAuthor: null,
				reviewRequests: null,
				statusCheckRollup: { contexts: { totalCount: "many" } },
			}),
			item(12, { author: { login: "line\nbreak" }, updatedAt: null, baseRefName: null }),
			item(11, { title: "x".repeat(512) }),
		]);

		const outcome = await list(cwd);

		expect(outcome).toEqual({
			ok: true,
			repository: "owner/repo",
			viewer: { login: "Hubot", canMerge: true },
			pullRequests: [
				{
					number: 13,
					title: "PR 13",
					url: item(13).url,
					headRefName: "topic-13",
					isDraft: false,
					mergeState: "ready",
				},
				{
					number: 12,
					title: "PR 12",
					url: item(12).url,
					headRefName: "topic-12",
					isDraft: false,
					checks: NO_CHECKS,
					mergeState: "ready",
					viewerIsAuthor: false,
					viewerReviewRequested: false,
				},
				listed(11, { title: "x".repeat(512) }),
			],
			truncated: false,
		});
	});

	it.each([
		["another repository's pull request", [item(1, { url: "https://github.com/other/repo/pull/1" })]],
		["a URL for another number", [item(1, { url: "https://github.com/owner/repo/pull/2" })]],
		["a non-pull-request URL", [item(1, { url: "https://github.com/owner/repo/issues/1" })]],
		["an insecure URL", [item(1, { url: "http://github.com/owner/repo/pull/1" })]],
		["a missing draft flag", [item(1, { isDraft: undefined })]],
		["a non-string title", [item(1, { title: 5 })]],
		["a non-string head branch", [item(1, { headRefName: null })]],
		["a number beyond the supported range", [item(2147483648)]],
		["a repeated number", [item(1), item(1)]],
		["more pull requests than requested", Array.from({ length: 51 }, (_, index) => item(index + 1))],
		["an object instead of a list", { pullRequests: [] }],
		["a non-object entry", [null]],
	])("fails the whole list for %s", async (_name, nodes) => {
		const cwd = repository({ origin: "https://github.com/owner/repo.git" });
		respond(nodes);
		expect(await list(cwd)).toEqual({ ok: false, reason: "invalid_response" });
	});

	it.each([
		["malformed JSON", "[{not json"],
		["a list instead of an answer", "[]"],
		["an answer without data", JSON.stringify({ errors: [] })],
		["an answer without the repository", JSON.stringify(answer([], { repository: null }))],
		["a missing total", JSON.stringify(answer([item(1)], { totalCount: undefined }))],
	])("fails the whole list for %s", async (_name, stdout) => {
		const cwd = repository({ origin: "https://github.com/owner/repo.git" });
		vi.mocked(runGitHubCli).mockResolvedValueOnce(result({ stdout }));
		expect(await list(cwd)).toEqual({ ok: false, reason: "invalid_response" });
	});

	it.each([
		[{ ok: false, stderr: "To get started with GitHub CLI, please run:  gh auth login" }, "not_authenticated"],
		[{ ok: false, stderr: "GraphQL: API rate limit exceeded for user" }, "rate_limited"],
		[{ ok: false, stderr: "dial tcp 140.82.112.6:443: connect: connection refused" }, "network"],
		[{ ok: false, timedOut: true, stderr: "GitHub CLI command timed out." }, "timeout"],
		[{ ok: false, outputLimited: true }, "output_limited"],
		[
			{
				ok: false,
				stderr: "GraphQL: Could not resolve to a Repository",
				stdout: JSON.stringify(answer([], { repository: null })),
			},
			"provider_error",
		],
	] as const)("reports gh failure %j as %s, never its text", async (failure, reason) => {
		const cwd = repository({ origin: "https://github.com/owner/repo.git" });
		vi.mocked(runGitHubCli).mockResolvedValueOnce(result(failure));
		expect(await list(cwd)).toEqual({ ok: false, reason });
	});

	it("reports a thrown gh failure as a provider error", async () => {
		const cwd = repository({ origin: "https://github.com/owner/repo.git" });
		vi.mocked(runGitHubCli).mockRejectedValueOnce(new Error("spawn failure"));
		expect(await list(cwd)).toEqual({ ok: false, reason: "provider_error" });
	});

	it.each([
		["no remote", {}],
		[
			"several remotes without origin or tracking",
			{ a: "https://github.com/a/r.git", b: "https://github.com/b/r.git" },
		],
		["a local path remote", { origin: "/srv/git/repo.git" }],
		["a credential-bearing remote", { origin: "https://user:token@github.com/owner/repo.git" }],
	])("does not list for %s", async (_name, remotes) => {
		const cwd = repository(remotes);
		expect(await list(cwd)).toEqual({ ok: false, reason: "unsupported_repository" });
		expect(runGitHubCli).not.toHaveBeenCalled();
	});

	it("does not run gh once cancelled or for an unsupported limit", async () => {
		const cwd = repository({ origin: "https://github.com/owner/repo.git" });
		const controller = new AbortController();
		controller.abort();
		expect(await listOpenPullRequestsWithGitHubCli({ cwd, limit: 50, signal: controller.signal })).toEqual({
			ok: false,
			reason: "cancelled",
		});
		for (const limit of [0, 101, 1.5]) {
			expect(await listOpenPullRequestsWithGitHubCli({ cwd, limit })).toEqual({
				ok: false,
				reason: "provider_error",
			});
		}
		expect(runGitHubCli).not.toHaveBeenCalled();
	});
});

describe("what GitHub says of a listed pull request", () => {
	it.each([
		[{ SUCCESS: 2, NEUTRAL: 1, SKIPPED: 1 }, { SUCCESS: 1 }, "passing", [3, 0, 0, 2, 0]],
		[{ SUCCESS: 2, QUEUED: 1, WAITING: 1, PENDING: 1 }, { EXPECTED: 1, PENDING: 1 }, "pending", [2, 5, 0, 0, 0]],
		[
			{ ACTION_REQUIRED: 1, CANCELLED: 1, STALE: 1, STARTUP_FAILURE: 1, TIMED_OUT: 1, IN_PROGRESS: 1 },
			{ ERROR: 1, FAILURE: 1 },
			"failing",
			[0, 1, 7, 0, 0],
		],
		// A completed run without a conclusion, or a state this host does not know, is not a pass.
		[{ SUCCESS: 2, COMPLETED: 1, BRAND_NEW: 1 }, {}, "unknown", [2, 0, 0, 0, 2]],
		[{}, {}, "none", [0, 0, 0, 0, 0]],
	] as const)("summarizes check runs %j and statuses %j as %s", async (checkRuns, statuses, state, counts) => {
		const { pullRequest } = await listOne({ statusCheckRollup: rollup(checkRuns, statuses) });
		const [passedCount, pendingCount, failedCount, neutralCount, unknownCount] = counts;
		expect(pullRequest.checks).toEqual({
			state,
			totalCount: counts.reduce<number>((sum, count) => sum + count, 0),
			passedCount,
			pendingCount,
			failedCount,
			neutralCount,
			unknownCount,
		});
	});

	it("claims no check summary for counts that do not add up", async () => {
		const incoherent = rollup({ SUCCESS: 3 });
		incoherent.contexts.totalCount = 2;
		expect((await listOne({ statusCheckRollup: incoherent })).pullRequest.checks).toBeUndefined();
	});

	it.each([
		["APPROVED", "approved"],
		["CHANGES_REQUESTED", "changes_requested"],
		["REVIEW_REQUIRED", "review_required"],
		[null, undefined],
	])("reads review decision %s as %s", async (reviewDecision, expected) => {
		expect((await listOne({ reviewDecision })).pullRequest.reviewDecision).toBe(expected);
	});

	const failing = rollup({ FAILURE: 1 });
	const pending = rollup({ IN_PROGRESS: 1 });
	it.each([
		[{ mergeStateStatus: "CLEAN" }, "ready", undefined],
		[{ mergeStateStatus: "HAS_HOOKS" }, "ready", undefined],
		// GitHub merges past a failing check that no rule requires.
		[{ mergeStateStatus: "UNSTABLE", statusCheckRollup: failing }, "ready", undefined],
		[{ isDraft: true, mergeStateStatus: "CLEAN" }, "blocked", "draft"],
		[{ isDraft: true, mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" }, "blocked", "draft"],
		[{ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }, "blocked", "conflicts"],
		[{ mergeable: "CONFLICTING", mergeStateStatus: "UNKNOWN" }, "blocked", "conflicts"],
		[{ mergeStateStatus: "BEHIND" }, "blocked", "behind"],
		[{ mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED" }, "blocked", "review_required"],
		[
			{ mergeStateStatus: "BLOCKED", reviewDecision: "CHANGES_REQUESTED", statusCheckRollup: failing },
			"blocked",
			"changes_requested",
		],
		[
			{ mergeStateStatus: "BLOCKED", reviewDecision: "APPROVED", statusCheckRollup: failing },
			"blocked",
			"checks_failing",
		],
		[{ mergeStateStatus: "BLOCKED", statusCheckRollup: pending }, "blocked", "checks_pending"],
		// Blocked by a rule the pull request does not visibly fail: no blocker is guessed.
		[{ mergeStateStatus: "BLOCKED", reviewDecision: "APPROVED" }, "blocked", undefined],
	] as const)("reads %j as merge %s by %s", async (overrides, mergeState, mergeBlocker) => {
		const { pullRequest } = await listOne(overrides);
		expect(pullRequest.mergeState).toBe(mergeState);
		expect(pullRequest.mergeBlocker).toBe(mergeBlocker);
	});

	it.each([
		["ADMIN", true],
		["MAINTAIN", true],
		["WRITE", true],
		["TRIAGE", false],
		["READ", false],
	])("lets a viewer with %s permission merge: %s", async (viewerPermission, canMerge) => {
		expect((await listOne({}, { viewerPermission })).outcome.viewer).toEqual({ login: "Hubot", canMerge });
	});

	it("leaves merge permission open for a viewer GitHub gives no permission level", async () => {
		expect((await listOne({}, { viewerPermission: null })).outcome.viewer).toEqual({ login: "Hubot" });
	});

	it("says nothing about the viewer when GitHub does not name one", async () => {
		const requested = { nodes: [{ requestedReviewer: { __typename: "User", login: "hubot" } }] };
		for (const viewer of [null, { login: "line\nbreak" }, { login: "" }]) {
			const { outcome, pullRequest } = await listOne({ reviewRequests: requested }, { viewer });
			expect(outcome.viewer).toBeUndefined();
			expect(pullRequest.viewerReviewRequested).toBeUndefined();
		}
	});

	it("counts only the viewer's own review request", async () => {
		const requests = (...reviewers: unknown[]) => ({
			nodes: reviewers.map((requestedReviewer) => ({ requestedReviewer })),
		});
		const requested = async (reviewRequests: unknown) =>
			(await listOne({ reviewRequests })).pullRequest.viewerReviewRequested;

		expect(
			await requested(requests({ __typename: "User", login: "octocat" }, { __typename: "User", login: "HUBOT" })),
		).toBe(true);
		expect(await requested(requests({ __typename: "User", login: "octocat" }))).toBe(false);
		// A team the viewer may be in has no login to match.
		expect(await requested(requests({ __typename: "Team" }, null))).toBe(false);
	});
});

describe("what a merge needs from the list", () => {
	const HEAD = "0123456789abcdef0123456789abcdef01234567";

	it("lists the commit each pull request is on, in lowercase, and none it cannot read", async () => {
		expect((await listOne({ headRefOid: HEAD.toUpperCase() })).pullRequest.headRefOid).toBe(HEAD);
		expect((await listOne({ headRefOid: "a".repeat(64) })).pullRequest.headRefOid).toBe("a".repeat(64));
		for (const headRefOid of [undefined, null, 7, "", "main", HEAD.slice(1), `${HEAD}0`, `${HEAD.slice(1)}g`]) {
			expect((await listOne({ headRefOid })).pullRequest).not.toHaveProperty("headRefOid");
		}
	});

	it("asks GitHub for each head commit and the repository's merge settings", async () => {
		await listOne({});
		const input = vi.mocked(runGitHubCli).mock.calls[0]?.[1]?.input;
		const query = (JSON.parse(String(input)) as { query: string }).query;
		for (const field of [
			"headRefOid",
			"viewerDefaultMergeMethod",
			"mergeCommitAllowed",
			"squashMergeAllowed",
			"rebaseMergeAllowed",
		]) {
			expect(query).toContain(field);
		}
	});

	it("offers the methods the repository allows, the viewer's default first", async () => {
		const methods = async (settings: Record<string, unknown>) =>
			(await listOne({}, { settings })).outcome.mergeMethods;
		const all = { mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: true };

		expect(await methods({ ...all, viewerDefaultMergeMethod: "SQUASH" })).toEqual([
			{ id: "squash", label: "Squash and Merge" },
			{ id: "merge", label: "Create a Merge Commit" },
			{ id: "rebase", label: "Rebase and Merge" },
		]);
		// Without a default, or with one the repository does not allow, GitHub's own order stands.
		for (const viewerDefaultMergeMethod of [undefined, null, "FAST_FORWARD", "SQUASH"]) {
			expect(await methods({ ...all, squashMergeAllowed: false, viewerDefaultMergeMethod })).toEqual([
				{ id: "merge", label: "Create a Merge Commit" },
				{ id: "rebase", label: "Rebase and Merge" },
			]);
		}
		expect(await methods({ mergeCommitAllowed: false, squashMergeAllowed: false, rebaseMergeAllowed: true })).toEqual(
			[{ id: "rebase", label: "Rebase and Merge" }],
		);
	});

	it("offers no method where the repository allows none, and says nothing where GitHub answered no setting", async () => {
		const none = await listOne(
			{},
			{ settings: { mergeCommitAllowed: false, squashMergeAllowed: false, rebaseMergeAllowed: false } },
		);
		expect(none.outcome.mergeMethods).toEqual([]);
		// A setting GitHub withheld is not one it allows.
		const partial = await listOne({}, { settings: { mergeCommitAllowed: null, squashMergeAllowed: true } });
		expect(partial.outcome.mergeMethods).toEqual([{ id: "squash", label: "Squash and Merge" }]);
		for (const settings of [{}, { mergeCommitAllowed: null, viewerDefaultMergeMethod: "MERGE" }]) {
			expect((await listOne({}, { settings })).outcome).not.toHaveProperty("mergeMethods");
		}
	});
});

describe("a partial or unsettled GitHub answer", () => {
	it("lists what GitHub answered when it withheld a field, without reading a withheld rollup as no checks", async () => {
		const cwd = repository({ origin: "https://github.com/owner/repo.git" });
		vi.mocked(runGitHubCli).mockResolvedValueOnce(
			result({
				ok: false,
				stderr: "gh: Resource not accessible by personal access token",
				stdout: JSON.stringify({
					...answer([item(4), item(3, { statusCheckRollup: rollup({ SUCCESS: 1 }) })]),
					errors: [{ type: "FORBIDDEN", path: ["repository", "pullRequests", "nodes", 0, "statusCheckRollup"] }],
				}),
			}),
		);

		const outcome = await list(cwd);

		expect(outcome).toMatchObject({ ok: true, pullRequests: [{ number: 4 }, { number: 3 }] });
		expect(outcome.ok && outcome.pullRequests[0]?.checks).toBeUndefined();
		expect(outcome.ok && outcome.pullRequests[1]?.checks).toMatchObject({ state: "passing", totalCount: 1 });
	});

	it("reads once more when GitHub is still computing whether a pull request can merge", async () => {
		const cwd = repository({ origin: "https://github.com/owner/repo.git" });
		respond([item(2, { mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" }), item(1)]);
		respond([item(2, { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }), item(1)]);

		const outcome = await list(cwd);

		expect(outcome).toMatchObject({
			ok: true,
			pullRequests: [{ number: 2, mergeState: "blocked", mergeBlocker: "conflicts" }, { number: 1 }],
		});
		expect(runGitHubCli).toHaveBeenCalledTimes(2);
		expect(sleep).toHaveBeenCalledTimes(1);
	});

	it("keeps the first answer when the second read fails, and reads at most twice", async () => {
		const cwd = repository({ origin: "https://github.com/owner/repo.git" });
		const unsettled = [item(2, { mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" })];
		respond(unsettled);
		vi.mocked(runGitHubCli).mockResolvedValueOnce(result({ ok: false, stderr: "API rate limit exceeded" }));
		const kept = await list(cwd);
		expect(kept).toMatchObject({ ok: true, pullRequests: [{ number: 2 }] });
		expect(kept.ok && kept.pullRequests[0]?.mergeState).toBeUndefined();

		respond(unsettled);
		respond(unsettled);
		const stillUnsettled = await list(cwd);
		expect(stillUnsettled.ok && stillUnsettled.pullRequests[0]?.mergeState).toBeUndefined();
		expect(runGitHubCli).toHaveBeenCalledTimes(4);
	});

	it("does not read again for a draft, whose merge is blocked either way", async () => {
		const cwd = repository({ origin: "https://github.com/owner/repo.git" });
		respond([item(2, { isDraft: true, mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" })]);
		expect(await list(cwd)).toMatchObject({ ok: true, pullRequests: [{ mergeBlocker: "draft" }] });
		expect(runGitHubCli).toHaveBeenCalledTimes(1);
	});
});
