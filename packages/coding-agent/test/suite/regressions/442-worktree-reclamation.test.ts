import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { githubCliCodeHostProvider } from "../../../src/core/code-host/index.ts";
import {
	readReviewRemoteUrls,
	selectCurrentReviewRemote,
	selectNumberedReviewRemote,
} from "../../../src/core/code-host/review-remote.ts";
import { assertPrReviewCheckout } from "../../../src/core/pr-review-binding.ts";
import { IrohRemoteAuditLogger } from "../../../src/core/remote/iroh/audit.ts";
import { writeIrohRemoteHostState } from "../../../src/core/remote/iroh/state.ts";
import { IrohRemoteHostStateManager } from "../../../src/core/remote/iroh/state-manager.ts";
import { getDefaultSessionDirPath, SessionManager } from "../../../src/core/session-manager.ts";
import { PrReviewCheckoutError, PrReviewCheckoutManager } from "../../../src/daemon/pr-review-checkout.ts";
import { runPrReviewGit } from "../../../src/daemon/pr-review-git.ts";
import { WorktreeLifecycle } from "../../../src/daemon/worktree-lifecycle.ts";
import { tryAcquireWorktreeLock } from "../../../src/daemon/worktree-lock.ts";
import {
	getWorktreeCheckoutPath,
	type WorktreeGitRunner,
	WorktreeManager,
} from "../../../src/daemon/worktree-manager.ts";
import { createIrohRemoteHostStateFixture } from "../../utilities/iroh-host-state.ts";
import { createHarness } from "../harness.ts";
import { createPrReviewGitSeed } from "../pr-review-git-fixture.ts";

let seed: ReturnType<typeof createPrReviewGitSeed>;
beforeAll(() => {
	seed = createPrReviewGitSeed("base\n", "PR head");
});
afterAll(() => seed?.dispose());
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

/** The repositories the workspace has remotes for. Each has the PR of branch `topic` under the same number. */
const REPOSITORIES = { origin: "owner/project", fork: "contributor/project" } as const;
type RemoteName = keyof typeof REPOSITORIES;
const PULL_REQUESTS: Record<string, number | undefined> = { topic: 414, main: 7 };

async function fixture(maxWorktreesPerWorkspace = 1, runReviewGit?: WorktreeGitRunner) {
	const harness = await createHarness({ settings: { lsp: { enabled: false } } });
	cleanups.push(() => harness.cleanup());
	const root = realpathSync(harness.tempDir);
	const source = join(root, "workspace");
	const remote = join(root, "remote.git");
	const { head, base } = seed.copyTo(source, remote);
	for (const [name, path] of Object.entries(REPOSITORIES))
		git(source, "remote", "add", name, `https://github.com/${path}.git`);
	/** Have `branch` track a remote's branch, as `git push --set-upstream` records it. */
	const track = (branch: string, remoteName: RemoteName, remoteBranch: string) => {
		git(source, "config", `branch.${branch}.remote`, remoteName);
		git(source, "config", `branch.${branch}.merge`, `refs/heads/${remoteBranch}`);
	};
	track("main", "origin", "main");
	const workspace = { name: "project", path: source };
	const agentDir = join(root, "agent");
	const statePath = join(root, "state.json");
	await writeIrohRemoteHostState(statePath, createIrohRemoteHostStateFixture({ workspaces: [workspace] }));
	const auditLogger = new IrohRemoteAuditLogger({ sink: { write: () => {} } });
	const open = () => {
		const state = new IrohRemoteHostStateManager({ statePath });
		const manager = new WorktreeManager({
			agentDir,
			stateManager: state,
			auditLogger,
			maxWorktreesPerWorkspace,
			hasActiveRuntimeForSession: () => false,
			reserveSessionsForRemoval: () => () => {},
		});
		return { state, manager };
	};
	const { state, manager } = open();
	const create = async (id: string) => {
		const result = await manager.create(workspace, { id });
		if (!result.ok) throw new Error(result.error);
		await manager.bindSession(workspace.name, result.worktree, `session-${id}`);
		return result.worktree;
	};
	const reviews = new PrReviewCheckoutManager({
		agentDir,
		stateManager: state,
		worktrees: manager,
		hasActiveSession: () => false,
		runGit: runReviewGit,
		provider: {
			...githubCliCodeHostProvider,
			// Choose the remote and repository as the real providers do, from the selected checkout, without network access.
			resolvePullRequestCheckout: async (options) => {
				const current = options.number === undefined ? await selectCurrentReviewRemote(options) : undefined;
				const selected = current ?? (await selectNumberedReviewRemote(options));
				if (!selected.ok) return selected;
				const urls = await readReviewRemoteUrls(selected.remote, options);
				const repository = Array.isArray(urls) ? githubCliCodeHostProvider.canonicalizeRemoteUrl(urls[0]) : null;
				const number = current?.ok ? PULL_REQUESTS[current.headBranch] : Number(options.number);
				if (!repository || number === undefined) return { ok: false, error: "No pull request" };
				return {
					ok: true,
					target: {
						pullRequest: {
							provider: "github",
							url: `https://github.com/${repository.path}/pull/${number}`,
							number,
							title: "PR",
							repository: repository.path,
							headRefName: "topic",
							headRefOid: head,
						},
						repository,
						headRepository: repository,
						remote: selected.remote,
						remoteUrl: remote,
						headRef: "refs/pull/414/head",
					},
				};
			},
		},
	});
	const requestIn = (remoteName: RemoteName) => ({
		sessionId: "review-414",
		number: "414",
		expectedPullRequest: { url: `https://github.com/${REPOSITORIES[remoteName]}/pull/414`, headRefOid: head },
	});
	const request = requestIn("origin");
	const authority = { workspaceGeneration: 1, assertCurrent: () => {} };
	const bindReview = async (worktreeId: string) => {
		const record = (await state.listWorktrees()).find((entry) => entry.id === worktreeId)!;
		const session = await SessionManager.create(record.path, getDefaultSessionDirPath(agentDir), {
			id: request.sessionId,
		});
		try {
			await reviews.bind(workspace, session.logWriter, record.prReviewLaunches![0].placement, authority);
		} finally {
			await session.closePersistence();
		}
	};
	/** Resume the review as a restarted daemon does, then make the checks that precede a repeated review. */
	const expectReviewResumes = async (worktreeId: string, remoteName: RemoteName = "origin") => {
		const resumed = open();
		const restored = await resumed.manager.resolveSessionWorktree(workspace.name, request.sessionId);
		expect(restored).toMatchObject({ id: worktreeId });
		expect(restored?.checkoutArchive).toBeUndefined();
		expect(existsSync(restored!.path)).toBe(true);
		const ref = await SessionManager.findForResume(getDefaultSessionDirPath(agentDir), request.sessionId);
		const session = await SessionManager.open(ref!);
		try {
			const binding = session.getPrReviewBinding()!;
			await expect(assertPrReviewCheckout(binding, session.getCwd())).resolves.toBeUndefined();
			await expect(reviews.validatePlacement(workspace, binding, authority)).resolves.toBeUndefined();
			expect(binding).toMatchObject({
				cwd: restored!.path,
				sourceCwd: source,
				remote: remoteName,
				repositoryId: `github:github.com/${REPOSITORIES[remoteName]}`,
			});
		} finally {
			await session.closePersistence();
		}
	};
	return {
		root,
		source,
		head,
		base,
		workspace,
		agentDir,
		state,
		manager,
		auditLogger,
		open,
		create,
		track,
		reviews,
		request,
		requestIn,
		authority,
		bindReview,
		expectReviewResumes,
	};
}

describe("#442 worktree reclamation", () => {
	it("excludes runtime lock acquisition through the last reclamation mutation", async () => {
		const f = await fixture();
		const record = await f.create("exclusive");
		const observations: Array<{ operation: string; protected: boolean }> = [];
		const lifecycle = new WorktreeLifecycle({
			agentDir: f.agentDir,
			stateManager: f.state,
			auditLogger: f.auditLogger,
			checkoutPath: (workspace, id) => getWorktreeCheckoutPath(f.agentDir, workspace.path, id),
			sourcePath: async () => f.source,
			isPreparing: () => false,
			reserveSessions: () => () => {},
			storedSessions: async () => [],
			runGit: async (args, cwd, options) => {
				if (args[0] === "worktree" && (args[1] === "move" || args[1] === "remove")) {
					const lock = tryAcquireWorktreeLock(f.agentDir, record.path, true);
					observations.push({ operation: args[1], protected: lock === undefined });
					lock?.close();
				}
				return runPrReviewGit(args, cwd, options);
			},
		});
		expect(await lifecycle.archive(f.workspace.name, record.id)).toEqual({ removed: true });
		expect(observations).toEqual([
			{ operation: "move", protected: true },
			{ operation: "remove", protected: true },
		]);
		const lock = tryAcquireWorktreeLock(f.agentDir, record.path, true);
		try {
			expect(lock).toBeDefined();
		} finally {
			lock?.close();
		}
	});

	it("does not quarantine an unrecognized checkout while a process owns protection", async () => {
		const f = await fixture();
		const record = await f.create("orphan");
		const lock = tryAcquireWorktreeLock(f.agentDir, record.path, true)!;
		await f.state.removeWorktree(f.workspace.name, record.id);
		try {
			expect((await f.manager.prune(f.workspace)).orphanCheckouts).toEqual([]);
			expect(existsSync(record.path)).toBe(true);
		} finally {
			lock.close();
		}
		expect((await f.manager.prune(f.workspace)).orphanCheckouts).toEqual([basename(record.path)]);
	});

	it.each(["normalized", "duplicate", "different-checkout"])(
		"handles %s porcelain paths without weakening checkout identity",
		async (kind) => {
			const f = await fixture();
			const record = await f.create("paths");
			const lifecycle = new WorktreeLifecycle({
				agentDir: f.agentDir,
				stateManager: f.state,
				auditLogger: f.auditLogger,
				checkoutPath: (workspace, id) => getWorktreeCheckoutPath(f.agentDir, workspace.path, id),
				sourcePath: async () => f.source,
				isPreparing: () => false,
				reserveSessions: () => () => {},
				storedSessions: async () => [],
				runGit: async (args, cwd, options) => {
					const result = await runPrReviewGit(args, cwd, options);
					if (args[0] !== "worktree" || args[1] !== "list") return result;
					const entries = result.stdout
						.split("\0\0")
						.filter(Boolean)
						.map((entry) => {
							const fields = entry.split("\0");
							// Git emits forward slashes on Windows; /./ also exercises normalization on POSIX.
							fields[0] = `${fields[0].replaceAll("\\", "/")}/.`;
							if (kind === "different-checkout") fields[0] += "/other";
							return fields.join("\0");
						});
					return {
						...result,
						stdout: [...entries, ...(kind === "duplicate" ? entries : [])].join("\0\0") + "\0\0",
					};
				},
			});
			if (kind === "normalized") {
				expect(await lifecycle.archive(f.workspace.name, record.id)).toEqual({ removed: true });
				expect(existsSync(record.path)).toBe(false);
			} else {
				expect(await lifecycle.archive(f.workspace.name, record.id)).toEqual({
					removed: false,
					reason: "ownership_changed",
				});
				expect(existsSync(record.path)).toBe(true);
			}
		},
	);

	it.each(["branch", "repository"])("releases capacity durably when %s preflight fails", async (kind) => {
		const f = await fixture();
		const record = await f.create("moved");
		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({ removed: true });
		if (kind === "branch") {
			git(f.source, "branch", "-f", record.branch, f.head);
		} else {
			const relocated = join(f.root, "relocated.git");
			renameSync(join(f.source, ".git"), relocated);
			writeFileSync(join(f.source, ".git"), `gitdir: ${relocated}\n`);
		}
		await expect(f.manager.resolveSessionWorktree(f.workspace.name, "session-moved")).rejects.toThrow(
			`${kind} changed`,
		);
		const restarted = f.open();
		const archived = (await restarted.state.listWorktrees())[0];
		expect(existsSync(record.path)).toBe(false);
		expect(existsSync(archived.checkoutArchive!.quarantinePath)).toBe(false);
		expect(archived.checkoutArchive).toMatchObject({ head: f.base });
		expect(archived.checkoutArchive?.restoring).toBeUndefined();
		expect(archived.sessionIds).toContain("session-moved");
		expect(await restarted.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({
			removed: false,
			reason: "already_archived",
		});
		expect(await restarted.manager.create(f.workspace, { id: "next" })).toMatchObject({ ok: true });
	});

	it.each(["linked", "main"])(
		"releases restoration capacity when the branch occupies the %s checkout",
		async (kind) => {
			const f = await fixture();
			const record = await f.create("occupied");
			expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({ removed: true });
			const otherPath = kind === "main" ? f.source : join(f.root, "other-checkout");
			if (kind === "main") git(f.source, "checkout", record.branch);
			else git(f.source, "worktree", "add", otherPath, record.branch);
			expect(git(otherPath, "rev-parse", "HEAD")).toBe(f.base);
			const before = git(f.source, "worktree", "list", "--porcelain");

			await expect(f.manager.resolveSessionWorktree(f.workspace.name, "session-occupied")).rejects.toThrow(
				"branch is checked out elsewhere",
			);
			const restarted = f.open();
			const archived = (await restarted.state.listWorktrees())[0];
			expect(existsSync(record.path)).toBe(false);
			expect(existsSync(archived.checkoutArchive!.quarantinePath)).toBe(false);
			expect(archived.checkoutArchive?.restoring).toBeUndefined();
			expect(archived.sessionIds).toContain("session-occupied");
			expect(git(f.source, "worktree", "list", "--porcelain")).toBe(before);
			expect(await restarted.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({
				removed: false,
				reason: "already_archived",
			});
			expect(await restarted.manager.create(f.workspace, { id: "next" })).toMatchObject({ ok: true });
			expect(await restarted.manager.remove(f.workspace, "next")).toEqual({ ok: true });

			git(otherPath, "checkout", "--detach");
			const restored = await restarted.manager.resolveSessionWorktree(f.workspace.name, "session-occupied");
			expect(restored?.path).toBe(record.path);
			expect(restored?.checkoutArchive).toBeUndefined();
			expect(git(record.path, "rev-parse", "HEAD")).toBe(f.base);
			expect(git(record.path, "status", "--porcelain")).toBe("");
		},
	);

	it("retains capacity and recovery intent for a partial checkout when preflight fails", async () => {
		const f = await fixture();
		const record = await f.create("partial");
		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({ removed: true });
		const archived = (await f.state.listWorktrees())[0];
		await f.state.upsertWorktree({ ...archived, checkoutArchive: { ...archived.checkoutArchive!, restoring: true } });
		git(f.source, "worktree", "add", "--no-checkout", record.path, record.branch);
		git(f.source, "update-ref", `refs/heads/${record.branch}`, f.head);
		await expect(f.manager.resolveSessionWorktree(f.workspace.name, "session-partial")).rejects.toThrow(
			"branch changed",
		);
		const restarted = f.open();
		expect((await restarted.state.listWorktrees())[0].checkoutArchive?.restoring).toBe(true);
		expect(existsSync(record.path)).toBe(true);
		expect(await restarted.manager.create(f.workspace, { id: "next" })).toEqual({
			ok: false,
			error: "worktree_limit_reached",
		});
	});

	it.each([
		["source resolution", "retention"],
		["source resolution", "capacity"],
		["fetch", "retention"],
		["fetch", "capacity"],
	])("protects a review source during %s from concurrent %s", async (stage, pressure) => {
		let interleave: (() => Promise<void>) | undefined;
		const f = await fixture(2, async (args, cwd, options) => {
			if (interleave && (stage === "source resolution" || args[0] === "fetch")) {
				const operation = interleave;
				interleave = undefined;
				await operation();
			}
			return runPrReviewGit(args, cwd, options);
		});
		const source = await f.create("review-source");
		if (pressure === "capacity") {
			// An unbound checkout fills the remaining capacity without being reclaimable.
			expect(await f.manager.create(f.workspace, { id: "protected" })).toMatchObject({ ok: true });
		}
		interleave = async () => {
			expect((await f.state.listWorktrees()).flatMap((record) => record.prReviewLaunches ?? [])).toEqual([]);
			if (pressure === "retention") {
				expect(await f.manager.archiveDisposable(f.workspace.name, source.id)).toEqual({
					removed: false,
					reason: "busy",
				});
			} else {
				expect(await f.manager.create(f.workspace, { id: "unrelated" })).toEqual({
					ok: false,
					error: "worktree_limit_reached",
				});
				// Make room for the review once the unrelated capacity attempt has completed.
				expect(await f.manager.remove(f.workspace, "protected")).toEqual({ ok: true });
			}
			expect(existsSync(source.path)).toBe(true);
		};
		const request = { ...f.request, sourceWorktreeId: source.id };
		const prepared = await f.reviews.prepare(f.workspace, request, f.authority);
		expect(interleave).toBeUndefined();
		expect(await f.reviews.prepare(f.workspace, request, f.authority)).toEqual(prepared);
		// Only the preparation holds the source, not the review it prepared.
		expect(await f.manager.archiveDisposable(f.workspace.name, source.id)).toEqual({ removed: true });
		expect(await f.manager.remove(f.workspace, prepared.worktreeId, { force: true })).toEqual({ ok: true });
	});

	it.each(["source resolution", "fetch", "cancelled fetch"])(
		"releases the review source after failed %s",
		async (stage) => {
			const controller = new AbortController();
			const failure = new Error("interrupted review preparation");
			const f = await fixture(2, async (args, cwd, options) => {
				if (stage === "source resolution" || args[0] === "fetch") {
					if (stage === "cancelled fetch") {
						controller.abort(failure);
						options?.signal?.throwIfAborted();
					}
					throw failure;
				}
				return runPrReviewGit(args, cwd, options);
			});
			const source = await f.create("review-source");
			await expect(
				f.reviews.prepare(
					f.workspace,
					{ ...f.request, sourceWorktreeId: source.id },
					{ ...f.authority, signal: controller.signal },
				),
			).rejects.toBe(failure);
			expect((await f.state.listWorktrees()).flatMap((record) => record.prReviewLaunches ?? [])).toEqual([]);
			expect(await f.manager.archiveDisposable(f.workspace.name, source.id)).toEqual({ removed: true });
		},
	);

	it("can reuse its reserved source when it already matches the review head", async () => {
		const f = await fixture();
		const source = await f.create("review-source");
		git(source.path, "checkout", "topic");
		const [record] = await f.state.listWorktrees();
		expect(record.sessionIds).toEqual(["session-review-source"]);
		await f.state.upsertWorktree({ ...record, branch: "topic" });
		expect(
			await f.reviews.prepare(f.workspace, { ...f.request, sourceWorktreeId: source.id }, f.authority),
		).toMatchObject({
			worktreeId: source.id,
			disposition: "reused",
		});
		// Its earlier conversation is closed, but the review has not opened.
		expect(await f.manager.archiveDisposable(f.workspace.name, source.id)).toEqual({
			removed: false,
			reason: "pending_launch",
		});
		expect(existsSync(source.path)).toBe(true);
		await f.bindReview(source.id);
		// A worktree reviewed in place does not hold itself.
		expect(await f.manager.archiveDisposable(f.workspace.name, source.id)).toEqual({ removed: true });
		expect(existsSync(source.path)).toBe(false);
		await f.expectReviewResumes(source.id);
	});

	it("gives a pending review's source to unrelated capacity pressure after a restart, but not its checkout", async () => {
		const f = await fixture(2);
		const source = await f.create("review-source");
		const request = { ...f.request, sourceWorktreeId: source.id };
		const prepared = await f.reviews.prepare(f.workspace, request, f.authority);
		expect(prepared.worktreeId).not.toBe(source.id);
		const restarted = f.open();
		expect(await restarted.manager.create(f.workspace, { id: "unrelated" })).toMatchObject({ ok: true });
		expect(existsSync(source.path)).toBe(false);
		expect(await restarted.manager.create(f.workspace, { id: "another" })).toEqual({
			ok: false,
			error: "worktree_limit_reached",
		});
		expect(await restarted.manager.archiveDisposable(f.workspace.name, prepared.worktreeId)).toEqual({
			removed: false,
			reason: "pending_launch",
		});
		expect(await f.reviews.prepare(f.workspace, request, f.authority)).toEqual(prepared);
	});

	it.each(
		(["pending", "opened", "archived"] as const).flatMap((review) =>
			(["origin", "fork"] as const).flatMap((remote) =>
				(["cleanup", "remove"] as const).map((action) => ({ review, remote, action })),
			),
		),
	)(
		"keeps a review ($review) of a PR on $remote usable after $action of its source worktree",
		async ({ review, remote, action }) => {
			const f = await fixture(2);
			const source = await f.create("review-source");
			f.track(source.branch, remote, "topic");
			const prepared = await f.reviews.prepare(
				f.workspace,
				{ ...f.requestIn(remote), sourceWorktreeId: source.id },
				f.authority,
			);
			expect(prepared.worktreeId).not.toBe(source.id);
			if (review !== "pending") await f.bindReview(prepared.worktreeId);
			const restarted = f.open();
			if (review === "archived") {
				expect(await restarted.manager.archiveDisposable(f.workspace.name, prepared.worktreeId)).toEqual({
					removed: true,
				});
			}
			if (action === "cleanup") {
				expect(await restarted.manager.archiveDisposable(f.workspace.name, source.id)).toEqual({ removed: true });
			} else {
				expect(await restarted.manager.remove(f.workspace, source.id)).toEqual({ ok: true });
			}
			expect(existsSync(source.path)).toBe(false);
			if (review === "pending") {
				expect(
					await f.reviews.admit(
						f.workspace,
						f.request.sessionId,
						prepared.worktreeId,
						prepared.workingDirectory,
						f.authority,
					),
				).toMatchObject({ sourceCwd: f.source, remote });
				await f.bindReview(prepared.worktreeId);
			}
			await f.expectReviewResumes(prepared.worktreeId, remote);
		},
	);

	it("keeps a review valid after the repository it was started from switches to a branch tracking a fork", async () => {
		const f = await fixture();
		const prepared = await f.reviews.prepare(f.workspace, f.request, f.authority);
		await f.bindReview(prepared.worktreeId);
		git(f.source, "checkout", "-b", "contribution");
		f.track("contribution", "fork", "contribution");
		await f.expectReviewResumes(prepared.worktreeId);
	});

	it("prepares the PR of the selected worktree's branch when no number is given", async () => {
		const f = await fixture(2);
		const source = await f.create("review-source");
		f.track(source.branch, "origin", "topic");
		const { number: _number, ...request } = f.request;
		expect(await f.reviews.resolve(f.workspace, {}, f.authority)).toMatchObject({ pullRequest: { number: 7 } });
		const prepared = await f.reviews.prepare(f.workspace, { ...request, sourceWorktreeId: source.id }, f.authority);
		expect(prepared.pullRequest.number).toBe(414);
		const record = (await f.state.listWorktrees()).find((entry) => entry.id === prepared.worktreeId);
		expect(record?.prReviewLaunches?.[0].placement.sourceCwd).toBe(f.source);
	});

	it("reports the same typed capacity error for fresh and archived review preparation", async () => {
		const f = await fixture();
		const prepared = await f.reviews.prepare(f.workspace, f.request, f.authority);
		await f.bindReview(prepared.worktreeId);
		expect(await f.manager.archiveDisposable(f.workspace.name, prepared.worktreeId)).toEqual({ removed: true });
		// An unbound checkout is protected while waiting for its first session attach.
		expect(await f.manager.create(f.workspace, { id: "protected" })).toMatchObject({ ok: true });
		for (const sessionId of [f.request.sessionId, "fresh-review"]) {
			const preparation = f.reviews.prepare(f.workspace, { ...f.request, sessionId }, f.authority);
			await expect(preparation).rejects.toBeInstanceOf(PrReviewCheckoutError);
			await expect(preparation).rejects.toMatchObject({
				code: "worktree_limit_reached",
				message: "worktree_limit_reached",
			});
		}
		const archived = (await f.state.listWorktrees()).find((entry) => entry.id === prepared.worktreeId)!;
		expect(archived.checkoutArchive?.restoring).toBeUndefined();
		expect(existsSync(archived.path)).toBe(false);
	});
});
