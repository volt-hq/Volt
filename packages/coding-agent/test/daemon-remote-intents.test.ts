/**
 * The daemon's services for a paired device's intents and queries
 * (src/daemon/remote-intents.ts): the workspace session listing, workspace
 * unregistering, keep-awake and the web search key, device log uploads,
 * worktrees, pull request review answers, session contexts, the intents and
 * queries each workspace stream purpose serves, and the admission of work on
 * a phone's conversation. Wire behavior runs over protocol 1 frames on the
 * remote profile, as the daemon serves its workspace streams and as a worker
 * serves a phone's conversation, relaying the daemon's intents and queries.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import {
	type ControlRelayFrame,
	type ControlRelayOutcome,
	type HostFrame,
	type PrReviewPrepareResponse,
	type PrReviewResolveResponse,
	REMOTE_ACCESS_PRESET_CAPABILITIES,
	REMOTE_CAPABILITIES,
	type RemoteGrant,
} from "@hansjm10/volt-protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AuthStorage, FileAuthStorageBackend } from "../src/core/auth-storage.ts";
import type { HostedConversation } from "../src/core/host/hosted-conversation.ts";
import { intentRegistry } from "../src/core/protocol/intents/index.ts";
import {
	type IntentContext,
	type IntentKeepAwakeService,
	WorkspaceIntentError,
} from "../src/core/protocol/intents/types.ts";
import { queryRegistry } from "../src/core/protocol/queries/index.ts";
import { queryErrorReason, rejectionReason } from "../src/core/protocol/server/connection.ts";
import { type IrohRemoteAuditEvent, IrohRemoteAuditLogger } from "../src/core/remote/iroh/audit.ts";
import type { IrohRemoteClientAuthorizationSuccess } from "../src/core/remote/iroh/authorization.ts";
import { serveIrohRemoteConnection } from "../src/core/remote/iroh/connection.ts";
import {
	type IrohRemotePrReviewRpcBackend,
	IssueListError,
	type IssueListResponse,
	PrReviewPreparationError,
	PullRequestListError,
	type PullRequestListResponse,
	PullRequestMergeError,
	type PullRequestMergeResponse,
	type RepositoryListResponse,
} from "../src/core/remote/iroh/pr-review-rpc.ts";
import type {
	IrohRemoteSessionContext,
	IrohRemoteSessionContextsRpcBackend,
} from "../src/core/remote/iroh/session-contexts.ts";
import type { IrohRemoteWorkspaceWorktree } from "../src/core/remote/iroh/state.ts";
import { IrohRemoteHostStateManager } from "../src/core/remote/iroh/state-manager.ts";
import type { IrohRemoteWorktreeRpcBackend, IrohRemoteWorktreeSummary } from "../src/core/remote/iroh/worktree-rpc.ts";
import { getDefaultSessionDir, SessionManager } from "../src/core/session-manager.ts";
import { SQLiteSessionStoreClient } from "../src/core/session-store/index.ts";
import { BRAVE_SEARCH_AUTH_PROVIDER, createDefaultWebSearchOperations } from "../src/core/tools/web-search.ts";
import type { KeepAwakeStatus } from "../src/daemon/keep-awake.ts";
import {
	admitRemoteIntent,
	listRemoteWorkspaceSessions,
	type RemoteIntentHost,
	type RemoteIntentServicesOptions,
	type RemoteSessionRuntime,
	type RemoteStreamScope,
	remoteIntentServices,
	remoteStreamAllows,
	toRemoteKeepAwakeStatus,
	workspaceStreamRedaction,
} from "../src/daemon/remote-intents.ts";
import { WorkspaceSessions } from "../src/daemon/workspace-sessions.ts";
import { getWorktreesRoot } from "../src/daemon/worktree-manager.ts";
import { createSessionManagerTestOwner, type SessionManagerTestOwner } from "./session-manager-owner.ts";
import { createDaemonHarness } from "./suite/daemon-harness.ts";
import { createHostHarness, type HostHarness } from "./suite/host-harness.ts";
import { createIrohStreamPair } from "./utilities/iroh-stream-pair.ts";
import { connectRemotePhone, type RemotePhone } from "./utilities/remote-phone.ts";
import { seedSession } from "./utilities/seed-log.ts";

type Frame<T extends HostFrame["type"]> = Extract<HostFrame, { type: T }>;
type WorkspaceScope = Extract<RemoteStreamScope, { kind: "discovery" | "management" }>;
type HostOverrides = Partial<Omit<RemoteIntentHost, "agentDir" | "auditLogger">>;

const GRANT: RemoteGrant = { schemaVersion: 1, revision: 1, capabilities: [...REMOTE_CAPABILITIES] };
const T0 = Date.UTC(2026, 0, 1);
const MINUTE = 60_000;
const HEAD_OID = "0123456789abcdef0123456789abcdef01234567";
const PR_URL = "https://github.com/volt-hq/volt/pull/42";

interface FakeHost extends RemoteIntentHost {
	/** Every audit event the services logged, in order. */
	readonly audit: IrohRemoteAuditEvent[];
}

/** The sessions the workspace "ws" at `workspacePath` owns in `agentDir`'s default store, with `worktrees`. */
function workspaceSessionsFor(
	agentDir: string,
	workspacePath: string,
	worktrees: () => Promise<readonly IrohRemoteWorkspaceWorktree[]> = async () => [],
): WorkspaceSessions {
	return new WorkspaceSessions({ agentDir, workspaces: () => [{ name: "ws", path: workspacePath }], worktrees });
}

/**
 * The daemon's backends as fakes: each test supplies the ones it exercises;
 * the rest fail if called. No workspace owns a stored session unless the
 * test supplies `workspaceSessions`.
 */
function fakeHost(agentDir: string, overrides: HostOverrides = {}): FakeHost {
	const audit: IrohRemoteAuditEvent[] = [];
	const unexpected = (what: string) => (): never => {
		throw new Error(`${what} is not part of this test`);
	};
	return {
		agentDir,
		workspaceSessions: new WorkspaceSessions({ agentDir, workspaces: () => [], worktrees: async () => [] }),
		audit,
		auditLogger: new IrohRemoteAuditLogger({
			now: () => 0,
			sink: {
				write: (event) => {
					audit.push(event);
				},
			},
		}),
		stateManager: new IrohRemoteHostStateManager(),
		pushTargets: () => ({ register: unexpected("push targets") }),
		relayAccess: () => ({ request: unexpected("relay access") }),
		worktrees: unexpected("worktrees"),
		agentOptions: unexpected("agent options"),
		sessionContexts: unexpected("session contexts"),
		prReviews: unexpected("pull request reviews"),
		unregisterWorkspace: unexpected("unregistering"),
		...overrides,
	};
}

function authorizationFor(
	workspacePath: string,
	options: { workspaceGeneration?: number; grant?: RemoteGrant } = {},
): IrohRemoteClientAuthorizationSuccess {
	return {
		ok: true,
		allowTools: "read",
		client: {
			nodeId: "n-phone",
			label: "phone",
			allowedWorkspaces: ["ws"],
			allowedTools: "read",
			rpcGrant: options.grant ?? GRANT,
			pairedAt: 1,
			lastSeenAt: 2,
		},
		paired: false,
		pairingSecretConsumed: false,
		workspace: { name: "ws", path: workspacePath },
		...(options.workspaceGeneration === undefined ? {} : { workspaceGeneration: options.workspaceGeneration }),
		workspaceNames: ["ws"],
		workspaces: [{ name: "ws", status: "available" }],
	};
}

/** A stored session of the workspace: one prompt and answer at `at`. */
async function storeSession(
	sessionDir: string,
	options: { id: string; cwd: string; at: number; firstMessage?: string; name?: string; origin?: "subagent" },
): Promise<void> {
	const manager = await SessionManager.create(options.cwd, sessionDir, {
		id: options.id,
		...(options.origin === undefined ? {} : { origin: options.origin }),
	});
	await seedSession(
		manager,
		(seed) => {
			seed.user(options.firstMessage ?? `${options.id} prompt`);
			seed.assistant("done");
			if (options.name !== undefined) seed.sessionName(options.name);
		},
		{ at: options.at },
	);
}

function byId<T extends { sessionId: string }>(items: readonly T[]): Map<string, T> {
	return new Map(items.map((item) => [item.sessionId, item]));
}

/** The relay a phone's conversation stream is relayed over, kept by a workspace unregister. */
const RELAY_ID = "relay-1";

/**
 * Run a relayed phone frame as the daemon runs a worker's `worker_forward`:
 * with the relay's authorization and the relay scope of the conversation.
 */
function relayToDaemon(
	host: RemoteIntentHost,
	authorization: IrohRemoteClientAuthorizationSuccess,
	sessionId: string,
): (frame: ControlRelayFrame) => Promise<ControlRelayOutcome> {
	return async (frame) => {
		const ctx: IntentContext = {
			services: remoteIntentServices(
				host,
				authorization,
				{ kind: "relay", sessionId },
				{ keep: { relayIds: new Set([RELAY_ID]) } },
			),
			profile: { name: "remote", grant: authorization.client.rpcGrant },
		};
		if (frame.type === "query") {
			try {
				return {
					type: "result",
					queryId: frame.queryId,
					data: await queryRegistry.runFrame(ctx, frame.query, frame.params),
				};
			} catch (error) {
				return { type: "query_error", queryId: frame.queryId, reason: queryErrorReason(error) };
			}
		}
		try {
			const invocation = await intentRegistry.invokeFrame(ctx, frame.type, frame.input);
			return {
				type: "accepted",
				intentId: frame.intentId,
				ordinals: invocation.ordinals,
				...(invocation.result === undefined ? {} : { result: invocation.result }),
			};
		} catch (error) {
			return { type: "rejected", intentId: frame.intentId, reason: rejectionReason(error) };
		}
	};
}

describe("listRemoteWorkspaceSessions", () => {
	let root: string;
	let workspacePath: string;
	let agentDir: string;
	let worktreePath: string;
	let owner: SessionManagerTestOwner;

	beforeAll(async () => {
		root = mkdtempSync(join(tmpdir(), "volt-remote-sessions-"));
		workspacePath = join(root, "repo");
		agentDir = join(root, "agent");
		worktreePath = join(agentDir, "worktrees", "--ws--", "fix-login");
		for (const path of [
			join(workspacePath, "packages", "app"),
			join(root, "elsewhere"),
			join(worktreePath, "packages", "coding-agent"),
		]) {
			mkdirSync(path, { recursive: true });
		}
		owner = createSessionManagerTestOwner();
		owner.start();
		const sessionDir = getDefaultSessionDir(agentDir);
		await storeSession(sessionDir, { id: "s-root", cwd: workspacePath, at: T0 });
		await storeSession(sessionDir, {
			id: "s-sub",
			cwd: join(workspacePath, "packages", "app"),
			at: T0 + MINUTE,
			name: "Subfolder work",
		});
		await storeSession(sessionDir, { id: "s-outside", cwd: join(root, "elsewhere"), at: T0 + 2 * MINUTE });
		await storeSession(sessionDir, { id: "s-subagent", cwd: workspacePath, at: T0 + 3 * MINUTE, origin: "subagent" });
		await storeSession(sessionDir, {
			id: "s-worktree",
			cwd: join(worktreePath, "packages", "coding-agent"),
			at: T0 + 4 * MINUTE,
		});
		await storeSession(sessionDir, { id: "s-worktree-root", cwd: worktreePath, at: T0 + 5 * MINUTE });
		await storeSession(sessionDir, {
			id: "s-long",
			cwd: workspacePath,
			at: T0 + 6 * MINUTE,
			firstMessage: "🧪".repeat(200),
			name: "n".repeat(200),
		});
	});

	afterAll(async () => {
		await owner.drain();
		rmSync(root, { recursive: true, force: true });
	});

	/** The whole listing, as one page. */
	async function listAll(
		host: Parameters<typeof listRemoteWorkspaceSessions>[0],
		authorization: IrohRemoteClientAuthorizationSuccess,
		currentId?: string,
	) {
		const { sessions, hasMore } = await listRemoteWorkspaceSessions(host, authorization, { start: 0 }, currentId);
		expect(hasMore).toBe(false);
		return sessions;
	}

	it("lists the workspace's stored sessions newest first, with working directories relative to the workspace", async () => {
		const sessions = await listAll(
			{
				agentDir,
				workspaceSessions: workspaceSessionsFor(agentDir, workspacePath),
				stateManager: new IrohRemoteHostStateManager(),
			},
			authorizationFor(workspacePath),
			"s-sub",
		);

		// Outside the workspace, and in a checkout no worktree record names, a session is not the workspace's.
		expect(sessions.map((session) => session.sessionId)).toEqual(["s-long", "s-subagent", "s-sub", "s-root"]);
		const sessionsById = byId(sessions);
		// The relayed conversation's session is the current one.
		expect(sessions.filter((session) => session.current).map((session) => session.sessionId)).toEqual(["s-sub"]);
		expect(sessionsById.get("s-sub")).toMatchObject({
			sessionName: "Subfolder work",
			firstMessage: "s-sub prompt",
			messageCount: 2,
			workingDirectory: "packages/app",
			modifiedAt: expect.any(String),
			createdAt: expect.any(String),
		});
		// At the workspace root, a session has no working directory.
		expect(sessionsById.get("s-root")).not.toHaveProperty("workingDirectory");
		expect(sessionsById.get("s-subagent")?.origin).toBe("subagent");
		expect(sessionsById.get("s-root")).not.toHaveProperty("origin");
		// No host path reaches the listing.
		expect(JSON.stringify(sessions)).not.toContain(root);
	});

	it("attributes worktree sessions to their worktree and registered working directory, never the checkout path", async () => {
		const stateManager = new IrohRemoteHostStateManager();
		await stateManager.upsertWorkspace({ name: "ws", path: workspacePath });
		await stateManager.upsertWorktree({
			id: "fix-login",
			workspaceName: "ws",
			path: worktreePath,
			sourceRootRelativePath: "Volt",
			branch: "volt/fix-login",
			createdAt: 1,
			sessionIds: [],
		});
		await stateManager.bindWorktreeSession("ws", "fix-login", "s-worktree");
		await stateManager.bindWorktreeSession("ws", "fix-login", "s-worktree-root");
		await stateManager.bindWorktreeSession("ws", "fix-login", "s-unlisted");

		const sessionsById = byId(
			await listAll(
				{
					agentDir,
					workspaceSessions: workspaceSessionsFor(agentDir, workspacePath, () => stateManager.listWorktrees()),
					stateManager,
				},
				authorizationFor(workspacePath),
			),
		);

		expect(sessionsById.get("s-worktree")).toMatchObject({
			worktreeId: "fix-login",
			workingDirectory: "Volt/packages/coding-agent",
		});
		expect(sessionsById.get("s-worktree-root")).toMatchObject({ worktreeId: "fix-login", workingDirectory: "Volt" });
		expect(sessionsById.get("s-root")).not.toHaveProperty("worktreeId");
		expect(sessionsById.has("s-unlisted")).toBe(false);
		expect(JSON.stringify([...sessionsById.values()])).not.toContain(agentDir);
	});

	it("joins the daemon's runtime state and activity and its work association for the stream's workspace generation", async () => {
		const runtimeStates = new Map<string, RemoteSessionRuntime>([
			["s-root", { runtimeState: "attached", runtimeActivity: "idle" }],
			["s-sub", { runtimeState: "detached", runtimeActivity: "running" }],
			["s-subagent", { runtimeState: "detached", runtimeActivity: "idle" }],
			["s-gone", { runtimeState: "attached", runtimeActivity: "running" }],
		]);
		const listRuntimeStates = vi.fn(() => runtimeStates);
		const getChangeContext = vi.fn((_workspaceName: string, _generation: number, sessionId: string) =>
			sessionId === "s-sub"
				? {
						changeId: "change-1",
						repository: "Volt",
						branch: "feature/work",
						resolutionState: "resolved" as const,
						pullRequest: {
							provider: "github",
							number: 42,
							title: "Work",
							status: "open" as const,
							stale: false,
							// Fields the work store must never project; the listing drops them anyway.
							url: "https://github.com/owner/volt/pull/42",
						},
						checkoutPath: "/host/checkout",
					}
				: undefined,
		);
		const host = {
			agentDir,
			workspaceSessions: workspaceSessionsFor(agentDir, workspacePath),
			stateManager: new IrohRemoteHostStateManager(),
			listRuntimeStates,
			getChangeContext,
		};

		const sessions = await listAll(host, authorizationFor(workspacePath, { workspaceGeneration: 7 }));
		const sessionsById = byId(sessions);

		expect(listRuntimeStates).toHaveBeenCalledWith("ws");
		expect(sessionsById.get("s-root")).toMatchObject({ runtimeState: "attached", runtimeActivity: "idle" });
		expect(sessionsById.get("s-sub")).toMatchObject({ runtimeState: "detached", runtimeActivity: "running" });
		expect(sessionsById.get("s-subagent")).toMatchObject({ runtimeState: "detached", runtimeActivity: "idle" });
		// No worker hosts it: neither runtime state nor activity.
		expect(sessionsById.get("s-long")).not.toHaveProperty("runtimeState");
		expect(sessionsById.get("s-long")).not.toHaveProperty("runtimeActivity");
		expect(sessionsById.has("s-gone")).toBe(false);

		expect(getChangeContext).toHaveBeenCalledTimes(sessions.length);
		for (const session of sessions) expect(getChangeContext).toHaveBeenCalledWith("ws", 7, session.sessionId);
		expect(sessionsById.get("s-sub")?.changeContext).toEqual({
			changeId: "change-1",
			repository: "Volt",
			branch: "feature/work",
			resolutionState: "resolved",
			pullRequest: { provider: "github", number: 42, title: "Work", status: "open", stale: false },
		});
		expect(sessionsById.get("s-root")).not.toHaveProperty("changeContext");

		// Without the workspace's registration generation, no work association is looked up.
		getChangeContext.mockClear();
		const withoutGeneration = await listAll(host, authorizationFor(workspacePath));
		expect(getChangeContext).not.toHaveBeenCalled();
		expect(withoutGeneration.some((session) => session.changeContext !== undefined)).toBe(false);
	});

	it("cuts a page of the ordered sessions, and looks up review links and work associations for its rows alone", async () => {
		const reviewLookups = vi.spyOn(SQLiteSessionStoreClient.prototype, "findReviewDiscussionChild");
		const getChangeContext = vi.fn((_workspaceName: string, _generation: number, _sessionId: string) => undefined);
		const host = {
			agentDir,
			workspaceSessions: workspaceSessionsFor(agentDir, workspacePath),
			stateManager: new IrohRemoteHostStateManager(),
			getChangeContext,
		};
		try {
			for (const [range, ids, hasMore] of [
				[{ start: 0, limit: 1 }, ["s-long"], true],
				[{ start: 1, limit: 2 }, ["s-subagent", "s-sub"], true],
				[{ start: 2, limit: 2 }, ["s-sub", "s-root"], false],
				[{ start: 3, limit: 2 }, ["s-root"], false],
				[{ start: 1 }, ["s-subagent", "s-sub", "s-root"], false],
				[{ start: 9, limit: 2 }, [], false],
				[{ start: 9 }, [], false],
			] as const) {
				reviewLookups.mockClear();
				getChangeContext.mockClear();
				const page = await listRemoteWorkspaceSessions(
					host,
					authorizationFor(workspacePath, { workspaceGeneration: 7 }),
					range,
				);
				expect(page.sessions.map((session) => session.sessionId)).toEqual(ids);
				expect(page.hasMore).toBe(hasMore);
				expect(reviewLookups.mock.calls.map(([child]) => child.sessionId)).toEqual(ids);
				expect(getChangeContext.mock.calls.map(([, , sessionId]) => sessionId)).toEqual(ids);
			}
		} finally {
			reviewLookups.mockRestore();
		}
	});

	it("bounds session titles and first messages to 160 Unicode scalars", async () => {
		const sessionsById = byId(
			await listAll(
				{
					agentDir,
					workspaceSessions: workspaceSessionsFor(agentDir, workspacePath),
					stateManager: new IrohRemoteHostStateManager(),
				},
				authorizationFor(workspacePath),
			),
		);
		const long = sessionsById.get("s-long");
		expect(Array.from(long?.firstMessage ?? "")).toEqual(Array.from("🧪".repeat(160)));
		expect(long?.sessionName).toBe("n".repeat(160));
	});

	it("redacts titles before it cuts them, so no part of a root survives the cut", async () => {
		// Under the suite's root, removed once the session store drained.
		const cutRoot = join(root, "titles");
		const cutWorkspace = join(cutRoot, "repo");
		const cutAgentDir = join(cutRoot, "agent");
		const checkout = join(cutAgentDir, "worktrees", "--ws--", "fix-login");
		mkdirSync(cutWorkspace, { recursive: true });
		// The 160-scalar cut lands inside the workspace root and inside a worktree checkout.
		await storeSession(getDefaultSessionDir(cutAgentDir), {
			id: "s-cut-root",
			cwd: cutWorkspace,
			at: T0,
			firstMessage: `${"x".repeat(160 - Math.floor(cutWorkspace.length / 2) - 1)} ${cutWorkspace}/src/index.ts`,
			name: `${"y".repeat(160 - Math.floor(checkout.length / 2) - 1)} ${checkout}/src/index.ts`,
		});
		const [cut] = await listAll(
			{
				agentDir: cutAgentDir,
				workspaceSessions: workspaceSessionsFor(cutAgentDir, cutWorkspace),
				stateManager: new IrohRemoteHostStateManager(),
			},
			authorizationFor(cutWorkspace),
		);
		expect(cut?.firstMessage).toContain(" /workspace/");
		expect(cut?.sessionName).toContain(` /workspace${sep}`);
		// Without redaction first, the cut would have left the first half of each root.
		expect(JSON.stringify(cut)).not.toContain(cutWorkspace.slice(0, Math.floor(cutWorkspace.length / 2)));
		expect(JSON.stringify(cut)).not.toContain(checkout.slice(0, Math.floor(checkout.length / 2)));
	});

	it("redacts the titles of every page's rows", async () => {
		// Under the suite's root, removed once the session store drained.
		const pagedWorkspace = join(root, "paged", "repo");
		const pagedAgentDir = join(root, "paged", "agent");
		mkdirSync(pagedWorkspace, { recursive: true });
		for (const [index, id] of ["s-first", "s-second"].entries()) {
			await storeSession(getDefaultSessionDir(pagedAgentDir), {
				id,
				cwd: pagedWorkspace,
				at: T0 - index * MINUTE,
				firstMessage: `read ${pagedWorkspace}/${id}.ts`,
				name: `${id} in ${pagedWorkspace}`,
			});
		}
		const host = {
			agentDir: pagedAgentDir,
			workspaceSessions: workspaceSessionsFor(pagedAgentDir, pagedWorkspace),
			stateManager: new IrohRemoteHostStateManager(),
		};
		for (const [start, id] of ["s-first", "s-second"].entries()) {
			const page = await listRemoteWorkspaceSessions(host, authorizationFor(pagedWorkspace), { start, limit: 1 });
			expect(page).toMatchObject({
				sessions: [{ sessionId: id, firstMessage: `read /workspace/${id}.ts`, sessionName: `${id} in /workspace` }],
				hasMore: start === 0,
			});
		}
	});

	it("keeps the listing when worktree attribution or runtime presence fails", async () => {
		const stateManager = new IrohRemoteHostStateManager();
		vi.spyOn(stateManager, "listWorktrees").mockRejectedValue(new Error("state unavailable"));
		const sessions = await listAll(
			{
				agentDir,
				workspaceSessions: workspaceSessionsFor(agentDir, workspacePath),
				stateManager,
				listRuntimeStates: () => {
					throw new Error("worker registry unavailable");
				},
			},
			authorizationFor(workspacePath),
		);
		expect(sessions).toHaveLength(4);
		expect(
			sessions.some(
				(session) =>
					session.worktreeId !== undefined ||
					session.runtimeState !== undefined ||
					session.runtimeActivity !== undefined,
			),
		).toBe(false);
	});
});

describe("remote intent services over protocol frames", () => {
	const cleanups: Array<() => Promise<void>> = [];
	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	function tempDir(): string {
		const dir = mkdtempSync(join(tmpdir(), "volt-remote-intents-"));
		cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
		return dir;
	}

	/** A workspace stream of `scope`, served as the daemon serves it. */
	async function workspaceStream(
		host: RemoteIntentHost,
		authorization: IrohRemoteClientAuthorizationSuccess,
		scope: WorkspaceScope,
		options: Partial<RemoteIntentServicesOptions> = {},
	): Promise<RemotePhone> {
		const pair = createIrohStreamPair();
		const allows = remoteStreamAllows(scope);
		const connection = serveIrohRemoteConnection({
			stream: pair.host,
			grant: GRANT,
			redaction: { workspacePath: authorization.workspace.path, remoteWorkspacePath: "/workspace" },
			services: () =>
				remoteIntentServices(host, authorization, scope, { keep: { streamId: "stream-1" }, ...options }),
			...(allows === undefined ? {} : { allows }),
		});
		const phone = connectRemotePhone(pair.phone);
		cleanups.push(async () => {
			await connection.close().catch(() => undefined);
			await phone.close();
		});
		const welcome = await phone.hello();
		expect(welcome).not.toHaveProperty("conversation");
		return phone;
	}

	interface Admission {
		shuttingDown: boolean;
		subagent: boolean;
	}

	interface ConversationSetup {
		harness: HostHarness;
		conversation: HostedConversation;
		workspacePath: string;
		agentDir: string;
	}

	/** A worker-hosted conversation whose session lives in a subfolder of the workspace, stored with the workspace's sessions. */
	async function hostedConversation(): Promise<ConversationSetup> {
		const harness = await createHostHarness({ whenUnattached: "keep" });
		cleanups.push(() => harness.cleanup());
		const workspacePath = join(harness.tempDir, "repo");
		const agentDir = join(harness.tempDir, "agent");
		const cwd = join(workspacePath, "packages", "app");
		mkdirSync(cwd, { recursive: true });
		const sessionManager = await SessionManager.create(cwd, getDefaultSessionDir(agentDir));
		const opened = await harness.host.open({ kind: "adopt", sessionManager });
		if (opened.cancelled) throw new Error("Opening the conversation was cancelled");
		return { harness, conversation: opened.conversation, workspacePath, agentDir };
	}

	/**
	 * A phone's conversation stream, served as the worker hosting the
	 * conversation serves it (servePhoneRelay): the daemon's intents and
	 * queries are relayed to the daemon, and the rest are the conversation's own.
	 */
	async function conversationStream(
		setup: ConversationSetup,
		host: RemoteIntentHost,
		options: { admission?: Admission; authorization?: IrohRemoteClientAuthorizationSuccess } = {},
	): Promise<RemotePhone> {
		const { harness, conversation } = setup;
		const authorization = options.authorization ?? authorizationFor(setup.workspacePath);
		const admission = options.admission ?? { shuttingDown: false, subagent: false };
		const pair = createIrohStreamPair();
		const connection = serveIrohRemoteConnection({
			host: harness.host,
			conversation,
			stream: pair.host,
			grant: authorization.client.rpcGrant,
			redaction: { workspacePath: authorization.workspace.path, remoteWorkspacePath: "/workspace" },
			redirect: {},
			services: () => ({ workspace: { name: authorization.workspace.name } }),
			relay: relayToDaemon(host, authorization, conversation.id),
			admit: (intent) => admitRemoteIntent(intent, admission),
		});
		const phone = connectRemotePhone(pair.phone);
		cleanups.push(async () => {
			await connection.close().catch(() => undefined);
			await phone.close();
		});
		expect(await phone.hello()).toMatchObject({ conversation: conversation.id, profile: "remote" });
		return phone;
	}

	it("answers the relayed sessions query with the workspace's stored sessions, the conversation's current", async () => {
		const setup = await hostedConversation();
		const { conversation, workspacePath, agentDir } = setup;
		const owner = createSessionManagerTestOwner();
		owner.start();
		cleanups.push(() => owner.drain());
		await storeSession(getDefaultSessionDir(agentDir), { id: "s-root", cwd: workspacePath, at: T0 });
		await conversation.session.prompt("hello from the phone");

		const workspaceSessions = workspaceSessionsFor(agentDir, workspacePath);
		const phone = await conversationStream(setup, fakeHost(agentDir, { workspaceSessions }));
		const first = await phone.query("sessions", { limit: 1 });
		expect(first).toMatchObject({
			type: "result",
			data: {
				sessions: [
					{
						sessionId: conversation.id,
						current: true,
						firstMessage: "hello from the phone",
						workingDirectory: "packages/app",
					},
				],
				hasMore: true,
				nextCursor: "1",
			},
		});
		const rest = await phone.query("sessions", { cursor: "1" });
		expect(rest).toMatchObject({
			type: "result",
			data: { sessions: [{ sessionId: "s-root", current: false }], hasMore: false, nextCursor: null },
		});
		// The open conversation is listed once, from its log.
		const all = (await phone.query("sessions")) as Frame<"result">;
		const listed = (all.data as { sessions: Array<{ sessionId: string }> }).sessions.map((item) => item.sessionId);
		expect(listed).toEqual([conversation.id, "s-root"]);
		// An unknown cursor is refused before anything is listed.
		const list = vi.spyOn(workspaceSessions, "list");
		expect(await phone.query("sessions", { cursor: "later" })).toMatchObject({
			type: "query_error",
			reason: { code: "invalid_input" },
		});
		expect(list).not.toHaveBeenCalled();
		expect(JSON.stringify(phone.frames)).not.toContain(setup.harness.tempDir);
	});

	it("unregisters only the stream's workspace, keeping the requesting relay, audits each outcome, and ends the stream", async () => {
		const setup = await hostedConversation();
		const unregisterWorkspace = vi
			.fn<RemoteIntentHost["unregisterWorkspace"]>()
			.mockRejectedValueOnce(new WorkspaceIntentError("workspace_has_worktrees", { worktreeCount: 1 }))
			.mockResolvedValueOnce({ closedStreamCount: 2, stoppedRuntimeCount: 1 });
		const host = fakeHost(setup.agentDir, { unregisterWorkspace });
		const phone = await conversationStream(setup, host);

		expect(await phone.intent("unregister_workspace", { workspaceName: "other" })).toMatchObject({
			type: "rejected",
			reason: { code: "invalid_input", message: "session_mismatch" },
		});
		expect(unregisterWorkspace).not.toHaveBeenCalled();
		expect(host.audit).toEqual([]);

		expect(await phone.intent("unregister_workspace", { workspaceName: "ws" })).toMatchObject({
			type: "rejected",
			reason: { code: "failed", message: "workspace_has_worktrees" },
		});
		const from = phone.frames.length;
		expect(await phone.intent("unregister_workspace", { workspaceName: "ws" })).toMatchObject({
			type: "accepted",
			result: { workspaceName: "ws", unregistered: true },
		});
		expect(unregisterWorkspace).toHaveBeenCalledWith("ws", { relayIds: new Set([RELAY_ID]) });
		// The accepted answer is the stream's last frame before it ends.
		await phone.waitFor(
			(frame): frame is Frame<"fatal"> => frame.type === "fatal" && frame.code === "workspace_unregistered",
			{ from },
		);
		expect(host.audit).toEqual([
			{
				type: "workspace_unregistered",
				timestamp: 0,
				clientNodeId: "n-phone",
				workspace: "ws",
				success: false,
				error: "workspace_has_worktrees",
				details: { source: "remote_rpc", worktreeCount: 1 },
			},
			{
				type: "workspace_unregistered",
				timestamp: 0,
				clientNodeId: "n-phone",
				workspace: "ws",
				success: true,
				details: { closedStreamCount: 2, stoppedRuntimeCount: 1, source: "remote_rpc" },
			},
		]);
	});

	it("begins and ends a workspace stream's own unregister around the registry change, keeping that stream", async () => {
		const workspacePath = tempDir();
		const unregisterWorkspace = vi
			.fn<RemoteIntentHost["unregisterWorkspace"]>()
			.mockRejectedValueOnce(new WorkspaceIntentError("workspace_has_worktrees", { worktreeCount: 1 }))
			.mockResolvedValueOnce({ closedStreamCount: 0, stoppedRuntimeCount: 0 });
		const host = fakeHost(join(workspacePath, "agent"), { unregisterWorkspace });
		const lifecycle: string[] = [];
		const phone = await workspaceStream(
			host,
			authorizationFor(workspacePath),
			{ kind: "management", purpose: "unregister_workspace" },
			{
				workspaceUnregister: {
					begin: () => lifecycle.push("begin"),
					end: (succeeded) => lifecycle.push(`end:${succeeded}`),
				},
			},
		);

		expect(await phone.intent("unregister_workspace", { workspaceName: "ws" })).toMatchObject({
			type: "rejected",
			reason: { code: "failed", message: "workspace_has_worktrees" },
		});
		expect(await phone.intent("unregister_workspace", { workspaceName: "ws" })).toMatchObject({
			type: "accepted",
			result: { workspaceName: "ws", unregistered: true },
		});
		expect(unregisterWorkspace).toHaveBeenCalledWith("ws", { streamId: "stream-1" });
		expect(lifecycle).toEqual(["begin", "end:false", "begin", "end:true"]);
		expect(host.audit.map((event) => [event.success, event.details?.source])).toEqual([
			[false, "remote_workspace_management_stream"],
			[true, "remote_workspace_management_stream"],
		]);
	});

	it("sets keep-awake through the daemon, never echoing the host mechanism", async () => {
		const setup = await hostedConversation();
		let keepAwake: KeepAwakeStatus = { enabled: false, state: "disabled" };
		const keepAwakeService: IntentKeepAwakeService = {
			status: () => toRemoteKeepAwakeStatus(keepAwake),
			setEnabled: (enabled) => {
				keepAwake = enabled
					? { enabled, state: "active", method: "systemd-inhibit" }
					: { enabled, state: "disabled", method: "systemd-inhibit" };
				return toRemoteKeepAwakeStatus(keepAwake);
			},
		};
		const host = fakeHost(setup.agentDir, {
			keepAwake: keepAwakeService,
			hostTheme: () => ({ themeName: "dark", tokens: { accent: "#123456" } }),
			pushDelivery: () => "subscription_inactive",
		});
		const phone = await conversationStream(setup, host);

		const from = phone.frames.length;
		expect(await phone.intent("set_keep_awake", { enabled: true })).toMatchObject({
			type: "accepted",
			result: { enabled: true, state: "active" },
		});
		await phone.waitFor((frame): frame is Frame<"changed"> => frame.type === "changed" && frame.catalog === "host", {
			from,
		});
		expect(await phone.query("host_status")).toMatchObject({
			type: "result",
			data: {
				keepAwake: { enabled: true, state: "active" },
				theme: { themeName: "dark", tokens: { accent: "#123456" } },
				pushDelivery: "subscription_inactive",
			},
		});

		expect(JSON.stringify(phone.frames)).not.toContain("systemd-inhibit");
	});

	describe("phone web search key edits", () => {
		const oldKey = "marker-old-brave";
		const newKey = "marker-new-brave";

		function credentials(key: string | undefined) {
			return {
				subscription: { type: "oauth", access: "marker-expired", refresh: "marker-refresh", expires: 0 },
				...(key === undefined ? {} : { [BRAVE_SEARCH_AUTH_PROVIDER]: { type: "api_key", key } }),
			};
		}

		async function webSearchPhone(grant: RemoteGrant = GRANT) {
			const daemon = await createDaemonHarness();
			cleanups.push(() => daemon.dispose());
			const setup = await hostedConversation();
			const host = fakeHost(daemon.agentDir, { webSearchKey: daemon.services.webSearchKey });
			const phone = await conversationStream(setup, host, {
				authorization: authorizationFor(setup.workspacePath, { grant }),
			});
			const authPath = join(daemon.agentDir, "auth.json");
			const reader = AuthStorage.create(authPath);

			async function edit(input: { apiKey?: string | null | number }) {
				const from = phone.frames.length;
				await phone.intent("set_web_search_key", input);
				// Wait for the next reply so the interval includes any host notification following the intent.
				const status = await phone.query("web_search_status");
				const frames = phone.frames
					.slice(from)
					.filter(
						(frame) =>
							frame.type === "accepted" ||
							frame.type === "rejected" ||
							(frame.type === "changed" && frame.catalog === "host"),
					);
				const wire = JSON.stringify(phone.frames);
				expect(wire).not.toMatch(/marker-|auth\.json/);
				expect(wire).not.toContain(basename(dirname(daemon.agentDir)));
				expect(wire).not.toContain(basename(setup.harness.tempDir));
				return { frames, status };
			}

			async function expectKey(key: string | undefined) {
				reader.reload();
				expect(reader.get(BRAVE_SEARCH_AUTH_PROVIDER)).toEqual(
					key === undefined ? undefined : { type: "api_key", key },
				);
				const tokens: (string | null)[] = [];
				const operations = createDefaultWebSearchOperations({
					env: {},
					fallbackBraveApiKey: () => reader.getApiKey(BRAVE_SEARCH_AUTH_PROVIDER, { includeFallback: false }),
					fetcher: async (_url, init) => {
						tokens.push(new Headers(init.headers).get("X-Subscription-Token"));
						return Response.json({ web: { results: [] } });
					},
				});
				const search = operations.search({ query: "test", limit: 1 });
				if (key === undefined) await expect(search).rejects.toThrow("web_search is not configured");
				else await expect(search).resolves.toMatchObject({ provider: "brave" });
				expect(tokens).toEqual(key === undefined ? [] : [key]);
			}

			async function expectSaved(input: { apiKey?: string | null }, key?: string) {
				const { frames, status } = await edit(input);
				const configured = key !== undefined;
				expect(frames).toMatchObject([
					{ type: "accepted", result: { configured } },
					{ type: "changed", catalog: "host" },
				]);
				expect(status).toMatchObject({ type: "result", data: { webSearch: { configured } } });
				await expectKey(key);
				expect(JSON.parse(readFileSync(authPath, "utf8"))).toEqual(reader.getAll());
			}

			return { phone, authPath, edit, expectKey, expectSaved };
		}

		it("trims saves and replacements, rejects invalid input and accepts each form of removal", async () => {
			const { edit, expectKey, expectSaved } = await webSearchPhone();
			await expectSaved({ apiKey: `  ${oldKey}  ` }, oldKey);
			await expectSaved({ apiKey: `  ${newKey}  ` }, newKey);
			expect((await edit({ apiKey: 42 })).frames).toMatchObject([
				{ type: "rejected", reason: { code: "invalid_input" } },
			]);
			await expectKey(newKey);
			await expectSaved({ apiKey: null });
			await expectSaved({ apiKey: oldKey }, oldKey);
			await expectSaved({});
			await expectSaved({ apiKey: oldKey }, oldKey);
			await expectSaved({ apiKey: "   " });
			await expectSaved({ apiKey: null }); // Already absent.
		});

		it("refuses a save without permission to manage integrations", async () => {
			const requiredCapability = "integrations.manage.v1";
			const { edit, authPath } = await webSearchPhone({
				...GRANT,
				capabilities: GRANT.capabilities.filter((capability) => capability !== requiredCapability),
			});
			const { frames, status } = await edit({ apiKey: newKey });
			expect(frames).toMatchObject([{ type: "rejected", reason: { code: "not_allowed", requiredCapability } }]);
			expect(status).toMatchObject({ type: "query_error", reason: { code: "not_allowed", requiredCapability } });
			expect(existsSync(authPath)).toBe(false);
		});

		async function pauseRefresh(authPath: string) {
			const started = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			const refresh = AuthStorage.create(authPath).getApiKey("subscription", {
				oauthProvider: {
					id: "subscription",
					name: "Test subscription",
					async login() {
						throw new Error("Unexpected login");
					},
					async refreshToken(credentials) {
						started.resolve();
						await finish.promise;
						return { ...credentials, access: "marker-fresh", expires: Number.MAX_SAFE_INTEGER };
					},
					getApiKey: (credentials) => credentials.access,
				},
			});
			await started.promise;
			return async () => {
				finish.resolve();
				expect(await refresh).toBe("marker-fresh");
			};
		}

		function failNextWrite(authPath: string, when: "before replacement" | "after replacement") {
			const { withLock } = FileAuthStorageBackend.prototype;
			const write = vi.spyOn(FileAuthStorageBackend.prototype, "withLock").mockImplementationOnce(function (
				this: FileAuthStorageBackend,
				apply,
			) {
				withLock.call(this, (current) => {
					const proposed = apply(current);
					if (when === "before replacement") {
						throw new Error(`marker-write ${authPath}: ${proposed.next}`);
					}
					return proposed;
				});
				// The atomic replacement succeeded, but the caller cannot confirm it.
				throw new Error(`marker-sync ${authPath}`);
			});
			return () => write.mockRestore();
		}

		describe.each([
			{ operation: "first save", previous: undefined, key: newKey },
			{ operation: "replacement", previous: oldKey, key: newKey },
			{ operation: "removal", previous: oldKey, key: undefined },
		])("$operation", ({ previous, key }) => {
			it.each(["refresh lock", "malformed JSON", "before replacement", "after replacement"] as const)(
				"rejects a failure (%s) without notifying, then accepts a retry on the same daemon",
				async (failure) => {
					const { phone, authPath, edit, expectKey, expectSaved } = await webSearchPhone();
					const initial = JSON.stringify(credentials(previous));
					writeFileSync(authPath, initial, { mode: 0o600 });
					await expectKey(previous);
					expect(await phone.query("web_search_status")).toMatchObject({
						type: "result",
						data: { webSearch: { configured: previous !== undefined } },
					});

					const input = { apiKey: key ?? null };
					const malformed = '{"key":marker-invalid}';
					let recover: () => void | Promise<void>;
					if (failure === "refresh lock") {
						recover = await pauseRefresh(authPath);
					} else if (failure === "malformed JSON") {
						writeFileSync(authPath, malformed);
						recover = () => writeFileSync(authPath, initial);
					} else {
						recover = failNextWrite(authPath, failure);
					}
					try {
						const { frames, status } = await edit(input);
						const uncertain = failure === "before replacement" || failure === "after replacement";
						const message = uncertain ? /could not confirm/i : /could not change/i;
						expect(frames).toMatchObject([
							{ type: "rejected", reason: { code: "failed", message: expect.stringMatching(message) } },
						]);
						const visible = failure === "after replacement" ? key : previous;
						await expectKey(visible);
						const contents = readFileSync(authPath, "utf8");
						if (failure === "after replacement") {
							expect(JSON.parse(contents)).toEqual(credentials(key));
						} else {
							expect(contents).toBe(failure === "malformed JSON" ? malformed : initial);
						}
						if (failure !== "malformed JSON") {
							expect(status).toMatchObject({
								type: "result",
								data: { webSearch: { configured: visible !== undefined } },
							});
						}
					} finally {
						await recover();
					}
					await expectSaved(input, key);
				},
			);
		});
	});

	it("omits push delivery from host status where the daemon does not use the managed push relay", async () => {
		const setup = await hostedConversation();
		const keepAwake: IntentKeepAwakeService = {
			status: () => ({ enabled: false, state: "disabled" }),
			setEnabled: () => ({ enabled: false, state: "disabled" }),
		};
		const phone = await conversationStream(setup, fakeHost(setup.agentDir, { keepAwake }));
		const status = (await phone.query("host_status")) as Frame<"result">;
		expect(status).toMatchObject({ type: "result", data: { keepAwake: { enabled: false, state: "disabled" } } });
		expect(status.data).not.toHaveProperty("pushDelivery");
	});

	it("reports keep-awake and the web search key unsupported where the daemon has no such service", async () => {
		const setup = await hostedConversation();
		const phone = await conversationStream(setup, fakeHost(setup.agentDir));
		expect(await phone.intent("set_keep_awake", { enabled: true })).toMatchObject({
			type: "rejected",
			reason: { code: "unavailable", message: "unsupported_remote_command" },
		});
		expect(await phone.intent("set_web_search_key", { apiKey: "key" })).toMatchObject({
			type: "rejected",
			reason: { code: "unavailable", message: "unsupported_remote_command" },
		});
		for (const query of ["host_status", "web_search_status"]) {
			expect(await phone.query(query)).toMatchObject({
				type: "query_error",
				reason: { code: "unavailable", message: "unsupported_remote_command" },
			});
		}
	});

	it("uploads device logs under the workspace through the daemon, which audits each upload", async () => {
		const setup = await hostedConversation();
		const host = fakeHost(setup.agentDir);
		const phone = await conversationStream(setup, host);

		expect(await phone.intent("upload_device_logs", { fileName: "phone.log", content: "line one\n" })).toMatchObject({
			type: "accepted",
			result: { path: ".volt/device-logs/phone.log", byteCount: 9 },
		});
		expect(readFileSync(join(setup.workspacePath, ".volt", "device-logs", "phone.log"), "utf8")).toBe("line one\n");

		const refused = await phone.intent("upload_device_logs", { fileName: ".hidden", content: "x" });
		expect(refused).toMatchObject({ type: "rejected", reason: { code: "failed" } });
		const error = refused.type === "rejected" ? refused.reason.message : "";
		expect(error).toMatch(/^"fileName" must/);
		expect(existsSync(join(setup.workspacePath, ".volt", "device-logs", ".hidden"))).toBe(false);

		expect(host.audit).toEqual([
			{
				type: "device_log_uploaded",
				timestamp: 0,
				clientNodeId: "n-phone",
				workspace: "ws",
				success: true,
				details: { path: ".volt/device-logs/phone.log", byteCount: 9 },
			},
			{
				type: "device_log_uploaded",
				timestamp: 0,
				clientNodeId: "n-phone",
				workspace: "ws",
				success: false,
				error,
			},
		]);
	});

	it("admits work on the host's terms, relayed intents too: shutdown refuses work, subagents only stop", async () => {
		const setup = await hostedConversation();
		const keepAwake: IntentKeepAwakeService = {
			status: () => ({ enabled: false, state: "disabled" }),
			setEnabled: (enabled) => ({ enabled, state: enabled ? "active" : "disabled" }),
		};
		const admission: Admission = { shuttingDown: true, subagent: false };
		const phone = await conversationStream(setup, fakeHost(setup.agentDir, { keepAwake }), { admission });
		await phone.subscribe(setup.conversation.id);

		// Settings and observation are not work: they run while the host shuts down.
		expect(await phone.intent("set_keep_awake", { enabled: true })).toMatchObject({ type: "accepted" });
		for (const [type, input] of [
			["prompt", { message: "during shutdown" }],
			["skill.review", { arguments: "" }],
		] as const) {
			expect(await phone.intent(type, input)).toMatchObject({
				type: "rejected",
				reason: { code: "host_shutdown" },
			});
		}
		expect(await phone.intent("abort")).toMatchObject({ type: "accepted" });

		admission.shuttingDown = false;
		admission.subagent = true;
		for (const [type, input] of [
			["prompt", { message: "into a delegated run" }],
			["set_keep_awake", { enabled: false }],
		] as const) {
			expect(await phone.intent(type, input)).toMatchObject({ type: "rejected", reason: { code: "read_only" } });
		}
		expect(await phone.intent("abort")).toMatchObject({ type: "accepted" });

		// No refused prompt reached the conversation.
		expect(setup.conversation.session.messages).toEqual([]);
	});

	it("serves worktree creation and listing on conversation streams but keeps removal and review preparation off them", async () => {
		const setup = await hostedConversation();
		const backend: IrohRemoteWorktreeRpcBackend = {
			createWorktree: vi.fn(async () => ({
				ok: true as const,
				worktree: { id: "fix-login", branch: "volt/fix-login", createdAt: 1, sessionIds: [] },
			})),
			listWorktrees: vi.fn(async () => ({ ok: true as const, worktrees: [] })),
			removeWorktree: vi.fn(async () => ({ ok: true as const, stoppedRuntimeCount: 0, closedStreamCount: 0 })),
		};
		const prReviews = vi.fn<RemoteIntentHost["prReviews"]>();
		const host = fakeHost(setup.agentDir, { worktrees: () => backend, prReviews });
		const phone = await conversationStream(setup, host);

		expect(await phone.intent("create_worktree", { worktreeName: "fix-login" })).toMatchObject({
			type: "accepted",
			result: { worktree: { id: "fix-login" } },
		});
		expect(await phone.query("worktrees")).toMatchObject({ type: "result", data: { worktrees: [] } });
		expect(await phone.intent("remove_worktree", { worktreeId: "fix-login" })).toMatchObject({
			type: "rejected",
			reason: { code: "unavailable", message: "unsupported_remote_command" },
		});
		expect(
			await phone.intent("prepare_pr_review", {
				sessionId: "s-review",
				expectedPullRequest: { url: PR_URL, headRefOid: HEAD_OID },
			}),
		).toMatchObject({ type: "rejected", reason: { code: "unavailable" } });
		expect(await phone.query("pull_requests")).toMatchObject({
			type: "query_error",
			reason: { code: "unavailable", message: "unsupported_remote_command" },
		});
		expect(backend.removeWorktree).not.toHaveBeenCalled();
		expect(prReviews).not.toHaveBeenCalled();
		expect(host.audit.map((event) => event.details?.source)).toEqual(["remote_rpc"]);
	});

	it("manages worktrees with summaries that carry no checkout path, and audits each change", async () => {
		const root = tempDir();
		const workspacePath = join(root, "repo");
		const agentDir = join(root, "agent");
		const checkout = join(agentDir, "worktrees", "--ws--", "fix-login");
		// The backend's records carry host fields; only the summary's fields may reach the device.
		const record = {
			id: "fix-login",
			workspaceName: "ws",
			path: checkout,
			sourceRootRelativePath: "Volt",
			branch: "volt/fix-login",
			baseRef: "main",
			createdAt: 1,
			sessionIds: ["s-1"],
			disposable: true,
		};
		const listed = {
			...record,
			available: true,
			dirty: false,
			aheadBehind: { ahead: 1, behind: 0 },
			cleanupSkipped: "not_disposable",
		};
		const summary: IrohRemoteWorktreeSummary = {
			id: "fix-login",
			branch: "volt/fix-login",
			baseRef: "main",
			repositoryPath: "Volt",
			createdAt: 1,
			sessionIds: ["s-1"],
		};
		const backend: IrohRemoteWorktreeRpcBackend = {
			createWorktree: vi
				.fn<IrohRemoteWorktreeRpcBackend["createWorktree"]>()
				.mockResolvedValueOnce({ ok: true, worktree: record })
				.mockResolvedValueOnce({ ok: false, error: "worktree_exists", detail: `${checkout} exists` }),
			listWorktrees: vi.fn(async () => ({ ok: true as const, worktrees: [listed] })),
			removeWorktree: vi.fn(async () => ({ ok: true as const, stoppedRuntimeCount: 1, closedStreamCount: 2 })),
		};
		const host = fakeHost(agentDir, { worktrees: () => backend });
		const phone = await workspaceStream(host, authorizationFor(workspacePath), {
			kind: "management",
			purpose: "manage_worktrees",
		});

		const created = await phone.intent("create_worktree", { worktreeName: "fix-login", baseRef: "main" });
		expect(created).toMatchObject({ type: "accepted" });
		expect(created.type === "accepted" ? created.result : undefined).toEqual({ worktree: summary });
		expect(backend.createWorktree).toHaveBeenCalledWith("ws", { id: "fix-login", baseRef: "main" });

		const worktrees = await phone.query("worktrees");
		expect(worktrees.type === "result" ? worktrees.data : undefined).toEqual({
			worktrees: [{ ...summary, available: true, dirty: false, aheadBehind: { ahead: 1, behind: 0 } }],
		});

		expect(await phone.intent("create_worktree", { worktreeName: "fix-login" })).toMatchObject({
			type: "rejected",
			reason: { code: "failed", message: "worktree_exists" },
		});
		expect(await phone.intent("remove_worktree", { worktreeId: "fix-login", force: true })).toMatchObject({
			type: "accepted",
			result: { worktreeId: "fix-login", removed: true, stoppedRuntimeCount: 1, closedStreamCount: 2 },
		});
		expect(backend.removeWorktree).toHaveBeenCalledWith("ws", "fix-login", true);

		const source = "remote_workspace_management_stream";
		expect(host.audit).toEqual([
			expect.objectContaining({
				type: "worktree_created",
				success: true,
				details: { worktreeId: "fix-login", branch: "volt/fix-login", source },
			}),
			expect.objectContaining({
				type: "worktree_created",
				success: false,
				error: "worktree_exists",
				details: { source },
			}),
			expect.objectContaining({
				type: "worktree_removed",
				success: true,
				details: { worktreeId: "fix-login", force: true, stoppedRuntimeCount: 1, source },
			}),
		]);
		const wire = JSON.stringify(phone.frames);
		expect(wire).not.toContain("worktrees/--ws--");
		expect(wire).not.toContain("sourceRootRelativePath");
		expect(wire).not.toContain("disposable");
	});

	it("serves each workspace stream its purpose only", async () => {
		const workspacePath = tempDir();
		const host = fakeHost(join(workspacePath, "agent"));
		const sessions = await workspaceStream(host, authorizationFor(workspacePath), {
			kind: "discovery",
			purpose: "list_sessions",
		});
		expect(await sessions.query("sessions")).toMatchObject({
			type: "result",
			data: { sessions: [], hasMore: false },
		});
		for (const query of ["agent_options", "worktrees", "host_status", "intents"]) {
			expect(await sessions.query(query)).toMatchObject({ type: "query_error", reason: { code: "unavailable" } });
		}
		expect(await sessions.intent("unregister_workspace", { workspaceName: "ws" })).toMatchObject({
			type: "rejected",
			reason: { code: "unavailable" },
		});

		const unregister = await workspaceStream(host, authorizationFor(workspacePath), {
			kind: "management",
			purpose: "unregister_workspace",
		});
		expect(await unregister.intent("create_worktree", { worktreeName: "fix-login" })).toMatchObject({
			type: "rejected",
			reason: { code: "unavailable" },
		});
		expect(await unregister.query("sessions")).toMatchObject({
			type: "query_error",
			reason: { code: "unavailable" },
		});
	});

	describe("pull request review answers", () => {
		const pullRequest = {
			provider: "github" as const,
			url: PR_URL,
			number: 42,
			title: "Fix login",
			repository: "volt-hq/volt",
			headRefName: "fix-login",
			headRefOid: HEAD_OID,
		};

		it("resolves a review only when the answer matches the request", async () => {
			const workspacePath = tempDir();
			const answers: Array<() => Promise<PrReviewResolveResponse>> = [
				// A backend answer carries more than the pull request summary; the device gets the summary.
				async () =>
					({
						workspaceName: "ws",
						pullRequest: { ...pullRequest, body: "secret", checkoutPath: workspacePath },
					}) as PrReviewResolveResponse,
				async () => ({ workspaceName: "other", pullRequest }),
				async () => ({ workspaceName: "ws", pullRequest: { ...pullRequest, number: 43 } }),
				async () => ({ workspaceName: "ws", pullRequest: { ...pullRequest, url: "http://insecure.example/pr" } }),
				async () => Promise.reject(new PrReviewPreparationError("review_preparation_stale")),
				async () => Promise.reject(new Error(`gh pr view failed in ${workspacePath}`)),
			];
			const resolvePrReview = vi.fn<IrohRemotePrReviewRpcBackend["resolvePrReview"]>(() => {
				const next = answers.shift();
				if (!next) throw new Error("No answer left");
				return next();
			});
			const prReviews = vi.fn<RemoteIntentHost["prReviews"]>(() => ({
				resolvePrReview,
				listPullRequests: () => Promise.reject(new Error("not part of this test")),
				listRepositories: () => Promise.reject(new Error("not part of this test")),
				listIssues: () => Promise.reject(new Error("not part of this test")),
				preparePrReview: () => Promise.reject(new Error("not part of this test")),
				mergePullRequest: () => Promise.reject(new Error("not part of this test")),
			}));
			const phone = await workspaceStream(
				fakeHost(join(workspacePath, "agent"), { prReviews }),
				authorizationFor(workspacePath),
				{
					kind: "discovery",
					purpose: "review",
				},
			);

			const resolved = await phone.query("pr_review", { number: "42" });
			expect(resolved.type === "result" ? resolved.data : undefined).toEqual({ workspaceName: "ws", pullRequest });
			expect(resolvePrReview).toHaveBeenCalledWith("ws", { number: "42" });
			for (const expected of [
				"review_preparation_failed",
				"review_preparation_failed",
				"review_preparation_failed",
				"review_preparation_stale",
				"review_preparation_failed",
			]) {
				expect(await phone.query("pr_review", { number: "42" })).toMatchObject({
					type: "query_error",
					reason: { code: "failed", message: expected },
				});
			}
			expect(JSON.stringify(phone.frames)).not.toContain("gh pr view");
			expect(JSON.stringify(phone.frames)).not.toContain("secret");
			expect(
				await phone.intent("prepare_pr_review", {
					sessionId: "s-review",
					expectedPullRequest: { url: PR_URL, headRefOid: HEAD_OID },
				}),
			).toMatchObject({ type: "rejected", reason: { code: "unavailable" } });
		});

		it("lists open pull requests with display fields only, and failures as stable codes", async () => {
			const workspacePath = tempDir();
			const item: PullRequestListResponse["pullRequests"][number] = {
				number: 42,
				title: "Fix login",
				url: PR_URL,
				headRefName: "fix-login",
				isDraft: false,
				author: "octocat",
				updatedAt: 1_795_168_800_000,
				createdAt: 1_795_000_000_000,
				baseRefName: "main",
				headRefOid: HEAD_OID,
				checks: {
					state: "failing",
					totalCount: 5,
					passedCount: 2,
					pendingCount: 1,
					failedCount: 1,
					neutralCount: 1,
					unknownCount: 0,
				},
				reviewDecision: "changes_requested",
				mergeState: "blocked",
				mergeBlocker: "changes_requested",
				// Its branch allows fewer ways than the repository.
				mergeMethods: [{ id: "squash", label: "Squash and Merge" }],
				viewerIsAuthor: false,
				viewerReviewRequested: true,
			};
			const codeHost = {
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
			const answer: PullRequestListResponse = {
				workspaceName: "ws",
				provider: "github",
				codeHost,
				repository: "volt-hq/volt",
				viewer: { login: "octocat", canMerge: true },
				mergeMethods: [
					{ id: "squash", label: "Squash and Merge" },
					{ id: "merge", label: "Create a Merge Commit" },
				],
				pullRequests: [
					item,
					{
						number: 41,
						title: "Draft",
						url: `${PR_URL.slice(0, -2)}41`,
						headRefName: "draft",
						isDraft: true,
						// A blocker this host does not name yet still reaches the device.
						mergeState: "blocked",
						mergeBlocker: "merge_queue",
					},
				],
				truncated: true,
			};
			const answers: Array<() => Promise<PullRequestListResponse>> = [
				// A backend answer carries more than display fields; the device gets the display fields.
				async () =>
					({
						...answer,
						checkoutPath: workspacePath,
						codeHost: { ...codeHost, canonicalId: "github:github.com/volt-hq/volt" },
						viewer: { ...answer.viewer, token: "secret" },
						mergeMethods: answer.mergeMethods?.map((method) => ({ ...method, setting: "secret" })),
						pullRequests: answer.pullRequests.map((pullRequest) => ({
							...pullRequest,
							body: "secret",
							mergeCommitOid: "f".repeat(40),
							...(pullRequest.mergeMethods === undefined
								? {}
								: {
										mergeMethods: pullRequest.mergeMethods.map((method) => ({
											...method,
											setting: "secret",
										})),
									}),
						})),
					}) as PullRequestListResponse,
				async () => ({ ...answer, workspaceName: "other" }),
				async () => ({ ...answer, pullRequests: [{ ...item, url: "http://insecure.example/pr" }] }),
				async () => ({ ...answer, pullRequests: [{ ...item, title: "bell\u0007" }] }),
				async () => ({
					...answer,
					pullRequests: Array.from({ length: 51 }, (_, index) => ({ ...item, number: index + 1 })),
				}),
				async () => ({ ...answer, pullRequests: null }) as unknown as PullRequestListResponse,
				async () => ({ ...answer, codeHost: { ...codeHost, name: "" } }),
				async () => ({
					...answer,
					codeHost: { ...codeHost, terms: { ...codeHost.terms, pullRequestPrefix: "# " } },
				}),
				async () => ({ ...answer, viewer: { login: "line\nbreak" } }),
				async () => ({ ...answer, pullRequests: [{ ...item, mergeState: "maybe" as "ready" }] }),
				async () => Promise.reject(new PullRequestListError("pull_request_list_not_authenticated")),
				async () => Promise.reject(new PullRequestListError("pull_request_list_unsupported")),
				async () => Promise.reject(new PrReviewPreparationError("review_preparation_stale")),
				async () => Promise.reject(new Error(`gh pr list failed in ${workspacePath}`)),
			];
			const listPullRequests = vi.fn<IrohRemotePrReviewRpcBackend["listPullRequests"]>(() => {
				const next = answers.shift();
				if (!next) throw new Error("No answer left");
				return next();
			});
			const prReviews = vi.fn<RemoteIntentHost["prReviews"]>(() => ({
				resolvePrReview: () => Promise.reject(new Error("not part of this test")),
				listPullRequests,
				listRepositories: () => Promise.reject(new Error("not part of this test")),
				listIssues: () => Promise.reject(new Error("not part of this test")),
				preparePrReview: () => Promise.reject(new Error("not part of this test")),
				mergePullRequest: () => Promise.reject(new Error("not part of this test")),
			}));
			const host = fakeHost(join(workspacePath, "agent"), { prReviews });
			const phone = await workspaceStream(host, authorizationFor(workspacePath), {
				kind: "discovery",
				purpose: "review",
			});

			const listed = await phone.query("pull_requests", { workingDirectory: "app" });
			expect(listed.type === "result" ? listed.data : undefined).toEqual(answer);
			expect(listPullRequests).toHaveBeenCalledWith("ws", { workingDirectory: "app" });
			for (const expected of [
				"pull_request_list_failed",
				"pull_request_list_failed",
				"pull_request_list_failed",
				"pull_request_list_failed",
				"pull_request_list_failed",
				"pull_request_list_failed",
				"pull_request_list_failed",
				"pull_request_list_failed",
				"pull_request_list_failed",
				"pull_request_list_not_authenticated",
				"pull_request_list_unsupported",
				"pull_request_list_failed",
				"pull_request_list_failed",
			]) {
				expect(await phone.query("pull_requests")).toMatchObject({
					type: "query_error",
					reason: { code: "failed", message: expected },
				});
			}
			const frames = JSON.stringify(phone.frames);
			for (const leaked of [
				"gh pr list",
				"secret",
				"f".repeat(40),
				"checkoutPath",
				"canonicalId",
				"review_preparation",
			]) {
				expect(frames).not.toContain(leaked);
			}

			// Only the review purpose lists pull requests.
			for (const scope of [
				{ kind: "discovery", purpose: "list_sessions" },
				{ kind: "management", purpose: "manage_worktrees" },
			] as const) {
				const other = await workspaceStream(host, authorizationFor(workspacePath), scope);
				expect(await other.query("pull_requests"), scope.purpose).toMatchObject({
					type: "query_error",
					reason: { code: "unavailable" },
				});
			}
			expect(answers).toHaveLength(0);
			expect(listPullRequests).toHaveBeenCalledTimes(14);
		});

		it("lists open issues with display fields only, and failures as stable codes", async () => {
			const workspacePath = tempDir();
			const ISSUE_URL = "https://github.com/volt-hq/volt/issues/336";
			const item: IssueListResponse["issues"][number] = {
				number: 336,
				title: "Work shows sessions as Detached",
				url: ISSUE_URL,
				author: "octocat",
				updatedAt: 1_795_168_800_000,
				labels: [{ name: "bug", color: "d73a4a" }, { name: "area:chat" }],
				assignees: ["octocat", "hubot"],
				commentCount: 4,
				viewerIsAuthor: false,
				viewerIsAssigned: true,
			};
			const codeHost = {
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
			const answer: IssueListResponse = {
				workspaceName: "ws",
				provider: "github",
				codeHost,
				repository: "volt-hq/volt",
				viewer: { login: "octocat" },
				// The second names an issue and says nothing else of it.
				issues: [item, { number: 12, title: "Bare", url: `${ISSUE_URL.slice(0, -3)}12` }],
				truncated: true,
				openCount: 212,
			};
			const answers: Array<() => Promise<IssueListResponse>> = [
				// A backend answer carries more than display fields; the device gets the display fields.
				async () =>
					({
						...answer,
						checkoutPath: workspacePath,
						codeHost: { ...codeHost, canonicalId: "github:github.com/volt-hq/volt" },
						// What the account may do with pull requests is not part of an issue list.
						viewer: { ...answer.viewer, canMerge: true, token: "secret" },
						issues: answer.issues.map((issue) => ({
							...issue,
							body: "secret",
							bodyText: "secret",
							labels: issue.labels?.map(({ name, color }) => ({
								name,
								color: color ?? "#bad",
								description: "secret",
							})),
						})),
					}) as IssueListResponse,
				async () => ({ ...answer, workspaceName: "other" }),
				async () => ({ ...answer, issues: [{ ...item, url: "http://insecure.example/issue" }] }),
				async () => ({ ...answer, issues: [{ ...item, title: "bell\u0007" }] }),
				async () => ({ ...answer, issues: [{ ...item, labels: [{ name: "line\nbreak" }] }] }),
				async () => ({
					...answer,
					issues: [{ ...item, labels: Array.from({ length: 21 }, (_, index) => ({ name: `label-${index}` })) }],
				}),
				async () => ({
					...answer,
					issues: [{ ...item, assignees: Array.from({ length: 11 }, (_, index) => `user-${index}`) }],
				}),
				async () => ({
					...answer,
					issues: Array.from({ length: 101 }, (_, index) => ({ ...item, number: index + 1 })),
				}),
				async () => ({ ...answer, issues: null }) as unknown as IssueListResponse,
				async () => ({ ...answer, openCount: -1 }),
				async () => ({ ...answer, codeHost: { ...codeHost, terms: { ...codeHost.terms, issuePrefix: "# " } } }),
				async () => ({ ...answer, codeHost: { ...codeHost, terms: { ...codeHost.terms, issues: "" } } }),
				async () => ({ ...answer, viewer: { login: "line\nbreak" } }),
				async () => Promise.reject(new IssueListError("issue_list_not_authenticated")),
				async () => Promise.reject(new IssueListError("issue_list_unsupported")),
				async () => Promise.reject(new IssueListError("issue_list_disabled")),
				async () => Promise.reject(new PullRequestListError("pull_request_list_unsupported")),
				async () => Promise.reject(new Error(`gh issue list failed in ${workspacePath}`)),
			];
			const listIssues = vi.fn<IrohRemotePrReviewRpcBackend["listIssues"]>(() => {
				const next = answers.shift();
				if (!next) throw new Error("No answer left");
				return next();
			});
			const prReviews = vi.fn<RemoteIntentHost["prReviews"]>(() => ({
				resolvePrReview: () => Promise.reject(new Error("not part of this test")),
				listPullRequests: () => Promise.reject(new Error("not part of this test")),
				listIssues,
				listRepositories: () => Promise.reject(new Error("not part of this test")),
				preparePrReview: () => Promise.reject(new Error("not part of this test")),
				mergePullRequest: () => Promise.reject(new Error("not part of this test")),
			}));
			const host = fakeHost(join(workspacePath, "agent"), { prReviews });
			// Listing issues is a read: a device that may only observe lists them.
			const observer = authorizationFor(workspacePath, {
				grant: { schemaVersion: 1, revision: 1, capabilities: ["conversation.observe.v1"] },
			});
			const phone = await workspaceStream(host, observer, { kind: "discovery", purpose: "review" });

			const listed = await phone.query("issues", { workingDirectory: "app" });
			expect(listed.type === "result" ? listed.data : undefined).toEqual(answer);
			expect(listIssues).toHaveBeenCalledWith("ws", { workingDirectory: "app" });
			for (let malformed = 0; malformed < 12; malformed++) {
				expect(await phone.query("issues"), `answer ${malformed}`).toMatchObject({
					type: "query_error",
					reason: { code: "failed", message: "issue_list_failed" },
				});
			}
			// A stream reads only so often: the provider's own failures are asked for on another.
			const again = await workspaceStream(host, observer, { kind: "discovery", purpose: "review" });
			for (const expected of [
				"issue_list_not_authenticated",
				"issue_list_unsupported",
				"issue_list_disabled",
				"issue_list_failed",
				"issue_list_failed",
			]) {
				expect(await again.query("issues")).toMatchObject({
					type: "query_error",
					reason: { code: "failed", message: expected },
				});
			}
			const frames = JSON.stringify([...phone.frames, ...again.frames]);
			for (const leaked of [
				"gh issue list",
				"secret",
				"checkoutPath",
				"canonicalId",
				"canMerge",
				"pull_request_list",
			]) {
				expect(frames).not.toContain(leaked);
			}
			// A source is one or the other, as for the pull request list.
			expect(await again.query("issues", { workingDirectory: "app", sourceWorktreeId: "wt" })).toMatchObject({
				type: "query_error",
			});

			// Only the review purpose lists issues.
			for (const scope of [
				{ kind: "discovery", purpose: "list_sessions" },
				{ kind: "management", purpose: "manage_worktrees" },
				{ kind: "management", purpose: "code_host" },
			] as const) {
				const other = await workspaceStream(host, authorizationFor(workspacePath), scope);
				expect(await other.query("issues"), scope.purpose).toMatchObject({
					type: "query_error",
					reason: { code: "unavailable" },
				});
			}
			expect(answers).toHaveLength(0);
			expect(listIssues).toHaveBeenCalledTimes(18);
		});

		it("lists a workspace's repositories with display fields only, and any failure as one stable code", async () => {
			const workspacePath = tempDir();
			const codeHost = {
				name: "Azure DevOps",
				terms: {
					pullRequest: "Pull Request",
					pullRequests: "Pull Requests",
					pullRequestPrefix: "!",
					open: "Active",
					check: "Policy",
					checks: "Policies",
					merge: "Complete",
					merged: "Completed",
					issue: "Work Item",
					issues: "Work Items",
					issuePrefix: "#",
				},
			};
			const answer: RepositoryListResponse = {
				workspaceName: "ws",
				repositories: [
					{
						provider: "github",
						codeHost: { name: "GitHub", terms: { ...codeHost.terms, pullRequestPrefix: "#" } },
						repository: "volt-hq/volt",
						capabilities: { pullRequests: true, issues: true },
					},
					{
						workingDirectory: "payments",
						provider: "azure-devops",
						codeHost,
						repository: "contoso/payments/api",
						capabilities: { pullRequests: false, issues: false },
					},
				],
				truncated: false,
			};
			const answers: Array<() => Promise<RepositoryListResponse>> = [
				async () =>
					({
						...answer,
						repositories: answer.repositories.map((repository) => ({
							...repository,
							canonicalId: "github:github.com/volt-hq/volt",
							remoteUrl: "https://token@github.com/volt-hq/volt.git",
							capabilities: { ...repository.capabilities, releases: true },
						})),
					}) as RepositoryListResponse,
				async () => ({ ...answer, workspaceName: "other" }),
				async () => ({
					...answer,
					repositories: [{ ...answer.repositories[1]!, workingDirectory: "../escape" }],
				}),
				async () => ({
					...answer,
					repositories: Array.from({ length: 33 }, (_, index) => ({
						...answer.repositories[1]!,
						workingDirectory: `folder-${index}`,
					})),
				}),
				async () => Promise.reject(new Error(`git config failed in ${workspacePath}`)),
			];
			const listRepositories = vi.fn<IrohRemotePrReviewRpcBackend["listRepositories"]>(() => {
				const next = answers.shift();
				if (!next) throw new Error("No answer left");
				return next();
			});
			const prReviews = vi.fn<RemoteIntentHost["prReviews"]>(() => ({
				resolvePrReview: () => Promise.reject(new Error("not part of this test")),
				listPullRequests: () => Promise.reject(new Error("not part of this test")),
				listRepositories,
				listIssues: () => Promise.reject(new Error("not part of this test")),
				preparePrReview: () => Promise.reject(new Error("not part of this test")),
				mergePullRequest: () => Promise.reject(new Error("not part of this test")),
			}));
			const host = fakeHost(join(workspacePath, "agent"), { prReviews });
			const phone = await workspaceStream(host, authorizationFor(workspacePath), {
				kind: "discovery",
				purpose: "review",
			});

			const listed = await phone.query("repositories");
			expect(listed.type === "result" ? listed.data : undefined).toEqual(answer);
			expect(listRepositories).toHaveBeenCalledWith("ws");
			for (let failure = 0; failure < 4; failure++) {
				expect(await phone.query("repositories")).toMatchObject({
					type: "query_error",
					reason: { code: "failed", message: "request_failed" },
				});
			}
			const frames = JSON.stringify(phone.frames);
			for (const leaked of ["git config", "token@", "canonicalId", "remoteUrl", '"releases"']) {
				expect(frames).not.toContain(leaked);
			}

			// Only the review purpose lists repositories.
			for (const scope of [
				{ kind: "discovery", purpose: "list_sessions" },
				{ kind: "management", purpose: "list_workspace_directories" },
			] as const) {
				const other = await workspaceStream(host, authorizationFor(workspacePath), scope);
				expect(await other.query("repositories"), scope.purpose).toMatchObject({
					type: "query_error",
					reason: { code: "unavailable" },
				});
			}
			expect(answers).toHaveLength(0);
			expect(listRepositories).toHaveBeenCalledTimes(5);
		});

		it("prepares a review only when the answer matches the request", async () => {
			const workspacePath = tempDir();
			const request = {
				sessionId: "s-review",
				number: "42",
				expectedPullRequest: { url: PR_URL, headRefOid: HEAD_OID },
			};
			const prepared: PrReviewPrepareResponse = {
				workspaceName: "ws",
				sessionId: "s-review",
				worktreeId: "pr-42",
				workingDirectory: "packages/app",
				pullRequest,
				disposition: "created",
			};
			const answers: Array<() => Promise<PrReviewPrepareResponse>> = [
				async () => prepared,
				async () => ({ ...prepared, sessionId: "s-other" }),
				async () => ({ ...prepared, workspaceName: "other" }),
				async () => ({ ...prepared, pullRequest: { ...pullRequest, headRefOid: "f".repeat(40) } }),
				async () => ({ ...prepared, pullRequest: { ...pullRequest, url: `${PR_URL}0` } }),
				async () => ({ ...prepared, pullRequest: { ...pullRequest, number: 7 } }),
				async () => ({ ...prepared, workingDirectory: "../escape" }),
				async () => Promise.reject(new PrReviewPreparationError("worktree_limit_reached")),
				async () => Promise.reject(new Error(`git worktree add failed at ${workspacePath}`)),
			];
			const preparePrReview = vi.fn<IrohRemotePrReviewRpcBackend["preparePrReview"]>(() => {
				const next = answers.shift();
				if (!next) throw new Error("No answer left");
				return next();
			});
			const signals: Array<AbortSignal | undefined> = [];
			const prReviews = vi.fn<RemoteIntentHost["prReviews"]>((_authorization, signal) => {
				signals.push(signal);
				return {
					resolvePrReview: () => Promise.reject(new Error("not part of this test")),
					listPullRequests: () => Promise.reject(new Error("not part of this test")),
					listRepositories: () => Promise.reject(new Error("not part of this test")),
					listIssues: () => Promise.reject(new Error("not part of this test")),
					preparePrReview,
					mergePullRequest: () => Promise.reject(new Error("not part of this test")),
				};
			});
			const controller = new AbortController();
			const phone = await workspaceStream(
				fakeHost(join(workspacePath, "agent"), { prReviews }),
				authorizationFor(workspacePath),
				{ kind: "management", purpose: "manage_worktrees" },
				{ signal: controller.signal },
			);

			const accepted = await phone.intent("prepare_pr_review", request);
			expect(accepted.type === "accepted" ? accepted.result : undefined).toEqual(prepared);
			expect(preparePrReview).toHaveBeenCalledWith("ws", request);
			expect(signals).toEqual([controller.signal]);
			for (const expected of [
				"review_preparation_failed",
				"review_preparation_failed",
				"review_preparation_failed",
				"review_preparation_failed",
				"review_preparation_failed",
				"review_preparation_failed",
				"worktree_limit_reached",
				"review_preparation_failed",
			]) {
				expect(await phone.intent("prepare_pr_review", request)).toMatchObject({
					type: "rejected",
					reason: { code: "failed", message: expected },
				});
			}
			expect(JSON.stringify(phone.frames)).not.toContain("git worktree add");
		});

		it("offers merge methods only to a device whose grant can merge", async () => {
			const workspacePath = tempDir();
			const listed: PullRequestListResponse = {
				workspaceName: "ws",
				provider: "github",
				codeHost: {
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
				},
				repository: "volt-hq/volt",
				viewer: { login: "octocat", canMerge: true },
				mergeMethods: [{ id: "squash", label: "Squash and Merge" }],
				pullRequests: [
					{
						number: 42,
						title: "Fix login",
						url: PR_URL,
						headRefName: "fix-login",
						isDraft: false,
						headRefOid: HEAD_OID,
						mergeState: "ready",
						mergeMethods: [{ id: "squash", label: "Squash and Merge" }],
					},
				],
				truncated: false,
			};
			let answered = listed;
			const prReviews = vi.fn<RemoteIntentHost["prReviews"]>(() => ({
				resolvePrReview: () => Promise.reject(new Error("not part of this test")),
				listPullRequests: async () => answered,
				listRepositories: () => Promise.reject(new Error("not part of this test")),
				listIssues: () => Promise.reject(new Error("not part of this test")),
				preparePrReview: () => Promise.reject(new Error("not part of this test")),
				mergePullRequest: () => Promise.reject(new Error("not part of this test")),
			}));
			const host = fakeHost(join(workspacePath, "agent"), { prReviews });
			const list = async (capabilities: RemoteGrant["capabilities"]) => {
				const phone = await workspaceStream(
					host,
					authorizationFor(workspacePath, { grant: { schemaVersion: 1, revision: 1, capabilities } }),
					{ kind: "discovery", purpose: "review" },
				);
				const answer = await phone.query("pull_requests");
				return answer.type === "result" ? answer.data : undefined;
			};

			expect(await list([...REMOTE_ACCESS_PRESET_CAPABILITIES.coding])).toEqual(listed);
			// Everything else a reviewing device sees is the same: only the offer to merge is withheld, the
			// repository's and each pull request's own.
			const withoutMethods = {
				...listed,
				mergeMethods: undefined,
				pullRequests: listed.pullRequests.map((pullRequest) => ({ ...pullRequest, mergeMethods: undefined })),
			};
			expect(await list([...REMOTE_ACCESS_PRESET_CAPABILITIES.review])).toEqual(
				JSON.parse(JSON.stringify(withoutMethods)),
			);
			// A pull request's methods narrow the repository's: without those there is nothing to narrow.
			answered = { ...listed, mergeMethods: undefined };
			expect(await list([...REMOTE_ACCESS_PRESET_CAPABILITIES.coding])).toEqual(
				JSON.parse(JSON.stringify(withoutMethods)),
			);
		});

		it("merges a pull request on a code host stream, answering and auditing only what a device may see", async () => {
			const workspacePath = tempDir();
			const request = { workingDirectory: "app", number: "42", method: "squash", headRefOid: HEAD_OID };
			const merged: PullRequestMergeResponse = {
				workspaceName: "ws",
				repository: "volt-hq/volt",
				number: 42,
				merged: true,
			};
			const answers: Array<() => Promise<PullRequestMergeResponse>> = [
				async () =>
					({ ...merged, mergeCommitOid: "f".repeat(40), checkoutPath: workspacePath }) as PullRequestMergeResponse,
				// It merged, and the answer cannot be given: the device is told to look again.
				async () => ({ ...merged, workspaceName: "other" }),
				async () => ({ ...merged, number: 7 }),
				async () => ({ ...merged, repository: "" }),
				async () => Promise.reject(new PullRequestMergeError("pull_request_merge_head_moved")),
				async () => Promise.reject(new PullRequestMergeError("pull_request_merge_blocked")),
				async () => Promise.reject(new PrReviewPreparationError("review_preparation_stale")),
				async () => Promise.reject(new Error(`gh api graphql failed in ${workspacePath}`)),
			];
			const mergePullRequest = vi.fn<IrohRemotePrReviewRpcBackend["mergePullRequest"]>(() => {
				const next = answers.shift();
				if (!next) throw new Error("No answer left");
				return next();
			});
			const signals: Array<AbortSignal | undefined> = [];
			const prReviews = vi.fn<RemoteIntentHost["prReviews"]>((_authorization, signal) => {
				signals.push(signal);
				return {
					resolvePrReview: () => Promise.reject(new Error("not part of this test")),
					listPullRequests: () => Promise.reject(new Error("not part of this test")),
					listRepositories: () => Promise.reject(new Error("not part of this test")),
					listIssues: () => Promise.reject(new Error("not part of this test")),
					preparePrReview: () => Promise.reject(new Error("not part of this test")),
					mergePullRequest,
				};
			});
			const controller = new AbortController();
			const host = fakeHost(join(workspacePath, "agent"), { prReviews });
			const phone = await workspaceStream(
				host,
				authorizationFor(workspacePath),
				{ kind: "management", purpose: "code_host" },
				{ signal: controller.signal },
			);

			const accepted = await phone.intent("merge_pull_request", request);
			expect(accepted.type === "accepted" ? accepted.result : undefined).toEqual(merged);
			expect(mergePullRequest).toHaveBeenCalledWith("ws", request);
			expect(signals).toEqual([controller.signal]);
			for (const expected of [
				"pull_request_merge_failed",
				"pull_request_merge_failed",
				"pull_request_merge_failed",
				"pull_request_merge_head_moved",
				"pull_request_merge_blocked",
				"pull_request_merge_failed",
				"pull_request_merge_failed",
			]) {
				expect(await phone.intent("merge_pull_request", request)).toMatchObject({
					type: "rejected",
					reason: { code: "failed", message: expected },
				});
			}
			expect(answers).toHaveLength(0);
			const frames = JSON.stringify(phone.frames);
			for (const leaked of ["gh api graphql", "f".repeat(40), "checkoutPath", "review_preparation"]) {
				expect(frames).not.toContain(leaked);
			}

			// Each merge the device asked for is on record with what came of it, whatever the device was told.
			const details = {
				number: 42,
				method: "squash",
				headRefOid: HEAD_OID,
				source: "remote_workspace_management_stream",
			};
			const event = { type: "pull_request_merged", timestamp: 0, clientNodeId: "n-phone", workspace: "ws" };
			const done = { ...event, success: true, details: { ...details, repository: "volt-hq/volt" } };
			const failed = (error: string) => ({ ...event, success: false, error, details });
			expect(host.audit).toEqual([
				done,
				{ ...done, details: { ...details, repository: "volt-hq/volt" } },
				done,
				{ ...done, details: { ...details, repository: "" } },
				failed("pull_request_merge_head_moved"),
				failed("pull_request_merge_blocked"),
				failed("pull_request_merge_failed"),
				failed("pull_request_merge_failed"),
			]);
			expect(JSON.stringify(host.audit)).not.toContain("gh api graphql");
		});

		it("does not ask the host to merge a request it could not mean", async () => {
			const workspacePath = tempDir();
			const mergePullRequest = vi.fn<IrohRemotePrReviewRpcBackend["mergePullRequest"]>();
			const prReviews = vi.fn<RemoteIntentHost["prReviews"]>(() => ({
				resolvePrReview: () => Promise.reject(new Error("not part of this test")),
				listPullRequests: () => Promise.reject(new Error("not part of this test")),
				listRepositories: () => Promise.reject(new Error("not part of this test")),
				listIssues: () => Promise.reject(new Error("not part of this test")),
				preparePrReview: () => Promise.reject(new Error("not part of this test")),
				mergePullRequest,
			}));
			const host = fakeHost(join(workspacePath, "agent"), { prReviews });
			const phone = await workspaceStream(host, authorizationFor(workspacePath), {
				kind: "management",
				purpose: "code_host",
			});
			const request = { number: "42", method: "squash", headRefOid: HEAD_OID };

			for (const invalid of [
				{ ...request, number: 42 },
				{ ...request, number: "0" },
				{ ...request, number: "042" },
				{ ...request, number: "2147483648" },
				{ ...request, method: "" },
				{ ...request, method: "Squash and Merge" },
				{ ...request, headRefOid: "main" },
				{ ...request, headRefOid: HEAD_OID.slice(1) },
				{ ...request, headRefOid: undefined },
				{ ...request, workingDirectory: "../escape" },
				{ ...request, workingDirectory: "app", sourceWorktreeId: "wt-1" },
				{ ...request, commitMessage: "ship it" },
			]) {
				expect(await phone.intent("merge_pull_request", invalid as never), JSON.stringify(invalid)).toMatchObject({
					type: "rejected",
					reason: { code: "invalid_input" },
				});
			}
			expect(mergePullRequest).not.toHaveBeenCalled();
			expect(host.audit).toEqual([]);
		});

		it("merges on a code host stream only", async () => {
			const workspacePath = tempDir();
			const mergePullRequest = vi.fn<IrohRemotePrReviewRpcBackend["mergePullRequest"]>();
			const prReviews = vi.fn<RemoteIntentHost["prReviews"]>(() => ({
				resolvePrReview: () => Promise.reject(new Error("not part of this test")),
				listPullRequests: () => Promise.reject(new Error("not part of this test")),
				listRepositories: () => Promise.reject(new Error("not part of this test")),
				listIssues: () => Promise.reject(new Error("not part of this test")),
				preparePrReview: () => Promise.reject(new Error("not part of this test")),
				mergePullRequest,
			}));
			const host = fakeHost(join(workspacePath, "agent"), { prReviews });
			const request = { number: "42", method: "squash", headRefOid: HEAD_OID };

			for (const scope of [
				{ kind: "discovery", purpose: "review" },
				{ kind: "management", purpose: "manage_worktrees" },
				{ kind: "management", purpose: "list_workspace_directories" },
			] as const) {
				const other = await workspaceStream(host, authorizationFor(workspacePath), scope);
				expect(await other.intent("merge_pull_request", request), scope.purpose).toMatchObject({
					type: "rejected",
					reason: { code: "unavailable" },
				});
			}
			// A code host stream serves the merge and nothing a wider stream does.
			const phone = await workspaceStream(host, authorizationFor(workspacePath), {
				kind: "management",
				purpose: "code_host",
			});
			for (const query of ["pull_requests", "issues", "repositories", "worktrees", "sessions"] as const) {
				expect(await phone.query(query), query).toMatchObject({
					type: "query_error",
					reason: { code: "unavailable" },
				});
			}
			expect(mergePullRequest).not.toHaveBeenCalled();
		});
	});

	it("answers session contexts only when each context matches the request, in order", async () => {
		const workspacePath = tempDir();
		const context = (sessionId: string): IrohRemoteSessionContext => ({
			sessionId,
			startingGitContext: null,
			changeContext: null,
			checkoutContext: null,
			runtime: null,
		});
		const answers: IrohRemoteSessionContext[][] = [
			[context("s-a"), context("s-b")],
			[context("s-b"), context("s-a")],
			[context("s-a")],
			[context("s-a"), context("s-b"), context("s-c")],
			[context("s-a"), { ...context("s-b"), changeContext: { changeId: "c" } as never }],
		];
		const getSessionContexts = vi.fn<IrohRemoteSessionContextsRpcBackend["getSessionContexts"]>(async () => {
			const next = answers.shift();
			if (!next) throw new Error("No answer left");
			return next;
		});
		const phone = await workspaceStream(
			fakeHost(join(workspacePath, "agent"), { sessionContexts: () => ({ getSessionContexts }) }),
			authorizationFor(workspacePath),
			{ kind: "discovery", purpose: "session_contexts" },
		);

		const answered = await phone.query("session_contexts", { sessionIds: ["s-a", "s-b"] });
		expect(answered.type === "result" ? answered.data : undefined).toEqual({
			contexts: [context("s-a"), context("s-b")],
		});
		expect(getSessionContexts).toHaveBeenCalledWith("ws", ["s-a", "s-b"]);
		for (let attempt = 0; attempt < 4; attempt++) {
			expect(await phone.query("session_contexts", { sessionIds: ["s-a", "s-b"] })).toMatchObject({
				type: "query_error",
				reason: { code: "failed", message: "request_failed" },
			});
		}
	});
});

describe("workspaceStreamRedaction", () => {
	it("redacts the managed worktrees root only on streams whose answers can come from a worktree checkout", () => {
		const agentDir = "/home/user/.volt/agent";
		const purposes: Array<{ purpose: WorkspaceScope["purpose"]; worktrees: boolean }> = [
			{ purpose: "list_sessions", worktrees: false },
			{ purpose: "agent_options", worktrees: false },
			{ purpose: "session_contexts", worktrees: false },
			{ purpose: "review", worktrees: true },
			{ purpose: "extensions", worktrees: true },
			{ purpose: "unregister_workspace", worktrees: false },
			{ purpose: "list_workspace_directories", worktrees: false },
			{ purpose: "manage_worktrees", worktrees: true },
		];
		for (const { purpose, worktrees } of purposes) {
			expect(workspaceStreamRedaction(purpose, "/srv/volt", agentDir), purpose).toEqual({
				workspacePath: "/srv/volt",
				remoteWorkspacePath: "/workspace",
				...(worktrees ? { additionalRedactedPaths: [getWorktreesRoot(agentDir)] } : {}),
			});
		}
	});
});

describe("remoteStreamAllows", () => {
	it("leaves streams a worker relays unrestricted", () => {
		expect(remoteStreamAllows({ kind: "relay", sessionId: "s-1" })).toBeUndefined();
	});

	it("serves each workspace stream purpose its own intents and queries only", () => {
		const purposes: Array<{ scope: WorkspaceScope; intents: string[]; queries: string[] }> = [
			{ scope: { kind: "discovery", purpose: "list_sessions" }, intents: [], queries: ["sessions"] },
			{ scope: { kind: "discovery", purpose: "agent_options" }, intents: [], queries: ["agent_options"] },
			{ scope: { kind: "discovery", purpose: "session_contexts" }, intents: [], queries: ["session_contexts"] },
			{
				scope: { kind: "discovery", purpose: "review" },
				intents: [],
				queries: ["pr_review", "pull_requests", "issues", "repositories", "review_refs"],
			},
			{ scope: { kind: "discovery", purpose: "extensions" }, intents: [], queries: ["extension_inventory"] },
			{
				scope: { kind: "management", purpose: "unregister_workspace" },
				intents: ["unregister_workspace"],
				queries: [],
			},
			{
				scope: { kind: "management", purpose: "list_workspace_directories" },
				intents: [],
				queries: ["workspace_directories"],
			},
			{
				scope: { kind: "management", purpose: "manage_worktrees" },
				intents: ["create_worktree", "remove_worktree", "prepare_pr_review"],
				queries: ["worktrees"],
			},
			{ scope: { kind: "management", purpose: "code_host" }, intents: ["merge_pull_request"], queries: [] },
		];
		const intents = new Set([...purposes.flatMap((purpose) => purpose.intents), "prompt", "set_keep_awake"]);
		const queries = new Set([...purposes.flatMap((purpose) => purpose.queries), "intents", "host_status", "history"]);
		for (const { scope, intents: served, queries: answered } of purposes) {
			const allows = remoteStreamAllows(scope);
			if (!allows) throw new Error(`${scope.purpose} streams must be restricted`);
			for (const intent of intents)
				expect(allows("intent", intent), `${scope.purpose}: ${intent}`).toBe(served.includes(intent));
			for (const query of queries)
				expect(allows("query", query), `${scope.purpose}: ${query}`).toBe(answered.includes(query));
		}
	});
});

describe("admitRemoteIntent", () => {
	const open = { shuttingDown: false, subagent: false };
	const WORK = [
		"prompt",
		"steer",
		"follow_up",
		"bash",
		"compact",
		"new_session",
		"switch_session",
		"fork",
		"clone",
		"plan_execute",
		"start_goal",
		"review",
		"review_rerun",
		"review_open_session",
		"review_open_findings_chat",
		"review_start_discussions",
		"review_reset_discussion",
		"open_work",
		"resume_work",
		"start_subagent",
		"extension.command.deploy",
		"prompt.template.fix",
		"skill.review",
	];

	it("admits everything on an open conversation", () => {
		for (const intent of [...WORK, "abort", "cancel_work", "set_model", "set_keep_awake"]) {
			expect(admitRemoteIntent(intent, open)).toBeUndefined();
		}
	});

	it("refuses new work once the host is shutting down", () => {
		for (const intent of WORK) {
			expect(admitRemoteIntent(intent, { ...open, shuttingDown: true })).toMatchObject({
				code: "host_shutdown",
			});
		}
		// Stopping work is admitted while the host shuts down.
		for (const intent of ["abort", "abort_retry", "abort_bash", "cancel_work", "set_model"]) {
			expect(admitRemoteIntent(intent, { ...open, shuttingDown: true })).toBeUndefined();
		}
	});

	it("leaves subagent conversations observe-only: only stopping them is admitted", () => {
		const subagent = { ...open, subagent: true, shuttingDown: true };
		for (const intent of [...WORK, "set_model", "set_session_name", "set_keep_awake"]) {
			expect(admitRemoteIntent(intent, subagent)).toEqual({
				code: "read_only",
				message: "Subagent sessions are observe-only; prompt the parent agent instead.",
			});
		}
		for (const intent of ["abort", "abort_retry", "abort_bash"]) {
			expect(admitRemoteIntent(intent, { ...open, subagent: true })).toBeUndefined();
		}
	});
});

describe("toRemoteKeepAwakeStatus", () => {
	it("never names the host mechanism", () => {
		expect(toRemoteKeepAwakeStatus({ enabled: true, state: "active", method: "caffeinate" })).toEqual({
			enabled: true,
			state: "active",
		});
		expect(
			toRemoteKeepAwakeStatus({
				enabled: true,
				state: "degraded",
				method: "systemd-inhibit",
				reason: "Keep-awake is unavailable on this host",
			}),
		).toEqual({ enabled: true, state: "degraded", reason: "Keep-awake is unavailable on this host" });
	});
});
