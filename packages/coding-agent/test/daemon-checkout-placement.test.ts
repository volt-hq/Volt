import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PrReviewLaunch, PrReviewPlacement } from "../src/core/pr-review-placement.ts";
import type { IrohRemoteWorkspaceWorktree } from "../src/core/remote/iroh/state.ts";
import { currentCheckoutReview, resolveCheckoutPlacement } from "../src/daemon/checkout-placement.ts";

describe("worker checkout placement", () => {
	it("uses the stored home and accepts managed moves only in its repository", async ({ onTestFinished }) => {
		const root = realpathSync.native(mkdtempSync(join(tmpdir(), "volt-checkout-")));
		onTestFinished(() => rmSync(root, { recursive: true, force: true }));
		const workspace = { name: "alias", path: root };
		const commonGitDir = join(root, "repository", ".git");
		mkdirSync(commonGitDir, { recursive: true });
		writeFileSync(join(commonGitDir, "HEAD"), "ref: refs/heads/main\n");
		const cwd = join(root, "repository", "src");
		mkdirSync(cwd);
		const stored = { cwd, placement: { workspace, root } };
		const managed: IrohRemoteWorkspaceWorktree = {
			workspaceName: workspace.name,
			id: "feature",
			path: join(root, "adopted-checkout"),
			branch: "topic",
			createdAt: 1,
			sessionIds: ["creator"],
			createdBySessionId: "creator",
		};
		const gitDir = join(commonGitDir, "worktrees", "feature");
		mkdirSync(gitDir, { recursive: true });
		writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/topic\n");
		writeFileSync(join(gitDir, "commondir"), "../..\n");
		mkdirSync(managed.path);
		writeFileSync(join(managed.path, ".git"), `gitdir: ${gitDir}\n`);

		const home = await resolveCheckoutPlacement(stored, undefined, [managed]);
		expect(home).toEqual({
			cwd,
			commonGitDir,
			repositoryDisplayName: "repository",
			worktree: { name: "repository" },
		});
		const move = { id: managed.id, name: "worker-label" };
		const moved = await resolveCheckoutPlacement(stored, move, [managed]);
		expect(moved).toEqual({
			cwd: managed.path,
			commonGitDir,
			repositoryDisplayName: "repository",
			worktree: { name: "adopted-checkout", id: managed.id },
			managedPath: managed.path,
		});
		const linked = { cwd: managed.path, placement: { workspace, root: managed.path, worktree: managed } };
		expect(await resolveCheckoutPlacement(linked, undefined, [managed])).toEqual(moved);
		expect(await resolveCheckoutPlacement(linked, { name: "unmanaged" }, [managed])).toEqual({
			cwd: managed.path,
			commonGitDir,
			repositoryDisplayName: "repository",
			worktree: { name: "unmanaged" },
		});
		await expect(resolveCheckoutPlacement(stored, move, [{ ...managed, workspaceName: "other" }])).rejects.toThrow();
		writeFileSync(join(gitDir, "commondir"), ".\n");
		await expect(resolveCheckoutPlacement(stored, move, [managed])).rejects.toThrow();
	});

	it("admits only the exact completed host review launch on the recorded checkout, branch and HEAD", () => {
		const ref = { sessionId: "s", storeId: "store", sessionGeneration: "g", sessionDirectory: "/sessions" };
		const review: PrReviewPlacement = {
			workspaceName: "ws",
			workspaceGeneration: 2,
			worktreeId: "review-123",
			cwd: "/checkout",
			sourceCwd: "/repo",
			commonDirectory: "/repo/.git",
			repositoryId: "github:example/repo",
			headRepositoryId: "github:fork/repo",
			remote: "origin",
			pullRequest: {
				provider: "github",
				url: "https://github.com/example/repo/pull/42",
				number: 42,
				title: "Review",
				repository: "example/repo",
				headRefName: "topic",
				headRefOid: "a".repeat(40),
			},
		};
		const launch: PrReviewLaunch = {
			sessionId: ref.sessionId,
			storeId: ref.storeId,
			sessionGeneration: ref.sessionGeneration,
			requestFingerprint: "b".repeat(64),
			placement: review,
			disposition: "created",
		};
		const managed: IrohRemoteWorkspaceWorktree = {
			workspaceName: review.workspaceName,
			id: review.worktreeId,
			path: review.cwd,
			branch: "volt/review-123",
			createdAt: 1,
			sessionIds: [ref.sessionId],
			prReviewLaunches: [launch],
		};
		const workspace = { name: review.workspaceName, path: review.sourceCwd };
		const stored = { ref, cwd: review.cwd, placement: { workspace, root: review.cwd, worktree: managed } };
		const checkout = {
			cwd: review.cwd,
			commonGitDir: review.commonDirectory,
			repositoryDisplayName: "repo",
			worktree: { id: managed.id, name: "checkout" },
			managedPath: managed.path,
		};
		const git = { repository: "alias", branch: managed.branch, headOid: review.pullRequest.headRefOid };
		expect(currentCheckoutReview(stored, 2, managed, checkout, git)).toEqual(review);
		const away = { ...checkout, worktree: { name: "elsewhere" } };
		expect(currentCheckoutReview(stored, 2, managed, away, git)).toBeUndefined();
		for (const stale of [
			{ ...launch, sessionId: "other" },
			{ ...launch, storeId: "other" },
			{ ...launch, sessionGeneration: "other" },
			{ ...launch, placement: { ...review, workspaceName: "other" } },
			{ ...launch, placement: { ...review, workspaceGeneration: 1 } },
			{ ...launch, placement: { ...review, worktreeId: "other" } },
			{ ...launch, placement: { ...review, cwd: "/other" } },
			{ ...launch, placement: { ...review, commonDirectory: "/other/.git" } },
		]) {
			const record = { ...managed, prReviewLaunches: [stale] };
			expect(currentCheckoutReview(stored, 2, record, checkout, git)).toBeUndefined();
		}
		expect(currentCheckoutReview(stored, 2, managed, checkout, { ...git, branch: "topic" })).toBeUndefined();
		expect(currentCheckoutReview(stored, 2, managed, checkout, { ...git, headOid: "c".repeat(40) })).toBeUndefined();
	});
});
