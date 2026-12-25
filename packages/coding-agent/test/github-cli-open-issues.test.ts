import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type GitHubCliResult, runGitHubCli } from "../src/core/code-host/github-cli.ts";
import { listOpenIssuesWithGitHubCli } from "../src/core/code-host/github-cli-open-issues.ts";
import { githubCliCodeHostProvider } from "../src/core/code-host/github-cli-provider.ts";

vi.mock("../src/core/code-host/github-cli.ts", () => ({ runGitHubCli: vi.fn() }));

const roots: string[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
	vi.mocked(runGitHubCli).mockReset();
});

function git(cwd: string, ...args: string[]): void {
	execFileSync("git", args, { cwd, stdio: ["ignore", "ignore", "pipe"] });
}

/** A repository on an unborn `main` with the given remotes, and no global Git configuration. */
function repository(remotes: Record<string, string>, trackingRemote?: string): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "volt-open-issues-")));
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

/** An open issue with nothing said about it beyond what every issue has. */
function item(number: number, overrides: Record<string, unknown> = {}, base = "https://github.com/owner/repo") {
	return {
		number,
		title: `Issue ${number}`,
		url: `${base}/issues/${number}`,
		updatedAt: "2026-11-20T10:00:00Z",
		viewerDidAuthor: false,
		author: { login: "octocat" },
		labels: { nodes: [] },
		assignees: { nodes: [] },
		comments: { totalCount: 0 },
		...overrides,
	};
}

/** The plain listing of {@link item}. */
function listed(number: number, overrides: Record<string, unknown> = {}) {
	return {
		number,
		title: `Issue ${number}`,
		url: `https://github.com/owner/repo/issues/${number}`,
		author: "octocat",
		updatedAt: Date.parse("2026-11-20T10:00:00Z"),
		labels: [],
		assignees: [],
		commentCount: 0,
		viewerIsAuthor: false,
		viewerIsAssigned: false,
		...overrides,
	};
}

function answer(
	nodes: unknown,
	overrides: { totalCount?: unknown; viewer?: unknown; repository?: unknown; hasIssuesEnabled?: unknown } = {},
) {
	return {
		data: {
			viewer: "viewer" in overrides ? overrides.viewer : { login: "Hubot" },
			repository:
				"repository" in overrides
					? overrides.repository
					: {
							hasIssuesEnabled: "hasIssuesEnabled" in overrides ? overrides.hasIssuesEnabled : true,
							issues: {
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
	return listOpenIssuesWithGitHubCli({ cwd, limit: 50 });
}

/** The single listing of one issue GitHub answered `overrides` for. */
async function listOne(overrides: Record<string, unknown>, options: Parameters<typeof answer>[1] = {}) {
	const cwd = repository({ origin: "https://github.com/owner/repo.git" });
	respond([item(1, overrides)], options);
	const outcome = await list(cwd);
	if (!outcome.ok) throw new Error(`Expected a listing, got ${outcome.reason}`);
	return { outcome, issue: outcome.issues[0]! };
}

describe("listing open GitHub issues", () => {
	it("lists origin's open issues in GitHub's order, with what names each", async () => {
		const cwd = repository({
			upstream: "https://github.com/other/fork.git",
			origin: "https://github.com/Owner/Repo.git",
		});
		respond([
			item(336, {
				title: "Work shows sessions as Detached",
				url: "https://github.com/Owner/Repo/issues/336",
				viewerDidAuthor: true,
				labels: { nodes: [{ name: "bug", color: "d73a4a" }, { name: "area:chat" }] },
				assignees: { nodes: [{ login: "hubot" }, { login: "mkessler" }] },
				comments: { totalCount: 4 },
			}),
			item(12, { author: { login: "app/dependabot" }, updatedAt: "2026-11-19T08:30:00Z" }),
		]);

		const outcome = await list(cwd);

		expect(outcome).toEqual({
			ok: true,
			repository: "owner/repo",
			viewer: { login: "Hubot" },
			issues: [
				listed(336, {
					title: "Work shows sessions as Detached",
					url: "https://github.com/Owner/Repo/issues/336",
					labels: [{ name: "bug", color: "d73a4a" }, { name: "area:chat" }],
					assignees: ["hubot", "mkessler"],
					commentCount: 4,
					viewerIsAuthor: true,
					viewerIsAssigned: true,
				}),
				listed(12, { author: "app/dependabot", updatedAt: Date.parse("2026-11-19T08:30:00Z") }),
			],
			truncated: false,
			openCount: 2,
		});
	});

	it("asks for open issues by last update, and for nothing an issue says", async () => {
		const cwd = repository({ origin: "https://github.com/owner/repo.git" });
		respond([]);

		expect(await list(cwd)).toEqual({
			ok: true,
			repository: "owner/repo",
			viewer: { login: "Hubot" },
			issues: [],
			truncated: false,
			openCount: 0,
		});

		const [args, options] = vi.mocked(runGitHubCli).mock.calls[0]!;
		expect(args).toEqual(["api", "graphql", "--hostname", "github.com", "--input", "-"]);
		expect(options.cwd).toBe(cwd);
		const input = JSON.parse(options.input ?? "") as { query: string; variables: unknown };
		expect(input.variables).toEqual({ owner: "owner", name: "repo", first: 50 });
		expect(input.query).toContain(
			"issues(states: OPEN, first: $first, orderBy: { field: UPDATED_AT, direction: DESC })",
		);
		expect(input.query).toContain("hasIssuesEnabled");
		expect(input.query).toContain("labels(first: 20) { nodes { name color } }");
		// A listing names issues: their text and their comments stay on the code host.
		expect(input.query).not.toMatch(/\bbody|bodyText|bodyHTML\b/u);
		expect(input.query).toContain("comments { totalCount }");
		expect(input.query).not.toMatch(/comments\s*\([^)]*\)\s*\{\s*nodes/u);
	});

	it("lists in the branch's tracking remote, as the pull request list does, including on GitHub Enterprise", async () => {
		const cwd = repository(
			{ origin: "https://github.com/owner/repo.git", enterprise: "git@ghe.example.com:Team/App.git" },
			"enterprise",
		);
		respond([item(3, {}, "https://ghe.example.com/team/app")]);

		const outcome = await list(cwd);

		expect(outcome).toMatchObject({ ok: true, repository: "team/app", issues: [{ number: 3 }] });
		const [args, options] = vi.mocked(runGitHubCli).mock.calls[0]!;
		expect(args).toEqual(["api", "graphql", "--hostname", "ghe.example.com", "--input", "-"]);
		expect(JSON.parse(options.input ?? "")).toMatchObject({ variables: { owner: "team", name: "app" } });
	});

	it("is the GitHub provider's issue listing", () => {
		expect(githubCliCodeHostProvider.listOpenIssues).toBe(listOpenIssuesWithGitHubCli);
	});

	it("reports more open issues than it lists as truncated, with how many are open", async () => {
		const cwd = repository({ origin: "https://github.com/owner/repo.git" });
		const nodes = Array.from({ length: 50 }, (_, index) => item(100 - index));
		respond(nodes, { totalCount: 212 });
		const truncated = await list(cwd);
		expect(truncated).toMatchObject({ ok: true, truncated: true, openCount: 212 });
		expect(truncated.ok && truncated.issues.map((issue) => issue.number)).toEqual(
			Array.from({ length: 50 }, (_, index) => 100 - index),
		);

		respond(nodes, { totalCount: 50 });
		const complete = await list(cwd);
		expect(complete).toMatchObject({ ok: true, truncated: false, openCount: 50 });
		expect(complete.ok && complete.issues).toHaveLength(50);
	});

	it("says a repository with issues turned off has them turned off", async () => {
		const cwd = repository({ origin: "https://github.com/owner/repo.git" });
		respond([], { hasIssuesEnabled: false });
		expect(await list(cwd)).toEqual({ ok: false, reason: "issues_disabled" });
	});

	it("leaves out issues it could not show, and details it cannot read", async () => {
		const cwd = repository({ origin: "https://github.com/owner/repo.git" });
		respond([
			item(20, { title: "bell\u0007title" }),
			item(19, { title: "x".repeat(513) }),
			item(18, { title: "" }),
			item(13, {
				author: null,
				updatedAt: "not a date",
				viewerDidAuthor: null,
				labels: null,
				assignees: null,
				comments: null,
			}),
			item(12, { author: { login: "line\nbreak" }, updatedAt: null, comments: { totalCount: -1 } }),
			item(11, { title: "x".repeat(512) }),
		]);

		const outcome = await list(cwd);

		expect(outcome).toEqual({
			ok: true,
			repository: "owner/repo",
			viewer: { login: "Hubot" },
			issues: [
				{ number: 13, title: "Issue 13", url: item(13).url },
				{
					number: 12,
					title: "Issue 12",
					url: item(12).url,
					labels: [],
					assignees: [],
					viewerIsAuthor: false,
					viewerIsAssigned: false,
				},
				listed(11, { title: "x".repeat(512) }),
			],
			truncated: false,
			openCount: 6,
		});
	});

	it.each([
		["another repository's issue", [item(1, { url: "https://github.com/other/repo/issues/1" })]],
		["a URL for another number", [item(1, { url: "https://github.com/owner/repo/issues/2" })]],
		["a pull request URL", [item(1, { url: "https://github.com/owner/repo/pull/1" })]],
		["an insecure URL", [item(1, { url: "http://github.com/owner/repo/issues/1" })]],
		["a URL with a query", [item(1, { url: "https://github.com/owner/repo/issues/1?x=1" })]],
		["a non-string title", [item(1, { title: 5 })]],
		["a number beyond the supported range", [item(2147483648)]],
		["a repeated number", [item(1), item(1)]],
		["more issues than requested", Array.from({ length: 51 }, (_, index) => item(index + 1))],
		["an object instead of a list", { issues: [] }],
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
		["an answer without the issues", JSON.stringify(answer([], { repository: { hasIssuesEnabled: true } }))],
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

	it("lists what GitHub answered when it withheld a field", async () => {
		const cwd = repository({ origin: "https://github.com/owner/repo.git" });
		vi.mocked(runGitHubCli).mockResolvedValueOnce(
			result({
				ok: false,
				stderr: "GraphQL: Resource not accessible by integration (repository.issues.nodes.0.assignees)",
				stdout: JSON.stringify(answer([item(4, { assignees: null })])),
			}),
		);

		const outcome = await list(cwd);

		expect(outcome).toMatchObject({ ok: true, issues: [{ number: 4, labels: [] }] });
		// Who it is assigned to was not answered, so nothing is said of the viewer either.
		expect(outcome.ok && outcome.issues[0]).not.toHaveProperty("assignees");
		expect(outcome.ok && outcome.issues[0]).not.toHaveProperty("viewerIsAssigned");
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
		expect(await listOpenIssuesWithGitHubCli({ cwd, limit: 50, signal: controller.signal })).toEqual({
			ok: false,
			reason: "cancelled",
		});
		for (const limit of [0, 101, 1.5]) {
			expect(await listOpenIssuesWithGitHubCli({ cwd, limit })).toEqual({ ok: false, reason: "provider_error" });
		}
		expect(runGitHubCli).not.toHaveBeenCalled();
	});
});

describe("what GitHub says of a listed issue", () => {
	it("uses each repository's current color for the same label, including after a refresh", async () => {
		const repo = repository({ origin: "https://github.com/owner/repo.git" });
		const fork = repository({ origin: "https://github.com/other/repo.git" });
		for (const [cwd, path, color] of [
			[repo, "owner/repo", "d73a4a"],
			[fork, "other/repo", "00BfFF"],
			[repo, "owner/repo", "123456"],
		] as const) {
			const labels = [{ name: "bug", color }];
			respond([item(1, { labels: { nodes: labels } }, `https://github.com/${path}`)]);
			expect(await list(cwd)).toMatchObject({ ok: true, repository: path, issues: [{ labels }] });
		}
		expect(runGitHubCli).toHaveBeenCalledTimes(3);
	});

	it("keeps the label without a color when GitHub omits it or returns anything but six hex digits", async () => {
		const colors = [undefined, null, 123456, "", "#abcdef", "abc", "1234567", "12345g", "abcdef\n"];
		const nodes = colors.map((color, index) => ({ name: `label-${index}`, color }));
		const { issue } = await listOne({ labels: { nodes } });
		expect(issue.labels).toStrictEqual(nodes.map(({ name }) => ({ name })));
	});

	it("names its labels once each, in GitHub's order, and only those it could show", async () => {
		const { issue } = await listOne({
			labels: {
				nodes: [
					{ name: "bug", color: "d73a4a" },
					{ name: "good first issue" },
					{ name: "bug", color: "000000" },
					{ name: "tab\there" },
					{ name: "x".repeat(129) },
					{ name: "" },
					{ name: 7 },
					null,
					{ name: "x".repeat(128) },
				],
			},
		});
		expect(issue.labels).toEqual([
			{ name: "bug", color: "d73a4a" },
			{ name: "good first issue" },
			{ name: "x".repeat(128) },
		]);
	});

	it("carries no more labels or assignees than it asked for", async () => {
		const { issue } = await listOne({
			labels: { nodes: Array.from({ length: 25 }, (_, index) => ({ name: `label-${index}` })) },
			assignees: { nodes: Array.from({ length: 12 }, (_, index) => ({ login: `user-${index}` })) },
		});
		expect(issue.labels).toHaveLength(20);
		expect(issue.assignees).toHaveLength(10);
	});

	it("says whether it is assigned to the viewer, whatever the login's case", async () => {
		expect((await listOne({ assignees: { nodes: [{ login: "HUBOT" }] } })).issue.viewerIsAssigned).toBe(true);
		expect((await listOne({ assignees: { nodes: [{ login: "hubot-2" }] } })).issue.viewerIsAssigned).toBe(false);
		expect((await listOne({ assignees: { nodes: [] } })).issue.viewerIsAssigned).toBe(false);
	});

	it("says nothing about the viewer when GitHub does not name one", async () => {
		for (const viewer of [null, {}, { login: "" }, { login: "line\nbreak" }]) {
			const { outcome, issue } = await listOne({ assignees: { nodes: [{ login: "hubot" }] } }, { viewer });
			expect(outcome).not.toHaveProperty("viewer");
			expect(issue).not.toHaveProperty("viewerIsAssigned");
			expect(issue.assignees).toEqual(["hubot"]);
		}
	});

	it("counts its comments without reading them", async () => {
		expect((await listOne({ comments: { totalCount: 37 } })).issue.commentCount).toBe(37);
		expect((await listOne({ comments: { totalCount: 1.5 } })).issue).not.toHaveProperty("commentCount");
		expect((await listOne({ comments: {} })).issue).not.toHaveProperty("commentCount");
	});
});
