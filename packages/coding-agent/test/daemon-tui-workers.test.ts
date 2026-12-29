/**
 * Conversations a TUI opens in daemon workers (Phase 7 slice 7): a protocol
 * client opens through a harness daemon's control socket as the TUI will
 * (`conversation_open`, then its end of the relayed stream), and its worker
 * serves it on the local profile. The worker is spawned with the TUI's
 * options, a second TUI attaches to it, moves reconnect through the daemon,
 * the working directory's workspace is found or registered (D17), a
 * `--no-session` conversation stays with its opener (D15), and settings and
 * credentials other processes write reach the worker (D12). A conversation
 * nobody uses closes for a rename or a delete from another one (#1844).
 */

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type AssistantMessage, type FauxResponseFactory, fauxAssistantMessage } from "@hansjm10/volt-ai";
import type { HostFrame } from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type ConnectorTarget,
	type ConversationConnector,
	connectThrough,
	type OpenedConversation,
} from "../src/client/conversation-connector.ts";
import {
	type ConversationOpened,
	type ConversationOpenRequest,
	DaemonConversationOpenError,
	openDaemonConversation,
	openNotices,
	WorkspaceConfirmationRequiredError,
} from "../src/client/daemon-conversation.ts";
import { ProtocolClient } from "../src/client/protocol-client.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import {
	findSessionInfoById,
	getDefaultSessionDir,
	getDefaultSessionDirPath,
	SessionManager,
} from "../src/core/session-manager.ts";
import type { DaemonClient } from "../src/daemon/control-client.ts";
import type { WorkerSpawnOptions } from "../src/daemon/control-protocol.ts";
import { WorkerDaemonClient } from "../src/daemon/worker/daemon-client.ts";
import { WORKER_CLOSE_TIMEOUT_MS, WorkerOpenError } from "../src/daemon/worker-registry.ts";
import { runCli } from "./cli-process.ts";
import { holdShutdowns, shutdownRecord } from "./fixtures/held-shutdown-extension.ts";
import { spawnFlagRecord } from "./fixtures/spawn-flag-extension.ts";
import {
	connectHeadlessTui,
	createDaemonHarness,
	type DaemonClientHarness,
	type DaemonHarness,
	type DaemonHarnessOptions,
	daemonImplementations,
} from "./suite/daemon-harness.ts";

const SPAWN_FLAG_EXTENSION_PATH = realpathSync.native(
	fileURLToPath(new URL("./fixtures/spawn-flag-extension.ts", import.meta.url)),
);
const HELD_SHUTDOWN_EXTENSION_PATH = realpathSync.native(
	fileURLToPath(new URL("./fixtures/held-shutdown-extension.ts", import.meta.url)),
);

const WAIT = { timeout: 15_000 };
const cleanups: Array<() => Promise<unknown>> = [];

/** A phone's open of a conversation a worker hosts: what a spawn would run with does not matter. */
const PHONE_COMPATIBILITY = {
	origin: "phone",
	toolPolicy: { tools: ["read"], allowUnlistedExtensionTools: false },
	projectTrusted: false,
} as const;

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

async function startHarness(): Promise<DaemonHarness> {
	const harness = await createDaemonHarness();
	cleanups.push(() => harness.dispose());
	return harness;
}

function spawnOptions(cwd: string, overrides: Partial<WorkerSpawnOptions> = {}): WorkerSpawnOptions {
	return { env: {}, config: {}, cwd, persist: true, session: {}, ...overrides };
}

/** Client-only cases use the same isolated terminal environment for either daemon. */
function forDaemon(
	name: string,
	run: (harness: DaemonClientHarness, spawn: WorkerSpawnOptions) => Promise<void>,
	options: { detachedRuntimeTtlMs?: number; timeoutMs?: number } = {},
): void {
	it.each(daemonImplementations())(
		`[%s] ${name}`,
		async (implementation) => {
			const harness = await createDaemonHarness({
				implementation,
				detachedRuntimeTtlMs: options.detachedRuntimeTtlMs,
			});
			cleanups.push(() => harness.dispose());
			await run(harness, spawnOptions(harness.workspacePath, { env: harness.workerEnv }));
		},
		options.timeoutMs ?? 60_000,
	);
}

/** Open `request` as a TUI and connect a protocol client on its stream. */
async function openTui(
	tui: DaemonClient,
	request: ConversationOpenRequest,
): Promise<{ opened: ConversationOpened; client: ProtocolClient }> {
	const { opened, transport } = await openDaemonConversation(tui, request);
	const client = new ProtocolClient({ followMoves: "reconnect" });
	cleanups.push(() => client.stop());
	await client.connect(transport);
	return { opened, client };
}

/** The daemon connector's shape over `openDaemonConversation`: a TUI's opens, the startup one first. */
class TestDaemonConnector implements ConversationConnector {
	readonly opened: ConversationOpened[] = [];
	private readonly tui: DaemonClient;
	private readonly startup: ConversationOpenRequest["target"];
	private readonly spawn: WorkerSpawnOptions;
	private readonly clientKey: string;

	constructor(
		tui: DaemonClient,
		startup: ConversationOpenRequest["target"],
		spawn: WorkerSpawnOptions,
		clientKey: string,
	) {
		this.tui = tui;
		this.startup = startup;
		this.spawn = spawn;
		this.clientKey = clientKey;
	}

	async open(target: ConnectorTarget): Promise<OpenedConversation> {
		const { opened, transport } = await openDaemonConversation(this.tui, {
			target: target.kind === "startup" ? this.startup : { kind: "session", sessionId: target.sessionId },
			spawn: this.spawn,
			clientKey: this.clientKey,
		});
		this.opened.push(opened);
		return {
			transport,
			sessionId: opened.sessionId,
			workspaceName: opened.workspaceName,
			notices: openNotices(opened),
		};
	}

	stopServing(): void {}

	async dispose(): Promise<void> {}

	daemonWorkspaceName(): string | undefined {
		return this.opened.at(-1)?.workspaceName;
	}

	onThemeSnapshot(): () => void {
		return () => {};
	}
}

function assistantTexts(client: ProtocolClient): string[] {
	return client.state.entries.flatMap((entry) => {
		const message = entry.type === "message" ? entry.payload?.message : undefined;
		if (message?.role !== "assistant") return [];
		return [message.content.map((block) => ("text" in block ? block.text : "")).join("")];
	});
}

/** Resolves once `client` shows `conversation` on a connection of its own, caught up with its log. */
async function shows(client: ProtocolClient, conversation: string | undefined): Promise<void> {
	if (conversation === undefined) throw new Error("The intent moved the client nowhere");
	// The client reconnects through the daemon: an open, a relay, and the worker's serving.
	await vi.waitFor(
		() => {
			expect(client.moving).toBeUndefined();
			expect(client.conversation).toBe(conversation);
		},
		{ timeout: 15_000 },
	);
	await client.caughtUp();
}

/** Wait until no client is on `sessionId`, as the daemon has it, and it is `activity`. */
async function detached(harness: DaemonHarness, sessionId: string, activity: "idle" | "running"): Promise<void> {
	await vi.waitFor(
		() =>
			expect(harness.workers.runtimeStates("ws").get(sessionId)).toEqual({
				runtimeState: "detached",
				runtimeActivity: activity,
			}),
		WAIT,
	);
}

/** The `changed` catalogs `client` was told to refetch, from now on. */
function changedCatalogs(client: ProtocolClient): string[] {
	const catalogs: string[] = [];
	client.onFrame((frame: HostFrame) => {
		if (frame.type === "changed") catalogs.push(frame.catalog);
	});
	return catalogs;
}

/** A turn whose model call lasts until it is aborted, or the test answers it. */
interface HeldTurn {
	readonly client: ProtocolClient;
	readonly sessionId: string;
	/** The abort signal of the turn's model call. */
	readonly signal: AbortSignal;
	readonly answer: (text: string) => void;
}

/**
 * A worker hosts `sessionId`, whose close after the TTL hangs in an extension
 * until `releaseShutdowns`, and `count` conversations beside it that each run
 * a turn. The close went out; `retire` has its time limit pass.
 */
async function hangingClose(count: number) {
	const harness = await createDaemonHarness({
		detachedRuntimeTtlMs: 300,
		workerExtensions: [HELD_SHUTDOWN_EXTENSION_PATH],
	});
	cleanups.push(() => harness.dispose());
	const calls: Array<Pick<HeldTurn, "signal" | "answer">> = [];
	harness.faux.setResponses(
		Array.from(
			{ length: count },
			(): FauxResponseFactory => (_context, options) => {
				if (!options?.signal) throw new Error("A turn's model call has no abort signal");
				const reply = Promise.withResolvers<AssistantMessage>();
				const answer = (text: string) => reply.resolve(fauxAssistantMessage(text));
				options.signal.addEventListener("abort", () => answer("aborted"), { once: true });
				calls.push({ signal: options.signal, answer });
				return reply.promise;
			},
		),
	);
	const tui = await harness.connect("tui");
	const open = (target: ConversationOpenRequest["target"]) =>
		openTui(tui, { target, spawn: spawnOptions(harness.workspacePath), clientKey: "tui-1" });
	const stuck = await open({ kind: "new" });
	const sessionId = stuck.opened.sessionId;
	const neighbours: Array<Awaited<ReturnType<typeof open>>> = [];
	for (let index = 0; index < count; index++) neighbours.push(await open({ kind: "new" }));
	const [worker] = harness.workers.list();
	expect(worker?.sessionIds).toEqual([sessionId, ...neighbours.map(({ opened }) => opened.sessionId)]);
	const releaseShutdowns = holdShutdowns();
	cleanups.push(async () => {
		releaseShutdowns();
		for (const call of calls) call.answer("the test ended");
	});
	// One turn after the other, so each model call is matched to its conversation.
	const turns: HeldTurn[] = [];
	for (const { opened, client } of neighbours) {
		await client.prompt("take your time");
		await vi.waitFor(() => expect(calls).toHaveLength(turns.length + 1), { timeout: 10_000 });
		turns.push({ client, sessionId: opened.sessionId, ...calls[turns.length] });
	}

	// The retention timer and the limits run on a fake clock; sockets stay real.
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
	await stuck.client.stop();
	await vi.waitFor(
		() =>
			expect(harness.audit()).toContainEqual(
				expect.objectContaining({
					type: "worker_close",
					details: expect.objectContaining({ sessionId, reason: "retention", force: false }),
				}),
			),
		{ timeout: 10_000 },
	);
	const retire = async () => {
		await vi.advanceTimersByTimeAsync(WORKER_CLOSE_TIMEOUT_MS);
		expect(harness.workers.list()).toMatchObject([{ workerId: worker?.workerId, state: "retiring" }]);
		await vi.waitFor(() =>
			expect(harness.audit()).toContainEqual(
				expect.objectContaining({
					type: "worker_stop",
					details: expect.objectContaining({ workerId: worker?.workerId, reason: "retention", force: true }),
				}),
			),
		);
	};
	return { harness, open, worker, sessionId, turns, retire, releaseShutdowns };
}

describe("conversations TUIs open in workers", () => {
	it("isolates commands in six simultaneous terminal sessions and keeps the opener's environment on reattach", async () => {
		const harness = await startHarness();
		const ids = Array.from({ length: 6 }, (_, i) => `terminal-${i}`);
		const open = async (id: string, sessionId?: string) =>
			openTui(await harness.connect("tui"), {
				target: sessionId ? { kind: "session", sessionId } : { kind: "new" },
				spawn: spawnOptions(harness.workspacePath, {
					env: { WT_SESSION: id, TERM_SESSION_ID: `mac-${id}`, ITERM_SESSION_ID: `it-${id}` },
					config: { noExtensions: true },
				}),
				clientKey: id,
			});
		const clients = await Promise.all(ids.map((id) => open(id)));
		expect((await harness.status()).workers).toHaveLength(1);
		expect(clients.filter((x) => x.opened.spawned)).toHaveLength(1);
		const run = async (client: ProtocolClient, id: string) => {
			const result = await client.intent("bash", {
				command: 'printf "%s|%s|%s" "$WT_SESSION" "$TERM_SESSION_ID" "$ITERM_SESSION_ID"',
			});
			expect(result.result).toMatchObject({ exitCode: 0, output: `${id}|mac-${id}|it-${id}` });
		};
		await Promise.all(clients.map(({ client }, i) => run(client, ids[i]!)));
		const attached = await open("different", clients[0]!.opened.sessionId);
		await run(attached.client, ids[0]!);
		const running = clients[0]!.client.intent("bash", { command: "sleep 5" });
		await vi.waitFor(() => expect(clients[0]!.client.live.values.has("bash")).toBe(true));
		await Promise.all([clients[0]!.client.intent("abort_bash", {}), run(clients[1]!.client, ids[1]!)]);
		expect((await running).result?.cancelled).toBe(true);
	}, 30000);

	it("keeps six concurrent faux-provider turns on their own logs in one worker", async () => {
		const harness = await startHarness();
		const inputs = Array.from({ length: 6 }, (_, i) => `isolated-turn-${i}`);
		harness.faux.setResponses(inputs.map(() => fauxAssistantMessage("done")));
		const opened = await Promise.all(
			inputs.map(async (clientKey) =>
				openTui(await harness.connect("tui"), {
					clientKey,
					target: { kind: "new" },
					spawn: spawnOptions(harness.workspacePath),
				}),
			),
		);
		expect((await harness.status()).workers).toHaveLength(1);
		await Promise.all(opened.map(({ client }, i) => client.promptAndWait(inputs[i]!)));
		for (const [i, { client }] of opened.entries()) {
			expect(assistantTexts(client)).toEqual(["done"]);
			expect(inputs.filter((input) => JSON.stringify(client.state.entries).includes(input))).toEqual([inputs[i]]);
		}
	}, 30000);

	forDaemon("serves and persists a new TUI conversation on the local profile", async (harness, spawn) => {
		harness.faux.setResponses([fauxAssistantMessage("hello from the TUI's worker")]);
		const tui = await connectHeadlessTui(harness);
		const { opened, client } = await openTui(tui, { target: { kind: "new" }, spawn, clientKey: "tui-1" });
		expect(opened).toMatchObject({ selection: "created", workspaceName: "ws", spawned: true, ignoredOptions: [] });
		expect(client.conversation).toBe(opened.sessionId);

		await client.promptAndWait("hi");
		expect(assistantTexts(client)).toEqual(["hello from the TUI's worker"]);
		// The worker wrote the stored log the daemon created.
		const stored = await SessionManager.findForResume(getDefaultSessionDirPath(harness.agentDir), opened.sessionId);
		expect(stored?.sessionId).toBe(opened.sessionId);
		expect((await harness.status()).workers).toEqual([
			expect.objectContaining({
				origin: "tui",
				state: "live",
				workspaceName: "ws",
				sessionIds: [opened.sessionId],
				clients: { local: 1, remote: 0 },
			}),
		]);
		expect(harness.audit()).toContainEqual(
			expect.objectContaining({
				type: "relay_opened",
				success: true,
				details: expect.objectContaining({ client: "tui", sessionId: opened.sessionId }),
			}),
		);

		// The TUI left: the worker stays, detached.
		await client.stop();
		await expect.poll(async () => (await harness.status()).workers[0]?.clients.local, { timeout: 10_000 }).toBe(0);
		expect((await harness.status()).workers).toHaveLength(1);
	});

	it("resolves a stored conversation from its summary and leaves transcript loading to its worker", async () => {
		const harness = await startHarness();
		const sessionDir = join(harness.agentDir, "custom-sessions");
		const manager = await SessionManager.create(harness.workspacePath, sessionDir);
		const sessionId = manager.getSessionId();
		try {
			await manager.logWriter.appendMessage({ role: "user", content: "stored conversation", timestamp: 1 });
		} finally {
			await manager.closePersistence();
		}
		const readOnly = vi.spyOn(SessionManager, "openReadOnly");
		const tui = await harness.connect("tui");
		const { opened, client } = await openTui(tui, {
			target: { kind: "session", sessionId, sessionDir },
			spawn: spawnOptions(harness.workspacePath),
			clientKey: "tui-1",
		});

		expect(opened).toMatchObject({ selection: "resumed", workspaceName: "ws", sessionId });
		expect(client.state.entries).toContainEqual(
			expect.objectContaining({
				type: "message",
				payload: expect.objectContaining({ message: expect.objectContaining({ content: "stored conversation" }) }),
			}),
		);
		expect(readOnly).not.toHaveBeenCalled();
	}, 60_000);

	forDaemon("tells its TUI the host shut down when the daemon stops", async (harness, spawn) => {
		const tui = await connectHeadlessTui(harness);
		const { client } = await openTui(tui, { target: { kind: "new" }, spawn, clientKey: "tui-1" });
		const frames: HostFrame[] = [];
		client.onFrame((frame) => frames.push(frame));
		expect(await harness.shutdown()).toBe(0);
		// The client stops at the subscription's end, before the connection's `fatal{host_shutdown}`.
		await vi.waitFor(
			() => expect(frames).toContainEqual(expect.objectContaining({ type: "ended", reason: "shutdown" })),
			{ timeout: 10_000 },
		);
	});

	forDaemon("applies a second TUI's session options and names ignored spawn options", async (harness, spawn) => {
		const first = await connectHeadlessTui(harness);
		const opener = await openTui(first, {
			target: { kind: "new" },
			spawn: { ...spawn, config: { tools: ["read", "bash"] } },
			clientKey: "tui-1",
		});
		expect(opener.client.state.planning?.mode ?? "build").toBe("build");

		const second = await connectHeadlessTui(harness);
		const attached = await openTui(second, {
			target: { kind: "session", sessionId: opener.opened.sessionId },
			spawn: { ...spawn, config: { tools: ["read"], trust: true }, session: { plan: true } },
			clientKey: "tui-2",
		});
		expect(attached.opened).toMatchObject({
			sessionId: opener.opened.sessionId,
			selection: "resumed",
			spawned: false,
			ignoredOptions: ["trust", "tools"],
		});
		expect(openNotices(attached.opened)).toEqual([
			"The conversation was already running; it keeps its own --approve/--no-approve, --tools.",
		]);
		// The second TUI's plan mode applied once it attached; the first TUI sees it too.
		await vi.waitFor(() => expect(attached.client.state.planning?.mode).toBe("plan"), { timeout: 10_000 });
		await vi.waitFor(() => expect(opener.client.state.planning?.mode).toBe("plan"), { timeout: 10_000 });
		const [worker] = (await harness.status()).workers;
		expect(worker).toMatchObject({ sessionIds: [opener.opened.sessionId], clients: { local: 2, remote: 0 } });
	});

	forDaemon("renames a sibling only after detach and resumes its transcript", async (harness, spawn) => {
		harness.faux.setResponses([fauxAssistantMessage("first reply")]);
		const first = await openTui(await connectHeadlessTui(harness), {
			target: { kind: "new" },
			spawn,
			clientKey: "tui-1",
		});
		const { sessionId } = first.opened;
		await first.client.promptAndWait("first question");
		const tui = await connectHeadlessTui(harness);
		const sibling = await openTui(tui, { target: { kind: "new" }, spawn, clientKey: "tui-2" });
		expect(sibling.opened.spawned).toBe(false);
		const rename = () => sibling.client.intent("set_session_name", { sessionId, name: "Renamed" });
		await expect(rename()).rejects.toMatchObject({
			reason: { code: "unavailable", message: expect.stringContaining("is in use") },
		});

		await first.client.stop();
		await expect
			.poll(async () => (await harness.status()).workers, { timeout: 10_000 })
			.toMatchObject([{ sessionIds: [sessionId, sibling.opened.sessionId], clients: { local: 1 } }]);
		await rename();
		const resumed = await openTui(await connectHeadlessTui(harness), {
			target: { kind: "session", sessionId },
			spawn,
			clientKey: "tui-3",
		});
		expect(resumed.opened).toMatchObject({ selection: "resumed", sessionId });
		expect(resumed.client.state.name).toBe("Renamed");
		expect(JSON.stringify(resumed.client.state.entries)).toContain("first question");
		expect(assistantTexts(resumed.client)).toEqual(["first reply"]);
	});

	forDaemon("lets only a TUI open a conversation, with absolute paths", async (harness, spawn) => {
		const request = { target: { kind: "new" as const }, spawn, clientKey: "c" };
		expect(await harness.control.request({ type: "conversation_open", ...request })).toMatchObject({
			type: "error",
			code: "forbidden",
		});
		const tui = await harness.connect("tui");
		await expect(
			openDaemonConversation(tui, {
				...request,
				spawn: { ...spawn, config: { extensions: ["./relative.ts"] } },
			}),
		).rejects.toMatchObject({ code: "invalid_request" });
		await expect(
			openDaemonConversation(tui, { ...request, spawn: { ...spawn, cwd: "relative/cwd" } }),
		).rejects.toThrow(DaemonConversationOpenError);
		expect((await harness.status()).workers).toEqual([]);
	});

	it("finds the workspace of the working directory, and registers one no workspace contains (D17)", async () => {
		const harness = await startHarness();
		const tui = await harness.connect("tui");
		const nested = join(harness.workspacePath, "packages", "app");
		mkdirSync(nested, { recursive: true });
		const inside = await openDaemonConversation(tui, {
			target: { kind: "new" },
			spawn: spawnOptions(nested),
			clientKey: "tui-1",
		});
		cleanups.push(() => inside.transport.close() as Promise<void>);
		expect(inside.opened.workspaceName).toBe("ws");

		const outside = realpathSync.native(mkdtempSync(join(tmpdir(), "volt-tui-open-")));
		cleanups.push(async () => rmSync(outside, { recursive: true, force: true }));
		const registered = await openDaemonConversation(tui, {
			target: { kind: "new" },
			spawn: spawnOptions(outside),
			clientKey: "tui-1",
		});
		cleanups.push(() => registered.transport.close() as Promise<void>);
		expect(registered.opened.workspaceName).toBe(basename(outside));
		const again = await openDaemonConversation(tui, {
			target: { kind: "new" },
			spawn: spawnOptions(outside),
			clientKey: "tui-1",
		});
		cleanups.push(() => again.transport.close() as Promise<void>);
		expect(again.opened.workspaceName).toBe(basename(outside));
		expect((await harness.status()).workspaces).toEqual(
			expect.arrayContaining([expect.objectContaining({ name: basename(outside), path: outside })]),
		);
		expect(
			harness
				.audit()
				.filter((event) => event.type === "workspace_registered" && event.details?.source === "tui_open"),
		).toEqual([expect.objectContaining({ workspace: basename(outside), success: true })]);
	}, 60_000);

	it("follows a structural move by reconnecting through the daemon: the target opens in the TUI's worker (D1, D11)", async () => {
		const harness = await startHarness();
		harness.faux.setResponses([fauxAssistantMessage("first reply")]);
		const tui = await harness.connect("tui");
		const spawn = spawnOptions(harness.workspacePath);
		const connector = new TestDaemonConnector(tui, { kind: "new" }, spawn, "tui-1");
		const client = await connectThrough(connector);
		cleanups.push(() => client.stop());
		await client.promptAndWait("first question");
		const source = client.conversation;

		const target = (await client.intent("new_session", {})).conversation;
		await shows(client, target);
		// The same TUI's options give the same compatibility key: the target opens beside its source.
		expect(connector.opened.map((opened) => [opened.sessionId, opened.spawned])).toEqual([
			[source, true],
			[target, false],
		]);
		const [worker, ...others] = (await harness.status()).workers;
		expect(others).toEqual([]);
		expect(worker).toMatchObject({ sessionIds: [source, target], clients: { local: 1, remote: 0 } });
		await vi.waitFor(() =>
			expect(harness.audit()).toContainEqual(
				expect.objectContaining({
					type: "worker_open",
					success: true,
					details: expect.objectContaining({ workerId: worker?.workerId, sessionId: target }),
				}),
			),
		);

		// A phone's open never joins a TUI's worker: its compatibility key differs.
		const phone = await harness.openWorker(await harness.createSession());
		expect(phone.outcome).toBe("spawned");
		expect(phone.worker.workerId).not.toBe(worker?.workerId);
	}, 60_000);

	forDaemon(
		"shares up to six conversations per compatible worker (D11)",
		async (harness, base) => {
			const tui = await connectHeadlessTui(harness);
			const spawn = { ...base, env: { ...base.env, VOLT_TEST_TERMINAL: "a" } };
			const opened: ConversationOpened[] = [];
			for (let index = 0; index < 7; index++) {
				opened.push((await openTui(tui, { target: { kind: "new" }, spawn, clientKey: "tui-1" })).opened);
			}
			// Six top-level conversations fill a worker; the seventh spawns beside it.
			expect(opened.map((open) => [open.spawned, open.ignoredOptions])).toEqual([
				[true, []],
				[false, []],
				[false, []],
				[false, []],
				[false, []],
				[false, []],
				[true, []],
			]);
			expect((await harness.status()).workers.map((worker) => worker.sessionIds)).toEqual([
				opened.slice(0, 6).map((open) => open.sessionId),
				[opened[6]?.sessionId],
			]);

			// Another terminal's environment, or other spawn-only options, never share a worker.
			const terminal = await openTui(tui, {
				target: { kind: "new" },
				spawn: { ...base, env: { ...base.env, VOLT_TEST_TERMINAL: "b" } },
				clientKey: "tui-2",
			});
			const tools = await openTui(tui, {
				target: { kind: "new" },
				spawn: { ...spawn, config: { tools: ["read"] } },
				clientKey: "tui-1",
			});
			expect([terminal.opened.spawned, tools.opened.spawned]).toEqual([true, true]);
			expect((await harness.status()).workers).toHaveLength(4);
		},
		{ timeoutMs: 180_000 },
	);

	it("lets a TUI resume a detached session now, but print only after the worker closes it (#2034)", async () => {
		const harness = await startHarness();
		const spawn = spawnOptions(harness.workspacePath);
		const first = await openTui(await harness.connect("tui"), { target: { kind: "new" }, spawn, clientKey: "tui-1" });
		const { sessionId } = first.opened;
		const worker = harness.workers.host("ws", sessionId);
		expect(worker).toBeDefined();
		harness.faux.setResponses([fauxAssistantMessage("first reply")]);
		await first.client.promptAndWait("remember marker2034");
		await first.client.stop();
		await detached(harness, sessionId, "idle");

		const dirs = {
			root: dirname(harness.agentDir),
			agentDir: harness.agentDir,
			projectDir: harness.workspacePath,
			sessionDir: getDefaultSessionDirPath(harness.agentDir),
		};
		const matches = await SessionManager.search(dirs.projectDir, "marker2034", dirs.sessionDir);
		expect(matches.map((session) => session.id)).toEqual([sessionId]);
		const print = () => runCli(["-p", "--session", sessionId, "check"], { dirs, captureStdout: true });
		const locked = await print();
		expect(locked).toMatchObject({ code: 1, stdout: "" });
		expect(locked.stderr).toContain("Retry once that process closes the session.");
		expect(locked.stderr).toContain(
			`volt --session ${sessionId} to continue now, or select it in volt -r if listed.`,
		);
		expect(locked.stderr).toContain("30 minutes after everyone leaves and all work ends");

		const resumed = await openTui(await harness.connect("tui"), {
			target: { kind: "session", sessionId },
			spawn,
			clientKey: "tui-2",
		});
		expect(resumed.opened).toMatchObject({ sessionId, selection: "resumed", spawned: false });
		expect(harness.workers.host("ws", sessionId)).toEqual(worker);
		expect(JSON.stringify(resumed.client.state.entries)).toContain("remember marker2034");
		expect(assistantTexts(resumed.client)).toEqual(["first reply"]);
		harness.faux.setResponses([fauxAssistantMessage("still here")]);
		await resumed.client.promptAndWait("still there?");
		expect(assistantTexts(resumed.client)).toEqual(["first reply", "still here"]);

		// Only shorten the final idle period, so the first print never races expiry.
		harness.services.state.updateSettings({ detachedRuntimeTtlMs: 400 });
		await resumed.client.stop();
		await vi.waitFor(() => expect(harness.workers.hosts("ws", sessionId)).toBe(false), WAIT);
		harness.faux.setResponses([fauxAssistantMessage("print reply")]);
		const retried = await print();
		expect(retried.code, retried.stderr).toBe(0);
		expect(retried.stdout.trim()).toBe("print reply");
	}, 60_000);

	forDaemon(
		"expires detached sessions and retires the empty worker (D11)",
		async (harness, spawn) => {
			harness.faux.setResponses([fauxAssistantMessage("still here")]);
			const tui = await connectHeadlessTui(harness);
			const first = await openTui(tui, { target: { kind: "new" }, spawn, clientKey: "tui-1" });
			const second = await openTui(tui, { target: { kind: "new" }, spawn, clientKey: "tui-1" });
			expect(second.opened.spawned).toBe(false);
			const [worker] = (await harness.status()).workers;
			expect(worker?.sessionIds).toEqual([first.opened.sessionId, second.opened.sessionId]);

			// The second conversation's client left: it closes after the TTL, and the first serves on.
			await second.client.stop();
			await expect
				.poll(async () => (await harness.status()).workers.map((candidate) => candidate.sessionIds), {
					timeout: 15_000,
				})
				.toEqual([[first.opened.sessionId]]);
			// The audit log is appended after the registry dropped the conversation.
			await vi.waitFor(() =>
				expect(harness.audit()).toContainEqual(
					expect.objectContaining({
						type: "worker_close",
						success: true,
						details: expect.objectContaining({ sessionId: second.opened.sessionId, reason: "retention" }),
					}),
				),
			);
			await first.client.promptAndWait("hi");
			expect(assistantTexts(first.client)).toEqual(["still here"]);

			// Its log is free again: reopening it opens it beside the first once more.
			const reopened = await openTui(tui, {
				target: { kind: "session", sessionId: second.opened.sessionId },
				spawn,
				clientKey: "tui-1",
			});
			expect(reopened.opened).toMatchObject({ selection: "resumed", spawned: false });
			expect((await harness.status()).workers.map((candidate) => candidate.workerId)).toEqual([worker?.workerId]);

			// Every client left: the worker hosts nothing after the TTL, and retires.
			await first.client.stop();
			await reopened.client.stop();
			await expect.poll(async () => (await harness.status()).workers, { timeout: 15_000 }).toEqual([]);
			await vi.waitFor(() =>
				expect(harness.audit()).toContainEqual(
					expect.objectContaining({
						type: "worker_stop",
						details: expect.objectContaining({ workerId: worker?.workerId, reason: "retention", force: false }),
					}),
				),
			);
		},
		{ detachedRuntimeTtlMs: 300 },
	);

	it("opens a conversation again whose close after the TTL hangs: its worker is retired, and its neighbour's running turn still finishes (#1490)", async () => {
		const { harness, open, worker, sessionId, turns, retire, releaseShutdowns } = await hangingClose(1);
		const [neighbour] = turns;
		const reopening = open({ kind: "session", sessionId });
		// A failure before it is awaited below is that assertion's to report.
		reopening.catch(() => undefined);

		await retire();
		// The neighbour's turn may still finish.
		await vi.advanceTimersByTimeAsync(30_000);
		neighbour.answer("finished in time");
		await vi.waitFor(() => expect(assistantTexts(neighbour.client)).toEqual(["finished in time"]), {
			timeout: 10_000,
		});

		// The worker exits although its conversations still hang. Once it is gone the clock is no longer
		// advanced in steps, so its replacement meets no limit.
		const retired = () => harness.workers.list().every((candidate) => candidate.workerId !== worker?.workerId);
		await vi.waitFor(
			async () => {
				if (!retired()) await vi.advanceTimersByTimeAsync(5_000);
				expect(retired()).toBe(true);
			},
			{ timeout: 15_000 },
		);
		// A worker process frees the log's lock by exiting. This one runs in the test's process, and holds it
		// until the handler settles.
		releaseShutdowns();
		const reopened = await reopening;
		expect(reopened.opened).toMatchObject({ sessionId, selection: "resumed", spawned: true });
		const hosts = harness.workers.list().filter((candidate) => candidate.sessionIds.includes(sessionId));
		expect(hosts).toHaveLength(1);
		expect(hosts[0]?.workerId).not.toBe(worker?.workerId);
	}, 60_000);

	it("stops the turn of a conversation that loses its authority at once while its worker retires for another, whose neighbour's turn still finishes (#1495)", async () => {
		const { harness, turns, retire, releaseShutdowns } = await hangingClose(2);
		const [lost, neighbour] = turns;
		await retire();
		expect(turns.map(({ signal }) => signal.aborted)).toEqual([false, false]);

		const closing = harness.workers.closeConversation("ws", lost.sessionId, "authority");
		await vi.waitFor(() => expect(lost.signal.aborted).toBe(true), { timeout: 10_000 });
		// Not the 60 s cap, which stops every turn: the neighbour's runs on.
		await vi.advanceTimersByTimeAsync(30_000);
		expect(neighbour.signal.aborted).toBe(false);
		neighbour.answer("finished in time");
		await vi.waitFor(() => expect(assistantTexts(neighbour.client)).toEqual(["finished in time"]), {
			timeout: 10_000,
		});

		releaseShutdowns();
		await closing;
		expect(harness.workers.hosts("ws", lost.sessionId)).toBe(false);
	}, 60_000);

	it("stops every turn of a worker at once when its workspace is fenced while it retires for another reason (#1495)", async () => {
		const { harness, turns, retire, releaseShutdowns } = await hangingClose(2);
		await retire();
		expect(turns.map(({ signal }) => signal.aborted)).toEqual([false, false]);

		const fence = harness.workers.fenceWorkspace("ws", { all: true });
		// The wait is shorter than the 60 s cap, which would stop them too.
		await vi.waitFor(() => expect(turns.map(({ signal }) => signal.aborted)).toEqual([true, true]), {
			timeout: 10_000,
		});

		releaseShutdowns();
		await fence;
		expect(harness.workers.list()).toEqual([]);
	}, 60_000);

	it("closes one conversation without the option to refuse and leaves its neighbour attached (D11)", async () => {
		const harness = await startHarness();
		harness.faux.setResponses([fauxAssistantMessage("unaffected")]);
		const tui = await harness.connect("tui");
		const spawn = spawnOptions(harness.workspacePath);
		const first = await openTui(tui, { target: { kind: "new" }, spawn, clientKey: "tui-1" });
		const second = await openTui(tui, { target: { kind: "new" }, spawn, clientKey: "tui-1" });
		const ended = Promise.withResolvers<void>();
		second.client.onChange((change) => {
			if (change === undefined || change.type === "ended") ended.resolve();
		});
		await harness.workers.closeConversation("ws", second.opened.sessionId, "authority");
		await ended.promise;
		expect((await harness.status()).workers).toEqual([
			expect.objectContaining({ sessionIds: [first.opened.sessionId], clients: { local: 1, remote: 0 } }),
		]);
		await first.client.promptAndWait("still there?");
		expect(assistantTexts(first.client)).toEqual(["unaffected"]);
	}, 60_000);

	it("keeps a --no-session conversation in its worker's memory, for its opener only, and retires the worker once it left (D15)", async () => {
		const harness = await startHarness();
		harness.faux.setResponses([fauxAssistantMessage("remembered nowhere")]);
		const tui = await harness.connect("tui");
		const connector = new TestDaemonConnector(
			tui,
			{ kind: "new" },
			spawnOptions(harness.workspacePath, { persist: false }),
			"tui-1",
		);
		const client = await connectThrough(connector);
		cleanups.push(() => client.stop());
		await client.promptAndWait("hi");
		const startup = client.conversation ?? "";
		expect(await SessionManager.findForResume(getDefaultSessionDirPath(harness.agentDir), startup)).toBeUndefined();

		// Another TUI, or a phone, never reaches it.
		const other = await harness.connect("tui");
		await expect(
			openDaemonConversation(other, {
				target: { kind: "session", sessionId: startup },
				spawn: spawnOptions(harness.workspacePath),
				clientKey: "tui-2",
			}),
		).rejects.toMatchObject({ code: "conversation_in_use" });
		await expect(
			harness.workers.open(
				{ workspaceName: "ws", workspaceGeneration: harness.generation(), sessionId: startup },
				{
					compatibility: PHONE_COMPATIBILITY,
					prepare: () => Promise.reject(new Error("unused")),
					attach: () => undefined,
				},
			),
		).rejects.toBeInstanceOf(WorkerOpenError);

		// A move of an in-memory conversation stays in its worker: the target exists nowhere else.
		const target = (await client.intent("new_session", {})).conversation;
		await shows(client, target);
		expect((await harness.status()).workers).toEqual([
			expect.objectContaining({ sessionIds: [startup, target], clients: { local: 1, remote: 0 } }),
		]);

		await client.stop();
		await expect.poll(async () => (await harness.status()).workers, { timeout: 30_000 }).toEqual([]);
	}, 60_000);

	it("builds the conversation from the TUI's spawn options: -e extensions, registerFlag values, and its trust", async () => {
		const harness = await startHarness();
		const project = join(harness.workspacePath, "trusted");
		mkdirSync(join(project, ".volt"), { recursive: true });
		writeFileSync(join(project, ".volt", "settings.json"), `${JSON.stringify({ images: { blockImages: true } })}\n`);
		const tui = await harness.connect("tui");
		const trusted = await openTui(tui, {
			target: { kind: "new" },
			spawn: spawnOptions(project, {
				config: {
					trust: true,
					extensions: [SPAWN_FLAG_EXTENSION_PATH],
					flags: { "spawn-flag": "from the TUI" },
				},
			}),
			clientKey: "tui-1",
		});
		await vi.waitFor(() => expect(spawnFlagRecord().get(trusted.opened.sessionId)).toBe("from the TUI"), {
			timeout: 10_000,
		});
		expect(await trusted.client.query("settings")).toMatchObject({ blockImages: true });

		// Without the TUI's trust, the project's settings are not read (nothing saved trusts it).
		const untrusted = await openTui(tui, {
			target: { kind: "new" },
			spawn: spawnOptions(project, { config: { trust: false } }),
			clientKey: "tui-1",
		});
		expect(await untrusted.client.query("settings")).toMatchObject({ blockImages: false });
		expect(spawnFlagRecord().has(untrusted.opened.sessionId)).toBe(false);
	}, 60_000);

	it("reloads the settings and credentials other processes write (D12)", async () => {
		// Anthropic's models are available only once a login reaches auth.json.
		vi.stubEnv("ANTHROPIC_API_KEY", "");
		vi.stubEnv("ANTHROPIC_OAUTH_TOKEN", "");
		const harness = await startHarness();
		const tui = await harness.connect("tui");
		const { client } = await openTui(tui, {
			target: { kind: "new" },
			spawn: spawnOptions(harness.workspacePath),
			clientKey: "tui-1",
		});
		const catalogs = changedCatalogs(client);
		expect(await client.query("settings")).toMatchObject({ blockImages: false });

		const settingsPath = join(harness.agentDir, "settings.json");
		const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
		writeFileSync(settingsPath, `${JSON.stringify({ ...settings, images: { blockImages: true } })}\n`);
		await vi.waitFor(() => expect(catalogs).toContain("settings"), { timeout: 10_000 });
		expect(await client.query("settings")).toMatchObject({ blockImages: true });

		// A login in another process.
		AuthStorage.create(join(harness.agentDir, "auth.json")).set("anthropic", { type: "api_key", key: "sk-test" });
		await vi.waitFor(() => expect(catalogs).toContain("models"), { timeout: 10_000 });
		// The reloaded catalog keeps the extension's provider: the conversation still runs.
		harness.faux.setResponses([fauxAssistantMessage("after the login")]);
		await client.promptAndWait("still there?");
		expect(assistantTexts(client)).toContain("after the login");
	}, 60_000);

	it("does not reload settings a project wrote once it holds what needs trust it was never given", async () => {
		const harness = await startHarness();
		const project = join(harness.workspacePath, "plain");
		mkdirSync(project);
		const tui = await harness.connect("tui");
		// Nothing in the project needs trust as it opens: its settings would be read.
		const { client } = await openTui(tui, {
			target: { kind: "new" },
			spawn: spawnOptions(project),
			clientKey: "tui-1",
		});
		const catalogs = changedCatalogs(client);
		mkdirSync(join(project, ".volt"));
		writeFileSync(join(project, ".volt", "settings.json"), `${JSON.stringify({ images: { blockImages: true } })}\n`);
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		expect(catalogs).not.toContain("settings");
		expect(await client.query("settings")).toMatchObject({ blockImages: false });
	}, 60_000);

	it("asks before registering a home directory, or one containing the agent directory, and registers it shared or local (D17)", async () => {
		const harness = await startHarness();
		const tui = await harness.connect("tui");
		// The TUI's home directory: a fresh one, so nothing of the host's is registered.
		const home = realpathSync.native(mkdtempSync(join(tmpdir(), "volt-tui-home-")));
		cleanups.push(async () => rmSync(home, { recursive: true, force: true }));
		const request = (cwd: string): ConversationOpenRequest => ({
			target: { kind: "new" },
			spawn: spawnOptions(cwd, { env: { HOME: home } }),
			clientKey: "tui-1",
		});
		const workspaceOf = async (path: string) =>
			(await harness.status()).workspaces.find((workspace) => workspace.path === path);

		const refused = openDaemonConversation(tui, request(home));
		await expect(refused).rejects.toBeInstanceOf(WorkspaceConfirmationRequiredError);
		await expect(refused).rejects.toMatchObject({ directory: home, reason: "home" });
		expect(await workspaceOf(home)).toBeUndefined();
		expect((await harness.status()).workers).toEqual([]);

		// A project in the home directory is not sensitive: it registers as before.
		const project = join(home, "project");
		mkdirSync(project);
		const opened = await openDaemonConversation(tui, request(project));
		cleanups.push(() => opened.transport.close() as Promise<void>);
		expect(await workspaceOf(project)).toEqual({ name: "project", path: project });

		// Asked, the user shares the home directory.
		const shared = await openDaemonConversation(tui, { ...request(home), workspaceRegistration: "shared" });
		cleanups.push(() => shared.transport.close() as Promise<void>);
		expect(await workspaceOf(home)).toEqual({ name: basename(home), path: home });

		// The harness's root holds its agent directory: registered local to this host when the user keeps it.
		const root = realpathSync.native(join(harness.agentDir, ".."));
		await expect(openDaemonConversation(tui, request(root))).rejects.toMatchObject({
			directory: root,
			reason: "contains_agent_dir",
		});
		const local = await openDaemonConversation(tui, { ...request(root), workspaceRegistration: "local" });
		cleanups.push(() => local.transport.close() as Promise<void>);
		expect(local.opened.localOnly).toBe(true);
		expect(await workspaceOf(root)).toEqual({ name: local.opened.workspaceName, path: root, localOnly: true });
		expect(
			harness
				.audit()
				.filter((event) => event.type === "workspace_registered" && event.details?.source === "tui_open"),
		).toEqual([
			expect.objectContaining({ details: expect.objectContaining({ path: project, visibility: "shared" }) }),
			expect.objectContaining({ details: expect.objectContaining({ path: home, visibility: "shared" }) }),
			expect.objectContaining({ details: expect.objectContaining({ path: root, visibility: "local" }) }),
		]);
	}, 60_000);
});

describe("renaming and deleting a conversation left in its worker (#1844)", () => {
	/** A TUI that asked "first question" in the conversation `left`, and is on a new one since. */
	async function leaveConversation(options: DaemonHarnessOptions = {}) {
		const harness = await createDaemonHarness(options);
		cleanups.push(() => harness.dispose());
		harness.faux.setResponses([fauxAssistantMessage("first reply")]);
		const tui = await harness.connect("tui");
		const connector = new TestDaemonConnector(tui, { kind: "new" }, spawnOptions(harness.workspacePath), "tui-1");
		const client = await connectThrough(connector);
		cleanups.push(() => client.stop());
		await client.promptAndWait("first question");
		const left = client.conversation;
		if (left === undefined) throw new Error("The TUI is on no conversation");
		await shows(client, (await client.intent("new_session", {})).conversation);
		await detached(harness, left, "idle");
		return { harness, client, left };
	}

	const rename = (client: ProtocolClient, sessionId: string) =>
		client.intent("set_session_name", { name: "Renamed at once", sessionId });
	const remove = (client: ProtocolClient, sessionId: string) => client.intent("delete_session", { sessionId });

	/** `sessionId` as the list of every folder's sessions shows it to `client`. */
	async function listed(client: ProtocolClient, sessionId: string) {
		const { sessions } = await client.query("sessions", { scope: "all" });
		return sessions.find((session) => session.sessionId === sessionId);
	}

	function recoveryCopies(harness: DaemonHarness): string[] {
		const directory = join(getDefaultSessionDirPath(harness.agentDir), "deleted-session-snapshots");
		return existsSync(directory) ? readdirSync(directory) : [];
	}

	/** The closes of `sessionId` the audit log holds, asked for or done. */
	function closesOf(harness: DaemonHarness, sessionId: string) {
		return harness.audit().filter(({ type, details }) => type === "worker_close" && details?.sessionId === sessionId);
	}

	/** Expect a rename and a delete of `sessionId` from `client` to be refused as it is in use, and to do nothing. */
	async function expectInUse(harness: DaemonHarness, client: ProtocolClient, sessionId: string): Promise<void> {
		const { sessionName } = (await listed(client, sessionId)) ?? {};
		for (const change of [rename, remove]) {
			await expect(change(client, sessionId)).rejects.toMatchObject({
				reason: { code: "unavailable", message: expect.stringContaining("is in use") },
			});
		}
		// The audit log is written in order: a close would be in it before the refusal.
		await vi.waitFor(
			() =>
				expect(harness.audit()).toContainEqual(
					expect.objectContaining({
						type: "worker_hosts",
						error: "claimed",
						details: expect.objectContaining({ sessionId, kind: "sibling" }),
					}),
				),
			WAIT,
		);
		expect(closesOf(harness, sessionId)).toEqual([]);
		expect(harness.workers.hosts("ws", sessionId)).toBe(true);
		const after = await listed(client, sessionId);
		expect(after).toBeDefined();
		expect(after?.sessionName).toBe(sessionName);
		expect(recoveryCopies(harness)).toEqual([]);
	}

	it("deletes it at the first try, with one recovery copy", async () => {
		const { harness, client, left } = await leaveConversation();
		const exported = vi.spyOn(SessionManager, "exportJsonlSnapshot");
		const { result } = await remove(client, left);
		expect(exported).toHaveBeenCalledTimes(1);
		expect(recoveryCopies(harness)).toHaveLength(result?.trashed ? 0 : 1);
		expect(await listed(client, left)).toBeUndefined();
		expect(await SessionManager.findForResume(getDefaultSessionDirPath(harness.agentDir), left)).toBeUndefined();
		expect(harness.workers.hosts("ws", left)).toBe(false);
	}, 60_000);

	it("renames it at the first try, and resumes it whole under the new name", async () => {
		const { client, left } = await leaveConversation();
		await rename(client, left);
		expect(await listed(client, left)).toMatchObject({ sessionName: "Renamed at once" });

		await shows(client, (await client.intent("switch_session", { sessionId: left })).conversation);
		expect(client.conversation).toBe(left);
		expect(client.state.name).toBe("Renamed at once");
		expect(JSON.stringify(client.state.entries)).toContain("first question");
		expect(assistantTexts(client)).toEqual(["first reply"]);
	}, 60_000);

	it("refuses one another terminal shows, which notices nothing", async () => {
		const { harness, client, left } = await leaveConversation();
		const other = await openTui(await harness.connect("tui"), {
			target: { kind: "session", sessionId: left },
			spawn: spawnOptions(harness.workspacePath),
			clientKey: "tui-2",
		});
		const frames: HostFrame[] = [];
		other.client.onFrame((frame) => frames.push(frame));

		await expectInUse(harness, client, left);
		harness.faux.setResponses([fauxAssistantMessage("still here")]);
		await other.client.promptAndWait("still there?");
		expect(assistantTexts(other.client)).toEqual(["first reply", "still here"]);
		expect(frames.filter((frame) => frame.type === "ended" || frame.type === "fatal")).toEqual([]);
	}, 60_000);

	it("refuses one a phone shows, which stays attached", async () => {
		const { harness, client, left } = await leaveConversation();
		const release = await harness.workers.open(
			{ workspaceName: "ws", workspaceGeneration: harness.generation(), sessionId: left },
			{
				compatibility: PHONE_COMPATIBILITY,
				prepare: () => Promise.reject(new Error("The conversation is open: nothing is prepared")),
				attach: (worker) => worker.attach("remote"),
			},
		);
		cleanups.push(async () => release());

		await expectInUse(harness, client, left);
		expect(harness.workers.runtimeStates("ws").get(left)?.runtimeState).toBe("attached");
		expect(harness.workers.list()).toMatchObject([{ clients: { local: 1, remote: 1 } }]);
	}, 60_000);

	it.each([
		{
			work: "a turn",
			// The conversation that runs the held model call.
			start: async (client: ProtocolClient, sessionId: string) => {
				await client.prompt("take your time");
				return sessionId;
			},
		},
		{
			work: "a subagent",
			start: async (client: ProtocolClient) => {
				const started = await client.intent("start_subagent", { agent: "researcher", prompt: "take your time" });
				const child = started.result?.conversation;
				if (child === undefined) throw new Error("No subagent started");
				return child;
			},
		},
	])(
		"refuses one in which $work runs, which goes on",
		async ({ start }) => {
			const { harness, client, left } = await leaveConversation();
			const calls: AbortSignal[] = [];
			const reply = Promise.withResolvers<AssistantMessage>();
			cleanups.push(async () => reply.resolve(fauxAssistantMessage("the test ended")));
			harness.faux.setResponses([
				(_context, options) => {
					if (options?.signal) calls.push(options.signal);
					return reply.promise;
				},
				fauxAssistantMessage("noted"),
			]);
			const worked = await openTui(await harness.connect("tui"), {
				target: { kind: "session", sessionId: left },
				spawn: spawnOptions(harness.workspacePath),
				clientKey: "tui-2",
			});
			const working = await start(worked.client, left);
			await vi.waitFor(() => expect(calls).toHaveLength(1), WAIT);
			await vi.waitFor(
				() => expect(harness.workers.runtimeStates("ws").get(left)?.runtimeActivity).toBe("running"),
				WAIT,
			);
			await worked.client.stop();
			await detached(harness, left, "running");

			await expectInUse(harness, client, left);
			expect(calls.map(({ aborted }) => aborted)).toEqual([false]);
			reply.resolve(fauxAssistantMessage("finished later"));
			const directory = getDefaultSessionDirPath(harness.agentDir);
			await vi.waitFor(async () => {
				const ref = await SessionManager.findForResume(directory, working);
				if (ref === undefined) throw new Error("The conversation is not stored");
				const log = await SessionManager.openReadOnly(ref);
				try {
					expect(JSON.stringify(log.getEntries())).toContain("finished later");
				} finally {
					await log.closePersistence();
				}
			}, WAIT);
		},
		60_000,
	);

	it("has its extensions receive session_shutdown once, before the change", async () => {
		const { harness, client, left } = await leaveConversation({ workerExtensions: [HELD_SHUTDOWN_EXTENSION_PATH] });
		const directory = getDefaultSessionDirPath(harness.agentDir);
		const release = holdShutdowns();
		cleanups.push(async () => release());
		const settled = vi.fn();
		const renaming = rename(client, left);
		void renaming.then(settled, settled);
		await vi.waitFor(() => expect(shutdownRecord()).toContain(left), WAIT);
		// Read from the store: the TUI's own queries wait behind its rename.
		const stored = await findSessionInfoById(directory, left);
		expect(stored?.id).toBe(left);
		expect(stored?.name).toBeUndefined();
		expect(settled).not.toHaveBeenCalled();

		release();
		await renaming;
		expect((await listed(client, left))?.sessionName).toBe("Renamed at once");
		expect(shutdownRecord().filter((sessionId) => sessionId === left)).toHaveLength(1);
	}, 60_000);

	it("refuses the change with a reason once it has not closed within 15 seconds, and makes it after it closed", async () => {
		const { harness, client, left } = await leaveConversation({ workerExtensions: [HELD_SHUTDOWN_EXTENSION_PATH] });
		const release = holdShutdowns();
		cleanups.push(async () => release());
		// The claim's deadline and its retries run on a fake clock; sockets stay real.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
		const claims = vi.spyOn(WorkerDaemonClient.prototype, "hosts");
		for (const change of [rename, remove]) {
			claims.mockClear();
			const settled = vi.fn();
			const refused = expect(change(client, left).finally(settled)).rejects.toMatchObject({
				reason: { code: "unavailable", message: expect.stringContaining("did not close within 15 seconds") },
			});
			// Its 15 seconds run once it asked the daemon for the conversation.
			await vi.waitFor(() => expect(claims).toHaveBeenCalled(), WAIT);
			await vi.advanceTimersByTimeAsync(10_000);
			expect(settled).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(5_000);
			await refused;
			expect(await listed(client, left)).toBeDefined();
			expect((await listed(client, left))?.sessionName).toBeUndefined();
		}
		expect(recoveryCopies(harness)).toEqual([]);

		release();
		await rename(client, left);
		expect((await listed(client, left))?.sessionName).toBe("Renamed at once");
		expect(shutdownRecord().filter((sessionId) => sessionId === left)).toHaveLength(1);
	}, 60_000);

	it("still refuses to delete another folder's, closing nothing, and renames a closed one no workspace has", async () => {
		const { harness, client } = await leaveConversation();
		const nested = join(harness.workspacePath, "packages");
		mkdirSync(nested);
		const other = await openTui(await harness.connect("tui"), {
			target: { kind: "new" },
			spawn: spawnOptions(nested),
			clientKey: "tui-2",
		});
		const { sessionId } = other.opened;
		await other.client.stop();
		await detached(harness, sessionId, "idle");
		await expect(remove(client, sessionId)).rejects.toMatchObject({ reason: { code: "invalid_input" } });
		expect(harness.workers.runtimeStates("ws").get(sessionId)?.runtimeState).toBe("detached");
		expect(closesOf(harness, sessionId)).toEqual([]);

		// No worker may claim a session outside its workspace: its log's lock alone decides.
		const outside = join(harness.agentDir, "..", "elsewhere");
		mkdirSync(outside);
		const manager = await SessionManager.create(outside, getDefaultSessionDir(harness.agentDir));
		const stored = manager.getSessionId();
		await manager.logWriter.appendMessage({ role: "user", content: "outside", timestamp: Date.now() });
		await manager.closePersistence();
		await rename(client, stored);
		expect(await listed(client, stored)).toMatchObject({ sessionName: "Renamed at once" });
	}, 60_000);
});
