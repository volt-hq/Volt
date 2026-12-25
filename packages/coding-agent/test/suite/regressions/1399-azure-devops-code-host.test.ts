import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { azureDevOpsCodeHostProvider } from "../../../src/core/code-host/azure-devops-provider.ts";
import * as azureRemote from "../../../src/core/code-host/azure-devops-remote.ts";
import type { CodeHostProvider } from "../../../src/core/code-host/index.ts";
import { assertPrReviewCheckout } from "../../../src/core/pr-review-binding.ts";
import { IrohRemoteAuditLogger } from "../../../src/core/remote/iroh/audit.ts";
import { PullRequestMergeError } from "../../../src/core/remote/iroh/pr-review-rpc.ts";
import { createEmptyIrohRemoteHostState } from "../../../src/core/remote/iroh/state.ts";
import { IrohRemoteHostStateManager } from "../../../src/core/remote/iroh/state-manager.ts";
import { PrReviewCheckoutManager } from "../../../src/daemon/pr-review-checkout.ts";
import { WorktreeManager } from "../../../src/daemon/worktree-manager.ts";
import {
	evaluation,
	type FakeAzureDevOps,
	installFakeAzureDevOps,
	OTHER,
	pullRequestJson,
	REMOTE_URL,
	REPOSITORY_PATH,
	reviewer,
	stubAzureDevOpsEnvironment,
} from "../azure-devops-fake.ts";
import { createPrReviewGitSeed } from "../pr-review-git-fixture.ts";

vi.mock("../../../src/utils/sleep.ts", () => ({ sleep: vi.fn(async () => {}) }));

let gitSeed: ReturnType<typeof createPrReviewGitSeed>;
beforeAll(() => {
	gitSeed = createPrReviewGitSeed("base\n", "head");
});
afterAll(() => gitSeed?.dispose());

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

const AZURE_DEVOPS = {
	name: "Azure DevOps",
	terms: {
		pullRequest: "Pull Request",
		pullRequests: "Pull Requests",
		pullRequestPrefix: "!",
		open: "Active",
		check: "Policy",
		checks: "Policies",
		merge: "Complete",
		merged: "Completed",
		issue: "Work Item",
		issues: "Work Items",
		issuePrefix: "#",
	},
};
const PULL_REQUEST_URL = "https://dev.azure.com/contoso/Payments/_git/Api/pullrequest/7";

/**
 * A registered workspace on the PR review seed whose `origin` is an Azure DevOps repository. With `transport`,
 * `origin` is a local repository holding the seed's `topic` branch, modelled as that Azure DevOps repository, so
 * a fetch has something to read. `provider` replaces remote-based provider selection.
 */
function fixture(options: { transport?: true; provider?: CodeHostProvider } = {}) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "volt-1399-")));
	stubAzureDevOpsEnvironment(root);
	const source = join(root, "workspace");
	const remote = join(root, "remote.git");
	const { base, head } = gitSeed.copyTo(source, remote);
	if (options.transport) {
		// Azure Repos publishes a pull request's source branch, and no ref for its head.
		git(remote, "update-ref", "refs/heads/topic", head);
		git(remote, "update-ref", "-d", "refs/pull/414/head");
		git(source, "remote", "add", "origin", remote);
		const canonicalize = azureRemote.canonicalizeAzureDevOpsRemoteUrl;
		vi.spyOn(azureRemote, "canonicalizeAzureDevOpsRemoteUrl").mockImplementation((value) =>
			canonicalize(value === remote ? REMOTE_URL : value),
		);
	} else {
		git(source, "remote", "add", "origin", REMOTE_URL);
	}
	const workspace = { name: "payments", path: source };
	const stateManager = new IrohRemoteHostStateManager({
		initialState: {
			...createEmptyIrohRemoteHostState(),
			workspaces: [workspace],
			workspaceGenerationCounter: 1,
			workspaceGenerations: [{ workspaceName: workspace.name, generation: 1 }],
		},
	});
	const audit = new IrohRemoteAuditLogger({ path: join(root, "audit.jsonl") });
	const agentDir = join(root, "agent");
	const manager = new PrReviewCheckoutManager({
		agentDir,
		stateManager,
		worktrees: new WorktreeManager({ agentDir, stateManager, auditLogger: audit }),
		...(options.provider === undefined ? {} : { provider: options.provider }),
		hasActiveSession: () => false,
	});
	const authority = { workspaceGeneration: 1, assertCurrent: () => {} };
	cleanups.push(async () => {
		await audit.flush();
		rmSync(root, { recursive: true, force: true });
	});
	return { root, source, remote, base, head, workspace, stateManager, manager, authority };
}

// Regression: #1399
describe("#1399 Azure DevOps pull requests through the daemon", () => {
	it("lists a repository's pull requests in Azure DevOps' words, each with the ways its branch lets it complete", async () => {
		const f = fixture();
		const requests = installFakeAzureDevOps({
			pullRequests: [
				pullRequestJson(8, { title: "Retry settlement webhooks", reviewers: [reviewer(OTHER, 10)] }),
				pullRequestJson(7, { title: "Ledger export" }),
			],
			evaluations: {
				8: [
					evaluation("build", "approved"),
					evaluation("mergeStrategy", "queued", { settings: { allowSquash: true } }),
				],
				7: [evaluation("minimumReviewers", "queued")],
			},
		});
		const listed = await f.manager.listPullRequests(f.workspace, {}, f.authority);
		expect(listed).toMatchObject({
			workspaceName: "payments",
			provider: "azure-devops",
			codeHost: AZURE_DEVOPS,
			repository: REPOSITORY_PATH,
			viewer: { login: "jordan@contoso.test" },
			mergeMethods: [
				{ id: "merge", label: "Merge (No Fast Forward)" },
				{ id: "squash", label: "Squash Commit" },
				{ id: "rebase", label: "Rebase and Fast-Forward" },
				{ id: "rebase_merge", label: "Semi-Linear Merge" },
			],
			pullRequests: [
				{
					number: 8,
					url: "https://dev.azure.com/contoso/Payments/_git/Api/pullrequest/8",
					reviewDecision: "approved",
					mergeState: "ready",
					mergeMethods: [{ id: "squash", label: "Squash Commit" }],
				},
				{ number: 7, url: PULL_REQUEST_URL, mergeState: "blocked", mergeBlocker: "review_required" },
			],
			truncated: false,
		});
		expect(listed.pullRequests[1]).not.toHaveProperty("mergeMethods");
		// Azure DevOps keeps no last update for a pull request: when it was opened is what there is.
		expect(listed.pullRequests.map((item) => [item.updatedAt, typeof item.createdAt])).toEqual([
			[undefined, "number"],
			[undefined, "number"],
		]);
		expect(requests.every((request) => request.method === "GET")).toBe(true);

		expect(await f.manager.listRepositories(f.workspace, f.authority)).toMatchObject({
			repositories: [
				{
					provider: "azure-devops",
					codeHost: AZURE_DEVOPS,
					repository: REPOSITORY_PATH,
					// Work items are not listed.
					capabilities: { pullRequests: true, issues: false },
				},
			],
		});
	});

	it("offers no way to merge, the list's or a pull request's own, where the provider does not merge", async () => {
		const { mergePullRequest: _mergePullRequest, ...reading } = azureDevOpsCodeHostProvider;
		const f = fixture({ provider: reading });
		installFakeAzureDevOps({
			pullRequests: [pullRequestJson(8)],
			evaluations: { 8: [evaluation("mergeStrategy", "queued", { settings: { allowSquash: true } })] },
		});
		const listed = await f.manager.listPullRequests(f.workspace, {}, f.authority);
		expect(listed).toMatchObject({ pullRequests: [{ number: 8, mergeState: "ready" }] });
		expect(listed).not.toHaveProperty("mergeMethods");
		expect(listed.pullRequests[0]).not.toHaveProperty("mergeMethods");
	});

	it("prepares a review worktree at the head of the pull request's source branch", async () => {
		const f = fixture({ transport: true });
		const state: FakeAzureDevOps = {
			pullRequests: [
				pullRequestJson(7, {
					title: "Ledger export",
					sourceRefName: "refs/heads/topic",
					lastMergeSourceCommit: { commitId: f.head },
				}),
			],
		};
		installFakeAzureDevOps(state);
		const pullRequest = {
			provider: "azure-devops",
			url: PULL_REQUEST_URL,
			number: 7,
			title: "Ledger export",
			repository: REPOSITORY_PATH,
			headRefName: "topic",
			headRefOid: f.head,
		};
		expect(await f.manager.resolve(f.workspace, { number: "7" }, f.authority)).toMatchObject({ pullRequest });

		const request = {
			sessionId: "review-one",
			number: "7",
			expectedPullRequest: { url: PULL_REQUEST_URL, headRefOid: f.head },
		};
		const prepared = await f.manager.prepare(f.workspace, request, f.authority);
		expect(prepared).toMatchObject({ workspaceName: "payments", pullRequest, disposition: "created" });
		const [record] = await f.stateManager.listWorktrees();
		expect(git(record!.path, "rev-parse", "HEAD")).toBe(f.head);
		expect(readFileSync(join(record!.path, "value.txt"), "utf8")).toBe("PR head\n");
		// The checkout the review started from is as it was, and no branch or tracking ref of its own moved.
		expect(git(f.source, "rev-parse", "HEAD")).toBe(f.base);
		expect(git(f.source, "branch", "--show-current")).toBe("main");
		expect(git(f.source, "for-each-ref", "--format=%(refname)", "refs/remotes")).toBe("");
		expect(JSON.stringify(prepared)).not.toContain(f.root);
		// What a session opened in it is bound to is a checkout this provider recognizes as its own.
		const placement = record!.prReviewLaunches![0]!.placement;
		expect(
			azureDevOpsCodeHostProvider.isCanonicalPullRequestCheckout(
				placement.pullRequest,
				placement.repositoryId,
				placement.headRepositoryId,
			),
		).toBe(true);
		await expect(assertPrReviewCheckout(placement, record!.path)).resolves.toBeUndefined();
	});

	it("does not prepare a review of a source branch that moved, or of a pull request from a fork", async () => {
		const f = fixture({ transport: true });
		const state: FakeAzureDevOps = {
			pullRequests: [
				pullRequestJson(7, { sourceRefName: "refs/heads/topic", lastMergeSourceCommit: { commitId: f.head } }),
			],
		};
		installFakeAzureDevOps(state);
		const request = {
			sessionId: "review-one",
			number: "7",
			expectedPullRequest: { url: PULL_REQUEST_URL, headRefOid: f.head },
		};
		// Pushed to since Azure DevOps last said where the pull request is: the branch is not what was listed.
		git(f.remote, "update-ref", "refs/heads/topic", f.base);
		await expect(f.manager.prepare(f.workspace, request, f.authority)).rejects.toMatchObject({
			code: "review_preparation_stale",
		});
		git(f.remote, "update-ref", "refs/heads/topic", f.head);

		// Its source branch is in the fork, which no remote of this checkout names.
		Object.assign(state.pullRequests[0]!, { forkSource: { repository: { id: "fork", name: "Api.fork" } } });
		await expect(f.manager.prepare(f.workspace, request, f.authority)).rejects.toMatchObject({
			code: "review_preparation_failed",
		});
		expect(await f.stateManager.listWorktrees()).toEqual([]);
	});

	it("completes a listed pull request on the head and by the method the device named", async () => {
		const f = fixture();
		const state: FakeAzureDevOps = { pullRequests: [pullRequestJson(7, { reviewers: [reviewer(OTHER, 10)] })] };
		const requests = installFakeAzureDevOps(state);
		const listed = await f.manager.listPullRequests(f.workspace, {}, f.authority);
		const [item] = listed.pullRequests;
		const merge = (method: string, headRefOid = item!.headRefOid!) =>
			f.manager.mergePullRequest(f.workspace, { number: String(item!.number), method, headRefOid }, f.authority);

		// A method the list did not offer.
		await expect(merge("fast_forward")).rejects.toMatchObject({ code: "pull_request_merge_method_not_allowed" });
		await expect(merge("squash", "f".repeat(40))).rejects.toMatchObject({ code: "pull_request_merge_head_moved" });
		expect(requests.filter((request) => request.method !== "GET")).toEqual([]);

		expect(await merge(listed.mergeMethods![1]!.id)).toEqual({
			workspaceName: "payments",
			repository: REPOSITORY_PATH,
			number: 7,
			merged: true,
		});
		expect(requests.filter((request) => request.method !== "GET").map((request) => request.body)).toEqual([
			{
				status: "completed",
				lastMergeSourceCommit: { commitId: item!.headRefOid },
				completionOptions: { mergeStrategy: "squash", bypassPolicy: false },
			},
		]);
		// Completed: no longer listed, and not completed twice.
		expect((await f.manager.listPullRequests(f.workspace, {}, f.authority)).pullRequests).toEqual([]);
		const again = await merge("squash").catch((error: unknown) => error);
		expect(again).toBeInstanceOf(PullRequestMergeError);
		expect(again).toMatchObject({ code: "pull_request_merge_not_open" });
	});
});
