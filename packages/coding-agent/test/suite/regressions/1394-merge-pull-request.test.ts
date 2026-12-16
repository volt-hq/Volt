import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	REMOTE_ACCESS_PRESET_CAPABILITIES,
	REMOTE_CAPABILITIES,
	RPC_PULL_REQUEST_MERGE_ERROR_CODES,
} from "@hansjm10/volt-protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { azureDevOpsCodeHostProvider } from "../../../src/core/code-host/azure-devops-provider.ts";
import {
	type CodeHostProvider,
	type CodeHostPullRequestMergeFailure,
	type CodeHostPullRequestMergeResult,
	githubCliCodeHostProvider,
} from "../../../src/core/code-host/index.ts";
import { createBuiltinIntents } from "../../../src/core/protocol/intents/builtin.ts";
import { getIrohRemoteStreamCapability } from "../../../src/core/remote/iroh/access-grant.ts";
import { IrohRemoteAuditLogger } from "../../../src/core/remote/iroh/audit.ts";
import { PullRequestMergeError } from "../../../src/core/remote/iroh/pr-review-rpc.ts";
import { createEmptyIrohRemoteHostState } from "../../../src/core/remote/iroh/state.ts";
import { IrohRemoteHostStateManager } from "../../../src/core/remote/iroh/state-manager.ts";
import { PrReviewCheckoutManager } from "../../../src/daemon/pr-review-checkout.ts";
import { WorktreeManager } from "../../../src/daemon/worktree-manager.ts";
import { createPrReviewGitSeed } from "../pr-review-git-fixture.ts";

// Regression: #1394. A device with code host write access merges an open pull request through the host.

const HEAD = "0123456789abcdef0123456789abcdef01234567";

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

/** A registered workspace on the PR review seed; `provider` replaces remote-based provider selection. */
function fixture(provider?: CodeHostProvider) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "volt-pr-merge-")));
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
		assertCurrent: vi.fn(() => {
			if (!active) throw new Error("revoked");
		}),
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

function mergingProvider(mergePullRequest: NonNullable<CodeHostProvider["mergePullRequest"]>) {
	return { ...githubCliCodeHostProvider, mergePullRequest: vi.fn(mergePullRequest) };
}

const MERGED: CodeHostPullRequestMergeResult = { ok: true, repository: "owner/project" };
const REQUEST = { number: "414", method: "squash", headRefOid: HEAD };

/** The code a failed merge throws. */
async function failureCode(merging: Promise<unknown>): Promise<string> {
	const error = await merging.then(
		() => undefined,
		(thrown: unknown) => thrown,
	);
	expect(error).toBeInstanceOf(PullRequestMergeError);
	return (error as PullRequestMergeError).code;
}

describe("PrReviewCheckoutManager.mergePullRequest", () => {
	it("merges through the provider and remote the list resolves with, on the head the device saw", async () => {
		const f = fixture();
		execFileSync("git", ["remote", "add", "origin", "https://github.com/Owner/Project.git"], { cwd: f.source });
		const merging = vi
			.spyOn(githubCliCodeHostProvider as Required<CodeHostProvider>, "mergePullRequest")
			.mockResolvedValue(MERGED);

		const answer = await f.manager.mergePullRequest(
			f.workspace,
			{ ...REQUEST, headRefOid: HEAD.toUpperCase() },
			f.authority,
		);

		expect(answer).toEqual({ workspaceName: "project", repository: "owner/project", number: 414, merged: true });
		expect(merging).toHaveBeenCalledExactlyOnceWith({
			cwd: f.source,
			number: 414,
			method: "squash",
			headRefOid: HEAD,
			signal: f.authority.signal,
		});
	});

	it("merges in the checkout of the workspace folder the device named", async () => {
		const provider = mergingProvider(async () => MERGED);
		const f = fixture(provider);
		// A second repository in a folder of the workspace, as a multi-repository workspace has.
		const nested = join(f.source, "services", "api");
		mkdirSync(join(nested, "src"), { recursive: true });
		execFileSync("git", ["init", "-q", "-b", "main"], { cwd: nested });

		await f.manager.mergePullRequest(f.workspace, { ...REQUEST, workingDirectory: "services/api/src" }, f.authority);

		expect(provider.mergePullRequest.mock.calls[0]?.[0].cwd).toBe(nested);
	});

	it.each([
		["head_moved", "pull_request_merge_head_moved"],
		["not_open", "pull_request_merge_not_open"],
		["blocked", "pull_request_merge_blocked"],
		["method_not_allowed", "pull_request_merge_method_not_allowed"],
		["not_permitted", "pull_request_merge_not_permitted"],
		["not_authenticated", "pull_request_merge_not_authenticated"],
		["unsupported_repository", "pull_request_merge_unsupported"],
		// Neither says the pull request was left alone.
		["cancelled", "pull_request_merge_failed"],
		["failed", "pull_request_merge_failed"],
	] satisfies Array<[CodeHostPullRequestMergeFailure, string]>)(
		"maps the provider's %s to %s",
		async (reason, code) => {
			const f = fixture(mergingProvider(async () => ({ ok: false, reason })));
			expect(await failureCode(f.manager.mergePullRequest(f.workspace, REQUEST, f.authority))).toBe(code);
			expect(RPC_PULL_REQUEST_MERGE_ERROR_CODES).toContain(code);
		},
	);

	it("answers failed when the provider throws, without its message", async () => {
		const f = fixture(
			mergingProvider(async () => {
				throw new Error("gh stderr with /private/path");
			}),
		);
		const error = await f.manager
			.mergePullRequest(f.workspace, REQUEST, f.authority)
			.catch((thrown: unknown) => thrown);
		expect(error).toBeInstanceOf(PullRequestMergeError);
		expect((error as Error).message).toBe("pull_request_merge_failed");
	});

	it("answers unsupported where no provider can merge", async () => {
		// No remote names a repository on a code host.
		const none = fixture();
		expect(await failureCode(none.manager.mergePullRequest(none.workspace, REQUEST, none.authority))).toBe(
			"pull_request_merge_unsupported",
		);
		// Azure DevOps lists nothing and merges nothing yet.
		const azure = fixture(azureDevOpsCodeHostProvider);
		expect(await failureCode(azure.manager.mergePullRequest(azure.workspace, REQUEST, azure.authority))).toBe(
			"pull_request_merge_unsupported",
		);
	});

	it.each([
		{ sourceWorktreeId: "missing" },
		{ workingDirectory: "missing/folder" },
		{ workingDirectory: "../outside" },
	])("answers failed for an unusable source %j without merging", async (source) => {
		const provider = mergingProvider(async () => MERGED);
		const f = fixture(provider);
		expect(await failureCode(f.manager.mergePullRequest(f.workspace, { ...REQUEST, ...source }, f.authority))).toBe(
			"pull_request_merge_failed",
		);
		expect(provider.mergePullRequest).not.toHaveBeenCalled();
	});

	it("does not merge for a grant that is no longer current", async () => {
		const provider = mergingProvider(async () => MERGED);
		const f = fixture(provider);
		f.revoke();

		await expect(f.manager.mergePullRequest(f.workspace, REQUEST, f.authority)).rejects.toThrow("revoked");
		expect(provider.mergePullRequest).not.toHaveBeenCalled();
	});

	it("checks the grant again immediately before asking the code host", async () => {
		const provider = mergingProvider(async () => MERGED);
		const f = fixture(provider);
		// Revoked after the first check, while the source checkout is being resolved.
		let checks = 0;
		f.authority.assertCurrent.mockImplementation(() => {
			checks += 1;
			if (checks > 1) throw new Error("revoked");
		});

		await expect(f.manager.mergePullRequest(f.workspace, REQUEST, f.authority)).rejects.toThrow("revoked");
		expect(provider.mergePullRequest).not.toHaveBeenCalled();
	});

	it("reports a merge that happened even when the grant ended while the code host was merging", async () => {
		let revoke = (): void => {};
		const f = fixture(
			mergingProvider(async () => {
				revoke();
				return MERGED;
			}),
		);
		revoke = f.revoke;

		expect(await f.manager.mergePullRequest(f.workspace, REQUEST, f.authority)).toEqual({
			workspaceName: "project",
			repository: "owner/project",
			number: 414,
			merged: true,
		});
	});
});

describe("who may merge", () => {
	it("is a capability of its own, granted with coding and full access only", () => {
		expect(REMOTE_CAPABILITIES).toContain("code_host.write.v1");
		expect(REMOTE_ACCESS_PRESET_CAPABILITIES.coding).toContain("code_host.write.v1");
		expect(REMOTE_ACCESS_PRESET_CAPABILITIES.full).toContain("code_host.write.v1");
		expect(REMOTE_ACCESS_PRESET_CAPABILITIES.review).not.toContain("code_host.write.v1");
		expect(REMOTE_ACCESS_PRESET_CAPABILITIES.chat).not.toContain("code_host.write.v1");
	});

	it("gates the code host stream and the merge on that capability", () => {
		expect(getIrohRemoteStreamCapability({ mode: "workspaceManagement", purpose: "code_host" })).toBe(
			"code_host.write.v1",
		);
		expect(createBuiltinIntents().merge_pull_request.requires).toEqual(["code_host.write.v1"]);
	});
});
