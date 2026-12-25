import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ISSUE_LIST_MAX_ITEMS, RPC_ISSUE_LIST_ERROR_CODES } from "@hansjm10/volt-protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { azureDevOpsCodeHostProvider } from "../../../src/core/code-host/azure-devops-provider.ts";
import {
	type CodeHostOpenIssueListResult,
	type CodeHostProvider,
	describeCodeHost,
	githubCliCodeHostProvider,
} from "../../../src/core/code-host/index.ts";
import { issuesQuery } from "../../../src/core/protocol/queries/definitions.ts";
import { IrohRemoteAuditLogger } from "../../../src/core/remote/iroh/audit.ts";
import { IssueListError } from "../../../src/core/remote/iroh/pr-review-rpc.ts";
import { createEmptyIrohRemoteHostState } from "../../../src/core/remote/iroh/state.ts";
import { IrohRemoteHostStateManager } from "../../../src/core/remote/iroh/state-manager.ts";
import { PrReviewCheckoutManager } from "../../../src/daemon/pr-review-checkout.ts";
import { WorktreeManager } from "../../../src/daemon/worktree-manager.ts";
import { createPrReviewGitSeed } from "../pr-review-git-fixture.ts";

let gitSeed: ReturnType<typeof createPrReviewGitSeed>;
beforeAll(() => {
	gitSeed = createPrReviewGitSeed("base\n", "head");
});
afterAll(() => gitSeed?.dispose());

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const GITHUB_TERMS = {
	pullRequest: "Pull Request",
	pullRequests: "Pull Requests",
	pullRequestPrefix: "#",
	open: "Open",
	check: "Check",
	checks: "Checks",
	merge: "Merge",
	merged: "Merged",
	issue: "Issue",
	issues: "Issues",
	issuePrefix: "#",
};

const listed: CodeHostOpenIssueListResult = {
	ok: true,
	repository: "owner/project",
	viewer: { login: "octocat", canMerge: true },
	issues: [
		{
			number: 336,
			title: "Work shows sessions as Detached",
			url: "https://github.com/owner/project/issues/336",
			author: "octocat",
			updatedAt: 1_795_168_800_000,
			labels: [{ name: "bug", color: "d73a4a" }, { name: "area:chat" }],
			assignees: ["octocat"],
			commentCount: 4,
			viewerIsAuthor: true,
			viewerIsAssigned: true,
		},
	],
	truncated: true,
	openCount: 212,
};

/** A registered workspace on the PR review seed; `provider` replaces remote-based provider selection. */
function fixture(provider?: CodeHostProvider) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "volt-issue-list-")));
	const source = join(root, "workspace");
	gitSeed.copyTo(source, join(root, "remote.git"));
	const workspace = { name: "project", path: source };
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
		...(provider === undefined ? {} : { provider }),
		hasActiveSession: () => false,
	});
	let active = true;
	const controller = new AbortController();
	const authority = {
		workspaceGeneration: 1,
		signal: controller.signal,
		assertCurrent: () => {
			if (!active) throw new Error("revoked");
		},
	};
	cleanups.push(async () => {
		await audit.flush();
		rmSync(root, { recursive: true, force: true });
	});
	return {
		source,
		workspace,
		manager,
		authority,
		revoke: () => {
			active = false;
		},
	};
}

function listingProvider(listOpenIssues: NonNullable<CodeHostProvider["listOpenIssues"]>) {
	return { ...githubCliCodeHostProvider, listOpenIssues: vi.fn(listOpenIssues) };
}

/** The code a failed listing throws. */
async function failureCode(listing: Promise<unknown>): Promise<string> {
	const error = await listing.then(
		() => undefined,
		(thrown: unknown) => thrown,
	);
	expect(error).toBeInstanceOf(IssueListError);
	return (error as IssueListError).code;
}

// Regression: #1396
describe("PrReviewCheckoutManager.listIssues", () => {
	it("lists through the provider and remote the pull request list resolves with, bounded to the protocol limit", async () => {
		const f = fixture();
		execFileSync("git", ["remote", "add", "origin", "https://github.com/Owner/Project.git"], { cwd: f.source });
		const listing = vi
			.spyOn(githubCliCodeHostProvider as Required<CodeHostProvider>, "listOpenIssues")
			.mockResolvedValue(listed);

		const answer = await f.manager.listIssues(f.workspace, {}, f.authority);

		expect(answer).toEqual({
			workspaceName: "project",
			provider: "github",
			codeHost: { name: "GitHub", terms: GITHUB_TERMS },
			repository: "owner/project",
			// Who is signed in, without what that account may do with pull requests.
			viewer: { login: "octocat" },
			issues: listed.ok ? listed.issues : [],
			truncated: true,
			openCount: 212,
		});
		expect(ISSUE_LIST_MAX_ITEMS).toBe(100);
		expect(listing).toHaveBeenCalledExactlyOnceWith({ cwd: f.source, limit: 100, signal: f.authority.signal });
	});

	it("lists the checkout a folder of the workspace is in, from that checkout's root", async () => {
		const provider = listingProvider(async () => listed);
		const f = fixture(provider);
		mkdirSync(join(f.source, "packages", "app"), { recursive: true });

		await f.manager.listIssues(f.workspace, { workingDirectory: "packages/app" }, f.authority);

		expect(provider.listOpenIssues).toHaveBeenCalledExactlyOnceWith({
			cwd: f.source,
			limit: 100,
			signal: f.authority.signal,
		});
	});

	it("leaves out a viewer and a count the provider does not give", async () => {
		const f = fixture(
			listingProvider(async () => ({ ok: true, repository: "team/app", issues: [], truncated: false })),
		);
		expect(await f.manager.listIssues(f.workspace, {}, f.authority)).toEqual({
			workspaceName: "project",
			provider: "github",
			codeHost: { name: "GitHub", terms: GITHUB_TERMS },
			repository: "team/app",
			issues: [],
			truncated: false,
		});
	});

	it("answers unsupported when no remote names a repository a provider lists", async () => {
		const f = fixture();
		expect(await failureCode(f.manager.listIssues(f.workspace, {}, f.authority))).toBe("issue_list_unsupported");
	});

	it("answers unsupported for a provider that cannot list issues", async () => {
		expect(azureDevOpsCodeHostProvider.listOpenIssues).toBeUndefined();
		const f = fixture(azureDevOpsCodeHostProvider);
		expect(await failureCode(f.manager.listIssues(f.workspace, {}, f.authority))).toBe("issue_list_unsupported");
	});

	it.each([
		["issues_disabled", "issue_list_disabled"],
		["not_authenticated", "issue_list_not_authenticated"],
		["unsupported_repository", "issue_list_unsupported"],
		["repository_ambiguous", "issue_list_unsupported"],
		["rate_limited", "issue_list_failed"],
		["network", "issue_list_failed"],
		["timeout", "issue_list_failed"],
		["output_limited", "issue_list_failed"],
		["invalid_response", "issue_list_failed"],
		["provider_error", "issue_list_failed"],
		["cancelled", "issue_list_failed"],
	] satisfies Array<[Extract<CodeHostOpenIssueListResult, { ok: false }>["reason"], string]>)(
		"maps the provider's %s to %s",
		async (reason, code) => {
			const f = fixture(listingProvider(async () => ({ ok: false, reason })));
			expect(await failureCode(f.manager.listIssues(f.workspace, {}, f.authority))).toBe(code);
			expect(RPC_ISSUE_LIST_ERROR_CODES).toContain(code);
		},
	);

	it("answers failed when the provider throws, without its message", async () => {
		const f = fixture(
			listingProvider(async () => {
				throw new Error("gh stderr with /private/path");
			}),
		);
		const error = await f.manager.listIssues(f.workspace, {}, f.authority).catch((thrown: unknown) => thrown);
		expect(error).toBeInstanceOf(IssueListError);
		expect((error as Error).message).toBe("issue_list_failed");
	});

	it.each([
		{ sourceWorktreeId: "missing" },
		{ workingDirectory: "missing/folder" },
		{ workingDirectory: "../outside" },
	])("answers failed for an unusable source %j without listing", async (request) => {
		const provider = listingProvider(async () => listed);
		const f = fixture(provider);
		expect(await failureCode(f.manager.listIssues(f.workspace, request, f.authority))).toBe("issue_list_failed");
		expect(provider.listOpenIssues).not.toHaveBeenCalled();
	});

	it("checks its authority before listing and before answering", async () => {
		const before = listingProvider(async () => listed);
		const revokedFirst = fixture(before);
		revokedFirst.revoke();
		await expect(revokedFirst.manager.listIssues(revokedFirst.workspace, {}, revokedFirst.authority)).rejects.toThrow(
			"revoked",
		);
		expect(before.listOpenIssues).not.toHaveBeenCalled();

		let revokeDuringListing = (): void => {};
		const during = fixture(
			listingProvider(async () => {
				revokeDuringListing();
				return listed;
			}),
		);
		revokeDuringListing = during.revoke;
		await expect(during.manager.listIssues(during.workspace, {}, during.authority)).rejects.toThrow("revoked");
	});
});

// Regression: #1396
describe("what a repository and its code host say about issues", () => {
	it("says per repository whether its provider lists issues", async () => {
		const f = fixture();
		execFileSync("git", ["remote", "add", "origin", "https://github.com/Owner/Project.git"], { cwd: f.source });
		const github = await f.manager.listRepositories(f.workspace, f.authority);
		expect(github.repositories.map((repository) => repository.capabilities)).toEqual([
			{ pullRequests: true, issues: true },
		]);

		execFileSync("git", ["remote", "set-url", "origin", "https://dev.azure.com/Contoso/Payments/_git/Api"], {
			cwd: f.source,
		});
		const azure = await f.manager.listRepositories(f.workspace, f.authority);
		expect(azure.repositories.map((repository) => repository.capabilities)).toEqual([
			{ pullRequests: true, issues: false },
		]);
	});

	it("names issues in each code host's own words, defaulting a term it could not show", () => {
		expect(describeCodeHost(githubCliCodeHostProvider).terms).toEqual(GITHUB_TERMS);
		expect(describeCodeHost(azureDevOpsCodeHostProvider).terms).toMatchObject({
			issue: "Work Item",
			issues: "Work Items",
			issuePrefix: "#",
		});
		expect(
			describeCodeHost({
				id: "forge",
				displayName: "Forge",
				terms: { issue: "Ticket", issues: "", issuePrefix: "T " },
			}).terms,
		).toMatchObject({ issue: "Ticket", issues: "Issues", issuePrefix: "#" });
		expect(
			describeCodeHost({ id: "forge", displayName: "Forge", terms: { issuePrefix: "T-" } }).terms.issuePrefix,
		).toBe("T-");
	});

	it("is a read any device that may observe can ask for", () => {
		expect(issuesQuery).toMatchObject({ name: "issues", scope: "host", remote: "safe" });
		expect(issuesQuery.requires).toEqual(["conversation.observe.v1"]);
	});
});
