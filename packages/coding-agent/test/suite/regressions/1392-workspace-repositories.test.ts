import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IrohRemoteAuditLogger } from "../../../src/core/remote/iroh/audit.ts";
import { createEmptyIrohRemoteHostState } from "../../../src/core/remote/iroh/state.ts";
import { IrohRemoteHostStateManager } from "../../../src/core/remote/iroh/state-manager.ts";
import { PrReviewCheckoutManager } from "../../../src/daemon/pr-review-checkout.ts";
import { WorktreeManager } from "../../../src/daemon/worktree-manager.ts";

const GITHUB = {
	name: "GitHub",
	terms: {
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
	},
};
const AZURE_DEVOPS = {
	name: "Azure DevOps",
	terms: {
		...GITHUB.terms,
		pullRequestPrefix: "!",
		open: "Active",
		check: "Policy",
		checks: "Policies",
		merge: "Complete",
		merged: "Completed",
		issue: "Work Item",
		issues: "Work Items",
	},
};

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	vi.unstubAllEnvs();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function git(cwd: string, ...args: string[]): void {
	execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, stdio: ["ignore", "ignore", "pipe"] });
}

/** A checkout on an unborn `main` at `path` with the given remotes. */
function checkout(path: string, remotes: Record<string, string> = {}): string {
	mkdirSync(path, { recursive: true });
	git(path, "init", "-q", "-b", "main");
	for (const [name, url] of Object.entries(remotes)) git(path, "remote", "add", name, url);
	return path;
}

/** A linked worktree of `source` at `path`; `source` gets the commit a worktree needs. */
function linkedWorktree(source: string, path: string, branch: string): void {
	writeFileSync(join(source, "file.txt"), "content\n");
	git(source, "add", "file.txt");
	git(
		source,
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.test",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-qm",
		"base",
	);
	git(source, "worktree", "add", "-q", "-b", branch, path);
}

/** A registered workspace on an empty folder, with no global Git configuration to rewrite its remotes. */
function fixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "volt-repositories-")));
	const home = join(root, "home");
	mkdirSync(home);
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
	vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
	const path = join(root, "workspace");
	mkdirSync(path);
	const workspace = { name: "projects", path };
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
		root,
		path,
		workspace,
		manager,
		authority,
		abort: () => controller.abort(),
		revoke: () => {
			active = false;
		},
	};
}

// Regression: #1392
describe("PrReviewCheckoutManager.listRepositories", () => {
	it("lists the code-host checkouts in a workspace's first-level folders, by name, from Git configuration alone", async () => {
		const f = fixture();
		checkout(join(f.path, "web"), { origin: "git@github.com:Owner/Web.git" });
		checkout(join(f.path, "api"), {
			upstream: "https://github.com/other/api.git",
			origin: "https://github.com/Owner/Api.git",
		});
		checkout(join(f.path, "payments"), { origin: "https://dev.azure.com/Contoso/Payments/_git/Api" });
		// Not checkouts on a code host: no Git, no remote, a remote no provider serves, or an ambiguous choice.
		mkdirSync(join(f.path, "notes"));
		checkout(join(f.path, "scratch"));
		checkout(join(f.path, "mirror"), { origin: "/srv/git/mirror.git" });
		checkout(join(f.path, "forks"), { a: "https://github.com/a/r.git", b: "https://github.com/b/r.git" });
		// Out of reach: hidden, below the first level, or reached through a link.
		checkout(join(f.path, ".cache"), { origin: "https://github.com/owner/hidden.git" });
		checkout(join(f.path, "group", "nested"), { origin: "https://github.com/owner/nested.git" });
		checkout(join(f.root, "elsewhere"), { origin: "https://github.com/owner/elsewhere.git" });
		symlinkSync(join(f.root, "elsewhere"), join(f.path, "linked"), "dir");

		expect(await f.manager.listRepositories(f.workspace, f.authority)).toEqual({
			workspaceName: "projects",
			repositories: [
				{
					workingDirectory: "api",
					provider: "github",
					codeHost: GITHUB,
					repository: "owner/api",
					capabilities: { pullRequests: true, issues: true },
				},
				{
					workingDirectory: "payments",
					provider: "azure-devops",
					codeHost: AZURE_DEVOPS,
					repository: "contoso/payments/api",
					capabilities: { pullRequests: true, issues: false },
				},
				{
					workingDirectory: "web",
					provider: "github",
					codeHost: GITHUB,
					repository: "owner/web",
					capabilities: { pullRequests: true, issues: true },
				},
			],
			truncated: false,
		});
	});

	it("lists a repository checked out more than once by its main checkout, not by a linked worktree or a later clone", async () => {
		const f = fixture();
		// The linked worktree and a second clone both sort before or after the main checkout.
		const main = checkout(join(f.path, "volt"), { origin: "https://github.com/owner/volt.git" });
		linkedWorktree(main, join(f.path, "a-review"), "review");
		checkout(join(f.path, "volt-copy"), { origin: "git@github.com:Owner/Volt.git" });

		const listed = await f.manager.listRepositories(f.workspace, f.authority);

		expect(listed.repositories.map((repository) => [repository.workingDirectory, repository.repository])).toEqual([
			["volt", "owner/volt"],
		]);
	});

	it("lists a repository only a linked worktree checks out", async () => {
		const f = fixture();
		const main = checkout(join(f.root, "outside"), { origin: "https://github.com/owner/volt.git" });
		linkedWorktree(main, join(f.path, "review"), "review");

		const listed = await f.manager.listRepositories(f.workspace, f.authority);

		expect(listed.repositories.map((repository) => repository.workingDirectory)).toEqual(["review"]);
	});

	it("lists a workspace that is itself a checkout first, and by its root over a folder of the same repository", async () => {
		const f = fixture();
		checkout(f.path, { origin: "https://github.com/owner/mono.git" });
		checkout(join(f.path, "vendor"), { origin: "https://github.com/owner/mono.git" });
		checkout(join(f.path, "addon"), { origin: "https://github.com/owner/addon.git" });
		// A folder of the root checkout is served by the root's entry.
		mkdirSync(join(f.path, "packages"));

		const listed = await f.manager.listRepositories(f.workspace, f.authority);

		expect(listed.repositories.map((repository) => [repository.workingDirectory, repository.repository])).toEqual([
			[undefined, "owner/mono"],
			["addon", "owner/addon"],
		]);
		expect(listed.repositories[0]).not.toHaveProperty("workingDirectory");
	});

	it("examines a bounded number of folders and says when the workspace has more", async () => {
		const f = fixture();
		for (let index = 0; index < 64; index++) mkdirSync(join(f.path, `folder-${String(index).padStart(2, "0")}`));
		checkout(join(f.path, "aaa"), { origin: "https://github.com/owner/first.git" });
		const within = await f.manager.listRepositories(f.workspace, f.authority);
		expect(within).toMatchObject({ repositories: [{ workingDirectory: "aaa" }], truncated: true });

		// The 66th folder by name is past the bound.
		checkout(join(f.path, "zzz"), { origin: "https://github.com/owner/last.git" });
		const beyond = await f.manager.listRepositories(f.workspace, f.authority);
		expect(beyond.repositories.map((repository) => repository.workingDirectory)).toEqual(["aaa"]);
		expect(beyond.truncated).toBe(true);
	});

	it("answers no repositories for a workspace without any, and fails for one it cannot read", async () => {
		const f = fixture();
		mkdirSync(join(f.path, "notes"));
		expect(await f.manager.listRepositories(f.workspace, f.authority)).toEqual({
			workspaceName: "projects",
			repositories: [],
			truncated: false,
		});

		rmSync(f.path, { recursive: true });
		await expect(f.manager.listRepositories(f.workspace, f.authority)).rejects.toThrow("review_preparation_failed");
	});

	it("checks its authority before reading and before answering, and stops when cancelled", async () => {
		const revokedFirst = fixture();
		checkout(join(revokedFirst.path, "app"), { origin: "https://github.com/owner/app.git" });
		revokedFirst.revoke();
		await expect(
			revokedFirst.manager.listRepositories(revokedFirst.workspace, revokedFirst.authority),
		).rejects.toThrow("revoked");

		const cancelled = fixture();
		checkout(join(cancelled.path, "app"), { origin: "https://github.com/owner/app.git" });
		cancelled.abort();
		await expect(cancelled.manager.listRepositories(cancelled.workspace, cancelled.authority)).rejects.toThrow();
	});
});
