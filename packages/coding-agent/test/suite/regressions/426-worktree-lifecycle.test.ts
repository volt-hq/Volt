import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { githubCliCodeHostProvider, type ResolvedPullRequestCheckout } from "../../../src/core/code-host/index.ts";
import { type IrohRemoteAuditEvent, IrohRemoteAuditLogger } from "../../../src/core/remote/iroh/audit.ts";
import { writeIrohRemoteHostState } from "../../../src/core/remote/iroh/state.ts";
import { IrohRemoteHostStateManager } from "../../../src/core/remote/iroh/state-manager.ts";
import { getDefaultSessionDirPath, SessionManager } from "../../../src/core/session-manager.ts";
import { PrReviewCheckoutManager } from "../../../src/daemon/pr-review-checkout.ts";
import { runPrReviewGit } from "../../../src/daemon/pr-review-git.ts";
import { resolveWorktreeCleanupPolicy } from "../../../src/daemon/state.ts";
import { WorktreeLifecycle } from "../../../src/daemon/worktree-lifecycle.ts";
import {
	getWorktreeCheckoutPath,
	type WorktreeGitRunner,
	WorktreeManager,
	WorktreeRetentionSweeper,
} from "../../../src/daemon/worktree-manager.ts";
import { checkoutTimers } from "../../utilities/checkout-timers.ts";
import { createIrohRemoteHostStateFixture } from "../../utilities/iroh-host-state.ts";
import { createHarness } from "../harness.ts";
import { createPrReviewGitSeed } from "../pr-review-git-fixture.ts";

let seed: ReturnType<typeof createPrReviewGitSeed>;
beforeAll(() => {
	seed = createPrReviewGitSeed("base\n", "PR head");
});
afterAll(() => seed.dispose());
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function git(cwd: string, ...args: string[]) {
	return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

async function fixture(maxWorktreesPerWorkspace = 16) {
	const harness = await createHarness({ settings: { lsp: { enabled: false } } });
	cleanups.push(() => harness.cleanup());
	const root = realpathSync(harness.tempDir);
	const source = join(root, "workspace");
	const remote = join(root, "remote.git");
	const { head, base } = seed.copyTo(source, remote);
	const workspace = { name: "project", path: source };
	const agentDir = join(root, "agent");
	const statePath = join(root, "state.json");
	await writeIrohRemoteHostState(statePath, createIrohRemoteHostStateFixture({ workspaces: [workspace] }));
	const events: IrohRemoteAuditEvent[] = [];
	const auditLogger = new IrohRemoteAuditLogger({
		sink: {
			write: (event) => {
				events.push(event);
			},
		},
	});
	const active = new Set<string>();
	const reserved = new Set<string>();
	let now = Date.now();
	const open = () => {
		const state = new IrohRemoteHostStateManager({ statePath });
		const manager = new WorktreeManager({
			agentDir,
			stateManager: state,
			auditLogger,
			maxWorktreesPerWorkspace,
			now: () => now,
			hasActiveRuntimeForSession: (_workspace, id) => active.has(id),
			reserveSessionsForRemoval: (_workspace, ids) => {
				if (ids.some((id) => active.has(id) || reserved.has(id))) return undefined;
				for (const id of ids) reserved.add(id);
				return () => {
					for (const id of ids) reserved.delete(id);
				};
			},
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
	return {
		harness,
		root,
		source,
		remote,
		head,
		base,
		workspace,
		agentDir,
		statePath,
		state,
		manager,
		auditLogger,
		events,
		active,
		reserved,
		open,
		create,
		advance: (ms: number) => {
			now += ms;
		},
		now: () => now,
	};
}

const ttlMs = 60_000;

async function retention(f: Awaited<ReturnType<typeof fixture>>, host = f.open()) {
	const timers = checkoutTimers(f.now);
	const policy = { enabled: true, ttlMs };
	const sweeper = new WorktreeRetentionSweeper({
		manager: host.manager,
		stateManager: host.state,
		getRetentionPolicy: () => policy,
		...timers.options,
	});
	cleanups.push(() => sweeper.dispose());
	await sweeper.reconcile();
	const next = async (remaining = ttlMs) => {
		await vi.waitFor(() => expect(timers.pending().map((t) => t.at)).toEqual([f.now() + remaining]), {
			timeout: 10_000,
		});
		return timers.pending()[0];
	};
	const events = () => f.events.filter((e) => e.type.startsWith("worktree_retention_"));
	return { ...host, sweeper, next, policy, events, pending: timers.pending };
}

function reviewManager(f: Awaited<ReturnType<typeof fixture>>, runGit: WorktreeGitRunner = runPrReviewGit) {
	let number = 1;
	const repository: ResolvedPullRequestCheckout["repository"] = {
		providerId: "github",
		host: "github.com",
		path: "owner/project",
		canonicalId: "github:github.com/owner/project",
	};
	const target = (): ResolvedPullRequestCheckout => ({
		pullRequest: {
			provider: "github",
			url: `https://github.com/owner/project/pull/${number}`,
			number,
			title: "Review",
			repository: "owner/project",
			headRefName: "topic",
			headRefOid: f.head,
		},
		repository,
		headRepository: repository,
		remote: "origin",
		remoteUrl: f.remote,
		headRef: "refs/pull/414/head",
	});
	const reviews = new PrReviewCheckoutManager({
		agentDir: f.agentDir,
		stateManager: f.state,
		worktrees: f.manager,
		runGit,
		hasActiveSession: (_workspace, id) => f.active.has(id),
		provider: {
			...githubCliCodeHostProvider,
			resolvePullRequestCheckout: async () => ({ ok: true, target: target() }),
		},
	});
	const authority = { workspaceGeneration: 1, assertCurrent: () => {} };
	return {
		reviews,
		authority,
		request: (n: number) => {
			number = n;
			return {
				sessionId: `review-${n}`,
				number: String(n),
				expectedPullRequest: { url: target().pullRequest.url, headRefOid: f.head },
			};
		},
	};
}

function lifecycle(f: Awaited<ReturnType<typeof fixture>>, runGit: WorktreeGitRunner) {
	return new WorktreeLifecycle({
		agentDir: f.agentDir,
		stateManager: f.state,
		auditLogger: f.auditLogger,
		checkoutPath: (workspace, id) => getWorktreeCheckoutPath(f.agentDir, workspace.path, id),
		sourcePath: async () => f.source,
		isPreparing: () => false,
		hasActiveSession: () => false,
		reserveSessions: () => () => {},
		storedSessions: async () => [],
		runGit,
	});
}

describe("#426 disposable checkout lifecycle", () => {
	it("preserves ignored writes racing detachment, including across restart and prune", async () => {
		const f = await fixture();
		const record = await f.create("raced");
		writeFileSync(join(f.source, ".git", "info", "exclude"), ".env\n");
		const cleaner = lifecycle(f, async (args, cwd, options) => {
			if (args[0] === "worktree" && args[1] === "move") writeFileSync(join(record.path, ".env"), "irreplaceable\n");
			return runPrReviewGit(args, cwd, options);
		});
		expect(await cleaner.archive(f.workspace.name, record.id)).toEqual({
			removed: false,
			reason: "recovery_required",
		});
		const archived = (await f.state.listWorktrees())[0];
		expect(readFileSync(join(archived.checkoutArchive!.quarantinePath, ".env"), "utf8")).toBe("irreplaceable\n");
		const restarted = f.open();
		await restarted.manager.prune(f.workspace);
		await restarted.manager.resolveSessionWorktree(f.workspace.name, "session-raced");
		expect(readFileSync(join(record.path, ".env"), "utf8")).toBe("irreplaceable\n");
	});

	it("does not delete ignored writes to the original path at removal dispatch", async () => {
		const f = await fixture();
		const record = await f.create("late-write");
		writeFileSync(join(f.source, ".git", "info", "exclude"), ".env\n");
		const cleaner = lifecycle(f, async (args, cwd, options) => {
			if (args[0] === "worktree" && args[1] === "remove") {
				mkdirSync(record.path, { recursive: true });
				writeFileSync(join(record.path, ".env"), "late user write\n");
			}
			return runPrReviewGit(args, cwd, options);
		});
		await cleaner.archive(f.workspace.name, record.id);
		expect(readFileSync(join(record.path, ".env"), "utf8")).toBe("late user write\n");
		await expect(f.manager.resolveSessionWorktree(f.workspace.name, "session-late-write")).rejects.toThrow();
		expect(readFileSync(join(record.path, ".env"), "utf8")).toBe("late user write\n");
	});

	it.each(["empty", "partial", "user-edit"])(
		"recovers interrupted %s restoration without overwriting user files",
		async (phase) => {
			const f = await fixture();
			const record = await f.create("interrupted");
			await f.manager.archiveDisposable(f.workspace.name, record.id);
			const archived = (await f.state.listWorktrees())[0];
			await f.state.upsertWorktree({
				...archived,
				checkoutArchive: { ...archived.checkoutArchive!, restoring: true },
			});
			git(f.source, "worktree", "add", "--no-checkout", record.path, record.branch);
			if (phase !== "empty") {
				git(record.path, "read-tree", "HEAD");
				git(record.path, "checkout-index", "--", "value.txt");
			}
			if (phase === "user-edit") writeFileSync(join(record.path, "value.txt"), "user edits during restart\n");
			const restarted = f.open();
			if (phase === "user-edit") {
				await expect(
					restarted.manager.resolveSessionWorktree(f.workspace.name, "session-interrupted"),
				).rejects.toThrow();
				expect(readFileSync(join(record.path, "value.txt"), "utf8")).toBe("user edits during restart\n");
			} else {
				await restarted.manager.resolveSessionWorktree(f.workspace.name, "session-interrupted");
				expect(git(record.path, "status", "--porcelain")).toBe("");
				expect((await restarted.state.listWorktrees())[0].checkoutArchive).toBeUndefined();
			}
		},
	);

	it("refuses to bind a session if archival wins after lookup", async () => {
		const f = await fixture();
		const record = await f.create("binding");
		expect(await f.manager.findWorktree(f.workspace.name, record.id)).toBeDefined();
		await f.manager.archiveDisposable(f.workspace.name, record.id);
		await expect(f.manager.bindSession(f.workspace.name, record, "tui")).rejects.toThrow("unavailable");
		expect((await f.state.listWorktrees())[0].sessionIds).not.toContain("tui");
	});

	it("skips unrelated PR checkouts before Git inspection and still reuses matching checkouts", async () => {
		const f = await fixture();
		const inspected = new Set<string>();
		const r = reviewManager(f, async (args, cwd, options) => {
			inspected.add(cwd);
			return runPrReviewGit(args, cwd, options);
		});
		const request = r.request(1);
		const first = await r.reviews.prepare(f.workspace, request, r.authority);
		const record = (await f.state.listWorktrees())[0];
		const session = await SessionManager.create(record.path, getDefaultSessionDirPath(f.agentDir), {
			id: request.sessionId,
		});
		try {
			await r.reviews.bind(f.workspace, session.logWriter, record.prReviewLaunches![0].placement, r.authority);
		} finally {
			await session.closePersistence();
		}

		inspected.clear();
		const unrelated = await r.reviews.prepare(f.workspace, r.request(2), r.authority);
		expect(unrelated.disposition).toBe("created");
		expect(unrelated.worktreeId).not.toBe(first.worktreeId);
		expect(inspected.has(record.path)).toBe(false);

		inspected.clear();
		const matching = await r.reviews.prepare(
			f.workspace,
			{ ...r.request(1), sessionId: "review-1-reused" },
			r.authority,
		);
		expect(matching).toMatchObject({ worktreeId: first.worktreeId, disposition: "reused" });
		expect(inspected.has(record.path)).toBe(true);
	});

	it("runs more than 16 completed reviews under defaults, preserving history and restoring exact placement after restart", async () => {
		const f = await fixture();
		const r = reviewManager(f);
		const sessionDir = getDefaultSessionDirPath(f.agentDir);
		for (let n = 1; n <= 18; n++) {
			const request = r.request(n);
			const prepared = await r.reviews.prepare(f.workspace, request, r.authority);
			const record = (await f.state.listWorktrees()).find((entry) => entry.id === prepared.worktreeId)!;
			const sessionManager = await SessionManager.create(record.path, sessionDir, { id: request.sessionId });
			await r.reviews.bind(
				f.workspace,
				sessionManager.logWriter,
				record.prReviewLaunches![0].placement,
				r.authority,
			);
			const runtime = await createHarness({ sessionManager, settings: { lsp: { enabled: false } } });
			try {
				runtime.setResponses([fauxAssistantMessage("Review complete: no findings.")]);
				await runtime.session.prompt("Review this change.");
			} finally {
				await runtime.cleanup();
			}
			await f.manager.markWorktreeInactive(record);
		}
		const records = await f.state.listWorktrees();
		expect(records).toHaveLength(18);
		expect(records.filter((record) => existsSync(record.path))).toHaveLength(16);
		expect(records.filter((record) => record.checkoutArchive)).toHaveLength(2);
		expect(await f.manager.listRecoveryCheckouts()).toEqual([]);
		expect(await SessionManager.listAll(sessionDir)).toHaveLength(18);
		const archived = records.find((record) => record.sessionIds.includes("review-1"))!;
		expect(archived.prReviewLaunches?.[0].sessionGeneration).toBeTruthy();
		expect(git(f.source, "rev-parse", archived.branch)).toBe(f.head);
		const restarted = f.open();
		await restarted.manager.prune(f.workspace);
		const restored = await restarted.manager.resolveSessionWorktree(f.workspace.name, "review-1");
		expect(restored?.path).toBe(archived.path);
		expect(restored?.checkoutArchive).toBeUndefined();
		expect(git(archived.path, "rev-parse", "HEAD")).toBe(f.head);
		expect((await restarted.state.listWorktrees()).filter((record) => existsSync(record.path))).toHaveLength(16);
		expect(JSON.stringify(f.events)).not.toContain(f.root);
	}, 120_000);

	it.each([
		"dirty",
		"untracked",
		"ignored",
		"locked",
		"assume-unchanged",
		"active",
		"pending-attach",
		"preparing",
		"wrong-branch",
		"unknown-directory",
		"adopted",
	])("protects %s checkouts under capacity pressure", async (kind) => {
		const f = await fixture(1);
		const record = await f.create("protected");
		let release: (() => Promise<void>) | undefined;
		if (kind === "dirty") writeFileSync(join(record.path, "value.txt"), "user edits\n");
		if (kind === "untracked") writeFileSync(join(record.path, "notes.txt"), "user notes\n");
		if (kind === "ignored") {
			writeFileSync(join(f.source, ".git", "info", "exclude"), ".env\n");
			writeFileSync(join(record.path, ".env"), "secret\n");
		}
		if (kind === "locked") git(f.source, "worktree", "lock", record.path);
		if (kind === "assume-unchanged") {
			git(record.path, "update-index", "--assume-unchanged", "value.txt");
			writeFileSync(join(record.path, "value.txt"), "hidden edits\n");
		}
		if (kind === "active") f.active.add("session-protected");
		if (kind === "pending-attach") f.reserved.add("session-protected");
		if (kind === "preparing") release = (await f.manager.beginRuntimePreparation(f.workspace.name, record)).release;
		if (kind === "wrong-branch") git(record.path, "checkout", "-b", "user-branch");
		if (kind === "unknown-directory") {
			renameSync(record.path, `${record.path}-saved`);
			mkdirSync(record.path);
			writeFileSync(join(record.path, "notes.txt"), "unknown work\n");
		}
		if (kind === "adopted") await f.state.upsertWorktree({ ...record, disposable: false });
		try {
			expect(await f.manager.create(f.workspace, { id: "next" })).toEqual({
				ok: false,
				error: "worktree_limit_reached",
			});
			expect(existsSync(record.path)).toBe(true);
			expect((await f.state.listWorktrees())[0].checkoutArchive).toBeUndefined();
			expect(JSON.stringify(f.events)).not.toContain(f.root);
		} finally {
			await release?.();
		}
	});

	it("protects pending PR launches, then reclaims admitted inactive snapshots", async () => {
		const f = await fixture(1);
		const r = reviewManager(f);
		const request = r.request(1);
		const prepared = await r.reviews.prepare(f.workspace, request, r.authority);
		f.advance(7_200_000);
		expect(await f.manager.archiveDisposable(f.workspace.name, prepared.worktreeId)).toEqual({
			removed: false,
			reason: "pending_launch",
		});
		const record = (await f.state.listWorktrees())[0];
		const t = await retention(f, f);
		const due = await t.next(0);
		due.fire();
		const retry = await t.next();
		expect(t.events().at(-1)).toMatchObject({
			type: "worktree_retention_skipped",
			details: { reason: "pending_launch" },
		});
		expect(existsSync(record.path)).toBe(true);
		const session = await SessionManager.create(record.path, getDefaultSessionDirPath(f.agentDir), {
			id: request.sessionId,
		});
		await r.reviews.bind(f.workspace, session.logWriter, record.prReviewLaunches![0].placement, r.authority);
		await session.closePersistence();
		f.advance(ttlMs);
		retry.fire();
		await vi.waitFor(() => expect(t.events().at(-1)).toMatchObject({ type: "worktree_retention_removed" }), {
			timeout: 10_000,
		});
		expect(existsSync(record.path)).toBe(false);
		expect(await r.reviews.prepare(f.workspace, request, r.authority)).toEqual(prepared);
		expect(existsSync(record.path)).toBe(true);
	});

	it.each(["default", "custom"])("reclaims a review checkout after deleting its %s-store session", async (store) => {
		const f = await fixture(1);
		const r = reviewManager(f);
		const request = r.request(1);
		await r.reviews.prepare(f.workspace, request, r.authority);
		const record = (await f.state.listWorktrees())[0];
		const session = await SessionManager.create(
			record.path,
			store === "default" ? getDefaultSessionDirPath(f.agentDir) : join(f.root, "custom-sessions"),
			{ id: request.sessionId },
		);
		await r.reviews.bind(f.workspace, session.logWriter, record.prReviewLaunches![0].placement, r.authority);
		const ref = session.getSessionRef()!;
		await session.closePersistence();
		expect(await SessionManager.delete(ref)).toBe(true);
		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({ removed: true });
		expect(existsSync(record.path)).toBe(false);
	});

	it("supersedes queued and locked deadlines and recovers the last close across restart (#2055)", async () => {
		const f = await fixture();
		const record = await f.create("last");
		const first = await retention(f, f);
		const creation = await first.next();
		f.advance(ttlMs - 2_000);
		first.sweeper.onRuntimeDisposed(record);
		const old = await first.next();
		f.advance(2_000);
		creation.fire();
		expect(first.pending()).toEqual([old]);
		// A due callback waits behind a workspace operation. A later release must win even
		// though its inactivity write queues behind the callback in the very same lock.
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const locked = f.state.runWorkspaceWorktreeLifecycle(f.workspace.name, async () => {
			entered.resolve();
			await resume.promise;
			return { result: undefined };
		});
		await entered.promise;
		f.advance(ttlMs - 2_000);
		old.fire();
		first.sweeper.onRuntimeDisposed(record);
		const closed = f.now();
		f.advance(500);
		resume.resolve();
		await locked;
		const latest = await first.next(ttlMs - 500);
		expect((await f.state.listWorktrees())[0].inactiveAt).toBe(closed);
		await first.sweeper.dispose();
		const restarted = await retention(f);
		const early = await restarted.next(ttlMs - 500);
		f.advance(ttlMs - 501);
		early.fire();
		const due = await restarted.next(1);
		expect(first.events()).toEqual([]);
		expect(existsSync(record.path)).toBe(true);
		f.advance(1);
		latest.fire();
		due.fire();
		await vi.waitFor(
			() =>
				expect(first.events()).toMatchObject([
					{ type: "worktree_retention_removed", details: { worktreeId: record.id } },
				]),
			{ timeout: 10_000 },
		);
		expect(existsSync(record.path)).toBe(false);
		expect((await restarted.state.listWorktrees())[0]).toMatchObject({
			inactiveAt: closed,
			sessionIds: ["session-last"],
			checkoutArchive: { head: f.base },
		});
		expect((await restarted.manager.resolveSessionWorktree(f.workspace.name, "session-last"))?.path).toBe(
			record.path,
		);
		expect(git(record.path, "rev-parse", "HEAD")).toBe(f.base);
		expect(JSON.stringify(first.events())).not.toContain(f.root);
	});

	it("stops queued cleanup but drains a final close behind the lifecycle lock on shutdown (#2055)", async () => {
		const f = await fixture();
		const due = await f.create("due");
		const t = await retention(f, f);
		const timer = await t.next();
		const closing = await f.create("closing");
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const locked = f.state.runWorkspaceWorktreeLifecycle(f.workspace.name, async () => {
			entered.resolve();
			await resume.promise;
			return { result: undefined };
		});
		await entered.promise;
		f.advance(ttlMs);
		timer.fire();
		t.sweeper.onRuntimeDisposed(closing);
		const closed = f.now();
		t.sweeper.stopTimers();
		const disposing = t.sweeper.dispose();
		f.advance(2_000);
		resume.resolve();
		await Promise.all([locked, disposing]);
		expect(t.pending()).toEqual([]);
		expect(t.events()).toEqual([]);
		expect(existsSync(due.path)).toBe(true);
		const restarted = await retention(f);
		expect((await restarted.manager.findWorktree(f.workspace.name, closing.id))?.inactiveAt).toBe(closed);
		expect(restarted.pending().map((timer) => timer.at)).toEqual([f.now(), closed + ttlMs]);
	});

	it("neither retries a stale busy result nor lets a cancelled retry replace a newer close (#2055)", async () => {
		const f = await fixture();
		const record = await f.create("held");
		const t = await retention(f, f);
		const prepared = await f.manager.beginRuntimePreparation(f.workspace.name, record, "session-held");
		const creation = await t.next();
		f.advance(ttlMs);
		creation.fire();
		const retry = await t.next();
		expect(t.events()).toMatchObject([{ type: "worktree_retention_skipped", details: { reason: "busy" } }]);
		expect((await f.manager.list(f.workspace))[0].cleanupSkipped).toBe("busy");
		f.advance(ttlMs - 2_000);
		t.sweeper.onRuntimeDisposed(record);
		const deadline = await t.next();
		f.advance(2_000);
		retry.fire();
		expect(t.pending()).toEqual([deadline]);
		const archive = f.manager.archiveDisposable.bind(f.manager);
		const finish = Promise.withResolvers<void>();
		const result = Promise.withResolvers<void>();
		const attempt = vi.spyOn(f.manager, "archiveDisposable").mockImplementationOnce(async (...args) => {
			const skipped = await archive(...args);
			result.resolve();
			await finish.promise;
			return skipped;
		});
		f.advance(ttlMs - 2_000);
		deadline.fire();
		await result.promise;
		await prepared.release();
		f.advance(100);
		t.sweeper.onRuntimeDisposed(record);
		const fresh = await t.next();
		f.advance(1_000);
		finish.resolve();
		await attempt.mock.results[0].value;
		expect(t.pending()).toEqual([fresh]);
		f.advance(ttlMs - 1_000);
		fresh.fire();
		await vi.waitFor(
			() =>
				expect(t.events().map((e) => e.type)).toEqual([
					"worktree_retention_skipped",
					"worktree_retention_skipped",
					"worktree_retention_removed",
				]),
			{ timeout: 10_000 },
		);
		expect((await f.manager.list(f.workspace))[0].cleanupSkipped).toBeUndefined();
	});

	it.each(["remove", "prune"])(
		"retires retries, late writes and skip reasons on %s even for identical adoption (#2055)",
		async (mode) => {
			const f = await fixture();
			const path = join(f.root, "adopted");
			git(f.source, "worktree", "add", "-b", "manual", path);
			const adopt = async () => {
				const added = await f.manager.adopt(f.workspace, { id: "manual", path });
				if (!added.ok) throw new Error(added.error);
				return added.worktree;
			};
			const record = await adopt();
			const t = await retention(f, f);
			const timer = await t.next();
			f.advance(ttlMs);
			timer.fire();
			const retry = await t.next();
			expect((await f.manager.list(f.workspace))[0].cleanupSkipped).toBe("not_disposable");
			const mark = f.manager.markWorktreeInactive.bind(f.manager);
			const resume = Promise.withResolvers<void>();
			const snapshot = await f.state.listWorktrees();
			vi.spyOn(f.state, "listWorktrees").mockImplementationOnce(async () => {
				await resume.promise;
				return snapshot;
			});
			const reconciling = t.sweeper.reconcile();
			const delayed = vi.spyOn(f.manager, "markWorktreeInactive").mockImplementationOnce(async (...args) => {
				await resume.promise;
				return mark(...args);
			});
			if (mode === "remove") {
				writeFileSync(join(path, "scratch"), "keep");
				expect(await f.manager.remove(f.workspace, record.id)).toMatchObject({ error: "worktree_dirty" });
				expect(t.pending()).toEqual([retry]);
				expect((await f.manager.list(f.workspace))[0].cleanupSkipped).toBe("not_disposable");
				t.sweeper.onRuntimeDisposed(record);
				expect(await f.manager.remove(f.workspace, record.id, { force: true })).toEqual({ ok: true });
			} else {
				git(f.source, "worktree", "remove", path);
				expect((await f.manager.prune(f.workspace)).removedRecords).toEqual([record.id]);
			}
			expect(t.pending()).toEqual([]);
			f.advance(-ttlMs);
			git(f.source, "worktree", "add", path, "manual");
			const replacement = await adopt();
			expect(replacement.createdAt).toBe(record.createdAt);
			resume.resolve();
			await delayed.mock.results[0]?.value;
			await reconciling;
			expect(t.pending()).toEqual([]);
			await t.sweeper.reconcile();
			const current = await t.next();
			f.advance(ttlMs * 2);
			retry.fire();
			expect((await f.state.listWorktrees())[0].inactiveAt).toBeUndefined();
			expect((await f.manager.list(f.workspace))[0].cleanupSkipped).toBeUndefined();
			expect(t.events()).toHaveLength(1);
			expect(t.pending()).toEqual([current]);
			current.fire();
			await t.next();
			expect(t.events()).toHaveLength(2);
		},
	);

	it("does not mark or inspect a different generated checkout under the same id (#2055)", async () => {
		const f = await fixture();
		const old = await f.create("replaced");
		const t = await retention(f, f);
		const stale = await t.next();
		expect(await f.manager.remove(f.workspace, old.id, { force: true })).toEqual({ ok: true });
		f.advance(-1);
		const created = await f.manager.create(f.workspace, { id: old.id, branch: "replacement" });
		if (!created.ok) throw new Error(created.error);
		const current = created.worktree;
		expect(current.path).not.toBe(old.path);
		await f.manager.bindSession(f.workspace.name, current, "replacement-session");
		t.sweeper.onRuntimeDisposed(old);
		await t.sweeper.reconcile();
		const due = await t.next();
		f.advance(ttlMs + 1);
		stale.fire();
		expect((await f.state.listWorktrees())[0].inactiveAt).toBeUndefined();
		expect(existsSync(current.path)).toBe(true);
		expect(t.events()).toEqual([]);
		due.fire();
		await vi.waitFor(() => expect(t.events()).toMatchObject([{ type: "worktree_retention_removed" }]), {
			timeout: 10_000,
		});
	});

	it("checks the path inside the lifecycle lock even when both checkouts are due (#2055)", async () => {
		const f = await fixture();
		const old = await f.create("queued");
		writeFileSync(join(old.path, "scratch"), "keep");
		expect(await f.manager.archiveDisposable(f.workspace.name, old.id)).toEqual({ removed: false, reason: "dirty" });
		expect((await f.manager.list(f.workspace))[0].cleanupSkipped).toBe("dirty");
		// Keep both checkouts on disk so either record can be scheduled.
		await f.state.runWorkspaceWorktreeLifecycle(f.workspace.name, async () => ({
			result: undefined,
			removeWorktreeIds: [old.id],
		}));
		const created = await f.manager.create(f.workspace, { id: old.id, branch: "replacement" });
		if (!created.ok) throw new Error(created.error);
		await f.manager.bindSession(f.workspace.name, created.worktree, "replacement-session");
		const current = { ...(await f.state.listWorktrees())[0], inactiveAt: f.now() + 1_000 };
		expect(current.path).not.toBe(old.path);
		expect(current.createdAt).toBe(old.createdAt);
		writeFileSync(join(f.source, ".git", "info", "exclude"), "node_modules/\n");
		mkdirSync(join(current.path, "node_modules"));
		const output = join(current.path, "node_modules", "dependency");
		writeFileSync(output, "installed");

		// Stage the two real records without a retirement notification. The old callback must
		// still own its schedule when the transaction ahead of it publishes the new location.
		await f.state.upsertWorktree(old);
		const t = await retention(f, f);
		const stale = await t.next();
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const replacing = f.state.runWorkspaceWorktreeLifecycle(f.workspace.name, async () => {
			entered.resolve();
			await resume.promise;
			return { result: undefined, worktree: current };
		});
		await entered.promise;
		f.advance(ttlMs + 1_000);
		stale.fire();
		resume.resolve();
		await replacing;
		await t.sweeper.reconcile();
		expect(await f.state.listWorktrees()).toEqual([current]);
		expect(readFileSync(join(current.path, "value.txt"), "utf8").trim()).toBe("base");
		expect(readFileSync(output, "utf8")).toBe("installed");
		expect(git(current.path, "branch", "--show-current")).toBe(current.branch);
		expect(git(current.path, "rev-parse", "HEAD")).toBe(f.base);
		expect(t.events()).toMatchObject([{ type: "worktree_retention_skipped", details: { reason: "dirty" } }]);
		expect((await f.manager.list(f.workspace))[0].cleanupSkipped).toBeUndefined();
		const due = await t.next(0);
		expect(due.at).toBe(current.inactiveAt + ttlMs);
		due.fire();
		await vi.waitFor(
			() =>
				expect(t.events().map((event) => event.type)).toEqual([
					"worktree_retention_skipped",
					"worktree_retention_removed",
				]),
			{
				timeout: 10_000,
			},
		);
		expect(existsSync(current.path)).toBe(false);
	});

	it("retries a failed inactivity write with the actual close time, not the retry time (#2055)", async () => {
		const f = await fixture();
		const record = await f.create("retry");
		const t = await retention(f, f);
		const stale = await t.next();
		vi.spyOn(f.manager, "markWorktreeInactive").mockRejectedValueOnce(new Error("write failed"));
		f.advance(ttlMs - 2_000);
		const closed = f.now();
		t.sweeper.onRuntimeDisposed(record);
		const retry = await t.next();
		f.advance(ttlMs);
		stale.fire();
		expect((await f.state.listWorktrees())[0].inactiveAt).toBeUndefined();
		expect(t.events()).toEqual([]);
		retry.fire();
		const due = await t.next(0);
		expect((await f.open().state.listWorktrees())[0].inactiveAt).toBe(closed);
		expect(existsSync(record.path)).toBe(true);
		due.fire();
		await vi.waitFor(() => expect(t.events()).toMatchObject([{ type: "worktree_retention_removed" }]), {
			timeout: 10_000,
		});
	});

	it("leaves pending checkouts alone and rechecks a disabled policy (#2055)", async () => {
		const f = await fixture();
		const result = await f.manager.create(f.workspace, { id: "pending" });
		if (!result.ok) throw new Error(result.error);
		const t = await retention(f, f);
		const timer = await t.next();
		f.advance(ttlMs);
		timer.fire();
		const retry = await t.next();
		expect(t.events()).toMatchObject([{ type: "worktree_retention_skipped", details: { reason: "pending_launch" } }]);
		t.policy.enabled = false;
		f.advance(ttlMs);
		retry.fire();
		t.sweeper.onRuntimeDisposed(result.worktree);
		expect((await f.state.listWorktrees())[0].inactiveAt).toBeUndefined();
		expect(t.pending()).toEqual([]);
		expect(t.events()).toHaveLength(1);
		expect(existsSync(result.worktree.path)).toBe(true);
	});

	it("reconstructs overdue retention from durable state after restart without another disposal", async () => {
		const f = await fixture();
		const record = await f.create("old");
		await f.manager.markWorktreeInactive(record);
		f.advance(3_600_001);
		const restarted = f.open();
		const sweeper = new WorktreeRetentionSweeper({
			manager: restarted.manager,
			stateManager: restarted.state,
			getRetentionPolicy: () => resolveWorktreeCleanupPolicy({}).retention,
			now: f.now,
		});
		try {
			await vi.waitFor(
				() => expect(f.events).toContainEqual(expect.objectContaining({ type: "worktree_retention_removed" })),
				{ timeout: 20_000 },
			);
			expect(existsSync(record.path)).toBe(false);
			expect((await restarted.state.listWorktrees())[0]).toMatchObject({
				sessionIds: ["session-old"],
				checkoutArchive: { head: f.base },
			});
		} finally {
			await sweeper.dispose();
		}
	});

	it("serializes concurrent creates and resume preparations without losing bindings or exceeding capacity", async () => {
		const f = await fixture(2);
		const old = await f.create("old");
		await f.create("other");
		expect(await f.manager.archiveDisposable(f.workspace.name, old.id)).toEqual({ removed: true });
		const [preparation, created] = await Promise.all([
			f.manager.beginRuntimePreparation(f.workspace.name, old, "session-old"),
			f.manager.create(f.workspace, { id: "new" }),
		]);
		try {
			expect(created.ok).toBe(true);
			expect(existsSync(old.path)).toBe(true);
			expect(await f.manager.archiveDisposable(f.workspace.name, old.id)).toEqual({
				removed: false,
				reason: "busy",
			});
			expect((await f.state.listWorktrees()).filter((record) => existsSync(record.path))).toHaveLength(2);
		} finally {
			await preparation.release();
		}
	});

	it("refuses resume if an archived branch moved and never resets user work", async () => {
		const f = await fixture();
		const record = await f.create("moved");
		await f.manager.archiveDisposable(f.workspace.name, record.id);
		git(f.source, "branch", "-f", record.branch, f.head);
		await expect(f.manager.resolveSessionWorktree(f.workspace.name, "session-moved")).rejects.toThrow(
			"branch changed",
		);
		expect(existsSync(record.path)).toBe(false);
		expect(git(f.source, "rev-parse", record.branch)).toBe(f.head);
	});

	it("protects a live descendant found through stored cwd even when its binding is missing", async () => {
		const f = await fixture();
		const record = await f.create("descendant");
		const session = await SessionManager.create(record.path, getDefaultSessionDirPath(f.agentDir), {
			id: "unbound-child",
		});
		await session.closePersistence();
		f.active.add("unbound-child");
		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({
			removed: false,
			reason: "busy",
		});
		expect(readFileSync(join(record.path, "value.txt"), "utf8")).toBe("base\n");
	});
});
