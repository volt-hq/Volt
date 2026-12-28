import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { uuidv7 } from "@hansjm10/volt-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ConversationOpenRequest, openDaemonConversation } from "../../../src/client/daemon-conversation.ts";
import { ProtocolClient } from "../../../src/client/protocol-client.ts";
import { IrohRemoteHostStateManager } from "../../../src/core/remote/iroh/state-manager.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createIrohDaemonService } from "../../../src/daemon/iroh-service.ts";
import { getDaemonPaths } from "../../../src/daemon/paths.ts";
import { resolveWorktreeCleanupPolicy, VoltdStateStore } from "../../../src/daemon/state.ts";
import { WorkerDaemonClient } from "../../../src/daemon/worker/daemon-client.ts";
import { isWorktreeLocked } from "../../../src/daemon/worktree-lock.ts";
import { WorktreeManager, WorktreeRetentionSweeper } from "../../../src/daemon/worktree-manager.ts";
import { checkoutTimers } from "../../utilities/checkout-timers.ts";
import { nativeIrohAvailable, pairPhone } from "../../utilities/daemon-phone.ts";
import { createDaemonHarness } from "../daemon-harness.ts";

const ttlMs = 60_000;
const wait = { timeout: 15_000 };
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllEnvs();
});

function git(cwd: string, ...args: string[]) {
	return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function pauseRelease(sessionId: string) {
	const held = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	cleanups.push(async () => resume.resolve());
	const released = WorkerDaemonClient.prototype.released;
	vi.spyOn(WorkerDaemonClient.prototype, "released").mockImplementation(async function (this: WorkerDaemonClient, id) {
		if (id === sessionId) {
			held.resolve();
			await resume.promise;
		}
		return released.call(this, id);
	});
	return { held: held.promise, resume: resume.resolve };
}

async function fixture() {
	let now = Date.now() + ttlMs;
	const timers = checkoutTimers(() => now);
	const h = await createDaemonHarness({
		detachedRuntimeTtlMs: 3_600_000,
		extensions: [createIrohDaemonService({ relayMode: "disabled" }, { worktreeRetention: timers.options })],
	});
	cleanups.push(() => h.dispose());
	vi.stubEnv("VOLT_CODING_AGENT_DIR", h.agentDir);
	const { services, workspaceName, workspacePath, workers, control } = h;
	services.state.updateSettings({ worktreeCleanup: { retention: { enabled: true, ttlMs } } });
	mkdirSync(join(workspacePath, "src"));
	writeFileSync(join(workspacePath, "src", "tracked"), "base\n");
	git(workspacePath, "init", "--initial-branch=main");
	git(workspacePath, "add", "src");
	git(
		workspacePath,
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.test",
		"commit",
		"--no-gpg-sign",
		"-m",
		"base",
	);
	const record = async (id: string) => {
		const current = (await services.stateManager.listWorktrees(workspaceName)).find((r) => r.id === id);
		if (!current) throw new Error(`Missing checkout: ${id}`);
		return current;
	};
	const create = async (worktreeName: string) => {
		const result = await control.request({ type: "worktree_create", workspaceName, worktreeName });
		if (result.type !== "worktree_result") throw new Error(JSON.stringify(result));
		return record(worktreeName);
	};
	let clients = 0;
	const open = async (cwd: string, target: ConversationOpenRequest["target"] = { kind: "new" }) => {
		const { opened, transport } = await openDaemonConversation(await h.connect("tui"), {
			target,
			spawn: { cwd, env: {}, config: {}, persist: true, session: {} },
			clientKey: `terminal-${++clients}`,
		});
		const client = new ProtocolClient({ followMoves: "reconnect" });
		cleanups.push(() => client.stop());
		await client.connect(transport);
		return { client, id: opened.sessionId };
	};
	const resumeUnbound = async (path: string) => {
		const cwd = join(path, "src");
		const sessionDir = join(h.agentDir, "external");
		const session = await SessionManager.create(cwd, sessionDir);
		const sessionId = session.getSessionRef()!.sessionId;
		await session.closePersistence();
		return open(cwd, { kind: "session", sessionId, sessionDir });
	};
	const detached = async (id: string, runtimeActivity: "running" | "idle" = "idle") => {
		await vi.waitFor(
			() =>
				expect(workers.runtimeStates(workspaceName).get(id)).toEqual({ runtimeState: "detached", runtimeActivity }),
			wait,
		);
	};
	const release = async (id: string) => {
		await detached(id);
		expect(await workers.closeUnused(id, new AbortController().signal)).toBe(true);
		expect(workers.hosts(workspaceName, id)).toBe(false);
	};
	const close = async ({ client, id }: Awaited<ReturnType<typeof open>>) => {
		await client.stop();
		await release(id);
	};
	const deadline = async (id: string) => {
		await vi.waitFor(() => expect(timers.pending().map((t) => t.at)).toEqual([now + ttlMs]), wait);
		expect((await record(id)).inactiveAt).toBe(now);
		return timers.pending()[0];
	};
	const events = async () => {
		await services.auditLogger.flush();
		return h.audit().filter((e) => e.type.startsWith("worktree_retention_"));
	};
	return {
		h,
		open,
		resumeUnbound,
		close,
		release,
		detached,
		record,
		create,
		events,
		deadline,
		pending: timers.pending,
		now: () => now,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

describe("#2055 timed checkout retention", () => {
	it.each(["default", "custom"])(
		"follows new, fork and resumed terminal conversations in the %s store",
		async (store) => {
			const f = await fixture();
			const topic = await f.create("topic");
			const untouched = await f.create("unused");
			const sessionDir = store === "custom" ? join(f.h.agentDir, "custom") : undefined;
			const keepAlive = await f.open(f.h.workspacePath);
			const fresh = await f.open(topic.path, { kind: "new", sessionDir });
			await f.close(fresh);
			const first = await f.deadline(topic.id);
			const cwd = join(topic.path, "src");
			f.advance(ttlMs - 2_000);
			const fork = await f.open(cwd, { kind: "fork", source: { sessionId: fresh.id, sessionDir }, sessionDir });
			await f.close(fork);
			const second = await f.deadline(topic.id);
			f.advance(2_000);
			first.fire();
			expect(f.pending()).toEqual([second]);
			const resumed = await f.open(cwd, { kind: "session", sessionId: fork.id, sessionDir });
			expect(resumed.id).toBe(fork.id);
			f.advance(ttlMs - 4_000);
			await f.close(resumed);
			const last = await f.deadline(topic.id);
			f.advance(2_000);
			second.fire();
			expect(await f.events()).toEqual([]);
			expect(existsSync(topic.path)).toBe(true);
			expect((await f.record(untouched.id)).inactiveAt).toBeUndefined();
			f.advance(ttlMs - 2_000);
			last.fire();
			await vi.waitFor(
				async () =>
					expect(await f.events()).toMatchObject([
						{ type: "worktree_retention_removed", details: { worktreeId: topic.id } },
					]),
				wait,
			);
			expect(existsSync(topic.path)).toBe(false);
			expect(existsSync(untouched.path)).toBe(true);
			expect(f.h.workers.hosts(f.h.workspaceName, keepAlive.id)).toBe(true);
			const archived = await f.record(topic.id);
			expect(archived.sessionIds).toEqual([fresh.id, fork.id]);
			expect(archived.checkoutArchive?.head).toBe(git(f.h.workspacePath, "rev-parse", topic.branch));
			if (store === "custom")
				expect(archived.customSessionRefs).toMatchObject([
					{ sessionId: fresh.id, sessionDirectory: sessionDir },
					{ sessionId: fork.id, sessionDirectory: sessionDir },
				]);
			expect(JSON.stringify(await f.events())).not.toContain(topic.path);
		},
		60_000,
	);

	it("counts detached conversations until worker exit and replaces a genuine busy retry", async () => {
		const f = await fixture();
		const topic = await f.create("detached");
		const first = await f.open(topic.path);
		await f.close(first);
		const original = await f.deadline(topic.id);
		const closed = f.now();
		const next = await f.open(topic.path, { kind: "session", sessionId: first.id });
		const companion = await f.open(topic.path);
		await next.client.stop();
		await f.detached(next.id);
		await f.close(companion);
		expect((await f.record(topic.id)).inactiveAt).toBe(closed);
		f.advance(ttlMs);
		original.fire();
		await vi.waitFor(
			async () =>
				expect(await f.events()).toMatchObject([
					{ type: "worktree_retention_skipped", details: { reason: "busy" } },
				]),
			wait,
		);
		await vi.waitFor(() => expect(f.pending()).toHaveLength(1), wait);
		const retry = f.pending()[0];
		f.advance(ttlMs - 2_000);
		await f.h.workers.fenceWorkspace(f.h.workspaceName, { all: true });
		const actual = await f.deadline(topic.id);
		f.advance(2_000);
		retry.fire();
		expect(f.pending()).toEqual([actual]);
		expect(existsSync(topic.path)).toBe(true);
		f.advance(ttlMs - 2_000);
		actual.fire();
		await vi.waitFor(
			async () =>
				expect((await f.events()).map((e) => e.type)).toEqual([
					"worktree_retention_skipped",
					"worktree_retention_removed",
				]),
			wait,
		);
	}, 60_000);

	it("drains a queued close and the last hosted conversation at shutdown before restarting retention", async () => {
		const f = await fixture();
		const { services, workspaceName, workers, agentDir } = f.h;
		const queued = await f.create("queued");
		const live = await f.create("live");
		const first = await f.open(live.path);
		await f.close(first);
		const stale = await f.deadline(live.id);
		const kept = await f.open(live.path, { kind: "session", sessionId: first.id });
		const closing = await f.open(queued.path);
		await closing.client.stop();
		await f.detached(closing.id);
		f.advance(ttlMs);
		// Delay the close at the lifecycle boundary without blocking unrelated control requests
		// that the daemon has to drain before it can stop its workers.
		const resume = Promise.withResolvers<void>();
		const mark = WorktreeManager.prototype.markWorktreeInactive;
		const delayed = vi
			.spyOn(WorktreeManager.prototype, "markWorktreeInactive")
			.mockImplementationOnce(async function (this: WorktreeManager, ...args) {
				await resume.promise;
				return mark.call(this, ...args);
			});
		const closed = f.now();
		let shutdown: Promise<number>;
		try {
			await f.release(closing.id);
			f.advance(1_000);
			expect(workers.hosts(workspaceName, kept.id)).toBe(true);
			shutdown = f.h.shutdown();
			await vi.waitFor(() => expect(workers.hosts(workspaceName, kept.id)).toBe(false), wait);
			expect(f.pending()).toEqual([]);
			stale.fire();
		} finally {
			resume.resolve();
		}
		expect(await shutdown).toBe(0);
		delayed.mockRestore();
		expect(f.pending()).toEqual([]);
		expect(await f.events()).toEqual([]);

		// Restart the state store and checkout scheduler from disk, not the daemon's in-memory snapshot.
		f.advance(2_000);
		const store = new VoltdStateStore({ statePath: getDaemonPaths(agentDir).statePath });
		const persisted = await store.load();
		expect(persisted.worktrees).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ path: queued.path, inactiveAt: closed }),
				expect.objectContaining({ path: live.path, inactiveAt: closed + 1_000 }),
			]),
		);
		const stateManager = new IrohRemoteHostStateManager({ initialState: store.getHostState() });
		const manager = new WorktreeManager({ agentDir, stateManager, auditLogger: services.auditLogger });
		const timers = checkoutTimers(f.now);
		const restarted = new WorktreeRetentionSweeper({
			manager,
			stateManager,
			...timers.options,
			getRetentionPolicy: () => resolveWorktreeCleanupPolicy(persisted.settings).retention,
		});
		cleanups.push(() => restarted.dispose());
		await restarted.reconcile();
		expect(timers.pending().map((timer) => timer.at)).toEqual([closed + ttlMs, closed + 1_000 + ttlMs]);
		expect(existsSync(queued.path)).toBe(true);
		expect(existsSync(live.path)).toBe(true);
	}, 60_000);

	it("tracks an unbound custom resume without turning its placement into a binding", async () => {
		const f = await fixture();
		const topic = await f.create("unbound");
		const resumed = await f.resumeUnbound(topic.path);
		await f.close(resumed);
		const timer = await f.deadline(topic.id);
		expect((await f.record(topic.id)).sessionIds).toEqual([]);
		f.advance(ttlMs);
		timer.fire();
		await vi.waitFor(
			async () =>
				expect(await f.events()).toMatchObject([
					{ type: "worktree_retention_skipped", details: { reason: "pending_launch" } },
				]),
			wait,
		);
		expect(existsSync(topic.path)).toBe(true);
	}, 60_000);

	it("protects an unbound custom resume between checkout teardown and host release", async () => {
		const f = await fixture();
		const topic = await f.create("renewed");
		const first = await f.open(topic.path);
		await f.close(first);
		const original = await f.deadline(topic.id);
		const closed = f.now();
		f.advance(ttlMs - 2_000);
		const resumed = await f.resumeUnbound(topic.path);
		const release = pauseRelease(resumed.id);
		const closing = f.close(resumed);
		try {
			await release.held;
			expect(isWorktreeLocked(f.h.agentDir, topic.path)).toBe(false);
			expect(f.h.workers.hosts(f.h.workspaceName, resumed.id)).toBe(true);
			f.advance(2_000);
			original.fire();
			await vi.waitFor(async () => expect(await f.events()).toHaveLength(1), wait);
			expect(existsSync(topic.path)).toBe(true);
			expect(await f.events()).toMatchObject([
				{ type: "worktree_retention_skipped", details: { worktreeId: topic.id, reason: "busy" } },
			]);
			expect(await f.record(topic.id)).toMatchObject({ inactiveAt: closed, sessionIds: [first.id] });
			await vi.waitFor(() => expect(f.pending()).toHaveLength(1), wait);
			f.advance(2_000);
		} finally {
			release.resume();
			await closing;
		}
		const renewed = await f.deadline(topic.id);
		f.advance(ttlMs - 1);
		expect(existsSync(topic.path)).toBe(true);
		f.advance(1);
		renewed.fire();
		await vi.waitFor(
			async () =>
				expect(await f.events()).toMatchObject([
					{ type: "worktree_retention_skipped" },
					{ type: "worktree_retention_removed", success: true, details: { worktreeId: topic.id } },
				]),
			wait,
		);
		expect(existsSync(topic.path)).toBe(false);
		expect((await f.record(topic.id)).sessionIds).toEqual([first.id]);
		expect(f.pending()).toEqual([]);
	}, 60_000);

	it("counts detached work until release but not extra clients or temporary rename claims", async () => {
		const f = await fixture();
		const topic = await f.create("shared");
		const running = await f.open(topic.path);
		const attached = await f.open(topic.path, { kind: "session", sessionId: running.id });
		const other = await f.open(join(topic.path, "src"));
		const editor = await f.open(f.h.workspacePath);
		// A log created off-daemon has never hosted a conversation in this checkout.
		const unused = await f.create("unmarked");
		const stored = await SessionManager.create(unused.path, f.h.services.workspaceSessions.sessionDir);
		const storedId = stored.getSessionRef()!.sessionId;
		await stored.closePersistence();
		await editor.client.intent("set_session_name", { sessionId: storedId, name: "only edited" });
		expect((await f.record(unused.id)).inactiveAt).toBeUndefined();
		expect(f.pending()).toEqual([]);
		const reply = Promise.withResolvers<void>();
		cleanups.push(async () => reply.resolve());
		f.h.faux.setResponses([
			async () => {
				await reply.promise;
				return fauxAssistantMessage("done");
			},
		]);
		await running.client.prompt("continue after detach");
		await attached.client.stop();
		expect(await f.h.workers.closeUnused(running.id, new AbortController().signal)).toBe(false);
		await running.client.stop();
		await f.detached(running.id, "running");
		await f.close(other);
		f.advance(ttlMs * 2);
		expect((await f.record(topic.id)).inactiveAt).toBeUndefined();
		expect(f.pending()).toEqual([]);
		reply.resolve();
		await f.detached(running.id);
		// Hold a claim on a different bound log over the final real close.
		const release = pauseRelease(other.id);
		const renamed = editor.client.intent("set_session_name", { sessionId: other.id, name: "renamed" });
		await release.held;
		expect(f.h.workers.host(f.h.workspaceName, other.id)?.kind).toBe("sibling");
		await f.release(running.id);
		const timer = await f.deadline(topic.id);
		const closed = f.now();
		try {
			for (const force of [false, true]) {
				expect(
					await f.h.control.request({
						type: "worktree_remove",
						workspaceName: f.h.workspaceName,
						worktreeId: topic.id,
						force,
					}),
				).toMatchObject({ code: "worktree_busy" });
			}
			await f.h.services.auditLogger.flush();
			expect(f.h.audit().filter((event) => event.type === "worker_close" && event.details?.force)).toEqual([]);
			f.advance(5_000);
		} finally {
			release.resume();
		}
		await renamed;
		f.advance(ttlMs - 6_000);
		await editor.client.intent("set_session_name", { sessionId: running.id, name: "just before expiry" });
		const { sessions } = await editor.client.query("sessions", { scope: "all" });
		expect(sessions.find((s) => s.sessionId === running.id)?.sessionName).toBe("just before expiry");
		expect((await f.record(topic.id)).inactiveAt).toBe(closed);
		expect(f.pending()).toEqual([timer]);
		f.advance(1_000);
		timer.fire();
		await vi.waitFor(
			async () => expect(await f.events()).toMatchObject([{ type: "worktree_retention_removed" }]),
			wait,
		);
		await f.close(editor);
	}, 60_000);

	it("keeps a creator's exact log distinct from its namesake and waits for the other checkout user", async () => {
		const f = await fixture();
		const { agentDir, workspacePath } = f.h;
		const sessionDir = join(agentDir, "creator");
		const owner = await f.open(workspacePath, { kind: "new", sessionDir });
		f.h.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", name: "tool" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("working there"),
		]);
		await owner.client.promptAndWait("enter the checkout");
		const created = await f.record("tool");
		expect(created.createdBySessionRef).toMatchObject({ sessionId: owner.id, sessionDirectory: sessionDir });
		expect(created.sessionIds).toEqual([]);
		const user = await f.open(created.path);
		await f.close(owner);
		expect((await f.record("tool")).inactiveAt).toBeUndefined();
		f.advance(5_000);
		await f.close(user);
		await f.deadline("tool");
		f.advance(5_000);
		const creator = await f.open(workspacePath, { kind: "session", sessionId: owner.id, sessionDir });
		await f.close(creator);
		const deadline = await f.deadline("tool");
		const closed = f.now();
		f.advance(5_000);
		const namesake = await f.open(workspacePath, { kind: "new", sessionId: owner.id });
		await f.close(namesake);
		expect((await f.record("tool")).inactiveAt).toBe(closed);
		expect(f.pending()).toEqual([deadline]);
		f.advance(ttlMs - 5_000);
		deadline.fire();
		await vi.waitFor(
			async () => expect(await f.events()).toMatchObject([{ type: "worktree_retention_removed" }]),
			wait,
		);
		expect((await f.record("tool")).sessionIds).toEqual([user.id]);
	}, 60_000);

	it("forgets a detached occupant when prune retires and the same path is adopted again", async () => {
		const f = await fixture();
		const { workspaceName, workspacePath, control } = f.h;
		const keeper = await f.open(workspacePath);
		const path = join(f.h.agentDir, "external");
		git(workspacePath, "worktree", "add", "-b", "reuse", path);
		expect(
			await control.request({ type: "worktree_adopt", workspaceName, path, worktreeName: "reuse" }),
		).toMatchObject({ type: "worktree_result" });
		const old = await f.record("reuse");
		const occupant = await f.open(old.path);
		await occupant.client.stop();
		await f.detached(occupant.id);
		const hosted = f.h.workers.hostedSessions(workspaceName);
		const workerId = f.h.workers.host(workspaceName, occupant.id)!.workerId;
		const ref = f.h.workers.sessionRefOf(workerId, occupant.id);
		expect(ref?.sessionId).toBe(occupant.id);
		expect(await control.request({ type: "worktree_remove", workspaceName, worktreeId: old.id })).toMatchObject({
			code: "worktree_busy",
		});
		git(workspacePath, "worktree", "remove", old.path);
		expect(await control.request({ type: "worktree_prune", workspaceName })).toMatchObject({
			type: "worktree_prune_result",
		});
		git(workspacePath, "worktree", "add", old.path, old.branch);
		expect(
			await control.request({ type: "worktree_adopt", workspaceName, path: old.path, worktreeName: old.id }),
		).toMatchObject({ type: "worktree_result" });
		expect(f.h.workers.hostedSessions(workspaceName)).toEqual(hosted);
		expect(f.h.workers.sessionRefOf(workerId, occupant.id)).toEqual(ref);
		await f.release(occupant.id);
		f.advance(ttlMs * 2);
		expect((await f.record(old.id)).inactiveAt).toBeUndefined();
		expect(f.h.workers.hosts(workspaceName, keeper.id)).toBe(true);
		const list = await control.request({ type: "worktree_list", workspaceName });
		if (list.type !== "worktrees_result") throw new Error(list.type);
		expect(list.worktrees[0]).toMatchObject({ id: old.id, path: old.path, available: true });
		expect(list.worktrees[0].cleanupSkipped).toBeUndefined();
		expect(f.pending()).toEqual([]);
		expect(await f.events()).toEqual([]);
	}, 60_000);

	it.skipIf(!nativeIrohAvailable)(
		"uses the same clock for phone and terminal and restores the exact archived log",
		async () => {
			const f = await fixture();
			const topic = await f.create("phone");
			const paired = await pairPhone(f.h);
			cleanups.push(() => paired.close());
			const sessionId = uuidv7();
			const phone = await paired.openConversation({ target: "new", sessionId, worktreeId: topic.id });
			expect(phone.handshake).toMatchObject({ success: true, sessionId });
			const second = await pairPhone(f.h, { label: "second" });
			cleanups.push(() => second.close());
			const attached = await second.openConversation({ target: "session", sessionId });
			expect(attached.handshake).toMatchObject({ success: true, sessionId });
			const terminal = await f.open(topic.path);
			await f.close(terminal);
			await phone.close();
			expect(await f.h.workers.closeUnused(sessionId, new AbortController().signal)).toBe(false);
			await attached.close();
			await f.detached(sessionId);
			expect((await f.record(topic.id)).inactiveAt).toBeUndefined();
			await f.release(sessionId);
			const deadline = await f.deadline(topic.id);
			f.advance(ttlMs);
			deadline.fire();
			await vi.waitFor(
				async () => expect(await f.events()).toMatchObject([{ type: "worktree_retention_removed" }]),
				wait,
			);
			expect(existsSync(topic.path)).toBe(false);
			const archived = await f.record(topic.id);
			const resumed = await paired.openConversation({ target: "session", sessionId });
			expect(resumed.handshake).toMatchObject({ success: true, sessionId });
			expect(git(topic.path, "rev-parse", "HEAD")).toBe(archived.checkoutArchive?.head);
			expect(await SessionManager.findForResume(f.h.services.workspaceSessions.sessionDir, sessionId)).toBeDefined();
			await resumed.close();
			await f.release(sessionId);
			await f.deadline(topic.id);
		},
		60_000,
	);
});
