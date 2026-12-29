import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../../../src/cli/args.ts";
import * as sessionPicker from "../../../src/cli/session-picker.ts";
import * as startupUi from "../../../src/cli/startup-ui.ts";
import { resolveTuiStartupTarget, type TuiStartupTarget } from "../../../src/cli/tui-startup.ts";
import { connectThrough } from "../../../src/client/conversation-connector.ts";
import { createGoal } from "../../../src/core/goal.ts";
import { createIrohRemotePresetAccess } from "../../../src/core/remote/iroh/access-grant.ts";
import { IrohRemoteAuditLogger } from "../../../src/core/remote/iroh/audit.ts";
import type { IrohRemoteClientAuthorizationSuccess } from "../../../src/core/remote/iroh/authorization.ts";
import type { IrohRemoteConversationTarget } from "../../../src/core/remote/iroh/handshake.ts";
import {
	bindIrohRemoteWorktreeSessionReference,
	writeIrohRemoteHostState,
} from "../../../src/core/remote/iroh/state.ts";
import { IrohRemoteHostStateManager } from "../../../src/core/remote/iroh/state-manager.ts";
import { getDefaultSessionDirPath, SessionManager, type SessionReference } from "../../../src/core/session-manager.ts";
import { SESSION_STORE_DATABASE_FILENAME } from "../../../src/core/session-store/index.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { WORK_DIRECTORY_ENTRY_TYPE } from "../../../src/core/work-directory.ts";
import { resolveCheckoutPlacement } from "../../../src/daemon/checkout-placement.ts";
import type { ControlResponse } from "../../../src/daemon/control-protocol.ts";
import { type ConversationOpenServices, resolveConversationOpen } from "../../../src/daemon/conversation-open.ts";
import { createIrohDaemonService } from "../../../src/daemon/iroh-service.ts";
import { remoteIntentServices } from "../../../src/daemon/remote-intents.ts";
import {
	closeLocalSessionManager,
	restoreLocalSessionWorktree,
	unavailableWorktreeMessage,
} from "../../../src/daemon/session-worktree.ts";
import { probeDaemon } from "../../../src/daemon/spawn.ts";
import { WorkspaceSessions } from "../../../src/daemon/workspace-sessions.ts";
import { tryAcquireWorktreeLock } from "../../../src/daemon/worktree-lock.ts";
import {
	getWorkspaceWorktreesDir,
	getWorktreeCheckoutPath,
	WorktreeManager,
} from "../../../src/daemon/worktree-manager.ts";
import { DaemonConnector } from "../../../src/modes/interactive/daemon-connector.ts";
import { nativeIrohAvailable, pairPhone } from "../../utilities/daemon-phone.ts";
import { createIrohRemoteHostStateFixture, writeDaemonStateFile } from "../../utilities/iroh-host-state.ts";
import { anchorReviewRun, recordReviewDiscussion } from "../../utilities/review-runs.ts";
import { seedSession } from "../../utilities/seed-log.ts";
import { createDaemonHarness, type DaemonHarness } from "../daemon-harness.ts";
import { createHarness } from "../harness.ts";

const cleanups: Array<() => Promise<unknown>> = [];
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

function repository(path: string) {
	mkdirSync(join(path, "src"), { recursive: true });
	git(path, "init", "--initial-branch=main");
	git(path, "config", "user.email", "test@example.com");
	git(path, "config", "user.name", "Test");
	git(path, "config", "core.autocrlf", "false");
	writeFileSync(join(path, "src", "tracked"), "original\n");
	git(path, "add", "src");
	git(path, "commit", "-m", "initial");
}

function trackAlias(path: string) {
	git(path, "config", "core.symlinks", "true");
	symlinkSync("src", join(path, "alias"));
	git(path, "add", "alias");
	git(path, "commit", "-m", "tracked link");
}

async function store(cwd: string, directory: string, id: string, pending = false) {
	const session = await SessionManager.create(cwd, directory, { id });
	try {
		await seedSession(session, (seed) => seed.user("Recognizable history").assistant("Retained reply"));
		if (pending) {
			await session.logWriter.appendPlanningState({
				mode: "build",
				plan: null,
				goal: createGoal("Finish on the original release", id),
			});
			await seedSession(session, (seed) =>
				seed.clientInput("queued", "follow_up", { message: "Publish release" }, { queued: "follow_up" }),
			);
		}
		return session.getSessionRef()!;
	} finally {
		await session.closePersistence();
	}
}

async function history(ref: SessionReference) {
	const session = await SessionManager.openReadOnly(ref);
	try {
		return {
			ref: session.getSessionRef(),
			header: session.getHeader(),
			entries: session.getEntries(),
			queued: session.getClientInput("queued"),
		};
	} finally {
		await session.closePersistence();
	}
}

const CREATED = 1_750_000_000_000;

async function beforeCreation<T>(write: () => Promise<T>) {
	vi.useFakeTimers({ toFake: ["Date"], now: CREATED - 1 });
	try {
		return await write();
	} finally {
		vi.useRealTimers();
	}
}

async function fixture() {
	const harness = await createHarness({ settings: { lsp: { enabled: false } } });
	cleanups.push(() => harness.cleanup());
	const root = realpathSync.native(harness.tempDir);
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	const workspace = { name: "project", path: join(root, "repo") };
	const alias = { ...workspace, name: "alias" };
	repository(workspace.path);
	const statePath = join(root, "state.json");
	const workspaces = [workspace, alias];
	await writeIrohRemoteHostState(statePath, createIrohRemoteHostStateFixture({ workspaces }));
	function reopen() {
		const stateManager = new IrohRemoteHostStateManager({ statePath });
		const manager = new WorktreeManager({
			agentDir,
			stateManager,
			now: () => CREATED,
			auditLogger: new IrohRemoteAuditLogger({ sink: { write: () => {} } }),
			reserveSessionsForRemoval: () => () => {},
		});
		const sessions = new WorkspaceSessions({
			agentDir,
			workspaces: () => workspaces,
			worktrees: () => stateManager.listWorktrees(),
			retainStore: true,
		});
		cleanups.push(() => sessions.close());
		return { stateManager, manager, sessions };
	}
	return { agentDir, workspace, alias, reopen, ...reopen() };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** A former daemon reused the exact same path. The indexed ages are the remaining negative evidence. */
async function legacy(f: Fixture) {
	const { agentDir, workspace, sessions, stateManager } = f;
	const id = "release";
	const path = getWorktreeCheckoutPath(agentDir, workspace.path, id);
	git(workspace.path, "worktree", "add", "-b", "v1", path);
	const cwd = join(path, "src");
	const custom = join(agentDir, "custom store");
	const old = await beforeCreation(async () => {
		const ref = await store(cwd, sessions.sessionDir, "old", true);
		await store(path, sessions.sessionDir, "unbound");
		await store(cwd, custom, "shared");
		const hidden = await SessionManager.create(path, sessions.sessionDir, { id: "empty" });
		await hidden.closePersistence();
		return ref;
	});
	git(workspace.path, "worktree", "remove", path);
	git(workspace.path, "worktree", "add", "-b", "v2", path);
	const record = {
		workspaceName: workspace.name,
		id,
		path,
		branch: "v2",
		createdAt: CREATED,
		disposable: true,
		sessionIds: [old.sessionId],
		defaultSessionIds: [old.sessionId],
	};
	await stateManager.upsertWorktree(record);
	expect((await sessions.locate(old.sessionId))?.created.getTime()).toBe(CREATED - 1);
	return { old, cwd, custom, record };
}

function authorized(workspace: Fixture["workspace"], last: string): IrohRemoteClientAuthorizationSuccess {
	return {
		ok: true,
		allowTools: "read",
		paired: false,
		pairingSecretConsumed: false,
		workspace,
		workspaceGeneration: 1,
		workspaceNames: [workspace.name],
		workspaces: [{ name: workspace.name, status: "available" }],
		client: {
			nodeId: "n-phone",
			label: "phone",
			allowedWorkspaces: [workspace.name],
			allowedTools: "read",
			rpcGrant: createIrohRemotePresetAccess("full").rpcGrant,
			pairedAt: 1,
			lastSeenAt: 2,
			lastSessionIdByWorkspace: { [workspace.name]: last },
		},
	};
}

/** The same summary-only resolution and delayed preparation used on phone opens. */
function phone(f: Fixture, last: string, workspace = f.workspace) {
	const { manager, sessions } = f;
	const authorization = authorized(workspace, last);
	const services: ConversationOpenServices = {
		workspaceSessions: sessions,
		toolPolicy: () => ({ tools: ["read"], allowUnlistedExtensionTools: false }),
		projectTrusted: () => true,
		resolveWorktree: async (name, hello, id, placement) => {
			const selected = id && (await manager.resolveSessionWorktree(name, id, { placement }));
			if (selected) return selected;
			if (hello.mode === "conversation" && hello.conversation.target === "new" && hello.conversation.worktreeId)
				return manager.findWorktree(name, hello.conversation.worktreeId);
			return undefined;
		},
		resolveWorkingDirectory: async ({ workspace, worktree, workingDirectory }) => {
			const result = worktree
				? await manager.resolveWorktreeWorkingDirectory(workspace, worktree, workingDirectory)
				: await manager.validateWorkingDirectory(workspace, workingDirectory);
			if (!result.ok) throw new Error(result.error);
			return result.directory;
		},
		preparePrReviewSession: async () => undefined,
		prepareWorktreeRuntime: (name, record, id) => manager.beginRuntimePreparation(name, record, id),
		bindWorktreeSession: (name, record, id) => manager.bindSession(name, record, id),
	};
	return (conversation: IrohRemoteConversationTarget) =>
		resolveConversationOpen(
			{ type: "volt_iroh_hello", protocol: "volt/1", workspace: workspace.name, mode: "conversation", conversation },
			authorization,
			services,
		);
}

function connector(harness: DaemonHarness, startup: TuiStartupTarget) {
	const result = new DaemonConnector({
		agentDir: harness.agentDir,
		startup,
		spawn: { cwd: harness.workspacePath, env: {}, config: {}, persist: true, session: {} },
		daemon: {
			ensure: async () => ({ ...(await probeDaemon(harness.agentDir)), spawned: false }),
			probe: probeDaemon,
			waitForExit: async () => "exited",
			isServiceProcess: async () => false,
		},
	});
	cleanups.push(() => result.dispose());
	return result;
}

function forkCommand({ sessionId, sessionDirectory }: SessionReference) {
	const quoted = sessionDirectory.replaceAll("'", process.platform === "win32" ? "''" : "'\\''");
	return `volt --fork ${sessionId} --session-dir '${quoted}'`;
}

function expectLocalRefusal(response: ControlResponse, ref: SessionReference) {
	expect(response).toMatchObject({ type: "error", code: "session_unavailable" });
	if (response.type !== "error") throw new Error("Expected a refused conversation open");
	expect(response.message).toContain("original checkout is unavailable");
	expect(response.message).toContain(forkCommand(ref));
	expect(response.message).toContain("fork's home");
	expect(response.message).toContain("recorded move");
	expect(response.message).toContain("footer");
	expect(response.message).toContain("ask the agent to use `worktree exit`");
}

async function daemonCheckout(
	{ agentDir, services, workspaceName, workspacePath }: DaemonHarness,
	createdBySessionId?: string,
) {
	const manager = new WorktreeManager({
		agentDir,
		stateManager: services.stateManager,
		auditLogger: services.auditLogger,
		reserveSessionsForRemoval: () => () => {},
	});
	const result = await manager.create(
		{ name: workspaceName, path: workspacePath },
		{ id: "topic", createdBySessionId },
	);
	if (!result.ok) throw new Error(result.error);
	return { manager, worktree: result.worktree };
}

async function worktreeDaemon() {
	const harness = await createDaemonHarness({ extensions: [createIrohDaemonService({ relayMode: "disabled" })] });
	cleanups.push(() => harness.dispose());
	vi.stubEnv("VOLT_CODING_AGENT_DIR", harness.agentDir);
	repository(harness.workspacePath);
	return harness;
}

async function linkedWorktreesDaemon() {
	const harness = await worktreeDaemon();
	const root = join(realpathSync.native(harness.agentDir), "worktrees");
	// Even a workspace containing the physical folder must not inherit a removed checkout.
	const elsewhere = join(harness.workspacePath, "elsewhere");
	rmSync(root, { recursive: true, force: true });
	mkdirSync(elsewhere);
	symlinkSync(elsewhere, root, "dir");
	return { harness, elsewhere };
}

async function pairedAlias() {
	const harness = await worktreeDaemon();
	const { agentDir, workspacePath, services, workspaceName, workers } = harness;
	trackAlias(workspacePath);
	const { manager, worktree } = await daemonCheckout(harness);
	const { path, id } = worktree;
	const alias = join(path, "alias");
	const src = join(path, "src");
	const ref = await store(alias, services.workspaceSessions.sessionDir, "linked");
	const { sessionId, sessionDirectory } = ref;
	expect(await manager.archiveDisposable(workspaceName, id)).toEqual({ removed: true });
	await services.state.flush();
	expect(existsSync(path)).toBe(false);
	const paired = await pairPhone(harness);
	cleanups.push(() => paired.close());
	const openPhone = () => paired.openConversation({ target: "session", sessionId });
	const restored = await openPhone();
	expect(restored.handshake).toMatchObject({ success: true, sessionId });
	expect(realpathSync.native(alias)).toBe(src);
	await restored.close();
	await workers.closeConversation(workspaceName, sessionId, "authority");
	expect(workers.hosts(workspaceName, sessionId)).toBe(false);
	const tui = await harness.connect("tui");
	const openTerminal = () =>
		tui.request({
			type: "conversation_open",
			clientKey: "test",
			target: { kind: "session", sessionId, sessionDir: sessionDirectory },
			spawn: { cwd: alias, env: {}, config: {}, persist: true, session: {} },
		});
	return { alias, src, ref, workers, openPhone, openTerminal, privatePaths: [agentDir, path, sessionDirectory] };
}

function expectPhoneRefusal(handshake: Record<string, unknown>, ...privatePaths: string[]) {
	expect(handshake).toMatchObject({
		success: false,
		outcome: "session_unavailable",
		error: "The session is unavailable.",
	});
	const response = JSON.stringify(handshake);
	for (const privateText of [...privatePaths, "--fork", "--session-dir"]) {
		expect(response).not.toContain(JSON.stringify(privateText).slice(1, -1));
	}
}

describe("#2036 a conversation belongs to a checkout, not its name", () => {
	it.each([false, true])("keeps the removed checkout separate after restart (force=%s)", async (force) => {
		const f = await fixture();
		const { workspace, alias, agentDir } = f;
		const first = await f.manager.create(workspace, { id: "release" });
		if (!first.ok) throw new Error(first.error);
		const original = realpathSync.native(first.worktree.path);
		const ref = await store(join(original, "src"), getDefaultSessionDirPath(agentDir), "old", true);
		const before = await history(ref);
		await f.manager.bindSession(workspace.name, first.worktree, ref.sessionId);
		expect(await f.manager.remove(workspace, "release", { force })).toEqual({ ok: true });
		expect(existsSync(original)).toBe(false);
		const { manager, sessions } = f.reopen();
		const created = await manager.create(workspace, { id: "release", branch: "v2" });
		if (!created.ok) throw new Error(created.error);
		const replacement = created.worktree;
		expect(replacement).toMatchObject({ id: "release", createdAt: first.worktree.createdAt, sessionIds: [] });
		expect(realpathSync.native(replacement.path)).not.toBe(original);
		const reused = await manager.create(alias, { id: "release", branch: "volt/release", reuseBranch: true });
		if (!reused.ok) throw new Error(reused.error);
		expect(new Set([original, replacement.path, realpathSync.native(reused.worktree.path)]).size).toBe(3);
		for (const registration of [workspace, alias]) {
			expect((await manager.prune(registration)).orphanCheckouts).toEqual([]);
			expect(await sessions.find(registration.name, "old")).toBeUndefined();
			expect(await manager.resolveSessionWorktree(registration.name, "old")).toBeUndefined();
		}
		for (const record of [replacement, reused.worktree]) {
			expect(git(record.path, "branch", "--show-current")).toBe(record === replacement ? "v2" : "volt/release");
			expect(git(record.path, "rev-parse", "HEAD")).toBe(git(workspace.path, "rev-parse", "HEAD"));
			const fresh = await store(record.path, sessions.sessionDir, `fresh-${record.workspaceName}`);
			expect((await sessions.list(record.workspaceName)).map((session) => session.id)).toEqual([fresh.sessionId]);
			expect((await manager.findWorktree(record.workspaceName, record.id))?.sessionIds).toEqual([]);
			const stored = await sessions.find(record.workspaceName, fresh.sessionId);
			expect(await resolveCheckoutPlacement(stored!, undefined, [record])).toMatchObject({
				worktree: { name: "release", id: "release" },
			});
		}
		expect(await history(ref)).toEqual(before);
	});

	it("filters old bound, unbound and message-free sessions without adopting them on archive", async () => {
		const f = await fixture();
		const { workspace, alias, manager, sessions } = f;
		const { old, cwd, custom, record } = await legacy(f);
		const before = await history(old);
		const ids = [old.sessionId, "unbound", "empty"];
		for (const { name } of [workspace, alias]) {
			expect(await sessions.list(name, { includeMessageFreeDurable: true })).toEqual([]);
			expect(await sessions.owned(name, ids)).toEqual(new Set());
			for (const id of ids) {
				expect(await sessions.find(name, id)).toBeUndefined();
				expect(await manager.resolveSessionWorktree(name, id)).toBeUndefined();
			}
		}
		expect(await manager.archiveDisposable(workspace.name, record.id)).toEqual({
			removed: false,
			reason: "pending_launch",
		});
		const fresh = await store(cwd, sessions.sessionDir, "shared");
		expect(await sessions.find(workspace.name, "shared", custom)).toBeUndefined();
		expect((await sessions.find(workspace.name, "shared"))?.ref).toEqual(fresh);
		const customFresh = await store(cwd, custom, old.sessionId);
		const customOld = (await SessionManager.findForResume(custom, "shared"))!;
		let bound = bindIrohRemoteWorktreeSessionReference(record, customOld, sessions.sessionDir);
		bound = bindIrohRemoteWorktreeSessionReference(bound, customFresh, sessions.sessionDir);
		await f.stateManager.upsertWorktree(bound);
		expect((await sessions.find(workspace.name, old.sessionId, custom))?.ref).toEqual(customFresh);
		const head = git(record.path, "rev-parse", "HEAD");
		expect(await manager.archiveDisposable(workspace.name, record.id)).toEqual({ removed: true });
		const restarted = f.reopen();
		const archive = await restarted.manager.findWorktree(workspace.name, record.id);
		expect(archive).toMatchObject({
			checkoutArchive: { head },
			defaultSessionIds: [fresh.sessionId],
			customSessionRefs: [customFresh],
		});
		expect(new Set(archive!.sessionIds)).toEqual(new Set([fresh.sessionId, customFresh.sessionId]));
		for (const stale of [old, customOld]) {
			await expect(restarted.manager.acquireLocalSessionWorktree(workspace.name, stale, cwd)).rejects.toThrow();
		}
		expect(await restarted.manager.resolveSessionWorktree(workspace.name, old.sessionId)).toBeUndefined();
		await expect(
			phone({ ...f, ...restarted }, old.sessionId)({ target: "session", sessionId: old.sessionId }),
		).rejects.toMatchObject({ outcome: "session_unavailable" });
		expect(await restarted.manager.findWorktree(workspace.name, record.id)).toEqual(archive);
		expect(existsSync(record.path)).toBe(false);
		const release = await restarted.manager.acquireLocalSessionWorktree(workspace.name, customFresh, cwd);
		try {
			expect(realpathSync.native(cwd)).toBe(cwd);
			expect(git(cwd, "rev-parse", "HEAD")).toBe(head);
			expect(await restarted.manager.archiveDisposable(workspace.name, record.id)).toMatchObject({
				removed: false,
				reason: "busy",
			});
		} finally {
			release();
		}
		expect(await history(old)).toEqual(before);
	});

	it("accepts same-time sessions, branch changes and checkouts adopted after the log was written", async () => {
		const f = await fixture();
		const { workspace, manager, sessions } = f;
		const created = await manager.create(workspace, { id: "release" });
		if (!created.ok) throw new Error(created.error);
		const { path, id } = created.worktree;
		vi.useFakeTimers({ toFake: ["Date"], now: CREATED });
		try {
			await store(path, sessions.sessionDir, "equal");
		} finally {
			vi.useRealTimers();
		}
		git(path, "checkout", "-b", "renamed");
		expect((await sessions.find(workspace.name, "equal"))?.created.getTime()).toBe(CREATED);
		expect(await manager.resolveSessionWorktree(workspace.name, "equal")).toMatchObject({ id, path });
		expect((await manager.findWorktree(workspace.name, id))?.sessionIds).toEqual(["equal"]);
		const adopted = join(dirname(workspace.path), "adopted");
		git(workspace.path, "worktree", "add", "-b", "manual", adopted);
		await beforeCreation(() => store(adopted, sessions.sessionDir, "manual"));
		expect(await manager.adopt(workspace, { id: "manual", path: adopted })).toMatchObject({ ok: true });
		expect((await sessions.find(workspace.name, "manual"))?.placement.worktree?.path).toBe(adopted);
		expect(await manager.archiveDisposable(workspace.name, "manual")).toEqual({
			removed: false,
			reason: "not_disposable",
		});
	});

	it("does not infer ownership from a checkout name prefix, even for a linked worktree", async () => {
		const f = await fixture();
		const { workspace, manager, sessions } = f;
		const created = await manager.create(workspace, { id: "release" });
		if (!created.ok) throw new Error(created.error);
		const path = `${created.worktree.path}0`;
		git(workspace.path, "worktree", "move", created.worktree.path, path);
		await f.stateManager.upsertWorktree({ ...created.worktree, path });
		await store(path, sessions.sessionDir, "current");
		expect(await manager.archiveDisposable(workspace.name, "release")).toEqual({
			removed: false,
			reason: "ownership_changed",
		});
		expect(existsSync(path)).toBe(true);
	});

	it.each([false, true])("does not prepare a phone resume in the replacement (archived=%s)", async (archived) => {
		const f = await fixture();
		const { workspace, manager, sessions } = f;
		const { record, cwd, old } = await legacy(f);
		const fresh = await store(cwd, sessions.sessionDir, "current");
		if (archived) expect(await manager.archiveDisposable(workspace.name, record.id)).toEqual({ removed: true });
		// Model a repair an older daemon had already persisted, even on the archived record.
		if (archived) {
			const archive = (await manager.findWorktree(workspace.name, record.id))!;
			await f.stateManager.upsertWorktree(bindIrohRemoteWorktreeSessionReference(archive, old, sessions.sessionDir));
		}
		const snapshot = await manager.findWorktree(workspace.name, record.id);
		const prepare = vi.spyOn(manager, "beginRuntimePreparation");
		for (const owner of [workspace, f.alias]) {
			const open = phone(f, old.sessionId, owner);
			for (const target of ["session", "new"] as const) {
				const result = open({ target, sessionId: old.sessionId });
				await expect(result).rejects.toMatchObject({
					outcome: target === "session" ? "session_unavailable" : "invalid_conversation_target",
				});
				await expect(result).rejects.not.toThrow(/--fork|worktrees|original checkout/);
			}
			if (!archived && owner === workspace) {
				await expect(
					open({ target: "new", sessionId: old.sessionId, worktreeId: record.id }),
				).rejects.toMatchObject({ outcome: "invalid_conversation_target" });
			}
			const last = await open({ target: "last" });
			expect(last.selection).toMatchObject({ kind: "created_after_missing", requestedSessionId: old.sessionId });
			expect(last.sessionId).not.toBe(old.sessionId);
			expect(last.worktree).toBeUndefined();
		}
		vi.spyOn(sessions, "locate").mockRejectedValueOnce(new Error("store unavailable"));
		await expect(phone(f, old.sessionId)({ target: "new", sessionId: old.sessionId })).rejects.toMatchObject({
			outcome: "session_unavailable",
		});
		expect(prepare).not.toHaveBeenCalled();
		expect(await manager.findWorktree(workspace.name, record.id)).toEqual(snapshot);
		expect(existsSync(record.path)).toBe(!archived);
		const valid = await phone(f, fresh.sessionId)({ target: "session", sessionId: fresh.sessionId });
		expect(await valid.prepare(1)).toMatchObject({ cwd, root: record.path, session: fresh });
		expect(prepare).toHaveBeenCalledOnce();
	});

	it.each(["removed", "unregistered", "reused"])(
		"refuses local resume before launch, keeps the client and supports an explicit fork (%s)",
		async (kind) => {
			const harness = await createDaemonHarness();
			cleanups.push(() => harness.dispose());
			const { agentDir, workspacePath, workspaceName, services } = harness;
			vi.stubEnv("VOLT_CODING_AGENT_DIR", agentDir);
			repository(workspacePath);
			const sessionDir = kind === "reused" ? join(agentDir, "reader's logs") : undefined;
			const create = async (branch: string) => {
				const result = await harness.control.request({
					type: "worktree_create",
					workspaceName,
					worktreeName: "release",
					branch,
				});
				if (result.type !== "worktree_result") throw new Error(`Not created: ${JSON.stringify(result)}`);
				return result.worktree.path;
			};
			const path =
				kind === "removed" ? await create("v1") : getWorktreeCheckoutPath(agentDir, workspacePath, "release");
			if (kind !== "removed") git(workspacePath, "worktree", "add", "-b", "v1", path);
			const cwd = join(path, "src");
			const write = () => store(cwd, sessionDir ?? services.workspaceSessions.sessionDir, "release-history", true);
			const ref = kind === "removed" ? await write() : await beforeCreation(write);
			const before = await history(ref);
			let replacement = path;
			if (kind === "removed") {
				expect(
					await harness.control.request({ type: "worktree_remove", workspaceName, worktreeId: "release" }),
				).toMatchObject({ type: "ok" });
				replacement = await create("v2");
				expect(replacement).not.toBe(path);
			} else {
				git(workspacePath, "worktree", "remove", path);
				git(workspacePath, "worktree", "add", "-b", "v2", path);
			}
			if (kind === "reused") {
				await services.stateManager.upsertWorktree({
					id: "release",
					workspaceName,
					path,
					branch: "v2",
					createdAt: CREATED,
					disposable: true,
					sessionIds: [],
				});
				await services.state.flush();
			}
			const initial = await services.stateManager.getState();
			const { sessionId, sessionDirectory } = ref;
			const target = { kind: "session", sessionId, sessionDir: sessionDirectory } as const;
			const tui = await harness.connect("tui");
			expect(await tui.request({ type: "worktree_restore", sessionRef: ref, path: cwd })).toMatchObject({
				type: "error",
				code: kind === "reused" ? "worktree_restore_failed" : "not_found",
			});
			expect(before.queued).toBeDefined();
			const guidance = forkCommand(ref);
			const asked = vi.fn(async () => "local" as const);
			const confirm = vi.fn(async () => ({ confirmed: true }));
			const openWorker = vi.spyOn(harness.workers, "open");
			for (const attempt of [
				target,
				{ ...target, cwdOverride: workspacePath },
				{ ...target, kind: "new" as const },
			]) {
				const refused = await tui.request({
					type: "conversation_open",
					clientKey: "test",
					target: attempt,
					spawn: { cwd, env: {}, config: {}, persist: true, session: {} },
				});
				expectLocalRefusal(refused, ref);
			}
			const startup = connector(harness, { target, cwd });
			const attempt = startup.open(
				{ kind: "startup" },
				{ askWorkspaceRegistration: asked, askHostRequest: confirm },
			);
			await expect(attempt).rejects.toThrow(guidance);

			expect(openWorker).not.toHaveBeenCalled();
			expect((await harness.status()).workers).toEqual([]);
			const after = await services.stateManager.getState();
			expect(after.worktrees).toEqual(initial.worktrees);
			expect(after.workspaces).toEqual(initial.workspaces);
			const failed = vi.fn();
			const source = await connectThrough(
				connector(harness, { target: { kind: "new", sessionDir: sessionDirectory }, cwd: workspacePath }),
				{ onMoveFailed: failed, askWorkspaceRegistration: asked, askHostRequest: confirm },
			);
			cleanups.push(() => source.stop());
			const original = source.conversation;
			await source.intent("switch_session", { sessionId });
			await vi.waitFor(
				() => {
					expect(failed).toHaveBeenCalledOnce();
					expect(source.moving).toBeUndefined();
				},
				{ timeout: 10000 },
			);
			expect(String(failed.mock.calls[0]?.[0])).toContain(guidance);
			expect(source.conversation).toBe(original);
			expect((await source.query("conversation_info")).cwd).toBe(workspacePath);
			expect(harness.workers.workspaceHosting(sessionId)).toBeUndefined();
			expect(asked).not.toHaveBeenCalled();
			expect(confirm).not.toHaveBeenCalled();
			expect(harness.faux.state.callCount).toBe(0);
			harness.faux.setResponses([fauxAssistantMessage("Still here")]);
			await source.promptAndWait("Still there?");
			expect(
				source.state.entries.some((entry) => entry.type === "message" && entry.view?.text === "Still here"),
			).toBe(true);
			const other = join(agentDir, "destination-store");
			await store(workspacePath, other, sessionId);
			const parsed = parseArgs(["--fork", sessionId, "--session-dir", sessionDirectory]);
			const fork = await resolveTuiStartupTarget(parsed, {
				cwd: workspacePath,
				sessionDir: parsed.sessionDir ?? other,
				newSessionDir: parsed.sessionDir ?? other,
				agentDir,
				settingsManager: SettingsManager.inMemory(),
				confirm: async () => false,
			});
			if ("exit" in fork) throw new Error(fork.message);
			expect(fork.target.kind).toBe("fork");
			const child = await connectThrough(connector(harness, fork), {});
			cleanups.push(() => child.stop());
			expect(child.conversation).not.toBe(sessionId);
			expect((await child.query("conversation_info")).cwd).toBe(workspacePath);
			const forkRef = await SessionManager.findForResume(sessionDirectory, child.conversation!);
			const copy = await history(forkRef!);
			expect(copy.header).toMatchObject({ parentSession: ref, cwd: workspacePath });
			expect(copy.entries).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						type: "message",
						message: expect.objectContaining({ content: "Recognizable history" }),
					}),
				]),
			);
			expect(copy.queued).toBeUndefined();
			expect(child.state.queue).toEqual([]);
			expect(await history(ref)).toEqual(before);
			expect(existsSync(cwd)).toBe(kind !== "removed");
			expect(git(replacement, "status", "--porcelain")).toBe("");
			expect(git(replacement, "branch", "--show-current")).toBe("v2");
			expect(harness.faux.state.callCount).toBe(1);
			if (kind !== "unregistered") {
				const fresh = await store(join(replacement, "src"), sessionDirectory, "new-release");
				const resumed = await connectThrough(
					connector(harness, { target: { ...target, sessionId: fresh.sessionId }, cwd: join(replacement, "src") }),
					{},
				);
				cleanups.push(() => resumed.stop());
				expect((await resumed.query("conversation_info")).cwd).toBe(join(replacement, "src"));
				expect(resumed.conversation).toBe(fresh.sessionId);
			}
		},
		60000,
	);

	it.skipIf(process.platform === "win32").each([false, true])(
		"protects a terminal's physical cwd under a symlinked worktrees folder (reused=%s)",
		async (reused) => {
			const { harness } = await linkedWorktreesDaemon();
			const { agentDir, workspacePath, workspaceName, services, workers } = harness;
			const { manager, worktree } = await beforeCreation(() => daemonCheckout(harness));
			const { path, id } = worktree;
			const physical = realpathSync.native(path);
			expect(physical).not.toBe(path);
			const cwd = join(physical, "src");
			const sessionDir = services.workspaceSessions.sessionDir;
			const ref = await beforeCreation(() => store(cwd, sessionDir, "old", true));
			const custom = await beforeCreation(() => store(physical, join(agentDir, "custom"), "other"));
			const before = await history(ref);
			expect((await services.workspaceSessions.find(workspaceName, ref.sessionId))?.placement.worktree).toEqual(
				worktree,
			);
			const workspace = { name: workspaceName, path: workspacePath };
			expect(await manager.remove(workspace, id, { force: true })).toEqual({ ok: true });
			expect(existsSync(cwd)).toBe(false);
			if (reused) {
				// Model a historical daemon creating v2 at the same recorded path through the link.
				git(workspacePath, "worktree", "add", "-b", "v2", path);
				const replacement = { ...worktree, branch: "v2", createdAt: CREATED };
				await services.stateManager.upsertWorktree(
					bindIrohRemoteWorktreeSessionReference(replacement, custom, sessionDir),
				);
			}
			await services.state.flush();
			vi.spyOn(sessionPicker, "selectSession").mockResolvedValueOnce(ref);
			const redirect = vi.spyOn(startupUi, "showStartupSelector").mockResolvedValueOnce(undefined);
			const startup = await resolveTuiStartupTarget(parseArgs(["-r"]), {
				cwd: workspacePath,
				sessionDir,
				newSessionDir: sessionDir,
				agentDir,
				settingsManager: SettingsManager.inMemory(),
				confirm: async () => false,
			});
			expect(redirect).not.toHaveBeenCalled();
			if ("exit" in startup) throw new Error(startup.message);
			expect(startup.cwd).toBe(cwd);
			const open = vi.spyOn(workers, "open");
			const attempt = connector(harness, startup).open({ kind: "startup" }, {});
			await expect(attempt).rejects.toThrow("original checkout is unavailable");
			await expect(attempt).rejects.toThrow(forkCommand(ref));
			expect(open).not.toHaveBeenCalled();
			expect(await services.workspaceSessions.find(workspaceName, ref.sessionId)).toBeUndefined();
			if (reused) {
				const stale = await SessionManager.open(ref);
				try {
					await expect(restoreLocalSessionWorktree(stale, agentDir, { restore: vi.fn() })).rejects.toThrow(
						forkCommand(ref),
					);
				} finally {
					await closeLocalSessionManager(stale);
				}
				expect(
					await harness.control.request({ type: "worktree_restore", path: cwd, sessionRef: ref }),
				).toMatchObject({
					type: "error",
					code: "worktree_restore_failed",
					message: "The session predates this checkout",
				});
				expect((await manager.list(workspace))[0].sessionIds).toEqual([]);
				const fresh = await store(cwd, sessionDir, "fresh");
				expect(
					await harness.control.request({ type: "worktree_restore", path: cwd, sessionRef: fresh }),
				).toMatchObject({
					type: "ok",
				});
				const target = { kind: "session", sessionId: fresh.sessionId, sessionDir } as const;
				const resumed = await connectThrough(connector(harness, { target, cwd }), {});
				cleanups.push(() => resumed.stop());
				expect((await resumed.query("conversation_info")).cwd).toBe(cwd);
				expect(resumed.conversation).toBe(fresh.sessionId);
				expect(git(cwd, "branch", "--show-current")).toBe("v2");
				expect((await manager.findWorktree(workspaceName, id))?.path).toBe(path);
			}
			expect(await history(ref)).toEqual(before);
			expect(harness.faux.state.callCount).toBe(0);
		},
		60_000,
	);

	it.skipIf(process.platform === "win32")(
		"does not delete an adopted folder through the physical root alias",
		async () => {
			const { harness, elsewhere } = await linkedWorktreesDaemon();
			const { workspacePath, workspaceName, control } = harness;
			const path = join(elsewhere, "adopted");
			git(workspacePath, "worktree", "add", "-b", "adopted", path);
			expect(
				await control.request({ type: "worktree_adopt", workspaceName, path, worktreeName: "adopted" }),
			).toMatchObject({
				type: "worktree_result",
				worktree: { path },
			});
			git(workspacePath, "worktree", "remove", path);
			mkdirSync(path);
			const notes = join(path, "notes.txt");
			writeFileSync(notes, "keep");
			expect(
				await control.request({ type: "worktree_remove", workspaceName, worktreeId: "adopted", force: true }),
			).toMatchObject({
				type: "ok",
			});
			expect(readFileSync(notes, "utf8")).toBe("keep");
		},
	);

	it("refuses a persistent conversation in an orphan before registration but allows an ephemeral one", async () => {
		const harness = await createDaemonHarness();
		cleanups.push(() => harness.dispose());
		const { agentDir, workspacePath, services } = harness;
		vi.stubEnv("VOLT_CODING_AGENT_DIR", agentDir);
		const cwd = join(getWorkspaceWorktreesDir(agentDir, workspacePath), "release.orphan-1");
		mkdirSync(cwd, { recursive: true });
		const tui = await harness.connect("tui");
		const before = (await services.stateManager.getState()).workspaces;
		const spawn = { cwd, env: {}, config: {}, persist: true, session: {} };
		const request = { clientKey: "test", workspaceRegistration: "local" as const, spawn };
		const sessionDir = join(agentDir, "custom");
		const refused = { type: "error", code: "session_unavailable" };
		expect(
			await tui.request({
				type: "conversation_open",
				...request,
				target: { kind: "new", sessionDir },
			}),
		).toMatchObject(refused);
		expect(await tui.request({ type: "project_trust_preflight", ...request })).toMatchObject(refused);
		expect((await services.stateManager.getState()).workspaces).toEqual(before);
		expect(existsSync(sessionDir)).toBe(false);
		expect((await harness.status()).workers).toEqual([]);
		expect(
			await tui.request({
				type: "conversation_open",
				...request,
				target: { kind: "new" },
				spawn: { ...spawn, persist: false },
			}),
		).toMatchObject({ type: "conversation_opened", selection: "created" });
	});

	it.runIf(nativeIrohAvailable || process.env.VOLT_TEST_REQUIRE_NATIVE_IROH === "1")(
		"refuses a phone's new target in another checkout before attaching to a live custom-store TUI",
		async () => {
			const harness = await worktreeDaemon();
			const { agentDir, workspaceName, workspacePath, services, workers } = harness;
			const { manager, worktree } = await daemonCheckout(harness);
			const other = await manager.create({ name: workspaceName, path: workspacePath }, { id: "other" });
			if (!other.ok) throw new Error(other.error);
			const sessionDir = join(agentDir, "custom");
			const client = await connectThrough(
				connector(harness, { target: { kind: "new", sessionDir }, cwd: worktree.path }),
			);
			cleanups.push(() => client.stop());
			const sessionId = client.conversation!;
			expect(await services.workspaceSessions.locate(sessionId)).toBeUndefined();
			expect(await services.stateManager.findWorktreeForSession(workspaceName, sessionId)).toMatchObject({
				id: worktree.id,
				customSessionRefs: [expect.objectContaining({ sessionId })],
			});
			const paired = await pairPhone(harness);
			cleanups.push(() => paired.close());
			const open = vi.spyOn(workers, "open");
			for (const placement of [{}, { worktreeId: other.worktree.id }]) {
				const { handshake } = await paired.openConversation({ target: "new", sessionId, ...placement });
				expect(handshake).toMatchObject({ success: false, outcome: "invalid_conversation_target" });
			}
			expect(open).not.toHaveBeenCalled();
			// Even a matching checkout doesn't make the custom log a retry of a default-store creation.
			const retry = await paired.openConversation({ target: "new", sessionId, worktreeId: worktree.id });
			expectPhoneRefusal(retry.handshake, agentDir, worktree.path, sessionDir);
			expect((await client.query("conversation_info")).cwd).toBe(worktree.path);
			expect(await manager.findWorktree(workspaceName, other.worktree.id)).toEqual(other.worktree);
		},
		60_000,
	);

	it.runIf(nativeIrohAvailable || process.env.VOLT_TEST_REQUIRE_NATIVE_IROH === "1")(
		"attaches a phone only to the selected log, not a live custom-store namesake in a worktree",
		async () => {
			const harness = await worktreeDaemon();
			const { agentDir, workspaceName, workspacePath, services, workers } = harness;
			const { worktree } = await daemonCheckout(harness);
			const parent = await store(workspacePath, services.workspaceSessions.sessionDir, "shared");
			const { sessionId } = parent;
			const custom = await store(worktree.path, join(agentDir, "custom"), sessionId);
			const openTui = (ref: SessionReference, cwd: string) =>
				connectThrough(
					connector(harness, { target: { kind: "session", sessionId, sessionDir: ref.sessionDirectory }, cwd }),
				);
			const client = await openTui(custom, worktree.path);
			cleanups.push(() => client.stop());
			expect((await services.workspaceSessions.find(workspaceName, sessionId))?.ref).toEqual(parent);
			const paired = await pairPhone(harness);
			cleanups.push(() => paired.close());
			const refused = await paired.openConversation({ target: "session", sessionId });
			expectPhoneRefusal(
				refused.handshake,
				agentDir,
				worktree.path,
				custom.sessionDirectory,
				parent.sessionDirectory,
			);
			expect(refused.phone).toBeUndefined();
			expect((await harness.status()).workers).toMatchObject([{ clients: { local: 1, remote: 0 } }]);
			expect((await client.query("conversation_info")).cwd).toBe(worktree.path);

			await client.stop();
			await workers.closeConversation(workspaceName, sessionId, "authority");
			const matching = await openTui(parent, workspacePath);
			cleanups.push(() => matching.stop());
			const attached = await paired.openConversation({ target: "session", sessionId });
			expect(attached.handshake).toMatchObject({ success: true, sessionId });
			expect((await harness.status()).workers).toContainEqual(
				expect.objectContaining({ origin: "tui", sessionIds: [sessionId], clients: { local: 1, remote: 1 } }),
			);
		},
		60_000,
	);

	it("filters proven stale bindings from the phone worktree list without adopting sessions or editing state", async () => {
		const f = await fixture();
		const { agentDir, workspace, sessions, stateManager, manager } = f;
		const { record, custom, old, cwd } = await legacy(f);
		const customOld = (await SessionManager.findForResume(custom, "shared"))!;
		const fresh = await store(cwd, sessions.sessionDir, "shared");
		await store(cwd, sessions.sessionDir, "not-bound");
		let bound = bindIrohRemoteWorktreeSessionReference(record, customOld, sessions.sessionDir);
		bound.sessionIds.push("unknown");
		await stateManager.upsertWorktree(bound);
		const intents = remoteIntentServices(
			{
				agentDir,
				stateManager,
				workspaceSessions: sessions,
				auditLogger: new IrohRemoteAuditLogger({ sink: { write: () => {} } }),
				pushTargets: vi.fn(),
				relayAccess: vi.fn(),
				agentOptions: vi.fn(),
				sessionContexts: vi.fn(),
				prReviews: vi.fn(),
				unregisterWorkspace: vi.fn(),
				worktrees: () => ({
					createWorktree: vi.fn(),
					removeWorktree: vi.fn(),
					listWorktrees: async () => ({ ok: true, worktrees: await manager.list(workspace) }),
				}),
			},
			authorized(workspace, old.sessionId),
			{ kind: "management", purpose: "manage_worktrees" },
			{ keep: {} },
		);
		const list = async () => (await intents.workspace!.listWorktrees!())[0];
		expect((await list()).sessionIds).toEqual(["unknown"]);
		expect(await manager.findWorktree(workspace.name, record.id)).toEqual(bound);
		bound = bindIrohRemoteWorktreeSessionReference(bound, fresh, sessions.sessionDir);
		bound = bindIrohRemoteWorktreeSessionReference(
			bound,
			await store(cwd, custom, old.sessionId),
			sessions.sessionDir,
		);
		await stateManager.upsertWorktree(bound);
		expect(new Set((await list()).sessionIds)).toEqual(new Set(["unknown", fresh.sessionId, old.sessionId]));
		expect(await manager.archiveDisposable(workspace.name, record.id)).toEqual({
			removed: false,
			reason: "session_directory",
		});
	});

	it("keeps a genuinely deleted last session's binding for the newly created phone conversation", async () => {
		const f = await fixture();
		const { workspace, manager, sessions } = f;
		const result = await manager.create(workspace, { id: "topic" });
		if (!result.ok) throw new Error(result.error);
		const ref = await store(result.worktree.path, sessions.sessionDir, "deleted");
		await manager.bindSession(workspace.name, result.worktree, ref.sessionId);
		expect(await SessionManager.delete(ref)).toBe(true);
		const last = await phone(f, ref.sessionId)({ target: "last" });
		expect(last.selection.kind).toBe("created_after_missing");
		expect(last.sessionId).not.toBe(ref.sessionId);
		expect(await last.prepare(1)).toMatchObject({ cwd: result.worktree.path, root: result.worktree.path });
		expect((await manager.findWorktree(workspace.name, "topic"))?.sessionIds).toContain(last.sessionId);
	});

	it("archives and restores the generated path after the source repository moves", async () => {
		const { manager, workspace, sessions, stateManager } = await fixture();
		const result = await manager.create(workspace, { id: "topic" });
		if (!result.ok) throw new Error(result.error);
		const { path, id } = result.worktree;
		const ref = await store(path, sessions.sessionDir, "moved");
		const head = git(path, "rev-parse", "HEAD");
		const moved = `${workspace.path}-moved`;
		renameSync(workspace.path, moved);
		git(moved, "worktree", "repair", path);
		await stateManager.upsertWorkspace({ ...workspace, path: moved });
		expect(await manager.archiveDisposable(workspace.name, id)).toEqual({ removed: true });
		const release = await manager.acquireLocalSessionWorktree(workspace.name, ref, path);
		try {
			expect(git(path, "rev-parse", "HEAD")).toBe(head);
		} finally {
			release();
		}
	});

	it("uses the actual nested adopted checkout for worker admission and protection", async () => {
		const { agentDir, workspace, manager, sessions, stateManager } = await fixture();
		const path = join(getWorkspaceWorktreesDir(agentDir, workspace.path), "group", "topic");
		git(workspace.path, "worktree", "add", "-b", "adopted", path);
		const ref = await beforeCreation(() => store(join(path, "src"), sessions.sessionDir, "nested"));
		expect(await manager.adopt(workspace, { id: "topic", path })).toMatchObject({ ok: true });
		await writeDaemonStateFile(agentDir, await stateManager.getState());
		const resumed = await SessionManager.open(ref);
		cleanups.push(() => closeLocalSessionManager(resumed));
		const restore = vi.fn();
		await restoreLocalSessionWorktree(resumed, agentDir, { restore });
		expect(restore).not.toHaveBeenCalled();
		const exclusive = tryAcquireWorktreeLock(agentDir, path, false);
		exclusive?.close();
		expect(exclusive).toBeUndefined();
		const record = await manager.findWorktree(workspace.name, "topic");
		expect(await manager.prune(workspace)).toEqual({ removedRecords: [], orphanCheckouts: [] });
		expect(git(path, "branch", "--show-current")).toBe("adopted");
		expect(await manager.findWorktree(workspace.name, "topic")).toEqual(record);
	});

	it.skipIf(process.platform === "win32")("restores a tracked cwd symlink and still refuses a redirect", async () => {
		const { workspace, manager, sessions, stateManager, agentDir } = await fixture();
		trackAlias(workspace.path);
		const result = await manager.create(workspace, { id: "topic" });
		if (!result.ok) throw new Error(result.error);
		const { path, id } = result.worktree;
		const cwd = join(path, "alias");
		const ref = await store(cwd, sessions.sessionDir, "linked");
		expect(await manager.archiveDisposable(workspace.name, id)).toEqual({ removed: true });
		await writeDaemonStateFile(agentDir, await stateManager.getState());
		await expect(manager.acquireLocalSessionWorktree(workspace.name, ref, path)).rejects.toThrow();
		expect(existsSync(path)).toBe(false);
		const resumed = await SessionManager.open(ref);
		cleanups.push(() => closeLocalSessionManager(resumed));
		await restoreLocalSessionWorktree(resumed, agentDir, {
			restore: async (session, directory) => {
				const release = await manager.acquireLocalSessionWorktree(workspace.name, session, directory);
				await writeDaemonStateFile(agentDir, await stateManager.getState());
				return async () => release();
			},
		});
		expect(realpathSync.native(cwd)).toBe(join(path, "src"));
		await closeLocalSessionManager(resumed);

		// A later commit can change where the same spelling leads. Restoration must check
		// the actual target before returning the pin, and release it on failure.
		unlinkSync(cwd);
		symlinkSync(".", cwd);
		git(path, "add", "alias");
		git(path, "commit", "-m", "redirect alias");
		expect(await manager.archiveDisposable(workspace.name, id)).toEqual({ removed: true });
		await expect(manager.acquireLocalSessionWorktree(workspace.name, ref, cwd)).rejects.toThrow("stored cwd");
		expect(await manager.archiveDisposable(workspace.name, id)).toEqual({ removed: true });
	});

	describe.runIf(
		process.platform !== "win32" && (nativeIrohAvailable || process.env.VOLT_TEST_REQUIRE_NATIVE_IROH === "1"),
	)("a worker refuses a redirected checkout directory", () => {
		it("keeps recovery instructions local when a phone opens the redirected alias", async () => {
			const { alias, ref, openPhone, openTerminal, privatePaths } = await pairedAlias();
			unlinkSync(alias);
			symlinkSync(".", alias);
			const worker = vi.spyOn(SessionManager, "open");
			const { handshake } = await openPhone();
			expect(worker).toHaveBeenCalledWith(ref, undefined);
			expectPhoneRefusal(handshake, ...privatePaths);
			expectLocalRefusal(await openTerminal(), ref);
		}, 60_000);

		it("keeps recovery instructions local when a phone waits on a terminal's open", async () => {
			const { src, ref, workers, openPhone, openTerminal, privatePaths } = await pairedAlias();
			const registry = vi.spyOn(workers, "open");
			const gate = Promise.withResolvers<void>();
			const open = SessionManager.open;
			const worker = vi.spyOn(SessionManager, "open").mockImplementationOnce(async (...args) => {
				await gate.promise;
				return open(...args);
			});
			const terminal = openTerminal();
			let phoneOpen: ReturnType<typeof openPhone>;
			try {
				await vi.waitFor(() => expect(worker).toHaveBeenCalledWith(ref, src), { timeout: 10_000 });
				phoneOpen = openPhone();
				await vi.waitFor(
					() => {
						expect(
							registry.mock.calls.map(([key, options]) => [key.sessionId, options.compatibility.origin]),
						).toEqual([
							[ref.sessionId, "tui"],
							[ref.sessionId, "phone"],
						]);
					},
					{ timeout: 10_000 },
				);
				// The TUI already resolved the alias. Redirect that canonical directory inside the checkout.
				renameSync(src, `${src}-moved`);
				symlinkSync(".", src);
			} finally {
				gate.resolve();
			}
			const [local, remote] = await Promise.all([terminal, phoneOpen]);
			expect(worker).toHaveBeenCalledOnce();
			expectPhoneRefusal(remote.handshake, ...privatePaths);
			expectLocalRefusal(local, ref);
		}, 60_000);
	});

	it.skipIf(process.platform === "win32")(
		"accepts a creator's store alias, not a namesake or different generation",
		async () => {
			const { workspace, manager, agentDir } = await fixture();
			const alias = `${agentDir}-alias`;
			symlinkSync(agentDir, alias, "dir");
			const ref = await store(workspace.path, join(agentDir, "custom"), "creator");
			const result = await manager.create(workspace, {
				id: "topic",
				createdBySessionId: ref.sessionId,
				createdBySessionRef: ref,
			});
			if (!result.ok) throw new Error(result.error);
			const { path } = result.worktree;
			const acquire = (session: SessionReference) =>
				manager.acquireLocalSessionWorktree(workspace.name, session, path);
			await expect(acquire(await store(workspace.path, join(agentDir, "other"), ref.sessionId))).rejects.toThrow();
			const release = await acquire({ ...ref, sessionDirectory: join(alias, "custom") });
			release();
			expect(await SessionManager.delete(ref)).toBe(true);
			const replacement = await store(workspace.path, ref.sessionDirectory, ref.sessionId);
			expect(replacement.sessionGeneration).not.toBe(ref.sessionGeneration);
			await expect(acquire(replacement)).rejects.toThrow("stored cwd");
		},
	);

	it("restores an ID-only creator's active managed move in a serving worker, not for a namesake", async () => {
		const harness = await worktreeDaemon();
		const { agentDir, workspacePath, workspaceName, services } = harness;
		const sessionId = "creator";
		const sessionDir = join(agentDir, "custom");
		const creator = await SessionManager.create(workspacePath, sessionDir, { id: sessionId });
		const { manager, worktree } = await daemonCheckout(harness, sessionId);
		const { path, id } = worktree;
		const cwd = join(path, "src");
		const move = { managed: true, worktreeRoot: path, worktreeId: id, path: cwd };
		try {
			await creator.logWriter.appendCustomEntry(WORK_DIRECTORY_ENTRY_TYPE, move);
		} finally {
			await creator.closePersistence();
		}
		const namesake = await store(workspacePath, services.workspaceSessions.sessionDir, sessionId);
		expect(await manager.archiveDisposable(workspaceName, id)).toEqual({ removed: true });
		await services.state.flush();
		await expect(manager.acquireLocalSessionWorktree(workspaceName, namesake, cwd)).rejects.toThrow("stored cwd");
		expect(existsSync(path)).toBe(false);
		// Route the creator into a worker already serving the parent workspace.
		const parent = await connectThrough(connector(harness, { target: { kind: "new" }, cwd: workspacePath }));
		cleanups.push(() => parent.stop());
		const resumed = await connectThrough(
			connector(harness, { target: { kind: "session", sessionId, sessionDir }, cwd: workspacePath }),
		);
		cleanups.push(() => resumed.stop());
		expect((await harness.status()).workers).toHaveLength(1);
		expect(resumed.live.values.get("work_directory")).toMatchObject({
			path: cwd,
			worktreeRoot: path,
			worktreeId: id,
		});
		expect(git(cwd, "branch", "--show-current")).toBe(worktree.branch);
		expect(await manager.findWorktree(workspaceName, id)).toEqual(worktree);
	}, 60_000);

	it("finishes an interrupted archive restore before opening a TUI worker in the existing directory", async () => {
		const harness = await createDaemonHarness();
		cleanups.push(() => harness.dispose());
		const { agentDir, workspacePath, workspaceName, services } = harness;
		vi.stubEnv("VOLT_CODING_AGENT_DIR", agentDir);
		repository(workspacePath);
		const { manager, worktree } = await daemonCheckout(harness);
		const { path, id, branch } = worktree;
		const ref = await store(path, services.workspaceSessions.sessionDir, "interrupted");
		const head = git(path, "rev-parse", "HEAD");
		expect(await manager.archiveDisposable(workspaceName, id)).toEqual({ removed: true });
		const record = (await manager.findWorktree(workspaceName, id))!;
		await services.stateManager.upsertWorktree({
			...record,
			checkoutArchive: { ...record.checkoutArchive!, restoring: true },
		});
		git(workspacePath, "worktree", "add", "--no-checkout", path, branch);
		await services.state.flush();
		const opened = await connectThrough(
			connector(harness, {
				target: { kind: "session", sessionId: ref.sessionId, sessionDir: ref.sessionDirectory },
				cwd: path,
			}),
			{},
		);
		cleanups.push(() => opened.stop());
		expect((await opened.query("conversation_info")).cwd).toBe(path);
		expect(git(path, "rev-parse", "HEAD")).toBe(head);
		expect(readFileSync(join(path, "src", "tracked"), "utf8")).toBe("original\n");
		expect((await manager.findWorktree(workspaceName, id))?.checkoutArchive).toBeUndefined();
	});

	it("does not suggest an unusable fork for JSONL-shaped ids, source-linked discussions, or lost stores", async () => {
		const { agentDir, workspace, sessions } = await fixture();
		const cwd = getWorktreeCheckoutPath(agentDir, workspace.path, "removed");
		const source = await SessionManager.create(cwd, sessions.sessionDir);
		cleanups.push(() => source.closePersistence());
		await anchorReviewRun(source, "run");
		const child = await recordReviewDiscussion(source, {
			runId: "run",
			discussionId: "discussion",
			findingId: "finding",
			contextSnapshot: {},
		});
		for (const ref of [child, await store(cwd, sessions.sessionDir, "sample.jsonl")]) {
			const local = await SessionManager.open(ref);
			cleanups.push(() => closeLocalSessionManager(local));
			const attempt = restoreLocalSessionWorktree(local, agentDir, {
				restore: async () => {
					throw new Error("not found");
				},
			});
			await expect(attempt).rejects.toThrow("original checkout is unavailable");
			await expect(attempt).rejects.not.toThrow("--fork");
		}
		const missing = join(agentDir, "lost");
		const ref = await store(cwd, missing, "gone");
		renameSync(missing, `${missing}-moved`);
		const message = await unavailableWorktreeMessage(ref);
		expect(message).toContain("original checkout is unavailable");
		expect(message).not.toContain("--fork");
		expect(existsSync(join(missing, SESSION_STORE_DATABASE_FILENAME))).toBe(false);
		expect(existsSync(missing)).toBe(false);
	});

	it("rejects a removed selection when a phone reaches preparation after the name has been reused", async () => {
		const f = await fixture();
		const { workspace, manager, sessions } = f;
		const first = await manager.create(workspace, { id: "release" });
		if (!first.ok) throw new Error(first.error);
		const ref = await store(first.worktree.path, sessions.sessionDir, "old");
		const selected = await phone(f, ref.sessionId)({ target: "session", sessionId: ref.sessionId });
		expect(await manager.remove(workspace, "release", { force: false })).toEqual({ ok: true });
		const second = await manager.create(workspace, { id: "release", branch: "v2" });
		if (!second.ok) throw new Error(second.error);
		await expect(selected.prepare(1)).rejects.toThrow("unavailable");
		await expect(manager.bindSession(workspace.name, first.worktree, ref.sessionId)).rejects.toThrow("unavailable");
		expect(await manager.findWorktree(workspace.name, "release")).toEqual(second.worktree);
	});
});
