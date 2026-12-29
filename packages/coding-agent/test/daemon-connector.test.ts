/**
 * The volt CLI's connector (Phase 7 slice 8): the TUI's conversations run in
 * the daemon's workers. Through a harness daemon, the connector opens the
 * TUI's startup conversation in a worker, resumes it on a new worker after
 * the one hosting it exited, finds a stored conversation a move leads to in
 * another session directory, asks before registering a sensitive directory
 * (D17), and reconnects after the daemon announced its shutdown only once it
 * is back (D16). Against a daemon of another version (D7), it restarts an
 * idle one in place, once, and refuses a busy one with guidance. Two
 * connectors in one process, one per pane of a TUI, serve their conversations
 * at once and apart: a move or a close in one leaves the other as it was.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type FauxResponseFactory, fauxAssistantMessage } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ConversationUnavailableError,
	connectThrough,
	type ReconnectAttempt,
} from "../src/client/conversation-connector.ts";
import type { ProtocolClient } from "../src/client/protocol-client.ts";
import { VERSION } from "../src/config.ts";
import * as sessionMetadata from "../src/core/session-manager.ts";
import { getDefaultSessionDirPath, SessionManager } from "../src/core/session-manager.ts";
import {
	type ControlRequest,
	type ConversationOpenTarget,
	PROTOCOL_VERSION,
	type WorkerSpawnOptions,
} from "../src/daemon/control-protocol.ts";
import { startControlServer } from "../src/daemon/control-server.ts";
import { probeDaemon } from "../src/daemon/spawn.ts";
import { TuiConversations } from "../src/daemon/tui-conversations.ts";
import { getWorktreesRoot } from "../src/daemon/worktree-manager.ts";
import { DaemonConnector, type DaemonConnectorDaemon } from "../src/modes/interactive/daemon-connector.ts";
import { createTestSocketEndpoint } from "./socket-test-helpers.ts";
import { createDaemonHarness, type DaemonClientHarness, daemonImplementations } from "./suite/daemon-harness.ts";
import { goalWithOutcome, move, overloaded, planningSnapshot, resumeGoal } from "./suite/daemon-planning.ts";

const cleanups: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const cleanup of cleanups.splice(0).reverse()) await Promise.resolve(cleanup()).catch(() => undefined);
});

function trackHarness<T extends DaemonClientHarness>(harness: T): T {
	cleanups.push(() => harness.dispose());
	// Moves look for stored conversations under the agent directory's sessions.
	vi.stubEnv("VOLT_CODING_AGENT_DIR", harness.agentDir);
	return harness;
}

// Only client-facing tests run against both daemons. Registry tests keep the in-process harness.
function forDaemon(name: string, run: (harness: DaemonClientHarness) => Promise<void>): void {
	it.each(daemonImplementations())(
		`[%s] ${name}`,
		async (implementation) => {
			const harness = trackHarness(await createDaemonHarness({ implementation }));
			await run(harness);
		},
		60_000,
	);
}

/** The harness's daemon, reached as the connector reaches one: running already. */
function harnessDaemon(agentDir: string): DaemonConnectorDaemon {
	return {
		ensure: async () => ({ ...(await probeDaemon(agentDir)), spawned: false }),
		probe: (dir) => probeDaemon(dir),
		waitForExit: async () => "exited",
		isServiceProcess: async () => false,
	};
}

function spawnOptions(cwd: string, env: WorkerSpawnOptions["env"] = {}): WorkerSpawnOptions {
	return { env, config: {}, cwd, persist: true, session: {} };
}

function connector(
	harness: DaemonClientHarness,
	cwd: string,
	target: ConversationOpenTarget = { kind: "new" },
	session: WorkerSpawnOptions["session"] = {},
): DaemonConnector {
	const created = new DaemonConnector({
		agentDir: harness.agentDir,
		startup: { target, cwd },
		spawn: { ...spawnOptions(cwd, harness.workerEnv), session },
		daemon: harnessDaemon(harness.agentDir),
	});
	cleanups.push(() => created.dispose());
	return created;
}

async function connect(
	connected: DaemonConnector,
	options: Parameters<typeof connectThrough>[1] = {},
): Promise<ProtocolClient> {
	const client = await connectThrough(connected, options);
	cleanups.push(() => client.stop());
	return client;
}

function messageTexts(client: ProtocolClient, role: "user" | "assistant"): string[] {
	return client.state.entries.flatMap((entry) => {
		const message = entry.type === "message" ? entry.payload?.message : undefined;
		if (message?.role !== role) return [];
		const content = message.content;
		return [
			typeof content === "string" ? content : content.map((block) => ("text" in block ? block.text : "")).join(""),
		];
	});
}

/** The text of the newest user message in a turn's `context`. */
function latestPrompt(context: Parameters<FauxResponseFactory>[0]): string {
	for (let index = context.messages.length - 1; index >= 0; index -= 1) {
		const message = context.messages[index];
		if (message?.role !== "user") continue;
		return typeof message.content === "string"
			? message.content
			: message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
	}
	return "";
}

/**
 * Turn responses that each wait until `count` turns are in flight together, then answer the pane their
 * prompt names. `overlapped` is the most turns that were in flight at once; turns that never overlap
 * answer after `waitMs` instead of hanging.
 */
function overlappingTurns(count: number, waitMs = 15_000): { steps: FauxResponseFactory[]; overlapped(): number } {
	const together = Promise.withResolvers<void>();
	let inFlight = 0;
	let most = 0;
	const step: FauxResponseFactory = async (context) => {
		inFlight += 1;
		most = Math.max(most, inFlight);
		if (inFlight === count) together.resolve();
		const timer = setTimeout(together.resolve, waitMs);
		try {
			await together.promise;
		} finally {
			clearTimeout(timer);
			inFlight -= 1;
		}
		const pane = /question from the (\w+) pane/.exec(latestPrompt(context))?.[1] ?? "unknown";
		return fauxAssistantMessage(`answer for the ${pane} pane`);
	};
	return { steps: Array.from({ length: count }, () => step), overlapped: () => most };
}

describe("the daemon connector", () => {
	it("opens the TUI's conversation in a worker, and resumes it on a new worker after the old one exited", async () => {
		const harness = trackHarness(await createDaemonHarness());
		harness.faux.setResponses([fauxAssistantMessage("first reply"), fauxAssistantMessage("second reply")]);
		const attempts: ReconnectAttempt[] = [];
		const reconnected = vi.fn();
		const tui = connector(harness, harness.workspacePath);
		const client = await connect(tui, {
			onReconnecting: (attempt) => attempts.push(attempt),
			onReconnected: reconnected,
		});
		expect(tui.daemonWorkspaceName()).toBe("ws");
		await client.promptAndWait("first");
		const [before] = (await harness.status()).workers;
		if (before === undefined) throw new Error("No worker hosts the conversation");
		expect(before).toMatchObject({ origin: "tui", sessionIds: [client.conversation], clients: { local: 1 } });

		// The worker exits; the TUI keeps its transcript and holds what the user sends.
		await harness.workers.retireWorker(before.workerId, "retention");
		await vi.waitFor(() => expect(attempts.length).toBeGreaterThan(0), { timeout: 10_000 });
		expect(messageTexts(client, "assistant")).toEqual(["first reply"]);
		await client.prompt("sent while it restarted");
		await client.waitForIdle(30_000);

		expect(reconnected).toHaveBeenCalledOnce();
		expect(attempts[0]?.reason).toBe("lost");
		expect(messageTexts(client, "user")).toEqual(["first", "sent while it restarted"]);
		expect(messageTexts(client, "assistant")).toEqual(["first reply", "second reply"]);
		const after = (await harness.status()).workers;
		expect(after).toEqual([
			expect.objectContaining({ sessionIds: [client.conversation], clients: { local: 1, remote: 0 } }),
		]);
		expect(after[0]?.workerId).not.toBe(before.workerId);
	}, 60_000);

	forDaemon("reattaches without rereading checkout metadata when the working directory exists", async (harness) => {
		const stored = await harness.createSession();
		const metadata = vi.spyOn(sessionMetadata, "findSessionInfoById");
		const tui = connector(harness, harness.workspacePath, {
			kind: "session",
			sessionId: stored.sessionId,
			sessionDir: stored.sessionDirectory,
		});

		const client = await connect(tui);
		expect(client.conversation).toBe(stored.sessionId);
		expect(metadata).not.toHaveBeenCalled();
	});

	it.each([false, true])("checks a managed checkout only when it is missing (missing=%s)", async (missing) => {
		const root = realpathSync.native(mkdtempSync(join(tmpdir(), "volt-connector-checkout-")));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const agentDir = join(root, "agent");
		const cwd = join(getWorktreesRoot(agentDir), "project", "checkout");
		mkdirSync(cwd, { recursive: true });
		const manager = await SessionManager.create(cwd, join(agentDir, "sessions"));
		const ref = manager.getSessionRef()!;
		await manager.closePersistence();
		if (missing) rmSync(cwd, { recursive: true });

		const endpoint = createTestSocketEndpoint("volt-connector-checkout");
		cleanups.push(endpoint.cleanup);
		const requests: ControlRequest[] = [];
		const server = await startControlServer({
			socketPath: endpoint.socketPath,
			version: VERSION,
			handlers: {
				onRequest(connection, request) {
					requests.push(request);
					if (request.type === "worktree_restore") {
						mkdirSync(request.path, { recursive: true });
						connection.send({ type: "ok", id: request.id });
					} else {
						connection.send({ type: "error", id: request.id, code: "open_failed", message: "Open reached" });
					}
				},
			},
		});
		cleanups.push(() => server.close());
		const healthy = { healthy: true, state: "healthy", socketPath: endpoint.socketPath, spawned: false } as const;
		const tui = new DaemonConnector({
			agentDir,
			startup: { target: { kind: "session", sessionId: ref.sessionId, sessionDir: ref.sessionDirectory }, cwd },
			spawn: spawnOptions(cwd),
			daemon: {
				ensure: async () => healthy,
				probe: async () => healthy,
				waitForExit: async () => "exited",
				isServiceProcess: async () => false,
			},
		});
		cleanups.push(() => tui.dispose());
		const metadata = vi.spyOn(sessionMetadata, "findSessionInfoById");

		await expect(tui.open({ kind: "startup" })).rejects.toThrow("Open reached");
		expect(metadata).toHaveBeenCalledTimes(missing ? 1 : 0);
		expect(requests.map((request) => request.type)).toEqual(
			missing ? ["worktree_restore", "conversation_open"] : ["conversation_open"],
		);
		if (missing) expect(requests[0]).toMatchObject({ type: "worktree_restore", path: cwd, sessionRef: ref });
	});

	forDaemon("opens a moved conversation from another project's session directory", async (harness) => {
		const other = join(harness.workspacePath, "other");
		mkdirSync(other);
		const stored = await SessionManager.create(other, getDefaultSessionDirPath(harness.agentDir));
		const storedId = stored.getSessionId();
		await stored.logWriter.appendMessage({ role: "user", content: "stored elsewhere", timestamp: 1 });
		await stored.closePersistence();

		const tui = connector(harness, harness.workspacePath);
		const client = await connect(tui);
		const accepted = await client.intent("switch_session", { sessionId: storedId });
		expect(accepted.conversation).toBe(storedId);
		await vi.waitFor(
			() => {
				expect(client.moving).toBeUndefined();
				expect(client.conversation).toBe(storedId);
			},
			{ timeout: 15_000 },
		);
		await client.caughtUp();
		expect(messageTexts(client, "user")).toEqual(["stored elsewhere"]);
		expect((await harness.status()).workers.flatMap((worker) => worker.sessionIds)).toContain(storedId);
	});

	forDaemon("requires confirmation before registering a sensitive directory (D17)", async (harness) => {
		// The harness's root holds its agent directory.
		const root = realpathSync.native(dirname(harness.agentDir));
		const unanswered = connector(harness, root);
		const declined = vi.fn(async () => undefined);
		await expect(connectThrough(unanswered, { askWorkspaceRegistration: declined })).rejects.toBeInstanceOf(
			ConversationUnavailableError,
		);
		expect(declined).toHaveBeenCalledWith(root);
		expect((await harness.status()).workspaces.some((workspace) => workspace.path === root)).toBe(false);

		const asked = vi.fn(async () => "local" as const);
		const local = connector(harness, root);
		await connect(local, { askWorkspaceRegistration: asked });
		expect(asked).toHaveBeenCalledWith(root);
		expect((await harness.status()).workspaces).toContainEqual(
			expect.objectContaining({ path: root, localOnly: true }),
		);
	});

	forDaemon("waits for the daemon after its announced shutdown instead of quitting (D16)", async (harness) => {
		const attempts: ReconnectAttempt[] = [];
		const shutdownRequested = vi.fn();
		const tui = connector(harness, harness.workspacePath);
		const client = await connect(tui, {
			onReconnecting: (attempt) => attempts.push(attempt),
			onShutdownRequested: shutdownRequested,
		});
		expect(await harness.shutdown()).toBe(0);
		await vi.waitFor(() => expect(attempts[0]).toMatchObject({ attempt: 1, reason: "shutdown" }), {
			timeout: 15_000,
		});
		expect(await tui.hostRestarting()).toBe(true);
		expect(shutdownRequested).not.toHaveBeenCalled();
		expect(client.disconnected).toBe(true);
	});
});

describe("#2032: --plan selects a mode only for the terminal's initial conversation", () => {
	it.each([false, true])(
		"opens a new conversation (with --plan: %s)",
		async (plan) => {
			const harness = trackHarness(await createDaemonHarness());
			const client = await connect(connector(harness, harness.workspacePath, { kind: "new" }, plan ? { plan } : {}));
			expect(client.state.planning?.mode ?? "build").toBe(plan ? "plan" : "build");
		},
		60_000,
	);

	it("preserves an idle Build goal on attachment unless the new terminal specifies --plan", async () => {
		const harness = trackHarness(await createDaemonHarness());
		const first = await connect(connector(harness, harness.workspacePath));
		const goal = await goalWithOutcome(harness, first, "incomplete");
		const before = planningSnapshot(first);
		const target = { kind: "session", sessionId: goal.sessionId } as const;
		const second = await connect(connector(harness, harness.workspacePath, target));
		// The snapshot can precede the worker applying attachment options; queries wait for it.
		await second.query("conversation_info");
		expect(planningSnapshot(second)).toEqual(before);
		expect(planningSnapshot(first)).toEqual(before);

		const explicit = await connect(connector(harness, harness.workspacePath, target, { plan: true }));
		await explicit.query("conversation_info");
		await vi.waitFor(
			() => {
				for (const client of [first, second, explicit]) {
					expect(client.conversation).toBe(goal.sessionId);
					expect(client.state.planning).toEqual({ mode: "plan", plan: null });
				}
			},
			{ timeout: 15_000 },
		);
	}, 60_000);

	it.each(["active", "stopped"] as const)(
		"keeps a later conversation's %s goal across worker replacement",
		async (status) => {
			const harness = trackHarness(await createDaemonHarness());
			const open = vi.spyOn(TuiConversations.prototype, "open");
			const model = harness.faux.getModel();
			const retained = { provider: model.provider, model: model.id, thinking: "low" } as const;
			const session = { ...retained, plan: true };
			const reconnected = vi.fn();
			const client = await connect(connector(harness, harness.workspacePath, { kind: "new" }, session), {
				onReconnected: reconnected,
			});
			await client.intent("set_agent_mode", { mode: "build" });
			const later = await move(client);
			expect(client.state.planning?.mode ?? "build").toBe("build");
			const goal = await goalWithOutcome(harness, client, status);
			const before = planningSnapshot(client);
			const { callCount } = harness.faux.state;
			if (status === "active") harness.faux.setResponses([overloaded]);
			const workerId = () => {
				const worker = harness.workers.list().find(({ sessionIds }) => sessionIds.includes(later));
				if (!worker) throw new Error("No worker hosts the later conversation");
				return worker.workerId;
			};
			const retired = workerId();
			await harness.workers.retireWorker(retired, "retention");
			await vi.waitFor(() => expect(reconnected).toHaveBeenCalledOnce(), { timeout: 15_000 });
			await client.caughtUp();
			expect(client.conversation).toBe(later);
			expect(workerId()).not.toBe(retired);
			expect(planningSnapshot(client)).toEqual(before);
			if (status === "stopped") {
				expect(harness.faux.state.callCount).toBe(callCount);
				await resumeGoal(harness, client, goal);
			} else {
				// Recovery starts a turn without a start_goal request.
				await vi.waitFor(() => expect(harness.faux.state.callCount).toBe(callCount + 1), { timeout: 15_000 });
				await client.waitForIdle();
				expect(client.state.planning?.goal).toEqual(goal);
			}
			expect(open.mock.calls.map(([, request]) => request.spawn.session)).toStrictEqual([
				{ ...retained, plan: true },
				retained,
				retained,
			]);
			expect(session.plan).toBe(true);
		},
		60_000,
	);

	it.each([
		{ mode: "build", hosted: true },
		{ mode: "build", hosted: false },
		{ mode: "plan", hosted: true },
		{ mode: "plan", hosted: false },
	])(
		"preserves $mode on /clear then /resume (hosted: $hosted)",
		async ({ mode, hosted }) => {
			const harness = trackHarness(await createDaemonHarness());
			const client = await connect(connector(harness, harness.workspacePath, { kind: "new" }, { plan: true }));
			const sessionId = client.conversation!;
			if (mode === "build") {
				await client.intent("set_agent_mode", { mode });
				await goalWithOutcome(harness, client, "incomplete");
			}
			const before = planningSnapshot(client);
			expect(before.planning?.mode).toBe(mode);
			const observer = hosted
				? await connect(connector(harness, harness.workspacePath, { kind: "session", sessionId }))
				: undefined;
			if (observer) {
				await observer.query("conversation_info");
				expect(planningSnapshot(observer)).toEqual(before);
			}

			expect(await move(client)).not.toBe(sessionId);
			if (observer) {
				expect(planningSnapshot(observer)).toEqual(before);
			} else {
				await harness.workers.closeConversation(harness.workspaceName, sessionId, "retention");
				expect(harness.workers.list().flatMap((worker) => worker.sessionIds)).not.toContain(sessionId);
			}
			await move(client, sessionId);
			await client.query("conversation_info");
			expect(planningSnapshot(client)).toEqual(before);
			if (observer) expect(planningSnapshot(observer)).toEqual(before);
		},
		60_000,
	);
});

describe("a daemon connector per pane, two in one process", () => {
	forDaemon("serves both panes' conversations at once, each client hearing only its own turn", async (harness) => {
		const turns = overlappingTurns(2);
		harness.faux.setResponses(turns.steps);
		const left = await connect(connector(harness, harness.workspacePath));
		const right = await connect(connector(harness, harness.workspacePath));
		expect(left.conversation).toBeDefined();
		expect(right.conversation).not.toBe(left.conversation);

		await Promise.all([
			left.promptAndWait("question from the left pane"),
			right.promptAndWait("question from the right pane"),
		]);
		expect(turns.overlapped()).toBe(2);
		expect(messageTexts(left, "user")).toEqual(["question from the left pane"]);
		expect(messageTexts(left, "assistant")).toEqual(["answer for the left pane"]);
		expect(messageTexts(right, "user")).toEqual(["question from the right pane"]);
		expect(messageTexts(right, "assistant")).toEqual(["answer for the right pane"]);
		expect((await harness.status()).workers.flatMap((worker) => worker.sessionIds)).toEqual(
			expect.arrayContaining([left.conversation, right.conversation]),
		);
	});

	forDaemon("moves and closes one pane without interrupting the other pane's conversation", async (harness) => {
		harness.faux.setResponses([fauxAssistantMessage("the right pane still serves")]);
		const leftPane = connector(harness, harness.workspacePath);
		const left = await connect(leftPane);
		const right = await connect(connector(harness, harness.workspacePath));
		const rightConversation = right.conversation;

		// /new in the left pane moves only its client.
		const target = (await left.intent("new_session", {})).conversation;
		await vi.waitFor(
			() => {
				expect(left.moving).toBeUndefined();
				expect(left.conversation).toBe(target);
			},
			{ timeout: 15_000 },
		);
		expect(target).not.toBe(rightConversation);
		expect(right.conversation).toBe(rightConversation);
		expect(right.moving).toBeUndefined();

		// Closing the left pane detaches its stream as quitting the TUI does; the right pane's stays attached.
		leftPane.stopServing();
		await leftPane.dispose();
		await expect
			.poll(async () => (await harness.status()).workers.reduce((sum, worker) => sum + worker.clients.local, 0), {
				timeout: 10_000,
			})
			.toBe(1);
		await right.promptAndWait("still there?");
		expect(messageTexts(right, "assistant")).toEqual(["the right pane still serves"]);
	});
});

describe("the daemon connector's trust and workspace bounds", () => {
	it("passes --approve only to a worker of its startup conversation's project", async () => {
		const harness = trackHarness(await createDaemonHarness());
		const other = join(harness.workspacePath, "other");
		mkdirSync(other);
		const stored = await SessionManager.create(other, getDefaultSessionDirPath(harness.agentDir));
		const storedId = stored.getSessionId();
		await stored.logWriter.appendMessage({ role: "user", content: "in another project", timestamp: 1 });
		await stored.closePersistence();
		const tui = new DaemonConnector({
			agentDir: harness.agentDir,
			startup: { target: { kind: "new" }, cwd: harness.workspacePath },
			spawn: { ...spawnOptions(harness.workspacePath, harness.workerEnv), config: { trust: true } },
			daemon: harnessDaemon(harness.agentDir),
		});
		cleanups.push(() => tui.dispose());
		const client = await connect(tui);
		const startupId = client.conversation ?? "";
		await client.intent("switch_session", { sessionId: storedId });
		await vi.waitFor(() => expect(client.conversation === storedId && client.moving === undefined).toBe(true), {
			timeout: 15_000,
		});
		const configOf = async (sessionId: string) => {
			const spec = await harness.workers.open(
				{ workspaceName: "ws", workspaceGeneration: harness.generation(), sessionId },
				{
					compatibility: { origin: "tui", config: {} },
					client: "probe",
					prepare: () => Promise.reject(new Error("The worker is live")),
					attach: (worker) => worker.spec,
				},
			);
			return spec.origin === "tui" ? spec.config : undefined;
		};
		expect(await configOf(startupId)).toEqual({ trust: true });
		expect(await configOf(storedId)).toEqual({});
	}, 60_000);

	it("does not reopen a conversation whose workspace was unregistered while it was away", async () => {
		const harness = trackHarness(await createDaemonHarness());
		const stopped = vi.fn();
		const tui = connector(harness, harness.workspacePath);
		await connect(tui, { onStopped: stopped });
		const [worker] = (await harness.status()).workers;
		if (worker === undefined) throw new Error("No worker hosts the conversation");
		expect(await harness.control.request({ type: "workspace_unregister", name: "ws" })).toMatchObject({ type: "ok" });
		await harness.workers.retireWorker(worker.workerId, "authority");
		await vi.waitFor(() => expect(stopped).toHaveBeenCalledOnce(), { timeout: 15_000 });
		expect(stopped.mock.calls[0]?.[0]).toBeInstanceOf(ConversationUnavailableError);
		expect(String(stopped.mock.calls[0]?.[0])).toContain("The workspace ws was unregistered");
		expect((await harness.status()).workspaces.some((workspace) => workspace.name === "ws")).toBe(false);
	}, 60_000);
});

describe("the daemon connector against a daemon of another version (D7)", () => {
	/** A control endpoint that says it runs volt 0.0.0-other, with `workers` workers. */
	async function otherVersion(workers: number): Promise<{ socketPath: string; requests: ControlRequest[] }> {
		const endpoint = createTestSocketEndpoint("volt-connector-skew");
		cleanups.push(endpoint.cleanup);
		const requests: ControlRequest[] = [];
		const server = await startControlServer({
			socketPath: endpoint.socketPath,
			version: "0.0.0-other",
			handlers: {
				onRequest: (connection, request) => {
					requests.push(request);
					if (request.type === "status") {
						connection.send({
							type: "status_result",
							id: request.id,
							version: "0.0.0-other",
							protocolVersion: 5,
							pid: 4242,
							startedAtMs: 1,
							environment: { source: "inherited", reason: "test" },
							phoneConnections: 0,
							remoteTransport: { state: "unavailable" },
							workspaces: [],
							clients: [],
							revokedClients: [],
							remotePolicy: { denyTools: [], toolsBlockedBy: [], detachedRuntimeTtlMs: 1_800_000 },
							keepAwake: { enabled: false, state: "disabled" },
							workers: Array.from({ length: workers }, (_, index) => ({
								workerId: `w-${index}`,
								pid: 100 + index,
								state: "live" as const,
								origin: "tui" as const,
								workspaceName: "ws",
								sessionIds: [],
								clients: { local: 1, remote: 0 },
							})),
						});
						return;
					}
					connection.send({ type: "ok", id: request.id });
				},
			},
		});
		cleanups.push(() => server.close());
		return { socketPath: endpoint.socketPath, requests };
	}

	function skewedConnector(socketPath: string, underService = false): DaemonConnector {
		const ensured = { healthy: true, state: "healthy" as const, socketPath, spawned: false, version: "0.0.0-other" };
		const created = new DaemonConnector({
			agentDir: dirname(socketPath),
			startup: { target: { kind: "new" }, cwd: process.cwd() },
			spawn: spawnOptions(process.cwd()),
			daemon: {
				ensure: async () => ensured,
				probe: async () => ensured,
				waitForExit: async () => "exited",
				isServiceProcess: async () => underService,
			},
		});
		cleanups.push(() => created.dispose());
		return created;
	}

	it("refuses a busy daemon of another version with restart guidance, and leaves it running", async () => {
		const daemon = await otherVersion(2);
		const tui = skewedConnector(daemon.socketPath);
		const refused = tui.open({ kind: "startup" });
		await expect(refused).rejects.toBeInstanceOf(ConversationUnavailableError);
		await expect(refused).rejects.toThrow(
			`The Volt daemon runs 0.0.0-other with 2 running conversations; this terminal runs ${VERSION}. Run \`volt daemon restart\``,
		);
		expect(daemon.requests.map((request) => request.type)).toEqual(["status"]);
	});

	it("never replaces a daemon the login service runs", async () => {
		const daemon = await otherVersion(0);
		const tui = skewedConnector(daemon.socketPath, true);
		await expect(tui.open({ kind: "startup" })).rejects.toThrow(
			"Run `volt daemon install-service` from this installation",
		);
		expect(daemon.requests.map((request) => request.type)).toEqual(["status"]);
	});

	it("restarts an idle daemon of another version in place, once, then refuses when it still differs", async () => {
		const daemon = await otherVersion(0);
		const tui = skewedConnector(daemon.socketPath);
		await expect(tui.open({ kind: "startup" })).rejects.toThrow(
			`The Volt daemon runs 0.0.0-other; this terminal runs ${VERSION}.`,
		);
		expect(daemon.requests.map((request) => request.type)).toEqual(["status", "shutdown"]);
	});
});

describe("the daemon connector's wait for a daemon that has not finished starting", () => {
	const WAITING = "Starting the Volt daemon's phone transport";
	type Transport = { state: "starting" | "ready" | "degraded" | "unavailable"; unanswered?: boolean };

	/**
	 * A connector with its control connection to a daemon of this version, whose status reports
	 * `transport` as its phone transport, or stays `unanswered`: `statuses` counts how often it was asked.
	 */
	async function connected(transport: Transport): Promise<{ tui: DaemonConnector; statuses(): number }> {
		const endpoint = createTestSocketEndpoint("volt-connector-started");
		cleanups.push(endpoint.cleanup);
		let statuses = 0;
		const server = await startControlServer({
			socketPath: endpoint.socketPath,
			version: VERSION,
			handlers: {
				onRequest: (connection, request) => {
					if (request.type !== "status") {
						connection.send({ type: "ok", id: request.id });
						return;
					}
					statuses++;
					if (transport.unanswered) return;
					connection.send({
						type: "status_result",
						id: request.id,
						version: VERSION,
						protocolVersion: PROTOCOL_VERSION,
						pid: 4242,
						startedAtMs: 1,
						environment: { source: "inherited", reason: "test" },
						phoneConnections: 0,
						remoteTransport: { state: transport.state },
						workspaces: [],
						clients: [],
						revokedClients: [],
						remotePolicy: { denyTools: [], toolsBlockedBy: [], detachedRuntimeTtlMs: 1_800_000 },
						keepAwake: { enabled: false, state: "disabled" },
						workers: [],
					});
				},
			},
		});
		cleanups.push(() => server.close());
		const ensured = { healthy: true, state: "healthy" as const, socketPath: endpoint.socketPath, spawned: false };
		const tui = new DaemonConnector({
			agentDir: dirname(endpoint.socketPath),
			startup: { target: { kind: "new" }, cwd: process.cwd() },
			spawn: spawnOptions(process.cwd()),
			daemon: {
				ensure: async () => ensured,
				probe: async () => ensured,
				waitForExit: async () => "exited",
				isServiceProcess: async () => false,
			},
		});
		cleanups.push(() => tui.dispose());
		// The control connection an open makes, without a conversation to open.
		await (tui as unknown as { connect(options: object): Promise<unknown> }).connect({});
		return { tui, statuses: () => statuses };
	}

	it.each(["ready", "degraded", "unavailable"] as const)(
		"does not wait for a daemon whose phone transport is %s",
		async (state) => {
			const { tui, statuses } = await connected({ state });
			const onStatus = vi.fn();
			await tui.started({ onStatus });
			expect(statuses()).toBe(1);
			expect(onStatus).not.toHaveBeenCalled();
		},
	);

	it("waits while the phone transport starts, saying so, until it is ready", async () => {
		const transport: Transport = { state: "starting" };
		const { tui, statuses } = await connected(transport);
		const onStatus = vi.fn();
		let settled = false;
		const waiting = tui.started({ onStatus }).then(() => {
			settled = true;
		});
		await vi.waitFor(() => expect(statuses()).toBeGreaterThan(2), { timeout: 5_000 });
		expect(settled).toBe(false);
		expect(onStatus.mock.calls).toEqual([[WAITING]]);

		transport.state = "ready";
		await waiting;
		expect(onStatus.mock.calls).toEqual([[WAITING], [undefined]]);
	});

	it("gives up on a phone transport still starting after 10 s", async () => {
		const transport: Transport = { state: "starting" };
		const { tui } = await connected(transport);
		const onStatus = vi.fn();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const waiting = tui.started({ onStatus });
			await vi.waitFor(() => expect(onStatus).toHaveBeenCalledWith(WAITING), { timeout: 5_000 });
			await vi.advanceTimersByTimeAsync(10_000);
			await waiting;
			expect(transport.state).toBe("starting");
			expect(onStatus).toHaveBeenLastCalledWith(undefined);
		} finally {
			vi.useRealTimers();
		}
	});

	it("gives up after 10 s on a connected daemon that does not answer its status", async () => {
		const { tui, statuses } = await connected({ state: "starting", unanswered: true });
		const onStatus = vi.fn();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			let settled = false;
			const waiting = tui.started({ onStatus }).then(() => {
				settled = true;
			});
			await vi.waitFor(() => expect(statuses()).toBe(1), { timeout: 5_000 });
			expect(settled).toBe(false);
			await vi.advanceTimersByTimeAsync(10_000);
			await waiting;
			expect(statuses()).toBe(1);
			expect(onStatus).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not wait without a control connection, or once the TUI stopped", async () => {
		const never = new DaemonConnector({
			agentDir: tmpdir(),
			startup: { target: { kind: "new" }, cwd: process.cwd() },
			spawn: spawnOptions(process.cwd()),
			daemon: {
				ensure: async () => Promise.reject(new Error("never asked")),
				probe: async () => Promise.reject(new Error("never asked")),
				waitForExit: async () => "exited",
				isServiceProcess: async () => false,
			},
		});
		await never.started();

		const { tui, statuses } = await connected({ state: "starting" });
		tui.stopServing();
		await tui.started();
		expect(statuses()).toBe(0);
	});
});
