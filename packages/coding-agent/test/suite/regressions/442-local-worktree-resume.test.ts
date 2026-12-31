import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as startupUi from "../../../src/cli/startup-ui.ts";
import { createLoopbackClient } from "../../../src/client/protocol-client.ts";
import { ENV_AGENT_DIR, ENV_SESSION_DIR } from "../../../src/config.ts";
import {
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "../../../src/core/agent-session-services.ts";
import type { ConversationFactory } from "../../../src/core/host/hosted-conversation.ts";
import { restoreStdout } from "../../../src/core/output-guard.ts";
import { IrohRemoteAuditLogger } from "../../../src/core/remote/iroh/audit.ts";
import { writeIrohRemoteHostState } from "../../../src/core/remote/iroh/state.ts";
import { IrohRemoteHostStateManager } from "../../../src/core/remote/iroh/state-manager.ts";
import { getDefaultSessionDirPath, SessionManager } from "../../../src/core/session-manager.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { stopThemeWatcher } from "../../../src/core/theme/runtime.ts";
import { createDaemonClient } from "../../../src/daemon/control-client.ts";
import { admitControlRequest } from "../../../src/daemon/control-protocol.ts";
import { startControlServer } from "../../../src/daemon/control-server.ts";
import { ensureDaemonDirs, getDaemonPaths } from "../../../src/daemon/paths.ts";
import {
	closeLocalSessionManager,
	restoreLocalSessionWorktree,
	type SessionWorktreeDaemon,
} from "../../../src/daemon/session-worktree.ts";
import * as daemonSpawn from "../../../src/daemon/spawn.ts";
import { tryAcquireWorktreeLock } from "../../../src/daemon/worktree-lock.ts";
import {
	handleWorktreeControlRequest,
	isWorktreeControlRequest,
	WorktreeManager,
	WorktreeRetentionSweeper,
} from "../../../src/daemon/worktree-manager.ts";
import { main } from "../../../src/main.ts";
import { connectTestClient, openTestHost, type TestClient } from "../../utilities/host-client.ts";
import { createIrohRemoteHostStateFixture, writeDaemonStateFile } from "../../utilities/iroh-host-state.ts";
import { registerOnCreatedModelRegistries } from "../../utilities.ts";
import { createHarness } from "../harness.ts";
import { createPrReviewGitSeed } from "../pr-review-git-fixture.ts";

let seed: ReturnType<typeof createPrReviewGitSeed>;
const cleanups: Array<() => Promise<void>> = [];
beforeAll(() => {
	seed = createPrReviewGitSeed("base\n", "PR head");
});
afterAll(() => seed?.dispose());
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

async function fixture(archive = true) {
	const harness = await createHarness({ settings: { lsp: { enabled: false } } });
	cleanups.push(() => harness.cleanup());
	const root = realpathSync(harness.tempDir);
	const source = join(root, "workspace");
	seed.copyTo(source, join(root, "remote.git"));
	const agentDir = join(root, "agent");
	const paths = getDaemonPaths(agentDir);
	ensureDaemonDirs(paths);
	const statePath = join(root, "state.json");
	const workspace = { name: "project", path: source };
	await writeIrohRemoteHostState(statePath, createIrohRemoteHostStateFixture({ workspaces: [workspace] }));
	const state = new IrohRemoteHostStateManager({ statePath });
	const manager = new WorktreeManager({
		agentDir,
		stateManager: state,
		auditLogger: new IrohRemoteAuditLogger({ sink: { write: () => {} } }),
		maxWorktreesPerWorkspace: 1,
		hasActiveRuntimeForSession: () => false,
		reserveSessionsForRemoval: () => () => {},
	});
	const created = await manager.create(workspace, { id: "local" });
	if (!created.ok) throw new Error(created.error);
	const record = created.worktree;
	const sessionDir = getDefaultSessionDirPath(agentDir);
	const session = await SessionManager.create(record.path, sessionDir, { id: "local-session" });
	await session.logWriter.appendMessage({ role: "user", content: "Retained conversation", timestamp: Date.now() });
	const ref = session.getSessionRef()!;
	await session.closePersistence();
	await manager.bindSession(workspace.name, record, ref.sessionId);
	if (archive) {
		expect(await manager.archiveDisposable(workspace.name, record.id)).toEqual({ removed: true });
		expect(existsSync(record.path)).toBe(false);
	}

	const requests: string[] = [];
	const server = await startControlServer({
		socketPath: paths.socketPath,
		version: "test",
		handlers: {
			async onRequest(connection, request) {
				requests.push(request.type);
				if (!isWorktreeControlRequest(request)) throw new Error(`Unexpected request: ${request.type}`);
				await handleWorktreeControlRequest(connection, request, { manager, stateManager: state });
			},
		},
	});
	cleanups.push(() => server.close());
	const ensureDaemon = vi.spyOn(daemonSpawn, "ensureDaemonRunning").mockResolvedValue({
		healthy: true,
		state: "healthy",
		spawned: false,
		socketPath: paths.socketPath,
	});
	const factory: ConversationFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			authStorage: harness.authStorage,
			settingsManager: SettingsManager.inMemory({ lsp: { enabled: false } }),
			resourceLoaderOptions: {
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			},
		});
		services.modelRegistry.client.registerProvider(harness.faux);
		return {
			...(await createAgentSessionFromServices({
				services,
				sessionManager,
				sessionStartEvent,
				model: harness.getModel(),
				noTools: "all",
			})),
			services,
			diagnostics: services.diagnostics,
		};
	};
	return {
		harness,
		source,
		agentDir,
		sessionDir,
		workspace,
		statePath,
		state,
		manager,
		record,
		ref,
		factory,
		requests,
		ensureDaemon,
		server,
	};
}

/** Open a conversation over `options.sessionManager` and attach an in-place anchor client, as the CLI does. */
async function createRuntime(
	factory: ConversationFactory,
	options: { cwd: string; agentDir: string; sessionManager: SessionManager },
): Promise<TestClient> {
	const { host, conversation } = await openTestHost(factory, options);
	return connectTestClient(host, conversation);
}

describe("#442 local archived-worktree resume", () => {
	it("requires a complete session reference on the local control protocol", () => {
		const request = { type: "worktree_restore", id: "request", path: "/checkout" };
		const sessionRef = {
			sessionDirectory: "/sessions",
			storeId: "store",
			sessionId: "session",
			sessionGeneration: "generation",
		};
		expect(admitControlRequest({ ...request, sessionRef })).toBe(true);
		expect(admitControlRequest({ ...request, sessionId: "session" })).toBe(false);
		for (const field of Object.keys(sessionRef)) {
			expect(admitControlRequest({ ...request, sessionRef: { ...sessionRef, [field]: "" } })).toBe(false);
		}
	});

	it.each([false, true])("shares overlapping local pins when archived=%s", async (archive) => {
		const f = await fixture(archive);
		const child = await SessionManager.create(f.record.path, f.sessionDir);
		const childRef = child.getSessionRef()!;
		await child.closePersistence();
		const clients = [f.ref, childRef].map(() =>
			createDaemonClient({
				socketPath: f.server.socketPath,
				client: "cli",
				version: "test",
				reconnect: false,
			}),
		);
		for (const client of clients) cleanups.push(() => client.close());
		// Finish both callers' validation together so their restoration transactions
		// queue before either caller can publish in a separate transaction.
		const validated = Promise.withResolvers<void>();
		let arrivals = 0;
		const find = f.state.findWorktreeForSession.bind(f.state);
		vi.spyOn(f.state, "findWorktreeForSession").mockImplementation(async (...args) => {
			const record = await find(...args);
			if (++arrivals === 2) validated.resolve();
			await validated.promise;
			return record;
		});
		const responses = await Promise.all(
			[f.ref, childRef].map((sessionRef, index) =>
				clients[index].request({ type: "worktree_restore", path: f.record.path, sessionRef }),
			),
		);
		expect(responses).toEqual([expect.objectContaining({ type: "ok" }), expect.objectContaining({ type: "ok" })]);
		expect(existsSync(f.record.path)).toBe(true);
		expect(await f.state.findWorktreeForSession(f.workspace.name, childRef.sessionId)).toBeUndefined();
		expect(await f.manager.archiveDisposable(f.workspace.name, f.record.id)).toEqual({
			removed: false,
			reason: "busy",
		});
		await clients[0].close();
		await vi.waitFor(() => expect(f.server.connections()).toHaveLength(1));
		expect(await f.manager.archiveDisposable(f.workspace.name, f.record.id)).toEqual({
			removed: false,
			reason: "busy",
		});
		await clients[1].close();
		await vi.waitFor(() => expect(f.server.connections()).toHaveLength(0));
		expect(await f.manager.archiveDisposable(f.workspace.name, f.record.id)).toEqual({ removed: true });
	});

	it.each(["prepared", "archived", "interrupted"])(
		"a conversation worker restores through its own daemon route, only an archived checkout (%s)",
		async (phase) => {
			const archive = phase !== "prepared";
			const f = await fixture(archive);
			if (phase === "interrupted") {
				const [archived] = await f.state.listWorktrees();
				await f.state.upsertWorktree({
					...archived,
					checkoutArchive: { ...archived.checkoutArchive!, restoring: true },
				});
				git(f.source, "worktree", "add", "--no-checkout", f.record.path, f.record.branch);
			}
			const restores: string[] = [];
			const route: SessionWorktreeDaemon = {
				restore: async (sessionRef, cwd) => {
					restores.push(cwd);
					const release = await f.manager.acquireLocalSessionWorktree(f.workspace.name, sessionRef, cwd);
					await writeDaemonStateFile(f.agentDir, await f.state.getState());
					return async () => release();
				},
			};
			const manager = await SessionManager.open(f.ref);
			cleanups.push(() => closeLocalSessionManager(manager));
			await writeDaemonStateFile(f.agentDir, await f.state.getState());
			await restoreLocalSessionWorktree(manager, f.agentDir, route);
			// A worker never reaches for a daemon of its own.
			expect(f.ensureDaemon).not.toHaveBeenCalled();
			expect(restores).toEqual(archive ? [f.record.path] : []);
			expect(readFileSync(join(f.record.path, "value.txt"), "utf8")).toBe("base\n");
			expect(await f.manager.archiveDisposable(f.workspace.name, f.record.id)).toEqual({
				removed: false,
				reason: "busy",
			});
			await closeLocalSessionManager(manager);
			expect(await f.manager.archiveDisposable(f.workspace.name, f.record.id)).toEqual({ removed: true });
		},
	);

	it("does not leak a local pin when the restored session subdirectory is missing", async () => {
		const f = await fixture();
		const cwd = join(f.record.path, "missing");
		const local = await SessionManager.create(cwd, f.sessionDir);
		const ref = local.getSessionRef()!;
		await local.closePersistence();
		await expect(f.manager.acquireLocalSessionWorktree(f.workspace.name, ref, cwd)).rejects.toThrow(
			"managed checkout could not be restored",
		);
		expect(await f.manager.archiveDisposable(f.workspace.name, f.record.id)).toEqual({ removed: true });
	});

	it("keeps exclusive runtime preparation separate from shared local pins", async () => {
		const f = await fixture(false);
		const preparation = await f.manager.beginRuntimePreparation(f.workspace.name, f.record, f.ref.sessionId);
		try {
			await expect(f.manager.acquireLocalSessionWorktree(f.workspace.name, f.ref, f.record.path)).rejects.toThrow(
				"unavailable for runtime preparation",
			);
		} finally {
			await preparation.release();
		}
		const release = await f.manager.acquireLocalSessionWorktree(f.workspace.name, f.ref, f.record.path);
		release();
		release();
		expect(await f.manager.archiveDisposable(f.workspace.name, f.record.id)).toEqual({ removed: true });
	});

	it.each(["default", "custom"])("restores unbound local sessions from their %s store", async (store) => {
		const f = await fixture(false);
		vi.stubEnv(ENV_AGENT_DIR, f.agentDir);
		const local = await SessionManager.create(
			f.record.path,
			store === "custom" ? join(f.harness.tempDir, "custom-sessions") : undefined,
		);
		const ref = local.getSessionRef()!;
		await local.closePersistence();
		expect(ref.sessionDirectory === f.sessionDir).toBe(store === "default");
		expect(await f.manager.archiveDisposable(f.workspace.name, f.record.id)).toEqual({ removed: true });
		const runtime = await createRuntime(f.factory, {
			cwd: f.record.path,
			agentDir: f.agentDir,
			sessionManager: await SessionManager.open(ref),
		});
		cleanups.push(() => runtime.dispose());
		expect(runtime.cwd).toBe(f.record.path);
		expect(runtime.session.sessionId).toBe(ref.sessionId);
		// Archiving bound a default-store session under the checkout to it; a custom store's stays unbound.
		expect((await f.state.findWorktreeForSession(f.workspace.name, ref.sessionId))?.id).toBe(
			store === "default" ? f.record.id : undefined,
		);
		expect(await f.manager.archiveDisposable(f.workspace.name, f.record.id)).toEqual({
			removed: false,
			reason: "busy",
		});
		await runtime.dispose();
		await vi.waitFor(() => expect(f.server.connections()).toHaveLength(0));
		expect(await f.manager.archiveDisposable(f.workspace.name, f.record.id)).toEqual({ removed: true });
	});

	it.each(["store", "generation", "cwd", "same-id-other-store"])(
		"rejects an invalid %s reference even with an existing ID binding",
		async (invalid) => {
			const f = await fixture();
			let sessionRef = f.ref;
			if (invalid === "store") sessionRef = { ...f.ref, storeId: "wrong-store" };
			if (invalid === "generation") {
				await SessionManager.delete(f.ref);
				const replacement = await SessionManager.create(f.record.path, f.sessionDir, { id: f.ref.sessionId });
				await replacement.closePersistence();
			}
			if (invalid === "same-id-other-store") {
				const other = await SessionManager.create(f.source, join(f.harness.tempDir, "other-store"), {
					id: f.ref.sessionId,
				});
				sessionRef = other.getSessionRef()!;
				await other.closePersistence();
			}
			const client = createDaemonClient({
				socketPath: f.server.socketPath,
				client: "cli",
				version: "test",
				reconnect: false,
			});
			cleanups.push(() => client.close());
			expect(
				await client.request({
					type: "worktree_restore",
					path: invalid === "cwd" ? join(f.record.path, "subdirectory") : f.record.path,
					sessionRef,
				}),
			).toMatchObject({ type: "error", code: "worktree_restore_failed" });
			expect(existsSync(f.record.path)).toBe(false);
			expect(await f.manager.create(f.workspace, { id: "after-rejection" })).toMatchObject({ ok: true });
		},
	);

	it.each(["startup", "switch"])("restores the original checkout before runtime %s", async (mode) => {
		const f = await fixture();
		const runtime = await createRuntime(f.factory, {
			cwd: mode === "startup" ? f.record.path : f.source,
			agentDir: f.agentDir,
			sessionManager: mode === "startup" ? await SessionManager.open(f.ref) : SessionManager.inMemory(f.source),
		});
		cleanups.push(() => runtime.dispose());
		if (mode === "switch") await runtime.switchSession(f.ref);
		expect(runtime.cwd).toBe(f.record.path);
		expect(runtime.session.sessionId).toBe(f.ref.sessionId);
		expect(runtime.session.messages).toMatchObject([{ role: "user", content: "Retained conversation" }]);
		expect(git(f.record.path, "rev-parse", "HEAD")).toBe(git(f.source, "rev-parse", "HEAD"));
		expect((await f.state.listWorktrees())[0].checkoutArchive).toBeUndefined();
		expect(f.requests).toContain("worktree_restore");
	});

	it.each(["startup", "switch"])("finishes interrupted restoration before runtime %s", async (mode) => {
		const f = await fixture();
		const archived = (await f.state.listWorktrees())[0];
		await f.state.upsertWorktree({
			...archived,
			checkoutArchive: { ...archived.checkoutArchive!, restoring: true },
		});
		git(f.source, "worktree", "add", "--no-checkout", f.record.path, f.record.branch);
		expect(existsSync(join(f.record.path, "value.txt"))).toBe(false);
		const runtime = await createRuntime(f.factory, {
			cwd: mode === "startup" ? f.record.path : f.source,
			agentDir: f.agentDir,
			sessionManager: mode === "startup" ? await SessionManager.open(f.ref) : SessionManager.inMemory(f.source),
		});
		cleanups.push(() => runtime.dispose());
		if (mode === "switch") await runtime.switchSession(f.ref);
		expect(readFileSync(join(runtime.cwd, "value.txt"), "utf8")).toBe("base\n");
		expect((await f.state.listWorktrees())[0].checkoutArchive).toBeUndefined();
		await expect(f.manager.bindSession(f.workspace.name, f.record, f.ref.sessionId)).resolves.toBeUndefined();
	});

	it("protects startup and same-checkout replacements until switching away", async () => {
		const f = await fixture();
		const runtime = await createRuntime(
			async (options) => {
				if (options.cwd === f.record.path)
					expect(await f.manager.archiveDisposable(f.workspace.name, f.record.id)).toEqual({
						removed: false,
						reason: "busy",
					});
				return f.factory(options);
			},
			{
				cwd: f.record.path,
				agentDir: f.agentDir,
				sessionManager: await SessionManager.open(f.ref),
			},
		);
		cleanups.push(() => runtime.dispose());
		await runtime.newSession();
		expect(await f.manager.create(f.workspace, { id: "blocked" })).toMatchObject({
			ok: false,
			error: "worktree_limit_reached",
		});
		await runtime.newSession({ cwd: f.source });
		await vi.waitFor(() => expect(f.server.connections()).toHaveLength(0));
		expect(await f.manager.create(f.workspace, { id: "replacement" })).toMatchObject({ ok: true });
		expect(existsSync(f.record.path)).toBe(false);
	});

	it.each(["disconnect", "restart"])("protects active local work through daemon %s", async (failure) => {
		const f = await fixture();
		const runtime = await createRuntime(f.factory, {
			cwd: f.record.path,
			agentDir: f.agentDir,
			sessionManager: await SessionManager.open(f.ref),
		});
		cleanups.push(() => runtime.dispose());
		const entered = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		f.harness.setResponses([
			async () => {
				entered.resolve();
				await finish.promise;
				return fauxAssistantMessage("Continued safely");
			},
		]);
		const turn = runtime.session.prompt("Continue");
		try {
			await entered.promise;
			for (const connection of f.server.connections()) connection.close();
			await vi.waitFor(() => expect(f.server.connections()).toHaveLength(0));
			const state = failure === "restart" ? new IrohRemoteHostStateManager({ statePath: f.statePath }) : f.state;
			const auditLogger = new IrohRemoteAuditLogger({ sink: { write: () => {} } });
			const manager =
				failure === "restart"
					? new WorktreeManager({
							agentDir: f.agentDir,
							stateManager: state,
							auditLogger,
							maxWorktreesPerWorkspace: 1,
							hasActiveRuntimeForSession: () => false,
							reserveSessionsForRemoval: () => () => {},
						})
					: f.manager;
			expect(runtime.session.isStreaming).toBe(true);
			expect(await manager.archiveDisposable(f.workspace.name, f.record.id)).toEqual({
				removed: false,
				reason: "busy",
			});
			expect(await manager.create(f.workspace, { id: "capacity-pressure" })).toMatchObject({
				ok: false,
				error: "worktree_limit_reached",
			});
			expect(await manager.remove(f.workspace, f.record.id, { force: true })).toEqual({
				ok: false,
				error: "worktree_busy",
			});
			const archive = vi.spyOn(manager, "archiveDisposable");
			const sweeper = new WorktreeRetentionSweeper({
				manager,
				stateManager: state,
				getRetentionPolicy: () => ({ enabled: true, ttlMs: 60_000 }),
				now: () => f.record.createdAt + 120_000,
			});
			try {
				await vi.waitFor(
					() => expect(archive).toHaveBeenCalledWith(f.workspace.name, f.record.id, expect.any(Function)),
					{
						timeout: 20_000,
					},
				);
				expect(await archive.mock.results[0]?.value).toEqual({ removed: false, reason: "busy" });
			} finally {
				await sweeper.dispose();
			}
			expect(existsSync(f.record.path)).toBe(true);
			expect(runtime.session.isStreaming).toBe(true);
		} finally {
			finish.resolve();
			await turn;
		}
		expect(runtime.session.messages.at(-1)).toMatchObject({
			role: "assistant",
			content: [{ type: "text", text: "Continued safely" }],
		});
		// Same-cwd replacement inherits the actual lock, not a stale socket state.
		await runtime.newSession();
		expect(await f.manager.archiveDisposable(f.workspace.name, f.record.id)).toEqual({
			removed: false,
			reason: "busy",
		});
		await runtime.dispose();
		expect(await f.manager.archiveDisposable(f.workspace.name, f.record.id)).toEqual({ removed: true });
	});

	it("refuses cwd-bound startup while reclamation owns the exclusive lock", async () => {
		const f = await fixture(false);
		const lock = tryAcquireWorktreeLock(f.agentDir, f.record.path, false)!;
		const factory = vi.fn(f.factory);
		try {
			await expect(
				createRuntime(factory, {
					cwd: f.record.path,
					agentDir: f.agentDir,
					sessionManager: await SessionManager.open(f.ref),
				}),
			).rejects.toThrow("being reclaimed");
			expect(factory).not.toHaveBeenCalled();
		} finally {
			lock.close();
		}
		await vi.waitFor(() => expect(f.server.connections()).toHaveLength(0));
		expect(await f.manager.archiveDisposable(f.workspace.name, f.record.id)).toEqual({ removed: true });
	});

	it("protects an ephemeral managed-checkout session without a daemon connection", async () => {
		const f = await fixture(false);
		const runtime = await createRuntime(f.factory, {
			cwd: f.record.path,
			agentDir: f.agentDir,
			sessionManager: SessionManager.inMemory(f.record.path),
		});
		cleanups.push(() => runtime.dispose());
		expect(f.requests).toEqual([]);
		expect(await f.manager.archiveDisposable(f.workspace.name, f.record.id)).toEqual({
			removed: false,
			reason: "busy",
		});
		await runtime.dispose();
		expect(await f.manager.archiveDisposable(f.workspace.name, f.record.id)).toEqual({ removed: true });
	});

	it("releases protection when runtime creation fails", async () => {
		const f = await fixture();
		await expect(
			createRuntime(
				async () => {
					expect(await f.manager.archiveDisposable(f.workspace.name, f.record.id)).toEqual({
						removed: false,
						reason: "busy",
					});
					throw new Error("factory failed");
				},
				{
					cwd: f.record.path,
					agentDir: f.agentDir,
					sessionManager: await SessionManager.open(f.ref),
				},
			),
		).rejects.toThrow("factory failed");
		await vi.waitFor(() => expect(f.server.connections()).toHaveLength(0));
		expect(await f.manager.archiveDisposable(f.workspace.name, f.record.id)).toEqual({ removed: true });
	});

	it("releases late restore completions on disconnect without releasing another owner's pin", async () => {
		const f = await fixture();
		const first = createDaemonClient({
			socketPath: f.server.socketPath,
			client: "cli",
			version: "test",
			reconnect: false,
		});
		const second = createDaemonClient({
			socketPath: f.server.socketPath,
			client: "cli",
			version: "test",
			reconnect: false,
		});
		cleanups.push(
			() => first.close(),
			() => second.close(),
		);
		const request = { type: "worktree_restore", path: f.record.path, sessionRef: f.ref } as const;
		expect(await first.request(request)).toMatchObject({ type: "ok" });
		const entered = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const acquire = f.manager.acquireLocalSessionWorktree.bind(f.manager);
		vi.spyOn(f.manager, "acquireLocalSessionWorktree").mockImplementationOnce(async (...args) => {
			const release = await acquire(...args);
			entered.resolve();
			await finish.promise;
			return release;
		});
		const pending = expect(second.request(request)).rejects.toThrow("daemon connection closed");
		try {
			await entered.promise;
			await second.close();
			await pending;
			await vi.waitFor(() => expect(f.server.connections()).toHaveLength(1));
		} finally {
			finish.resolve();
		}
		await f.server.quiesce();
		expect(await f.manager.archiveDisposable(f.workspace.name, f.record.id)).toEqual({
			removed: false,
			reason: "busy",
		});
		await first.close();
		await vi.waitFor(() => expect(f.server.connections()).toHaveLength(0));
		expect(await f.manager.archiveDisposable(f.workspace.name, f.record.id)).toEqual({ removed: true });
	});

	it("retains protection until asynchronous runtime teardown finishes", async () => {
		const f = await fixture();
		const runtime = await createRuntime(f.factory, {
			cwd: f.record.path,
			agentDir: f.agentDir,
			sessionManager: await SessionManager.open(f.ref),
		});
		cleanups.push(() => runtime.dispose());
		for (const connection of f.server.connections()) connection.close();
		await vi.waitFor(() => expect(f.server.connections()).toHaveLength(0));
		const entered = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const dispose = runtime.session.disposeSubagentToolManager.bind(runtime.session);
		vi.spyOn(runtime.session, "disposeSubagentToolManager").mockImplementationOnce(async () => {
			entered.resolve();
			await finish.promise;
			await dispose();
		});
		const closing = runtime.dispose();
		try {
			await entered.promise;
			expect(await f.manager.archiveDisposable(f.workspace.name, f.record.id)).toEqual({
				removed: false,
				reason: "busy",
			});
		} finally {
			finish.resolve();
			await closing;
		}
		await vi.waitFor(() => expect(f.server.connections()).toHaveLength(0));
		expect(await f.manager.archiveDisposable(f.workspace.name, f.record.id)).toEqual({ removed: true });
	});

	it("#2036: a prepared worker refuses an older log without a daemon round trip or a leaked lock", async () => {
		const f = await fixture(false);
		const manager = await SessionManager.open(f.ref);
		cleanups.push(() => closeLocalSessionManager(manager));
		await f.state.upsertWorktree({ ...f.record, createdAt: Date.parse(manager.getHeader()!.timestamp) + 1 });
		await writeDaemonStateFile(f.agentDir, await f.state.getState());
		const restore = vi.fn(async () => async () => {});
		await expect(restoreLocalSessionWorktree(manager, f.agentDir, { restore })).rejects.toThrow(
			`volt --fork ${f.ref.sessionId}`,
		);
		expect(restore).not.toHaveBeenCalled();
		expect(f.ensureDaemon).not.toHaveBeenCalled();
		const lock = tryAcquireWorktreeLock(f.agentDir, f.record.path, false);
		expect(lock).toBeDefined();
		lock?.close();
	});

	it("#2036: a same-cwd session switch cannot inherit a fresh conversation's clearance", async () => {
		const f = await fixture(false);
		const previous = await SessionManager.openReadOnly(f.ref);
		const createdAt = Date.parse(previous.getHeader()!.timestamp) + 1;
		await previous.closePersistence();
		vi.useFakeTimers({ toFake: ["Date"], now: createdAt });
		let current: SessionManager;
		try {
			current = await SessionManager.create(f.record.path, f.sessionDir, { id: "current" });
		} finally {
			vi.useRealTimers();
		}
		await f.state.upsertWorktree({ ...f.record, createdAt });
		const runtime = await createRuntime(f.factory, {
			cwd: f.record.path,
			agentDir: f.agentDir,
			sessionManager: current,
		});
		cleanups.push(() => runtime.dispose());
		await expect(runtime.switchSession(f.ref)).rejects.toThrow(`volt --fork ${f.ref.sessionId}`);
		await expect(runtime.switchSession(f.ref, { cwdOverride: f.source })).rejects.toThrow(
			`volt --fork ${f.ref.sessionId}`,
		);
		expect(runtime.session.sessionId).toBe("current");
		expect(runtime.cwd).toBe(f.record.path);
		expect(tryAcquireWorktreeLock(f.agentDir, f.record.path, false)).toBeUndefined();
	});

	it("does not re-enter restoration for a worker's conversation the daemon prepared", async () => {
		const f = await fixture();
		const preparation = await f.manager.beginRuntimePreparation(f.workspace.name, f.record, f.ref.sessionId);
		cleanups.push(() => preparation.release());
		const restores: string[] = [];
		const manager = await SessionManager.open(f.ref);
		cleanups.push(() => closeLocalSessionManager(manager));
		await writeDaemonStateFile(f.agentDir, await f.state.getState());
		await restoreLocalSessionWorktree(manager, f.agentDir, {
			restore: async (_sessionRef, cwd) => {
				restores.push(cwd);
				throw new Error("A prepared checkout needs no restoration");
			},
		});
		expect(restores).toEqual([]);
		expect(f.requests).not.toContain("worktree_restore");
		await preparation.release();
		expect(await f.manager.archiveDisposable(f.workspace.name, f.record.id)).toEqual({
			removed: false,
			reason: "busy",
		});
	});

	it.each([
		["branch", "branch changed"],
		["capacity", "capacity exhausted"],
		["binding", "does not match"],
		["daemon", "voltd is unavailable"],
	])("cancels local /resume on %s failures without exiting the current session", async (failure, message) => {
		const f = await fixture();
		if (failure === "branch") git(f.source, "branch", "-f", f.record.branch, "topic");
		if (failure === "capacity")
			expect(await f.manager.create(f.workspace, { id: "protected" })).toMatchObject({ ok: true });
		if (failure === "binding") {
			const other = await f.manager.create(f.workspace, { id: "other" });
			if (!other.ok) throw new Error(other.error);
			await f.state.upsertWorktree({
				...(await f.state.listWorktrees()).find((record) => record.id === f.record.id)!,
				sessionIds: [],
			});
			await f.manager.bindSession(f.workspace.name, other.worktree, f.ref.sessionId);
		}
		if (failure === "daemon")
			f.ensureDaemon.mockResolvedValue({
				healthy: false,
				state: "not-running",
				spawned: false,
				socketPath: "unused",
			});
		const runtime = await createRuntime(f.factory, {
			cwd: f.source,
			agentDir: f.agentDir,
			sessionManager: await SessionManager.create(f.source, f.sessionDir),
		});
		cleanups.push(() => runtime.dispose());
		const previous = runtime.session;
		// The TUI resumes through its client's switch_session intent, which the failed restore rejects.
		const client = await createLoopbackClient(runtime.host, runtime.conversation, { anchor: false });
		cleanups.push(() => client.stop());
		await expect(client.intent("switch_session", { sessionId: f.ref.sessionId })).rejects.toThrow(message);
		expect(client.conversation).toBe(runtime.conversation.id);
		expect(runtime.session).toBe(previous);
		expect(runtime.cwd).toBe(f.source);
		expect(existsSync(f.record.path)).toBe(false);
		const retained = await SessionManager.open(f.ref);
		try {
			expect(retained.getCwd()).toBe(f.record.path);
		} finally {
			await retained.closePersistence();
		}
	});

	it.each([
		["print", "continue"],
		["json", "continue"],
		["print", "fresh-default"],
		["json", "fresh-default"],
		["print", "fresh-custom"],
		["json", "fresh-custom"],
	])("protects CLI %s %s through provider completion", async (mode, start) => {
		// `--continue` continues the checkout's own session: Current Folder is the exact directory.
		const f = await fixture(false);
		const previousCwd = process.cwd();
		const previousExitCode = process.exitCode;
		const stdinDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
		const model = f.harness.getModel();
		writeFileSync(
			join(f.agentDir, "models.json"),
			JSON.stringify({
				providers: {
					[model.provider]: {
						api: f.harness.faux.api,
						apiKey: "faux-key",
						baseUrl: model.baseUrl,
						models: f.harness.faux.models,
					},
				},
			}),
		);
		vi.stubEnv("HOME", f.harness.tempDir);
		vi.stubEnv(ENV_AGENT_DIR, f.agentDir);
		vi.stubEnv(
			ENV_SESSION_DIR,
			start === "continue"
				? f.sessionDir
				: start === "fresh-custom"
					? join(f.harness.tempDir, "custom-sessions")
					: "",
		);
		vi.stubEnv("VOLT_PROFILE", "");
		vi.stubEnv("VOLT_OFFLINE", "1");
		vi.stubEnv("VOLT_SKIP_VERSION_CHECK", "1");
		const selector = vi.spyOn(startupUi, "showStartupSelector");
		// The CLI builds its own registry; stream the faux models through it.
		registerOnCreatedModelRegistries(f.harness.faux);
		let reclamation: Awaited<ReturnType<WorktreeManager["create"]>> | undefined;
		f.harness.setResponses([
			async () => {
				reclamation = await f.manager.create(f.workspace, { id: "during-prompt" });
				return fauxAssistantMessage("Restored");
			},
		]);
		try {
			process.chdir(f.record.path);
			Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
			await main([
				...(start === "continue" ? ["--continue"] : []),
				...(mode === "print" ? ["--print"] : ["--mode", "json"]),
				"--offline",
				"--no-approve",
				"--no-extensions",
				"--no-skills",
				"--no-themes",
				"--no-prompt-templates",
				"--no-context-files",
				"--no-tools",
				"--provider",
				model.provider,
				"--model",
				model.id,
				"Resume",
			]);
			expect(selector).not.toHaveBeenCalled();
			expect(existsSync(f.record.path)).toBe(true);
			expect(f.harness.getPendingResponseCount()).toBe(0);
			expect(process.exitCode).not.toBe(1);
			expect(reclamation).toMatchObject({ ok: false, error: "worktree_limit_reached" });
			await vi.waitFor(() => expect(f.server.connections()).toHaveLength(0));
			// A real CLI has exited at this point. Release the test process's cwd
			// before reclamation because Windows cannot move its current directory.
			process.chdir(previousCwd);
			expect(await f.manager.archiveDisposable(f.workspace.name, f.record.id)).toEqual({ removed: true });
		} finally {
			restoreStdout();
			stopThemeWatcher();
			process.chdir(previousCwd);
			process.exitCode = previousExitCode;
			if (stdinDescriptor) Object.defineProperty(process.stdin, "isTTY", stdinDescriptor);
			else Reflect.deleteProperty(process.stdin, "isTTY");
		}
	});
});
