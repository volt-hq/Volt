import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type GitHubCliResult, runGitHubCli } from "../src/core/code-host/github-cli.ts";
import { mergePullRequestWithGitHubCli } from "../src/core/code-host/github-cli-merge-pull-request.ts";
import { githubCliCodeHostProvider } from "../src/core/code-host/github-cli-provider.ts";
import { sleep } from "../src/utils/sleep.ts";

vi.mock("../src/core/code-host/github-cli.ts", () => ({ runGitHubCli: vi.fn() }));
vi.mock("../src/utils/sleep.ts", () => ({ sleep: vi.fn(async () => {}) }));

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const OTHER_HEAD = "fedcba9876543210fedcba9876543210fedcba98";

const roots: string[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
	vi.mocked(runGitHubCli).mockReset();
	vi.mocked(sleep).mockClear();
});

/** A repository on an unborn `main` with one remote, and no global Git configuration. */
function repository(origin = "https://github.com/Owner/Repo.git"): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "volt-merge-pr-")));
	roots.push(root);
	const home = join(root, "home");
	mkdirSync(home);
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
	vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
	const cwd = join(root, "repo");
	mkdirSync(cwd);
	execFileSync("git", ["init", "-q", "-b", "main"], { cwd, stdio: ["ignore", "ignore", "pipe"] });
	execFileSync("git", ["remote", "add", "origin", origin], { cwd, stdio: ["ignore", "ignore", "pipe"] });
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

/** GitHub's answer for a pull request it would merge now, by any method. */
function pullRequest(overrides: Record<string, unknown> = {}, settings: Record<string, unknown> = {}) {
	return {
		data: {
			repository: {
				mergeCommitAllowed: true,
				squashMergeAllowed: true,
				rebaseMergeAllowed: true,
				...settings,
				pullRequest: {
					id: "PR_kwDOAAAAAA",
					state: "OPEN",
					isDraft: false,
					headRefOid: HEAD,
					mergeable: "MERGEABLE",
					mergeStateStatus: "CLEAN",
					...overrides,
				},
			},
		},
	};
}

const MERGED = { data: { mergePullRequest: { pullRequest: { merged: true, state: "MERGED" } } } };

/** GitHub refusing the mutation, as `gh api graphql` reports it: a failed command with the answer on stdout. */
function refusal(type: string, message: string) {
	return result({
		ok: false,
		stderr: `gh: ${message}`,
		stdout: JSON.stringify({
			data: { mergePullRequest: null },
			errors: [{ type, path: ["mergePullRequest"], message }],
		}),
	});
}

function respond(...answers: Array<GitHubCliResult | object>): void {
	for (const answer of answers) {
		vi.mocked(runGitHubCli).mockResolvedValueOnce(
			"stdout" in answer && Buffer.isBuffer(answer.stdout)
				? (answer as GitHubCliResult)
				: result({ stdout: JSON.stringify(answer) }),
		);
	}
}

/** The GraphQL request of the nth `gh` call. */
function request(index: number): { query: string; variables: Record<string, unknown> } {
	const input = vi.mocked(runGitHubCli).mock.calls[index]?.[1]?.input;
	return JSON.parse(String(input)) as { query: string; variables: Record<string, unknown> };
}

/** The calls that asked GitHub to merge. */
function mutations(): number {
	return vi.mocked(runGitHubCli).mock.calls.filter((call) => String(call[1]?.input).includes("mergePullRequest("))
		.length;
}

async function merge(cwd: string, overrides: Partial<Parameters<typeof mergePullRequestWithGitHubCli>[0]> = {}) {
	return mergePullRequestWithGitHubCli({ cwd, number: 42, method: "squash", headRefOid: HEAD, ...overrides });
}

describe("merging a GitHub pull request", () => {
	it("merges a pull request GitHub reports ready, on the head the caller saw", async () => {
		const cwd = repository();
		respond(pullRequest(), MERGED);

		expect(await merge(cwd)).toEqual({ ok: true, repository: "owner/repo" });

		expect(runGitHubCli).toHaveBeenCalledTimes(2);
		for (const call of vi.mocked(runGitHubCli).mock.calls) {
			expect(call[0]).toEqual(["api", "graphql", "--hostname", "github.com", "--input", "-"]);
			expect(call[1]?.cwd).toBe(cwd);
		}
		expect(request(0).variables).toEqual({ owner: "owner", name: "repo", number: 42 });
		expect(request(1).query).toContain("expectedHeadOid: $head");
		expect(request(1).variables).toEqual({ id: "PR_kwDOAAAAAA", method: "SQUASH", head: HEAD });
		expect(sleep).not.toHaveBeenCalled();
	});

	it("is the GitHub provider's merge", () => {
		expect(githubCliCodeHostProvider.mergePullRequest).toBe(mergePullRequestWithGitHubCli);
	});

	it.each([
		["merge", "MERGE"],
		["squash", "SQUASH"],
		["rebase", "REBASE"],
	])("asks GitHub for its %s method", async (method, graphql) => {
		const cwd = repository();
		respond(pullRequest(), MERGED);
		expect(await merge(cwd, { method })).toMatchObject({ ok: true });
		expect(request(1).variables.method).toBe(graphql);
	});

	it("matches the head whatever its letter case, and names it to GitHub in lowercase", async () => {
		const cwd = repository();
		respond(pullRequest({ headRefOid: HEAD.toUpperCase() }), MERGED);
		expect(await merge(cwd, { headRefOid: HEAD.toUpperCase() })).toMatchObject({ ok: true });
		expect(request(1).variables.head).toBe(HEAD);
	});

	it("merges in the repository's own GitHub Enterprise host", async () => {
		const cwd = repository("git@github.example.com:Team/Service.git");
		respond(pullRequest(), MERGED);
		expect(await merge(cwd)).toEqual({ ok: true, repository: "team/service" });
		expect(vi.mocked(runGitHubCli).mock.calls.map((call) => call[0][3])).toEqual([
			"github.example.com",
			"github.example.com",
		]);
	});

	it("accepts GitHub's word that it merged in either field", async () => {
		const cwd = repository();
		respond(pullRequest(), { data: { mergePullRequest: { pullRequest: { merged: true } } } });
		expect(await merge(cwd)).toMatchObject({ ok: true });
		respond(pullRequest(), { data: { mergePullRequest: { pullRequest: { state: "MERGED" } } } });
		expect(await merge(cwd)).toMatchObject({ ok: true });
	});
});

describe("a pull request that is not merged", () => {
	/** The reason a merge fails for what GitHub read back, having never asked GitHub to merge. */
	async function unasked(read: object | GitHubCliResult, overrides: Parameters<typeof merge>[1] = {}) {
		const cwd = repository();
		respond(read);
		const outcome = await merge(cwd, overrides);
		expect(mutations()).toBe(0);
		return outcome.ok ? "merged" : outcome.reason;
	}

	it("refuses a head that moved since the caller saw it", async () => {
		expect(await unasked(pullRequest({ headRefOid: OTHER_HEAD }))).toBe("head_moved");
	});

	it.each(["MERGED", "CLOSED"])("refuses a %s pull request", async (state) => {
		expect(await unasked(pullRequest({ state }))).toBe("not_open");
	});

	it("refuses a number GitHub has no pull request for", async () => {
		expect(await unasked({ data: { repository: { squashMergeAllowed: true, pullRequest: null } } })).toBe("not_open");
	});

	it("says a closed pull request is closed before saying its head moved", async () => {
		expect(await unasked(pullRequest({ state: "MERGED", headRefOid: OTHER_HEAD }))).toBe("not_open");
	});

	it("refuses a method the repository does not allow, or does not answer for", async () => {
		expect(await unasked(pullRequest({}, { squashMergeAllowed: false }))).toBe("method_not_allowed");
		expect(await unasked(pullRequest({}, { squashMergeAllowed: null }))).toBe("method_not_allowed");
		expect(await unasked(pullRequest({}, { rebaseMergeAllowed: false }), { method: "rebase" })).toBe(
			"method_not_allowed",
		);
	});

	it("refuses a method GitHub does not have without asking it anything", async () => {
		const cwd = repository();
		for (const method of ["", "fast-forward", "SQUASH", "Squash and Merge"]) {
			expect(await merge(cwd, { method })).toEqual({ ok: false, reason: "method_not_allowed" });
		}
		expect(runGitHubCli).not.toHaveBeenCalled();
	});

	it.each([
		["a draft", { isDraft: true }],
		["conflicts", { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }],
		["a branch behind its base", { mergeStateStatus: "BEHIND" }],
		// What GitHub reports to everyone a rule stops, including an account its API would let merge past it.
		["an unmet branch rule", { mergeStateStatus: "BLOCKED" }],
	])("refuses a pull request with %s", async (_name, overrides) => {
		expect(await unasked(pullRequest(overrides))).toBe("blocked");
		expect(sleep).not.toHaveBeenCalled();
	});

	it.each(["CLEAN", "HAS_HOOKS", "UNSTABLE"])("merges a pull request GitHub reports %s", async (mergeStateStatus) => {
		const cwd = repository();
		respond(pullRequest({ mergeStateStatus }), MERGED);
		expect(await merge(cwd)).toMatchObject({ ok: true });
	});

	it("does not ask GitHub anything for a number or head it could not mean", async () => {
		const cwd = repository();
		for (const overrides of [
			{ number: 0 },
			{ number: -1 },
			{ number: 1.5 },
			{ number: Number.NaN },
			{ number: 2_147_483_648 },
			{ headRefOid: "" },
			{ headRefOid: "main" },
			{ headRefOid: HEAD.slice(1) },
			{ headRefOid: `${HEAD.slice(1)}g` },
		]) {
			expect(await merge(cwd, overrides)).toEqual({ ok: false, reason: "failed" });
		}
		expect(runGitHubCli).not.toHaveBeenCalled();
	});

	it("does not merge in a repository that is not on GitHub", async () => {
		const cwd = repository("https://dev.azure.com/contoso/payments/_git/api");
		expect(await merge(cwd)).toEqual({ ok: false, reason: "unsupported_repository" });
		expect(runGitHubCli).not.toHaveBeenCalled();
	});

	it("says the host is signed out when gh says so, and fails on any other unread answer", async () => {
		expect(
			await unasked(result({ ok: false, stderr: "gh: To get started with GitHub CLI, run: gh auth login" })),
		).toBe("not_authenticated");
		expect(await unasked(result({ ok: false, stderr: "connection reset" }))).toBe("failed");
		expect(await unasked(result({ stdout: "not json" }))).toBe("failed");
		expect(await unasked(result({ timedOut: true }))).toBe("failed");
		expect(await unasked({ data: { repository: null } })).toBe("failed");
		expect(await unasked(pullRequest({ id: "" }))).toBe("failed");
		expect(await unasked(pullRequest({ headRefOid: null }))).toBe("failed");
	});
});

describe("a pull request GitHub is still computing", () => {
	const UNSETTLED = { mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" };

	it("reads once more, and merges what the second read reports ready", async () => {
		const cwd = repository();
		respond(pullRequest(UNSETTLED), pullRequest(), MERGED);
		expect(await merge(cwd)).toMatchObject({ ok: true });
		expect(sleep).toHaveBeenCalledTimes(1);
		expect(runGitHubCli).toHaveBeenCalledTimes(3);
	});

	it("does not merge what is still unsettled on the second read", async () => {
		const cwd = repository();
		respond(pullRequest(UNSETTLED), pullRequest(UNSETTLED));
		expect(await merge(cwd)).toEqual({ ok: false, reason: "blocked" });
		expect(runGitHubCli).toHaveBeenCalledTimes(2);
		expect(mutations()).toBe(0);
	});

	it.each([
		["blocked", { mergeStateStatus: "BLOCKED" }, "blocked"],
		["closed", { state: "CLOSED" }, "not_open"],
		["on another head", { headRefOid: OTHER_HEAD }, "head_moved"],
	])("does not merge what the second read reports %s", async (_name, overrides, reason) => {
		const cwd = repository();
		respond(pullRequest(UNSETTLED), pullRequest(overrides));
		expect(await merge(cwd)).toEqual({ ok: false, reason });
		expect(mutations()).toBe(0);
	});
});

describe("GitHub's answer to the merge", () => {
	it.each(["FORBIDDEN", "INSUFFICIENT_SCOPES"])("reports %s as not permitted", async (type) => {
		const cwd = repository();
		respond(pullRequest(), refusal(type, "Resource not accessible by personal access token"));
		expect(await merge(cwd)).toEqual({ ok: false, reason: "not_permitted" });
		expect(runGitHubCli).toHaveBeenCalledTimes(2);
	});

	it("says what changed when GitHub refuses, by reading the pull request again", async () => {
		const cwd = repository();
		const refused = () => refusal("UNPROCESSABLE", "Head branch was modified. Review and try the merge again.");

		respond(pullRequest(), refused(), pullRequest({ headRefOid: OTHER_HEAD }));
		expect(await merge(cwd)).toEqual({ ok: false, reason: "head_moved" });
		respond(pullRequest(), refused(), pullRequest({ state: "MERGED" }));
		expect(await merge(cwd)).toEqual({ ok: false, reason: "not_open" });
		// Nothing changed that this host can name: a rule GitHub enforces stopped it.
		respond(pullRequest(), refused(), pullRequest());
		expect(await merge(cwd)).toEqual({ ok: false, reason: "blocked" });
		respond(pullRequest(), refused(), result({ ok: false, stderr: "connection reset" }));
		expect(await merge(cwd)).toEqual({ ok: false, reason: "blocked" });
		vi.mocked(runGitHubCli)
			.mockResolvedValueOnce(result({ stdout: JSON.stringify(pullRequest()) }))
			.mockResolvedValueOnce(refused())
			.mockRejectedValueOnce(new Error("spawn gh ENOENT"));
		expect(await merge(cwd)).toEqual({ ok: false, reason: "blocked" });
		expect(mutations()).toBe(5);
	});

	it("does not claim an outcome it was not told", async () => {
		const cwd = repository();
		for (const unknown of [
			result({ ok: false, timedOut: true }),
			result({ ok: false, stderr: "connection reset by peer" }),
			result({ ok: false, stderr: "gh: authentication token expired" }),
			result({ stdout: "" }),
			result({ stdout: "<html>502</html>" }),
			result({ stdout: JSON.stringify({ data: { mergePullRequest: null } }) }),
			result({ stdout: JSON.stringify({ data: { mergePullRequest: { pullRequest: { merged: false } } } }) }),
			result({ stdout: JSON.stringify({ data: null, errors: "malformed" }) }),
			result({ outputLimited: true, stdout: JSON.stringify(MERGED) }),
		]) {
			respond(pullRequest(), unknown);
			expect(await merge(cwd)).toEqual({ ok: false, reason: "failed" });
		}
		vi.mocked(runGitHubCli)
			.mockResolvedValueOnce(result({ stdout: JSON.stringify(pullRequest()) }))
			.mockRejectedValueOnce(new Error("spawn gh ENOENT"));
		expect(await merge(cwd)).toEqual({ ok: false, reason: "failed" });
	});

	it("reports a merge GitHub confirmed even when the command also reported an error", async () => {
		const cwd = repository();
		respond(
			pullRequest(),
			result({
				ok: false,
				stdout: JSON.stringify({ ...MERGED, errors: [{ type: "SERVICE_UNAVAILABLE", path: ["viewer"] }] }),
			}),
		);
		expect(await merge(cwd)).toEqual({ ok: true, repository: "owner/repo" });
	});
});

describe("cancelling a merge", () => {
	it("can stop the reads, and cannot stop GitHub once asked to merge", async () => {
		const cwd = repository();
		const controller = new AbortController();
		respond(pullRequest(), MERGED);

		expect(await merge(cwd, { signal: controller.signal })).toMatchObject({ ok: true });

		const [read, mutation] = vi.mocked(runGitHubCli).mock.calls;
		expect(read?.[1]?.signal).toBe(controller.signal);
		expect(mutation?.[1]).not.toHaveProperty("signal");
	});

	it("does not ask GitHub to merge once cancelled", async () => {
		const cwd = repository();
		const controller = new AbortController();
		vi.mocked(runGitHubCli).mockImplementationOnce(async () => {
			controller.abort();
			return result({ stdout: JSON.stringify(pullRequest()) });
		});

		expect(await merge(cwd, { signal: controller.signal })).toEqual({ ok: false, reason: "cancelled" });
		expect(runGitHubCli).toHaveBeenCalledTimes(1);
	});

	it("does not call a merge cancelled once GitHub was asked", async () => {
		const cwd = repository();
		const controller = new AbortController();
		vi.mocked(runGitHubCli)
			.mockResolvedValueOnce(result({ stdout: JSON.stringify(pullRequest()) }))
			.mockImplementationOnce(async () => {
				controller.abort();
				throw new Error("gh exited");
			});

		expect(await merge(cwd, { signal: controller.signal })).toEqual({ ok: false, reason: "failed" });
	});
});
