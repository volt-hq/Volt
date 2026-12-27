/**
 * #1850: a terminal whose next conversation takes long to open says so, and
 * lets the user go back. It used to show the conversation it left, dead, for
 * up to 75 seconds while `volt -p` had the picked one open, and what was sent
 * meanwhile went to the conversation left when the wait failed.
 */

import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import type { HostPromptRequest, HostResponse, PlanningState } from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it, type MockInstance, vi } from "vitest";
import {
	type ConnectorOpenOptions,
	type ConnectorTarget,
	type ConversationConnector,
	ConversationUnavailableError,
	connectThrough,
	type OpenedConversation,
} from "../../../src/client/conversation-connector.ts";
import type { ProtocolClient } from "../../../src/client/protocol-client.ts";
import { ConversationLock } from "../../../src/core/conversation-log/conversation-lock.ts";
import type { ExtensionFactory } from "../../../src/core/extensions/index.ts";
import type { RpcTransport } from "../../../src/core/protocol/transport/transport.ts";
import { getDefaultSessionDirPath, SessionManager, type SessionReference } from "../../../src/core/session-manager.ts";
import { probeDaemon } from "../../../src/daemon/spawn.ts";
import type { CustomEditor } from "../../../src/modes/interactive/components/custom-editor.ts";
import { DaemonConnector } from "../../../src/modes/interactive/daemon-connector.ts";
import { OPEN_QUESTION_TYPING_GUARD_MS } from "../../../src/modes/interactive/interactive-mode.ts";
import type * as ToolsManager from "../../../src/utils/tools-manager.ts";
import { createDaemonHarness, type DaemonHarness } from "../daemon-harness.ts";
import { InProcessWorkerLauncher } from "../in-process-worker-launcher.ts";
import { ResumingConnector } from "../resuming-connector.ts";
import {
	createTuiHarness,
	renderedScreen,
	type TuiHarness,
	type TuiHarnessOptions,
	type TuiModeFixture,
} from "../tui-harness.ts";

// Startup looks for fd and rg, and downloads them where they are missing.
vi.mock("../../../src/utils/tools-manager.ts", async (importOriginal) => ({
	...(await importOriginal<typeof ToolsManager>()),
	ensureTool: vi.fn(async () => undefined),
}));

const SETTINGS = {
	theme: "dark",
	quietStartup: true,
	lsp: { enabled: false },
	compaction: { enabled: false },
	retry: { enabled: false },
};
const SCREEN = "Switching conversations";
const WAITING = /Opening the conversation\.\.\. \(\d+s\) · escape to go back/;
const HINT = "escape to go back";
const ENTER = "\r";
const ESCAPE = "\x1b";
const DOWN = "\x1b[B";
const CTRL_C = "\x03";
const CTRL_D = "\x04";
const MODES = ["regular", "fullscreen"] as const;
const WAIT = { timeout: 30_000 };
const TEST_TIMEOUT_MS = 90_000;

interface ModeAccess {
	readonly defaultEditor: CustomEditor;
	readonly showLoadingScreen: (...args: unknown[]) => unknown;
	lspTracing: boolean;
	isInitialized: boolean;
	handleFatalRuntimeError(prefix: string, error: unknown, options?: { unsentDraft?: string }): Promise<void>;
}

const cleanups: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
	vi.useRealTimers();
	for (const cleanup of cleanups.splice(0).reverse()) await Promise.resolve(cleanup()).catch(() => undefined);
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

function accessOf(tui: TuiModeFixture): ModeAccess {
	return tui.mode as unknown as ModeAccess;
}

function draftOf(tui: TuiModeFixture): string {
	return accessOf(tui).defaultEditor.getText();
}

/** Type `text` and press Enter. */
function send(tui: TuiModeFixture, text: string): void {
	tui.terminal.sendInput(text);
	tui.terminal.sendInput(ENTER);
}

/** Wait until the terminal shows every text; resolves its visible rows. */
async function expectShown(tui: TuiModeFixture, ...texts: Array<string | RegExp>): Promise<string> {
	let shown = "";
	await vi.waitFor(async () => {
		shown = await renderedScreen(tui);
		for (const text of texts) expect(shown).toMatch(text);
	}, WAIT);
	return shown;
}

async function expectGone(tui: TuiModeFixture, text: string): Promise<string> {
	let shown = "";
	await vi.waitFor(async () => {
		shown = await renderedScreen(tui);
		expect(shown).not.toContain(text);
	}, WAIT);
	return shown;
}

/** The conversation `id` shows again with `status` and without an error, after the user went back to it. */
async function expectBack(tui: TuiModeFixture, id: string, status: string): Promise<void> {
	const shown = await expectGone(tui, SCREEN);
	expect(shown).toContain(status);
	expect(shown).not.toContain("Error:");
	expect(tui.store.conversation).toBe(id);
	expect(tui.store.moving).toBeUndefined();
}

function texts(tui: TuiModeFixture, role: "user" | "assistant"): string[] {
	return tui.store.state.entries.flatMap((entry) => {
		const message = entry.type === "message" ? entry.payload?.message : undefined;
		if (message?.role !== role) return [];
		const { content } = message;
		return [
			typeof content === "string" ? content : content.map((block) => ("text" in block ? block.text : "")).join(""),
		];
	});
}

/** Send `text` and wait until the conversation shown answered it. */
async function expectAnswer(tui: TuiModeFixture, text: string): Promise<void> {
	const before = texts(tui, "assistant").length;
	await tui.submit(text);
	await vi.waitFor(() => expect(texts(tui, "assistant")).toHaveLength(before + 1), WAIT);
	expect(texts(tui, "user")).toContain(text);
	await tui.store.client.waitForIdle();
}

// =============================================================================
// Through a daemon, with the picked conversation open elsewhere
// =============================================================================

interface Busy {
	readonly ref: SessionReference;
	/** End the process that has it open, as `volt -p` ends. */
	release(): Promise<void>;
}

async function startDaemon(lockRetryMs = 60_000): Promise<DaemonHarness> {
	const harness = await createDaemonHarness({ workerLauncher: new InProcessWorkerLauncher({ lockRetryMs }) });
	cleanups.push(() => harness.dispose());
	// Moves look for stored conversations under the agent directory's sessions.
	vi.stubEnv("VOLT_CODING_AGENT_DIR", harness.agentDir);
	harness.faux.setResponses(Array.from({ length: 10 }, (_, index) => fauxAssistantMessage(`answer ${index + 1}`)));
	return harness;
}

/** A stored conversation of `cwd` named `busy`, which another process has open. */
async function storeBusy(harness: DaemonHarness, cwd = harness.workspacePath): Promise<Busy> {
	const manager = await SessionManager.create(cwd, getDefaultSessionDirPath(harness.agentDir));
	await manager.logWriter.appendMessage({ role: "user", content: "stored question", timestamp: 1 });
	await manager.logWriter.appendMessage(fauxAssistantMessage("stored answer"));
	await manager.logWriter.appendSessionInfo("busy");
	const ref = manager.getSessionRef();
	if (ref === undefined) throw new Error("The session is not stored");
	await manager.closePersistence();
	const holder = fork(
		fileURLToPath(new URL("../../fixtures/conversation-lock-holder.ts", import.meta.url)),
		[ref.sessionDirectory, ref.sessionId],
		{ execArgv: ["--experimental-strip-types"], stdio: ["ignore", "ignore", "inherit", "ipc"] },
	);
	const exited = once(holder, "exit");
	cleanups.push(async () => {
		holder.kill("SIGKILL");
		await exited;
	});
	expect(await once(holder, "message")).toEqual(["acquired", undefined]);
	return {
		ref,
		async release() {
			holder.send("exit");
			await exited;
		},
	};
}

function daemonConnector(harness: DaemonHarness): DaemonConnector {
	const cwd = harness.workspacePath;
	const connector = new DaemonConnector({
		agentDir: harness.agentDir,
		startup: { target: { kind: "new" }, cwd },
		spawn: { env: {}, config: {}, cwd, persist: true, session: {} },
		daemon: {
			ensure: async () => ({ ...(await probeDaemon(harness.agentDir)), spawned: false }),
			probe: (agentDir) => probeDaemon(agentDir),
			waitForExit: async () => "exited",
			isServiceProcess: async () => false,
		},
	});
	cleanups.push(() => connector.dispose());
	return connector;
}

/** The TUI on a conversation that answered once, through the daemon. */
async function openDaemonTui(
	harness: DaemonHarness,
	tuiMode: (typeof MODES)[number] = "regular",
): Promise<{ tui: TuiModeFixture; source: string }> {
	const host = await createTuiHarness({ globalSettings: SETTINGS });
	cleanups.push(() => host.cleanup());
	const tui = await host.startMode({
		connector: daemonConnector(harness),
		connect: false,
		tuiMode,
		columns: 160,
		rows: 30,
	});
	vi.stubEnv("VOLT_CODING_AGENT_DIR", harness.agentDir);
	await tui.connect();
	// Stop the client before disposing its connector, or it tries to reconnect during teardown.
	cleanups.push(() => tui.store.client.stop());
	await expectAnswer(tui, "first question");
	const source = tui.store.conversation;
	if (source === undefined) throw new Error("The terminal is on no conversation");
	return { tui, source };
}

/** Pick the conversation `busy` in `/resume`. */
async function pickBusy(tui: TuiModeFixture): Promise<void> {
	send(tui, "/resume");
	await expectShown(tui, "Resume Session (Current Folder)", "busy");
	// With the arrow key: a search would still be on its way as the terminal leaves.
	for (let row = 0; !(await renderedScreen(tui)).includes("› busy"); row++) {
		if (row > 5) throw new Error("The picker never highlighted busy");
		tui.terminal.sendInput(DOWN);
	}
	tui.terminal.sendInput(ENTER);
}

/** Pick `busy` while another process has it open: the terminal is on its way there once this resolves. */
async function pickHeldBusy(tui: TuiModeFixture): Promise<void> {
	await pickBusy(tui);
	await vi.waitFor(() => expect(tui.store.moving).toBeDefined(), WAIT);
}

async function workerOf(harness: DaemonHarness, sessionId: string): Promise<string | undefined> {
	return (await harness.status()).workers.find(
		(worker) => worker.state === "live" && worker.sessionIds.includes(sessionId),
	)?.workerId;
}

describe(
	"regression #1850: a conversation another process has open, picked in /resume",
	{ timeout: TEST_TIMEOUT_MS },
	() => {
		it.each(MODES)("A: says that it waits, goes back on Escape, and can be picked again (%s)", async (tuiMode) => {
			const harness = await startDaemon();
			const busy = await storeBusy(harness);
			const { tui, source } = await openDaemonTui(harness, tuiMode);

			await pickHeldBusy(tui);
			const waiting = await expectShown(tui, SCREEN, WAITING);
			expect(waiting).not.toContain("first question");
			tui.terminal.sendInput(ESCAPE);
			await expectBack(tui, source, "Resume cancelled");
			expect(await renderedScreen(tui)).toContain("first question");
			await expectAnswer(tui, "still here?");

			// The daemon goes on waiting: the conversation it opens later does not take the terminal along.
			await busy.release();
			await vi.waitFor(async () => expect(await workerOf(harness, busy.ref.sessionId)).toBeDefined(), WAIT);
			await expectAnswer(tui, "and now?");
			expect(tui.store.conversation).toBe(source);

			await pickBusy(tui);
			await expectShown(tui, "stored question", "stored answer", "Resumed session");
			expect(tui.store.conversation).toBe(busy.ref.sessionId);
		});

		it("B: opens by itself once it is free, takes what was sent, and keeps what was typed", async () => {
			const harness = await startDaemon();
			const busy = await storeBusy(harness);
			const { tui, source } = await openDaemonTui(harness);
			const before = tui.store.state.entries.length;

			await pickHeldBusy(tui);
			send(tui, "for busy");
			await expectShown(tui, SCREEN, WAITING);
			send(tui, "/name renamed");
			tui.terminal.sendInput("my draft");
			await busy.release();

			await expectShown(tui, "stored question", "stored answer", "Resumed session", "for busy", "my draft");
			expect(tui.store.conversation).toBe(busy.ref.sessionId);
			await vi.waitFor(() => {
				expect(texts(tui, "user")).toEqual(["stored question", "for busy"]);
				expect(texts(tui, "assistant")).toHaveLength(2);
				expect(tui.store.state.name).toBe("renamed");
			}, WAIT);
			expect(draftOf(tui)).toBe("my draft");

			await tui.store.client.waitForIdle();
			accessOf(tui).defaultEditor.setText("");
			expect(await tui.resume({ ...busy.ref, sessionId: source })).toMatchObject({ cancelled: false });
			// Resume resolves at the snapshot. Let the queries it starts reach the worker before closing the relay.
			expect((await tui.store.client.query("conversation_info")).id).toBe(source);
			expect(texts(tui, "user")).toEqual(["first question"]);
			expect(tui.store.state.entries).toHaveLength(before);
		});

		it.each([
			{ how: "given up", lockRetryMs: 60_000 },
			{ how: "failed", lockRetryMs: 4_000 },
		])(
			"C: returns what was sent to the input field, in order, when the move is $how",
			async ({ how, lockRetryMs }) => {
				const harness = await startDaemon(lockRetryMs);
				const busy = await storeBusy(harness);
				const { tui, source } = await openDaemonTui(harness);
				const before = tui.store.state.entries.length;

				await pickHeldBusy(tui);
				send(tui, "for busy");
				send(tui, "!echo in the wrong place");
				send(tui, "and this");
				tui.terminal.sendInput("my draft");
				if (how === "given up") {
					await expectShown(tui, SCREEN, WAITING);
					tui.terminal.sendInput(ESCAPE);
					await expectBack(tui, source, "Resume cancelled");
				} else {
					await expectShown(
						tui,
						"Could not open the conversation: conversation_locked: conversation is open in another Volt process on the host",
						`Failed to resume session: The conversation ${busy.ref.sessionId} could not be opened`,
					);
					await expectGone(tui, SCREEN);
					expect(tui.store.conversation).toBe(source);
				}

				expect(draftOf(tui)).toBe("for busy\n\n!echo in the wrong place\n\nand this\n\nmy draft");
				// What a line had started would show before the answer of this query.
				await tui.store.client.query("conversation_info");
				expect(tui.store.state.entries).toHaveLength(before);
				accessOf(tui).defaultEditor.setText("");
				await expectAnswer(tui, "still here?");
				expect(texts(tui, "user")).toEqual(["first question", "still here?"]);
			},
		);

		it.each([
			{ key: "Ctrl+C twice", input: [CTRL_C, CTRL_C] },
			{ key: "Ctrl+D", input: [CTRL_D] },
		])("G: quits on $key while it waits", async ({ input }) => {
			const harness = await startDaemon();
			const busy = await storeBusy(harness);
			const { tui } = await openDaemonTui(harness);
			// `/lsp trace` stops as Volt quits.
			accessOf(tui).lspTracing = true;
			await pickHeldBusy(tui);
			await expectShown(tui, SCREEN, WAITING);
			const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

			for (const key of input) tui.terminal.sendInput(key);
			await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), WAIT);
			// Another process still has it open.
			expect(ConversationLock.tryAcquire(busy.ref.sessionDirectory, busy.ref.sessionId)).toEqual({
				status: "held",
				holder: "another_process",
			});
		});
	},
);

// =============================================================================
// The connector
// =============================================================================

async function arrived(client: ProtocolClient, sessionId: string): Promise<void> {
	await vi.waitFor(() => {
		expect(client.moving).toBeUndefined();
		expect(client.conversation).toBe(sessionId);
	}, WAIT);
	await client.caughtUp();
}

describe("regression #1850: a client that gives a move up", { timeout: TEST_TIMEOUT_MS }, () => {
	it("H: is not taken along by the open it gave up, neither where it went back to nor on its way there again", async () => {
		const harness = await startDaemon();
		const q = join(dirname(harness.workspacePath), "q");
		mkdirSync(q);
		expect(await harness.control.request({ type: "workspace_register", name: "q", path: q })).toMatchObject({
			type: "ok",
		});
		const busy = await storeBusy(harness, q);
		const connector = daemonConnector(harness);
		const open = vi.spyOn(connector, "open");
		const moves: Array<() => void> = [];
		const statuses: Array<string | undefined> = [];
		const moveFailed = vi.fn();
		const client = await connectThrough(connector, {
			onMoving: (giveUp) => moves.push(giveUp),
			onMoveFailed: moveFailed,
			onStatus: (status) => statuses.push(status),
		});
		cleanups.push(() => client.stop());
		const source = client.conversation!;
		const pick = async (): Promise<void> => {
			const asked = moves.length;
			await client.intent("switch_session", { sessionId: busy.ref.sessionId });
			await vi.waitFor(() => expect(moves).toHaveLength(asked + 1), WAIT);
			await vi.waitFor(() => expect(statuses.at(-1)).toBe("Opening the conversation"), WAIT);
		};
		/** The opens of the picked conversation so far. */
		const opens = (): Array<Promise<OpenedConversation>> =>
			open.mock.results.flatMap((result, index) => {
				const target = open.mock.calls[index]?.[0];
				return target?.kind === "session" && target.sessionId === busy.ref.sessionId
					? [result.value as Promise<OpenedConversation>]
					: [];
			});

		await pick();
		moves[0]?.();
		await arrived(client, source);
		await client.promptAndWait("still here?");
		expect(connector.daemonWorkspaceName()).toBe("ws");

		// Picked again while the daemon still waits for the first pick.
		await pick();
		moves[1]?.();
		await arrived(client, source);
		const heard = statuses.length;
		await busy.release();
		for (const given of opens()) await expect(given).rejects.toThrow("went back to the conversation it left");
		expect(opens()).toHaveLength(2);
		expect(statuses).toHaveLength(heard);
		expect(connector.daemonWorkspaceName()).toBe("ws");
		expect(client.conversation).toBe(source);
		await client.promptAndWait("and now?");

		await client.intent("switch_session", { sessionId: busy.ref.sessionId });
		await arrived(client, busy.ref.sessionId);
		expect(connector.daemonWorkspaceName()).toBe("q");
		expect(moveFailed).not.toHaveBeenCalled();
	});

	it("H: closes what that open still brings, and answers nothing it asks", async () => {
		const harness = await createTuiHarness({ globalSettings: SETTINGS, whenUnattached: "keep" });
		cleanups.push(() => harness.cleanup());
		const inner = new ResumingConnector(harness.connector, { keepsOpen: true });
		/** The opens of a move's target, each waiting for `go`. */
		const opens: Array<{ options: ConnectorOpenOptions; go(): void }> = [];
		const closes: Array<MockInstance<RpcTransport["close"]>> = [];
		const stored = await harness.storeSession();
		const connector: ConversationConnector = Object.assign(Object.create(inner) as ConversationConnector, {
			open: (target: ConnectorTarget, options: ConnectorOpenOptions = {}) => {
				if (target.kind !== "session" || target.sessionId !== stored.sessionId) return inner.open(target, options);
				const go = Promise.withResolvers<void>();
				opens.push({ options, go: go.resolve });
				return go.promise.then(async () => {
					const opened = await inner.open(target, options);
					closes.push(vi.spyOn(opened.transport, "close"));
					return opened;
				});
			},
		});
		const moves: Array<() => void> = [];
		const heard = { status: vi.fn(), question: vi.fn(), registration: vi.fn(), opened: vi.fn(), failed: vi.fn() };
		const client = await connectThrough(connector, {
			onMoving: (giveUp) => moves.push(giveUp),
			onStatus: heard.status,
			askHostRequest: heard.question,
			askWorkspaceRegistration: heard.registration,
			onOpened: heard.opened,
			onMoveFailed: heard.failed,
		});
		cleanups.push(() => client.stop());
		const source = harness.startup.id;
		const pick = async (): Promise<void> => {
			const asked = opens.length;
			await client.intent("switch_session", { sessionId: stored.sessionId });
			await vi.waitFor(() => expect(opens).toHaveLength(asked + 1), WAIT);
		};

		await pick();
		expect(opens[0]?.options.signal?.aborted).toBe(false);
		moves[0]?.();
		expect(opens[0]?.options.signal?.aborted).toBe(true);
		await arrived(client, source);
		expect(heard.opened).toHaveBeenCalledTimes(2);
		heard.status.mockClear();
		opens[0]?.options.onStatus?.("Opening the conversation");
		const question: HostPromptRequest = { kind: "confirm", title: "Trust this project?", message: "/work" };
		expect(await opens[0]?.options.askHostRequest?.(question, new AbortController().signal)).toBeUndefined();
		expect(await opens[0]?.options.askWorkspaceRegistration?.("/work")).toBeUndefined();

		// The first open succeeds while the same conversation is opened again.
		await pick();
		opens[0]?.go();
		await vi.waitFor(() => expect(closes[0]).toHaveBeenCalled());
		expect(client.moving).toBe(stored.sessionId);
		expect(heard.opened).toHaveBeenCalledTimes(2);
		opens[1]?.go();
		await arrived(client, stored.sessionId);
		expect(heard.opened).toHaveBeenCalledTimes(3);
		expect(closes[1]).not.toHaveBeenCalled();

		// The target is open: there is nothing left to give up.
		moves[1]?.();
		await client.query("conversation_info");
		expect(client.conversation).toBe(stored.sessionId);
		for (const heardNothing of [heard.status, heard.question, heard.registration, heard.failed]) {
			expect(heardNothing).not.toHaveBeenCalled();
		}
	});
});

// =============================================================================
// The terminal, with opens a test holds
// =============================================================================

interface HeldTui {
	readonly harness: TuiHarness;
	readonly tui: TuiModeFixture;
	readonly source: string;
	readonly connector: ConversationConnector;
	/** Let the opens held so far, and the ones after them, go on. */
	release(): void;
	/** Hold the opens from now on. */
	hold(): void;
}

/** The TUI on a conversation that answered once; the first open of any other conversation waits until released. */
async function openHeldTui(
	options: TuiHarnessOptions & {
		tuiMode?: (typeof MODES)[number];
		/** Runs in each open of another conversation, before it waits. */
		opening?: (options: ConnectorOpenOptions) => Promise<void>;
		/** What the opened conversation is reached through. */
		through?: (transport: RpcTransport) => RpcTransport;
		/** Starts the TUI through `init`, as the volt CLI does: its start screen stays until this resolves. */
		started?: ConversationConnector["started"];
	} = {},
): Promise<HeldTui> {
	const { tuiMode = "regular", opening, through, started, ...harnessOptions } = options;
	const harness = await createTuiHarness({ globalSettings: SETTINGS, whenUnattached: "keep", ...harnessOptions });
	cleanups.push(() => harness.cleanup());
	// A conversation the terminal leaves stays open, as in the daemon.
	const connector: ConversationConnector = new ResumingConnector(harness.connector, { keepsOpen: true });
	let gate = Promise.withResolvers<void>();
	const shown = new Set([harness.startup.id]);
	const open = connector.open.bind(connector);
	vi.spyOn(connector, "open").mockImplementation(async (target, openOptions = {}) => {
		if (target.kind !== "session" || shown.has(target.sessionId)) return open(target, openOptions);
		const held = gate.promise;
		await opening?.(openOptions);
		await held;
		shown.add(target.sessionId);
		const opened = await open(target, openOptions);
		return through === undefined ? opened : { ...opened, transport: through(opened.transport) };
	});
	const connect = started === undefined;
	const tui = await harness.startMode({ connector, tuiMode, columns: 110, rows: 30, connect });
	if (started !== undefined) {
		connector.started = started;
		tui.ui.stop();
		accessOf(tui).isInitialized = false;
		await tui.mode.init();
	}
	await expectAnswer(tui, "first question");
	return {
		harness,
		tui,
		source: harness.startup.id,
		connector,
		release: () => gate.resolve(),
		hold: () => {
			gate = Promise.withResolvers<void>();
		},
	};
}

/** Let what waits for I/O or microtasks run, without the timers a test faked. */
async function settle(done: () => boolean): Promise<void> {
	const deadline = performance.now() + WAIT.timeout;
	while (!done()) {
		if (performance.now() > deadline) throw new Error("It did not settle");
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}

describe("regression #1850: the screen over a move that takes long", { timeout: TEST_TIMEOUT_MS }, () => {
	it("D: shows after a second, and never for a move that ended before", async () => {
		const { harness, tui, source, release, hold } = await openHeldTui();
		const stored = await harness.storeSession();
		const other = await harness.storeSession();
		const show = vi.spyOn(accessOf(tui), "showLoadingScreen");

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		let moving = tui.resume(stored);
		await settle(() => tui.store.moving !== undefined);
		vi.advanceTimersByTime(999);
		expect(show).not.toHaveBeenCalled();
		release();
		await settle(() => tui.store.conversation === stored.sessionId);
		expect(await moving).toMatchObject({ cancelled: false });
		vi.advanceTimersByTime(10_000);
		expect(show).not.toHaveBeenCalled();

		hold();
		moving = tui.resume(other);
		await settle(() => tui.store.moving !== undefined);
		vi.advanceTimersByTime(999);
		expect(show).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(show).toHaveBeenCalledOnce();
		vi.useRealTimers();
		await expectShown(tui, SCREEN, WAITING);
		release();
		expect(await moving).toMatchObject({ cancelled: false });
		await expectGone(tui, SCREEN);
		expect(tui.store.conversation).not.toBe(source);
	});

	it("C: hands back what was sent when no conversation can be opened anymore", async () => {
		const { harness, tui, connector } = await openHeldTui();
		const fatal = vi.fn(async (_prefix: string, _error: unknown, _options?: { unsentDraft?: string }) => {});
		accessOf(tui).handleFatalRuntimeError = fatal;
		const stored = await harness.storeSession();
		const refused = Promise.withResolvers<never>();
		vi.spyOn(connector, "open").mockReturnValue(refused.promise);
		void tui.resume(stored);
		await vi.waitFor(() => expect(tui.store.moving).toBeDefined(), WAIT);
		send(tui, "for the stored one");
		send(tui, "and this");
		tui.terminal.sendInput("my draft");
		await vi.waitFor(() => expect(draftOf(tui)).toBe("my draft"), WAIT);

		refused.reject(new ConversationUnavailableError("The host is gone"));
		await vi.waitFor(() => expect(fatal).toHaveBeenCalledOnce(), WAIT);
		expect(fatal.mock.calls[0]?.[2]).toEqual({ unsentDraft: "for the stored one\n\nand this\n\nmy draft" });
	});

	const newSessionCommand: ExtensionFactory = (volt) =>
		volt.registerCommand("fresh", {
			description: "Start a new session",
			handler: async (_args, ctx) => {
				await ctx.newSession();
			},
		});

	/** Start each move as the user does. */
	const moves: ReadonlyArray<{
		readonly how: string;
		readonly start: (held: HeldTui) => Promise<void>;
		readonly cancelled: string;
		readonly moved?: string;
		/** What it puts in the input field, above what was typed meanwhile. */
		readonly returned?: string;
	}> = [
		{
			how: "/fork",
			start: async ({ tui }) => {
				send(tui, "/fork");
				await expectShown(tui, "Fork from Message");
				tui.terminal.sendInput(ENTER);
			},
			cancelled: "Fork cancelled",
			moved: "Forked to new session",
			returned: "still here?\n\n",
		},
		{
			how: "/clone",
			start: async ({ tui }) => send(tui, "/clone"),
			cancelled: "Clone cancelled",
			moved: "Cloned to new session",
		},
		{
			how: "/import",
			start: async ({ harness, tui }) => {
				const snapshot = join(harness.tempDir, "snapshot.jsonl");
				await tui.store.client.intent("export_jsonl", { outputPath: snapshot });
				send(tui, `/import ${snapshot}`);
				await expectShown(tui, "Import session");
				tui.terminal.sendInput(ENTER);
			},
			cancelled: "Import cancelled",
			moved: "Session imported from:",
		},
		{
			how: "ctx.newSession()",
			start: async ({ tui }) => send(tui, "/fresh"),
			cancelled: "Opening the conversation was cancelled",
		},
	];

	it.each(moves)(
		"E: covers $how, which Escape gives up, and keeps what was typed meanwhile",
		async ({ start, cancelled, moved, returned = "" }) => {
			const held = await openHeldTui({ extension: newSessionCommand });
			const { tui, source, release } = held;

			await start(held);
			await expectShown(tui, SCREEN, WAITING);
			tui.terminal.sendInput(ESCAPE);
			await expectBack(tui, source, cancelled);
			await expectAnswer(tui, "still here?");

			await start(held);
			await vi.waitFor(() => expect(tui.store.moving).toBeDefined(), WAIT);
			tui.terminal.sendInput("my draft");
			await expectShown(tui, SCREEN, WAITING);
			release();
			await expectGone(tui, SCREEN);
			if (moved !== undefined) await expectShown(tui, moved);
			expect(tui.store.conversation).not.toBe(source);
			expect(draftOf(tui)).toBe(`${returned}my draft`);
		},
	);

	it("E: leaves /clear its own screen, which Escape does not end", async () => {
		const { tui, source, release } = await openHeldTui();
		send(tui, "/clear");
		await expectShown(tui, "Starting a new session");
		// Longer than the opening screen waits.
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		tui.terminal.sendInput(ESCAPE);
		const shown = await renderedScreen(tui);
		expect(shown).toContain("Starting a new session");
		expect(shown).not.toContain(HINT);
		expect(shown).not.toContain(SCREEN);
		expect(tui.store.moving).toBeDefined();

		release();
		await expectShown(tui, "New session started");
		expect(tui.store.conversation).not.toBe(source);
		expect(await renderedScreen(tui)).not.toContain("cancelled");
	});

	it.each(
		MODES.flatMap((tuiMode) => [
			{ tuiMode, pressed: "Down and Enter", keys: [DOWN, ENTER], answer: { value: "Trust" } },
			{ tuiMode, pressed: "Escape", keys: [ESCAPE], answer: { cancelled: true } },
		]),
	)(
		"F: shows a question over it, which $pressed answers, and returns ($tuiMode)",
		async ({ tuiMode, keys, answer }) => {
			const ask = Promise.withResolvers<void>();
			const answers: Array<HostResponse | undefined> = [];
			const { harness, tui, release } = await openHeldTui({
				tuiMode,
				opening: async (options) => {
					await ask.promise;
					const question: HostPromptRequest = {
						kind: "select",
						title: "Trust project folder?",
						options: ["Do not trust (this session only)", "Trust"],
					};
					answers.push(await options.askHostRequest?.(question, new AbortController().signal));
				},
			});
			const stored = await harness.storeSession();
			const moving = tui.resume(stored);
			await expectShown(tui, SCREEN, WAITING);

			ask.resolve();
			expect(await expectShown(tui, "Trust project folder?")).not.toContain(SCREEN);
			await new Promise((resolve) => setTimeout(resolve, OPEN_QUESTION_TYPING_GUARD_MS + 100));
			for (const key of keys) tui.terminal.sendInput(key);
			await expectShown(tui, SCREEN, WAITING);
			expect(answers).toEqual([answer]);
			expect(tui.store.moving).toBe(stored.sessionId);

			release();
			expect(await moving).toMatchObject({ cancelled: false, sessionId: stored.sessionId });
			await expectGone(tui, SCREEN);
			await expectShown(tui, "Resumed session");
		},
	);

	it("I: goes back past an open completion list, and says so each time", async () => {
		const { harness, tui, source } = await openHeldTui();
		const stored = await harness.storeSession();
		for (let time = 1; time <= 2; time++) {
			const moving = tui.resume(stored);
			await expectShown(tui, SCREEN, WAITING);
			tui.terminal.sendInput("/na");
			await vi.waitFor(() => expect(accessOf(tui).defaultEditor.isShowingAutocomplete()).toBe(true), WAIT);
			tui.terminal.sendInput(ESCAPE);
			expect(await moving).toEqual({ cancelled: true });
			await expectBack(tui, source, "Resume cancelled");
			expect(draftOf(tui)).toBe("/na");
			accessOf(tui).defaultEditor.setText("");
		}
	});

	it("I: gives nothing up once the conversation is open", async () => {
		const written = Promise.withResolvers<void>();
		const { harness, tui, release } = await openHeldTui({
			// What the client says there arrives only later, so no snapshot comes.
			through: (transport) =>
				Object.assign(Object.create(transport) as RpcTransport, {
					write: async (value: object) => {
						await written.promise;
						await transport.write(value);
					},
				}),
		});
		const stored = await harness.storeSession();
		const moving = tui.resume(stored);
		await expectShown(tui, SCREEN, WAITING);
		release();
		await expectGone(tui, HINT);
		expect(tui.store.moving).toBe(stored.sessionId);
		tui.terminal.sendInput(ESCAPE);
		expect(await renderedScreen(tui)).toContain(SCREEN);

		written.resolve();
		expect(await moving).toMatchObject({ cancelled: false, sessionId: stored.sessionId });
		await expectGone(tui, SCREEN);
		const shown = await expectShown(tui, "Resumed session");
		expect(shown).not.toContain("Resume cancelled");
		expect(tui.store.conversation).toBe(stored.sessionId);
	});

	it("I: stays when the terminal moves on while it ends", async () => {
		const { harness, tui, release, hold } = await openHeldTui();
		const first = await harness.storeSession();
		const second = await harness.storeSession();
		const moving = tui.resume(first);
		await expectShown(tui, SCREEN, WAITING);
		release();
		await moving;
		hold();
		const next = tui.resume(second);
		await vi.waitFor(() => expect(tui.store.moving).toBe(second.sessionId), { interval: 5, ...WAIT });
		// Longer than the screen stays at least.
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		expect(await renderedScreen(tui)).toMatch(WAITING);
		tui.terminal.sendInput(ESCAPE);
		expect(await next).toEqual({ cancelled: true });
		await expectBack(tui, first.sessionId, "Resume cancelled");
	});

	it.each(MODES)("I: shows for a move that began under the start screen, once that ended (%s)", async (tuiMode) => {
		const hostStarted = Promise.withResolvers<void>();
		const { harness, tui, source } = await openHeldTui({
			tuiMode,
			// The daemon brings its phone transport up after it serves the terminal.
			started: async (options) => {
				options?.onStatus?.("Starting the Volt daemon's phone transport");
				await hostStarted.promise;
				options?.onStatus?.(undefined);
			},
		});
		const stored = await harness.storeSession();
		await expectShown(tui, "Starting Volt", "phone transport");
		const moving = tui.resume(stored);
		await vi.waitFor(() => expect(tui.store.moving).toBe(stored.sessionId), WAIT);
		expect(await renderedScreen(tui)).toContain("Starting Volt");

		hostStarted.resolve();
		const seen: string[] = [];
		await vi.waitFor(async () => {
			seen.push(await renderedScreen(tui));
			expect(seen.at(-1)).toContain(SCREEN);
			expect(seen.at(-1)).toMatch(WAITING);
		}, WAIT);
		// The conversation it leaves is half released: it is not drawn between the two screens.
		expect(seen.join("\n")).not.toContain("first question");
		tui.terminal.sendInput(ESCAPE);
		expect(await moving).toEqual({ cancelled: true });
		await expectBack(tui, source, "Resume cancelled");
		expect(await renderedScreen(tui)).toContain("first question");
	});

	it("I: closes the transcript viewer, and leaves a dialog the user has open in front", async () => {
		const { harness, tui, source } = await openHeldTui();
		const stored = await harness.storeSession();
		await tui.submit("/transcript");
		expect(tui.ui.mode).toBe("fullscreen");
		let moving = tui.resume(stored);
		await expectShown(tui, SCREEN, WAITING);
		expect(tui.ui.mode).toBe("regular");
		tui.terminal.sendInput(ESCAPE);
		await moving;
		await expectBack(tui, source, "Resume cancelled");

		await tui.submit("/settings");
		await expectShown(tui, "Auto-compact");
		moving = tui.resume(stored);
		await vi.waitFor(() => expect(tui.store.moving).toBe(stored.sessionId), WAIT);
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		expect(await renderedScreen(tui)).toContain("Auto-compact");
		tui.terminal.sendInput(ESCAPE);
		await expectShown(tui, SCREEN, WAITING);
		tui.terminal.sendInput(ESCAPE);
		expect(await moving).toEqual({ cancelled: true });
		await expectBack(tui, source, "Resume cancelled");
	});

	it.each(MODES)("J: offers a ready plan once it is gone (%s)", async (tuiMode) => {
		const { harness, tui, release } = await openHeldTui({ tuiMode });
		const manager = await SessionManager.create(harness.startup.cwd, harness.sessionDir);
		const planning: PlanningState = {
			mode: "plan",
			plan: {
				id: "plan-1",
				revision: 1,
				phase: "ready",
				title: "Export",
				summary: "Write the export.",
				steps: [{ id: "step-1", text: "Write it", status: "pending" }],
			},
		};
		await manager.logWriter.appendPlanningState(planning);
		const ref = manager.getSessionRef();
		if (ref === undefined) throw new Error("The session is not stored");
		await manager.closePersistence();

		const moving = tui.resume(ref);
		await expectShown(tui, SCREEN, WAITING);
		release();
		await moving;
		await expectGone(tui, SCREEN);
		await expectShown(tui, "Execute Plan");
	});
});
