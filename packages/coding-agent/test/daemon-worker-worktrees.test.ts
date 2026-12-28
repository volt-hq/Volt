/**
 * A worker's extensions reach the managed worktrees of the workspace the
 * worker serves (`worker_worktree_create`, `worker_worktree_list`,
 * `worker_worktree_remove`): the daemon creates, lists, and removes them for
 * that workspace only, and of the repository the worker's conversation in
 * `cwd` works in only, and only for a worker; a control client uses
 * `worktree_create`. A removal refused as busy says what holds the worktree.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrReviewLaunch } from "../src/core/pr-review-placement.ts";
import type { IrohRemoteWorkspaceWorktree } from "../src/core/remote/iroh/state.ts";
import { getDefaultSessionDir, SessionManager, type SessionReference } from "../src/core/session-manager.ts";
import { createDaemonClient, type DaemonClient } from "../src/daemon/control-client.ts";
import type { WorkerHostKind, WorkerSpawnSpec } from "../src/daemon/control-protocol.ts";
import { createIrohDaemonService } from "../src/daemon/iroh-service.ts";
import type { LaunchedWorker, WorkerExit, WorkerLauncher, WorkerLaunchRequest } from "../src/daemon/worker-launcher.ts";
import * as sessions from "../src/daemon/workspace-sessions.ts";
import { tryAcquireWorktreeLock } from "../src/daemon/worktree-lock.ts";
import { getWorktreesRoot, WorktreeManager } from "../src/daemon/worktree-manager.ts";
import { createDaemonHarness, type DaemonHarness } from "./suite/daemon-harness.ts";
import { checkoutTimers } from "./utilities/checkout-timers.ts";

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Make `directory` a Git repository on `main` with one commit. */
function commitRepository(directory: string): void {
	writeFileSync(join(directory, "README.md"), "repository\n");
	git(directory, "init", "--initial-branch=main");
	git(directory, "add", ".");
	git(
		directory,
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.test",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-m",
		"base",
	);
}

/** The canonical Git common directory of the checkout `path`: which repository it is a checkout of. */
function commonGitDir(path: string): string {
	return realpathSync.native(git(path, "rev-parse", "--path-format=absolute", "--git-common-dir"));
}

/** Workers the test plays over the control socket: each connects with its launch's token and reports its conversation open. */
class ScriptedWorkerLauncher implements WorkerLauncher {
	readonly clients: Array<Promise<DaemonClient>> = [];

	launch(request: WorkerLaunchRequest): LaunchedWorker {
		const exited = Promise.withResolvers<WorkerExit>();
		const spec = Promise.withResolvers<WorkerSpawnSpec>();
		const client = createDaemonClient({
			socketPath: request.socketPath,
			version: "test",
			worker: { workerId: request.workerId, workerToken: request.workerToken },
			reconnect: false,
			onEvent: (event) => {
				if (event.type === "worker_open") spec.resolve(event.spec);
				if (event.type === "worker_stop") {
					void client
						.request({ type: "worker_stop_result", stopId: event.stopId, outcome: "stopped" })
						.catch(() => undefined)
						.then(() => client.close())
						.then(() => exited.resolve({ reason: "stopped" }));
				}
			},
		});
		this.clients.push(
			(async () => {
				await client.connect();
				const opened = await spec.promise;
				await client.request({ type: "worker_ready", sessionId: opened.session.sessionId });
				return client;
			})(),
		);
		return { pid: process.pid, exited: exited.promise, kill: () => exited.resolve({ reason: "crashed" }) };
	}
}

/** Store an empty session of `cwd` in `sessionDir`. */
async function storeSession(cwd: string, sessionDir: string): Promise<SessionReference> {
	const manager = await SessionManager.create(cwd, sessionDir);
	const ref = manager.getSessionRef();
	await manager.closePersistence();
	if (!ref) throw new Error("The session has no reference");
	return ref;
}

/** Where a fixture's conversation is stored: the default session directory, another one, or nowhere. */
type FixtureStore = "default" | "custom" | "none";

/** A daemon whose workspace is a Git checkout on `main`, and a worker the test plays serving a conversation of it. */
async function fixture(
	store: FixtureStore = "default",
	worktreeRetention?: ReturnType<typeof checkoutTimers>["options"],
): Promise<{ harness: DaemonHarness; worker: DaemonClient; sessionId: string; ref: SessionReference | undefined }> {
	const launcher = new ScriptedWorkerLauncher();
	const harness = await createDaemonHarness({
		workerLauncher: launcher,
		extensions: [createIrohDaemonService({ relayMode: "disabled" }, { worktreeRetention })],
	});
	cleanups.push(() => harness.dispose());
	commitRepository(harness.workspacePath);
	let sessionId: string;
	let ref: SessionReference | undefined;
	if (store === "none") {
		const opened = await (await harness.connect("tui")).request({
			type: "conversation_open",
			target: { kind: "new" },
			spawn: { env: {}, config: {}, cwd: harness.workspacePath, persist: false, session: {} },
			clientKey: "no-session",
		});
		if (opened.type !== "conversation_opened") throw new Error(`Unexpected ${opened.type}`);
		sessionId = opened.sessionId;
	} else {
		ref =
			store === "custom"
				? await storeSession(harness.workspacePath, join(harness.agentDir, "custom-sessions"))
				: await harness.createSession();
		await harness.openWorker(ref);
		sessionId = ref.sessionId;
	}
	const [worker] = launcher.clients;
	if (!worker) throw new Error("The scripted worker did not launch");
	return { harness, worker: await worker, sessionId, ref };
}

describe("a worker's managed worktrees", () => {
	it("creates and lists the worktrees of the workspace the worker serves", async () => {
		const { harness, worker } = await fixture();
		const cwd = harness.workspacePath;

		const created = await worker.request({
			type: "worker_worktree_create",
			cwd,
			worktreeName: "issue-12",
			baseRef: "main",
		});
		expect(created).toMatchObject({
			type: "worktree_result",
			worktree: {
				id: "issue-12",
				workspaceName: harness.workspaceName,
				branch: "volt/issue-12",
				baseRef: "main",
				available: true,
			},
		});
		if (created.type !== "worktree_result") throw new Error("unreachable");
		expect(created.worktree.path.startsWith(getWorktreesRoot(harness.agentDir))).toBe(true);
		expect(git(created.worktree.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("volt/issue-12");

		expect(await worker.request({ type: "worker_worktree_list", cwd })).toMatchObject({
			type: "worktrees_result",
			worktrees: [{ id: "issue-12", path: created.worktree.path, branch: "volt/issue-12", available: true }],
		});
		// The daemon's own refusals reach the worker: an id in use is not created twice.
		expect(
			await worker.request({ type: "worker_worktree_create", cwd, worktreeName: "issue-12", baseRef: "main" }),
		).toMatchObject({ type: "error" });
	}, 60_000);

	it("removes a worktree, keeping its branch, and creates it again on that branch", async () => {
		const { harness, worker } = await fixture();
		const cwd = harness.workspacePath;
		const created = await worker.request({
			type: "worker_worktree_create",
			cwd,
			worktreeName: "issue-12",
			baseRef: "main",
		});
		if (created.type !== "worktree_result") throw new Error(`not created: ${JSON.stringify(created)}`);
		const path = created.worktree.path;
		writeFileSync(join(path, "fix.txt"), "fixed\n");
		git(path, "add", "fix.txt");
		git(
			path,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.test",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"-m",
			"fix",
		);
		const head = git(path, "rev-parse", "HEAD");

		// A dirty checkout stays.
		writeFileSync(join(path, "scratch.txt"), "wip\n");
		expect(await worker.request({ type: "worker_worktree_remove", cwd, worktreeId: "issue-12" })).toMatchObject({
			type: "error",
			code: "worktree_dirty",
		});
		rmSync(join(path, "scratch.txt"));
		expect(await worker.request({ type: "worker_worktree_remove", cwd, worktreeId: "issue-12" })).toMatchObject({
			type: "ok",
		});
		expect(existsSync(path)).toBe(false);
		expect(await worker.request({ type: "worker_worktree_list", cwd })).toMatchObject({ worktrees: [] });
		expect(git(harness.workspacePath, "rev-parse", "volt/issue-12")).toBe(head);

		// Created again: without reuseBranch the branch is in the way; with it, its commits come back.
		expect(
			await worker.request({ type: "worker_worktree_create", cwd, worktreeName: "issue-12", baseRef: "main" }),
		).toMatchObject({ type: "error", code: "worktree_branch_conflict" });
		const again = await worker.request({
			type: "worker_worktree_create",
			cwd,
			worktreeName: "issue-12",
			baseRef: "main",
			reuseBranch: true,
		});
		expect(again).toMatchObject({ type: "worktree_result", worktree: { id: "issue-12", branch: "volt/issue-12" } });
		if (again.type !== "worktree_result") throw new Error("unreachable");
		expect(git(again.worktree.path, "rev-parse", "HEAD")).toBe(head);
		// reuseBranch for a branch that does not exist creates it from the base.
		const fresh = await worker.request({
			type: "worker_worktree_create",
			cwd,
			worktreeName: "issue-13",
			baseRef: "main",
			reuseBranch: true,
		});
		if (fresh.type !== "worktree_result") throw new Error(`not created: ${JSON.stringify(fresh)}`);
		expect(git(fresh.worktree.path, "rev-parse", "HEAD")).toBe(git(harness.workspacePath, "rev-parse", "main"));
	}, 60_000);

	it("creates, lists, and removes only the worktrees of the repository the conversation works in", async () => {
		const { harness, worker, sessionId } = await fixture();
		const workspace = harness.workspacePath;
		// A repository of its own inside the workspace's.
		const nested = join(workspace, "vendor", "project");
		mkdirSync(nested, { recursive: true });
		commitRepository(nested);

		const outer = await worker.request({
			type: "worker_worktree_create",
			cwd: workspace,
			worktreeName: "outer-1",
			sessionId,
		});
		const inner = await worker.request({ type: "worker_worktree_create", cwd: nested, worktreeName: "nested-1" });
		if (outer.type !== "worktree_result" || inner.type !== "worktree_result") {
			throw new Error(`not created: ${JSON.stringify([outer, inner])}`);
		}
		expect(commonGitDir(outer.worktree.path)).toBe(commonGitDir(workspace));
		expect(commonGitDir(inner.worktree.path)).toBe(commonGitDir(nested));

		const listed = async (cwd: string) => {
			const response = await worker.request({ type: "worker_worktree_list", cwd });
			if (response.type !== "worktrees_result") throw new Error(`not listed: ${JSON.stringify(response)}`);
			return response.worktrees.map((worktree) => worktree.id);
		};
		expect(await listed(workspace)).toEqual(["outer-1"]);
		expect(await listed(nested)).toEqual(["nested-1"]);
		// A conversation in a subdirectory works in the repository holding it.
		mkdirSync(join(workspace, "packages", "app"), { recursive: true });
		expect(await listed(join(workspace, "packages", "app"))).toEqual(["outer-1"]);
		// A conversation in a managed worktree works in the repository the worktree was created from.
		expect(await listed(inner.worktree.path)).toEqual(["nested-1"]);
		const sibling = await worker.request({
			type: "worker_worktree_create",
			cwd: inner.worktree.path,
			worktreeName: "nested-2",
		});
		if (sibling.type !== "worktree_result") throw new Error(`not created: ${JSON.stringify(sibling)}`);
		expect(commonGitDir(sibling.worktree.path)).toBe(commonGitDir(nested));

		// Even a confirmed creator cannot clean up across repositories.
		const cleanup = { sessionId };
		expect(await worker.request({ type: "worker_worktree_list", cwd: nested, cleanup })).toMatchObject({
			worktrees: [],
		});
		expect(
			await worker.request({ type: "worker_worktree_remove", cwd: nested, worktreeId: "outer-1", cleanup }),
		).toMatchObject({ type: "error", code: "worktree_not_found" });
		// Another repository's worktree is not found, and stays.
		expect(
			await worker.request({ type: "worker_worktree_remove", cwd: nested, worktreeId: "outer-1" }),
		).toMatchObject({ type: "error", code: "worktree_not_found" });
		expect(existsSync(outer.worktree.path)).toBe(true);
		expect(
			await worker.request({ type: "worker_worktree_remove", cwd: nested, worktreeId: "nested-1" }),
		).toMatchObject({ type: "ok" });
		expect(await listed(nested)).toEqual(["nested-2"]);

		// A directory outside the workspace has no repository of it.
		expect(await worker.request({ type: "worker_worktree_list", cwd: realpathSync.native(tmpdir()) })).toMatchObject({
			type: "error",
			code: "invalid_working_directory",
		});
	}, 60_000);

	it.each(["workspace", "outside"] as const)(
		"shares repository scope across linked checkouts (primary location: %s)",
		async (primaryLocation) => {
			const { harness, worker } = await fixture();
			const workspace = harness.workspacePath;
			const primary = primaryLocation === "workspace" ? workspace : join(dirname(workspace), "external");
			if (primaryLocation === "outside") {
				mkdirSync(primary);
				commitRepository(primary);
			}
			const first = join(workspace, ".worktrees", "first");
			const second = join(workspace, ".worktrees", "second");
			git(primary, "worktree", "add", first, "-b", "first");
			git(primary, "worktree", "add", second, "-b", "second");
			const primaryHead = git(primary, "rev-parse", "HEAD");
			git(
				first,
				"-c",
				"user.name=Test",
				"-c",
				"user.email=test@example.test",
				"-c",
				"commit.gpgsign=false",
				"commit",
				"--allow-empty",
				"-m",
				"linked checkout commit",
			);
			const firstHead = git(first, "rev-parse", "HEAD");
			expect(firstHead).not.toBe(primaryHead);
			const subdirectory = join(first, "src");
			mkdirSync(subdirectory);

			const fromFirst = await worker.request({
				type: "worker_worktree_create",
				cwd: subdirectory,
				worktreeName: "from-first",
			});
			const otherCwd = primaryLocation === "workspace" ? primary : second;
			const fromSecond = await worker.request({
				type: "worker_worktree_create",
				cwd: otherCwd,
				worktreeName: "from-second",
			});
			if (fromFirst.type !== "worktree_result" || fromSecond.type !== "worktree_result") {
				throw new Error(`not created: ${JSON.stringify([fromFirst, fromSecond])}`);
			}
			// Repository identity must not change which checkout supplies the default HEAD.
			expect(fromFirst.worktree.baseRef).toBe("first");
			expect(git(fromFirst.worktree.path, "rev-parse", "HEAD")).toBe(firstHead);
			expect(git(fromSecond.worktree.path, "rev-parse", "HEAD")).toBe(primaryHead);
			expect(git(primary, "rev-parse", "HEAD")).toBe(primaryHead);

			const fromManaged = await worker.request({
				type: "worker_worktree_create",
				cwd: fromFirst.worktree.path,
				worktreeName: "from-managed",
			});
			if (fromManaged.type !== "worktree_result") throw new Error(`not created: ${JSON.stringify(fromManaged)}`);
			expect(commonGitDir(fromManaged.worktree.path)).toBe(commonGitDir(primary));
			expect(git(fromManaged.worktree.path, "rev-parse", "HEAD")).toBe(firstHead);

			for (const cwd of [
				first,
				subdirectory,
				second,
				otherCwd,
				fromFirst.worktree.path,
				fromManaged.worktree.path,
			]) {
				const listed = await worker.request({ type: "worker_worktree_list", cwd });
				if (listed.type !== "worktrees_result") throw new Error(`not listed: ${JSON.stringify(listed)}`);
				expect(listed.worktrees.map((worktree) => worktree.id)).toEqual([
					"from-first",
					"from-second",
					"from-managed",
				]);
			}
			if (primaryLocation === "outside") {
				// Sharing Git metadata does not authorize a conversation outside the workspace.
				expect(await worker.request({ type: "worker_worktree_list", cwd: primary })).toMatchObject({
					type: "error",
					code: "invalid_working_directory",
				});
				expect(await worker.request({ type: "worker_worktree_list", cwd: workspace })).toMatchObject({
					type: "worktrees_result",
					worktrees: [],
				});
			}

			expect(
				await worker.request({ type: "worker_worktree_remove", cwd: otherCwd, worktreeId: "from-first" }),
			).toMatchObject({ type: "ok" });
			expect(
				await worker.request({
					type: "worker_worktree_remove",
					cwd: fromManaged.worktree.path,
					worktreeId: "from-second",
				}),
			).toMatchObject({ type: "ok" });
			expect(await worker.request({ type: "worker_worktree_list", cwd: first })).toMatchObject({
				type: "worktrees_result",
				worktrees: [{ id: "from-managed" }],
			});
			expect(existsSync(fromFirst.worktree.path)).toBe(false);
			expect(existsSync(fromSecond.worktree.path)).toBe(false);
		},
		60_000,
	);

	it("does not attribute a worktree to an enclosing repository when its source is no longer a checkout", async () => {
		const { harness, worker } = await fixture();
		const workspace = harness.workspacePath;
		const nested = join(workspace, "nested");
		mkdirSync(nested);
		commitRepository(nested);
		const created = await worker.request({ type: "worker_worktree_create", cwd: nested, worktreeName: "nested-1" });
		if (created.type !== "worktree_result") throw new Error(`not created: ${JSON.stringify(created)}`);
		renameSync(join(nested, ".git"), join(nested, "saved-git"));

		expect(await worker.request({ type: "worker_worktree_list", cwd: workspace })).toMatchObject({
			type: "worktrees_result",
			worktrees: [],
		});
		expect(
			await worker.request({ type: "worker_worktree_remove", cwd: workspace, worktreeId: "nested-1" }),
		).toMatchObject({ type: "error", code: "worktree_not_found" });
		expect(existsSync(created.worktree.path)).toBe(true);
	}, 60_000);

	it.each(["repository", "submodule"] as const)(
		"rejects a nested %s inside a managed checkout instead of managing its enclosing repository",
		async (kind) => {
			const { harness, worker } = await fixture();
			const cwd = harness.workspacePath;
			const outer = await worker.request({ type: "worker_worktree_create", cwd, worktreeName: "outer-1" });
			if (outer.type !== "worktree_result") throw new Error(`not created: ${JSON.stringify(outer)}`);

			const subdirectory = join(outer.worktree.path, "packages", "app");
			mkdirSync(subdirectory, { recursive: true });
			expect(await worker.request({ type: "worker_worktree_list", cwd: subdirectory })).toMatchObject({
				type: "worktrees_result",
				worktrees: [{ id: "outer-1" }],
			});

			const nested = join(outer.worktree.path, "vendor", "project");
			if (kind === "submodule") {
				const source = join(cwd, "project-source");
				mkdirSync(source);
				commitRepository(source);
				git(outer.worktree.path, "-c", "protocol.file.allow=always", "submodule", "add", source, "vendor/project");
			} else {
				mkdirSync(nested, { recursive: true });
				commitRepository(nested);
			}
			const nestedSubdirectory = join(nested, "src");
			mkdirSync(nestedSubdirectory);
			const head = git(cwd, "rev-parse", "HEAD");
			const nestedHead = git(nested, "rev-parse", "HEAD");

			for (const conversationCwd of [nested, nestedSubdirectory]) {
				expect(await worker.request({ type: "worker_worktree_list", cwd: conversationCwd })).toMatchObject({
					type: "error",
					code: "nested_git_repository_unsupported",
				});
				expect(
					await worker.request({
						type: "worker_worktree_create",
						cwd: conversationCwd,
						worktreeName: "nested-request",
					}),
				).toMatchObject({ type: "error", code: "nested_git_repository_unsupported" });
				expect(
					await worker.request({
						type: "worker_worktree_remove",
						cwd: conversationCwd,
						worktreeId: "outer-1",
					}),
				).toMatchObject({ type: "error", code: "nested_git_repository_unsupported" });
			}

			expect(await worker.request({ type: "worker_worktree_list", cwd })).toMatchObject({
				type: "worktrees_result",
				worktrees: [{ id: "outer-1" }],
			});
			expect(existsSync(outer.worktree.path)).toBe(true);
			expect(git(cwd, "rev-parse", "HEAD")).toBe(head);
			expect(git(nested, "rev-parse", "HEAD")).toBe(nestedHead);
			expect(git(cwd, "branch", "--list", "volt/nested-request")).toBe("");
		},
		60_000,
	);

	it("records the conversation that creates a worktree for itself, only one the worker hosts", async () => {
		const { harness, worker, sessionId } = await fixture();
		const cwd = harness.workspacePath;

		const created = await worker.request({ type: "worker_worktree_create", cwd, worktreeName: "own", sessionId });
		expect(created).toMatchObject({
			type: "worktree_result",
			worktree: { id: "own", createdBySessionId: sessionId, sessionIds: [] },
		});
		const unclaimed = await worker.request({ type: "worker_worktree_create", cwd, worktreeName: "extension" });
		if (unclaimed.type !== "worktree_result") throw new Error(`not created: ${JSON.stringify(unclaimed)}`);
		expect(unclaimed.worktree.createdBySessionId).toBeUndefined();
		const listed = await worker.request({ type: "worker_worktree_list", cwd });
		expect(listed).toMatchObject({
			type: "worktrees_result",
			worktrees: [{ id: "own", createdBySessionId: sessionId }, { id: "extension" }],
		});
		const cleanup = { sessionId };
		const owned = await worker.request({ type: "worker_worktree_list", cwd, cleanup });
		expect(owned).toMatchObject({ type: "worktrees_result", worktrees: [{ id: "own" }] });
		for (const response of [created, listed, owned])
			expect(JSON.stringify(response)).not.toContain("createdBySessionRef");
		expect(
			await worker.request({ type: "worker_worktree_remove", cwd, worktreeId: "extension", cleanup }),
		).toMatchObject({ type: "error", code: "worktree_not_found" });
		expect(existsSync(unclaimed.worktree.path)).toBe(true);
		expect(await worker.request({ type: "worker_worktree_remove", cwd, worktreeId: "extension" })).toMatchObject({
			type: "ok",
		});

		// A stored conversation of the workspace the worker does not host is not recorded, and nothing is created.
		const stranger = await harness.createSession();
		expect(
			await worker.request({
				type: "worker_worktree_create",
				cwd,
				worktreeName: "stranger",
				sessionId: stranger.sessionId,
			}),
		).toMatchObject({ type: "error", code: "not_hosted" });
		expect(git(cwd, "branch", "--list", "volt/stranger")).toBe("");
		const absent = { sessionId: stranger.sessionId };
		expect(await worker.request({ type: "worker_worktree_list", cwd, cleanup: absent })).toMatchObject({
			code: "not_hosted",
		});
		expect(
			await worker.request({ type: "worker_worktree_remove", cwd, worktreeId: "own", cleanup: absent }),
		).toMatchObject({ code: "not_hosted" });
	}, 60_000);

	it.each(["custom", "none"] as const)(
		"rechecks creator evidence on removal for a %s store worker",
		async (store) => {
			const { harness, worker, sessionId, ref } = await fixture(store);
			const cwd = harness.workspacePath;
			const cleanup = { sessionId };
			const worktreeId = "own";
			const { stateManager } = harness.services;
			await worker.request({ type: "worker_worktree_create", cwd, worktreeName: worktreeId, sessionId });
			const [record] = await stateManager.listWorktrees(harness.workspaceName);
			expect(record.createdBySessionRef).toEqual(ref ?? null);
			const list = () => worker.request({ type: "worker_worktree_list", cwd, cleanup });
			expect(await list()).toMatchObject({ worktrees: [{ id: worktreeId }] });

			// A previous qualifying list is not permission to remove. Change just the creator evidence.
			const other = await harness.createSession();
			const { createdBySessionRef: _creator, ...older } = record;
			// Lose the proof after selection but before the lifecycle lock, without changing the checkout.
			const remove = WorktreeManager.prototype.remove;
			const pending = vi.spyOn(WorktreeManager.prototype, "remove").mockImplementationOnce(async function (
				this: WorktreeManager,
				...args
			) {
				await stateManager.upsertWorktree(older);
				return remove.call(this, ...args);
			});
			try {
				expect(await worker.request({ type: "worker_worktree_remove", cwd, worktreeId, cleanup })).toMatchObject({
					type: "error",
					code: "worktree_not_found",
				});
			} finally {
				pending.mockRestore();
			}
			expect(await stateManager.listWorktrees(harness.workspaceName)).toEqual([older]);
			expect(existsSync(record.path)).toBe(true);
			const mismatches = ref
				? [
						null,
						{ ...ref, storeId: other.storeId },
						{ ...ref, sessionGeneration: other.sessionGeneration },
						{ ...ref, sessionDirectory: other.sessionDirectory },
					]
				: [{ ...other, sessionId }];
			for (const changed of [
				older,
				...mismatches.map((createdBySessionRef) => ({ ...record, createdBySessionRef })),
			]) {
				await stateManager.upsertWorktree(changed);
				expect(await list()).toMatchObject({ type: "worktrees_result", worktrees: [] });
				expect(await worker.request({ type: "worker_worktree_remove", cwd, worktreeId, cleanup })).toMatchObject({
					type: "error",
					code: "worktree_not_found",
				});
				expect(existsSync(record.path)).toBe(true);
				expect(await stateManager.listWorktrees(harness.workspaceName)).toEqual([changed]);
			}
			// The explicit extension route still permits a non-creator to remove a clean checkout.
			expect(await worker.request({ type: "worker_worktree_remove", cwd, worktreeId })).toMatchObject({
				type: "ok",
			});
			expect(existsSync(record.path)).toBe(false);
		},
		60_000,
	);

	it.each(["moved", "sibling"] as const)(
		"requires the %s creator to be open through holder qualification",
		async (kind) => {
			const { harness, worker, sessionId: parentSessionId } = await fixture();
			const cwd = harness.workspacePath;
			const creator = await harness.createSession();
			const { sessionId } = creator;
			const cleanup = { sessionId };
			const worktreeId = "claimed";
			expect(await worker.request({ type: "worker_hosts", kind, parentSessionId, sessionId })).toMatchObject({
				type: "ok",
			});
			expect(await worker.request({ type: "worker_worktree_list", cwd, cleanup })).toMatchObject({
				code: "not_hosted",
			});
			expect(
				await worker.request({
					type: "worker_ready",
					sessionId,
					...(kind === "moved" ? { sessionRef: creator } : {}),
				}),
			).toMatchObject({ type: "ok" });
			await worker.request({ type: "worker_worktree_create", cwd, worktreeName: worktreeId, sessionId });
			const [record] = await harness.services.stateManager.listWorktrees(harness.workspaceName);
			expect(record.createdBySessionRef).toEqual(creator);
			expect(await worker.request({ type: "worker_worktree_list", cwd, cleanup })).toMatchObject({
				worktrees: [{ id: worktreeId }],
			});

			const held = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const read = sessions.findStoredSessionLocation;
			const lookup = vi.spyOn(sessions, "findStoredSessionLocation").mockImplementation(async (directory, id) => {
				const location = await read(directory, id);
				if (id === sessionId) {
					held.resolve();
					await resume.promise;
				}
				return location;
			});
			const removal = worker.request({ type: "worker_worktree_remove", cwd, worktreeId, cleanup });
			try {
				expect(await Promise.race([held.promise, removal])).toBeUndefined();
				expect(await worker.request({ type: "worker_released", sessionId })).toMatchObject({ type: "ok" });
			} finally {
				lookup.mockRestore();
				resume.resolve();
			}
			expect(await removal).toMatchObject({ type: "error", code: "worktree_not_found" });
			expect(existsSync(record.path)).toBe(true);
			expect(await harness.services.stateManager.listWorktrees(harness.workspaceName)).toMatchObject([record]);
		},
		60_000,
	);

	it.each(["before publication", "after publication", "before a newer close"])(
		"retains the last close when the creator exits %s during worktree creation (#2055)",
		async (phase) => {
			let now = Date.now();
			const timers = checkoutTimers(() => now);
			const { harness, worker, sessionId, ref } = await fixture("custom", timers.options);
			const { state, stateManager } = harness.services;
			const ttlMs = 60_000;
			state.updateSettings({ worktreeCleanup: { retention: { enabled: true, ttlMs } } });
			const unpublished = phase === "before publication";
			const saving = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const persist = state.persistHostState.bind(state);
			const save = vi.spyOn(state, "persistHostState").mockImplementation(async (next) => {
				if (!next.worktrees.some((entry) => entry.id === "creating")) return persist(next);
				if (!unpublished) await persist(next);
				saving.resolve();
				await resume.promise;
				if (unpublished) await persist(next);
			});
			const request = worker
				.request({
					type: "worker_worktree_create",
					cwd: harness.workspacePath,
					worktreeName: "creating",
					sessionId,
				})
				.catch(() => undefined);
			try {
				await saving.promise;
				expect(state.state.worktrees).toHaveLength(unpublished ? 0 : 1);
				if (phase === "before a newer close") {
					const creator = harness.workers.host(harness.workspaceName, sessionId)!;
					await harness.workers.retireWorker(creator.workerId, "authority");
					now += 2_000;
					await harness.openWorker(ref!);
				}
				await harness.workers.stopAll();
				expect(harness.workers.size).toBe(0);
			} finally {
				save.mockRestore();
				resume.resolve();
			}
			const closed = now;
			now += 500;
			await request;
			await vi.waitFor(() => expect(timers.pending()).toHaveLength(1), { timeout: 10_000 });
			const [created] = await stateManager.listWorktrees(harness.workspaceName);
			expect(created).toMatchObject({
				id: "creating",
				createdBySessionRef: ref,
				sessionIds: [],
				inactiveAt: closed,
			});
			expect(existsSync(created.path)).toBe(true);
			now = closed + ttlMs;
			const [deadline] = timers.pending();
			expect(deadline.at).toBe(now);
			deadline.fire();
			await vi.waitFor(
				async () => {
					await harness.services.auditLogger.flush();
					expect(harness.audit().filter((e) => e.type.startsWith("worktree_retention_"))).toMatchObject([
						{ type: "worktree_retention_removed", details: { worktreeId: created.id } },
					]);
				},
				{ timeout: 10_000 },
			);
			expect(existsSync(created.path)).toBe(false);
		},
		60_000,
	);

	it.each(["child", "sibling", "moved", "in-memory"] as const)(
		"reclaims the %s creator's checkout after its worker closes",
		async (kind) => {
			const { harness, worker, sessionId } = await fixture(kind === "in-memory" ? "none" : "default");
			const cwd = harness.workspacePath;
			writeFileSync(join(cwd, ".git", "info", "exclude"), "dist/\n");
			let creator = null;
			if (kind !== "in-memory") {
				creator = await harness.createSession();
				expect(
					await worker.request({
						type: "worker_hosts",
						kind,
						sessionId: creator.sessionId,
						parentSessionId: sessionId,
					}),
				).toMatchObject({ type: "ok" });
			}
			if (kind === "moved" && creator) {
				expect(
					await worker.request({ type: "worker_ready", sessionId: creator.sessionId, sessionRef: creator }),
				).toMatchObject({ type: "ok" });
			}
			const created = await worker.request({
				type: "worker_worktree_create",
				cwd,
				worktreeName: "owned",
				sessionId: creator?.sessionId ?? sessionId,
			});
			if (created.type !== "worktree_result") throw new Error(`Unexpected ${created.type}`);
			const { path } = created.worktree;
			mkdirSync(join(path, "dist"));
			writeFileSync(join(path, "dist", "out.js"), "output");
			const manager = new WorktreeManager({
				agentDir: harness.agentDir,
				stateManager: harness.services.stateManager,
				auditLogger: harness.services.auditLogger,
				hasActiveRuntimeForSession: (workspace, id) => harness.workers.hosts(workspace, id),
				reserveSessionsForRemoval: () => () => {},
			});
			expect(await manager.archiveDisposable(harness.workspaceName, "owned")).toEqual({
				removed: false,
				reason: "busy",
			});
			await harness.workers.stopAll();
			expect(await manager.archiveDisposable(harness.workspaceName, "owned")).toEqual({ removed: true });
			expect(existsSync(path)).toBe(false);
			expect(await manager.findWorktree(harness.workspaceName, "owned")).toMatchObject({
				createdBySessionRef: creator,
				sessionIds: [],
			});
		},
	);

	it("serves the requests only to a worker", async () => {
		const { harness } = await fixture();
		const tui = await harness.connect("tui");
		const cwd = harness.workspacePath;

		expect(await tui.request({ type: "worker_worktree_create", cwd, worktreeName: "issue-12" })).toMatchObject({
			type: "error",
			code: "forbidden",
		});
		expect(await harness.control.request({ type: "worker_worktree_list", cwd })).toMatchObject({
			type: "error",
			code: "forbidden",
		});
		expect(await tui.request({ type: "worker_worktree_remove", cwd, worktreeId: "issue-12" })).toMatchObject({
			type: "error",
			code: "forbidden",
		});
	}, 60_000);
});

describe("a worktree removal refused as busy", () => {
	const RETENTION = "a review or conversation closes by itself once it is idle and no client has been on it for 30m";

	/** The fixture, with a managed worktree `topic` its conversation asked for. */
	async function busyFixture(store: FixtureStore = "default") {
		const { harness, worker, sessionId, ref } = await fixture(store);
		if (!ref) throw new Error("The fixture's conversation is not stored");
		const created = await worker.request({
			type: "worker_worktree_create",
			cwd: harness.workspacePath,
			worktreeName: "topic",
		});
		if (created.type !== "worktree_result") throw new Error(`not created: ${JSON.stringify(created)}`);
		const { path } = created.worktree;
		const stateManager = harness.services.stateManager;
		return {
			harness,
			worker,
			sessionId,
			ref,
			path,
			/** Store a session started in the worktree, and have the worker claim it for the fixture's conversation. */
			async claimInWorktree(
				kind: WorkerHostKind,
				directory = getDefaultSessionDir(harness.agentDir),
			): Promise<SessionReference> {
				const stored = await storeSession(path, directory);
				expect(
					await worker.request({
						type: "worker_hosts",
						kind,
						sessionId: stored.sessionId,
						parentSessionId: sessionId,
					}),
				).toMatchObject({ type: "ok" });
				return stored;
			},
			/** Change the worktree's record as the daemon does when it prepares and binds a review. */
			async updateRecord(change: Partial<IrohRemoteWorkspaceWorktree>): Promise<void> {
				const record = (await stateManager.listWorktrees(harness.workspaceName)).find(({ id }) => id === "topic");
				if (!record) throw new Error("The worktree has no record");
				await stateManager.upsertWorktree({ ...record, ...change });
			},
			/** A review launch of PR 123 in the worktree for `reviewSessionId`: prepared, and not opened yet. */
			launchOf: (reviewSessionId: string): PrReviewLaunch => ({
				sessionId: reviewSessionId,
				requestFingerprint: "f".repeat(64),
				disposition: "created",
				placement: {
					workspaceName: harness.workspaceName,
					workspaceGeneration: harness.generation(),
					worktreeId: "topic",
					cwd: path,
					sourceCwd: harness.workspacePath,
					commonDirectory: commonGitDir(path),
					pullRequest: {
						provider: "github",
						url: "https://github.com/volt-hq/Volt/pull/123",
						number: 123,
						title: "Fix the login page",
						repository: "volt-hq/Volt",
						headRefName: "fix/login",
						headRefOid: git(path, "rev-parse", "HEAD"),
					},
					repositoryId: "volt-hq/volt",
					headRepositoryId: "volt-hq/volt",
					remote: "origin",
				},
			}),
			/** Hold the checkout as a process working in it does, until the test ends. */
			holdCheckout(): void {
				const lock = tryAcquireWorktreeLock(harness.agentDir, path, true);
				if (!lock) throw new Error("The checkout is locked already");
				cleanups.push(async () => lock.close());
			},
			/** Ask for the removal as the CLI does and as a worker does: both get `message`, and the checkout stays. */
			async expectBusy(message: string): Promise<void> {
				const refusal = { type: "error", code: "worktree_busy", message };
				expect(
					await harness.control.request({
						type: "worktree_remove",
						workspaceName: harness.workspaceName,
						worktreeId: "topic",
					}),
				).toMatchObject(refusal);
				expect(
					await worker.request({
						type: "worker_worktree_remove",
						cwd: harness.workspacePath,
						worktreeId: "topic",
					}),
				).toMatchObject(refusal);
				expect(existsSync(path)).toBe(true);
			},
		};
	}

	it("names an open review by its pull request", async () => {
		const { claimInWorktree, updateRecord, launchOf, expectBusy } = await busyFixture();
		const { sessionId, sessionGeneration, storeId } = await claimInWorktree("sibling");
		await updateRecord({
			sessionIds: [sessionId],
			prReviewLaunches: [{ ...launchOf(sessionId), sessionGeneration, storeId }],
		});
		await expectBusy(`a review of PR #123 is open there; ${RETENTION}`);
	}, 60_000);

	it("names a review that was prepared there and has not opened", async () => {
		const { updateRecord, launchOf, expectBusy } = await busyFixture();
		await updateRecord({ prReviewLaunches: [launchOf("pending-review")] });
		await expectBusy("a review of PR #123 was prepared there and has not opened");
	}, 60_000);

	it("reports a prepared review independently of a custom-store holder with the same ID", async () => {
		const { ref, worker, claimInWorktree, updateRecord, launchOf, expectBusy } = await busyFixture("custom");
		const holder = await claimInWorktree("sibling", ref.sessionDirectory);
		const log = await SessionManager.open(holder);
		await log.logWriter.appendSessionInfo("Private title");
		await log.closePersistence();
		const { sessionId } = holder;
		expect(await worker.request({ type: "worker_ready", sessionId })).toMatchObject({ type: "ok" });
		await updateRecord({ sessionIds: [sessionId], prReviewLaunches: [launchOf(sessionId)] });
		await expectBusy(
			`a conversation in another session directory is open there; a review of PR #123 was prepared there and has not opened; ${RETENTION}`,
		);
	}, 60_000);

	it.each([
		{ store: "default", conversation: 'the conversation "Login page"' },
		{ store: "custom", conversation: "a conversation in another session directory" },
	] as const)(
		"names the conversation whose subagents are open there, once ($store store)",
		async ({ store, conversation }) => {
			const { ref, claimInWorktree, holdCheckout, expectBusy } = await busyFixture(store);
			const manager = await SessionManager.open(ref);
			await manager.logWriter.appendSessionInfo("Login page");
			await manager.closePersistence();
			await claimInWorktree("child");
			await claimInWorktree("child");
			holdCheckout();
			await expectBusy(`a subagent of ${conversation} is open there until that conversation closes; ${RETENTION}`);
		},
		60_000,
	);

	it("names a conversation that moved in by its first message, on one line and cut short", async () => {
		const { harness, worker, sessionId, ref, path, holdCheckout, expectBusy } = await busyFixture();
		const manager = await SessionManager.open(ref);
		await manager.logWriter.appendMessage({
			role: "user",
			content: "Fix the login page\nso that it keeps the address a person typed when the password is wrong",
			timestamp: Date.now(),
		});
		await manager.closePersistence();
		// Pull request discovery stays offline: the workspace has project resources nobody trusted.
		writeFileSync(join(harness.workspacePath, ".mcp.json"), "{}");
		expect(
			await worker.request({
				type: "change_observe",
				workspaceName: harness.workspaceName,
				sessionId,
				gitContext: {
					repository: "ws",
					branch: "volt/topic",
					headOid: git(path, "rev-parse", "HEAD"),
					worktree: { id: "topic", name: "topic" },
				},
			}),
		).toMatchObject({ type: "ok" });
		await expect
			.poll(
				() =>
					harness.services.changes.getCheckoutContext(harness.workspaceName, harness.generation(), sessionId)
						?.worktree.id,
			)
			.toBe("topic");
		holdCheckout();
		await expectBusy(
			`the conversation "Fix the login page so that it keeps the address a person ty…" is open there; ${RETENTION}`,
		);
	}, 60_000);

	it("says so when it cannot name the holder, and blames no conversation outside the worktree", async () => {
		const { holdCheckout, expectBusy } = await busyFixture();
		holdCheckout();
		await expectBusy(
			"a Volt session the daemon cannot name may be using the worktree, such as a print run or a --no-session conversation",
		);
	}, 60_000);
});
