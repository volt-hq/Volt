/**
 * #1849: after a project folder was renamed, `volt -r` and `/resume` open its
 * conversation in the folder the user confirms, also while a worker still
 * holds it open. The daemon closes a conversation nobody uses first, as its
 * retention would. One that is in use is joined where it runs, and the
 * terminal says so.
 */

import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type AssistantMessage, fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import type { HostPromptRequest, HostResponse } from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectThrough } from "../../../src/client/conversation-connector.ts";
import type { ProtocolClient } from "../../../src/client/protocol-client.ts";
import { getDefaultSessionDirPath, SessionManager } from "../../../src/core/session-manager.ts";
import type { ConversationOpenTarget, WorkerSpawnOptions } from "../../../src/daemon/control-protocol.ts";
import { probeDaemon } from "../../../src/daemon/spawn.ts";
import type { WorkerSessionRuntime } from "../../../src/daemon/worker-registry.ts";
import { getWorktreesRoot } from "../../../src/daemon/worktree-manager.ts";
import { DaemonConnector } from "../../../src/modes/interactive/daemon-connector.ts";
import { OPEN_QUESTION_TYPING_GUARD_MS } from "../../../src/modes/interactive/interactive-mode.ts";
import { sessionLifetimes } from "../../fixtures/session-lifetime-extension.ts";
import { createDaemonHarness, type DaemonHarness } from "../daemon-harness.ts";
import { choose, createTuiHarness, renderedScreen, type TuiModeFixture } from "../tui-harness.ts";

const LIFETIME_EXTENSION_PATH = realpathSync.native(
	fileURLToPath(new URL("../../fixtures/session-lifetime-extension.ts", import.meta.url)),
);
const QUESTION = "Session cwd not found";
const ENTER = "\r";
const ESCAPE = "\x1b";
const TAB = "\t";
const WAIT = { timeout: 30_000 };
const TEST_TIMEOUT_MS = 90_000;

const cleanups: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await Promise.resolve(cleanup()).catch(() => undefined);
	vi.unstubAllEnvs();
	sessionLifetimes().clear();
});

/** A daemon with one registered workspace; its model answers every turn. */
async function start(): Promise<DaemonHarness> {
	const harness = await createDaemonHarness({ workerExtensions: [LIFETIME_EXTENSION_PATH] });
	cleanups.push(() => harness.dispose());
	// Moves look for stored conversations under the agent directory's sessions.
	vi.stubEnv("VOLT_CODING_AGENT_DIR", harness.agentDir);
	answerTurns(harness);
	return harness;
}

/** Have the model give `first` to the next request, and answer the ones after it. */
function answerTurns(harness: DaemonHarness, ...first: Parameters<DaemonHarness["faux"]["setResponses"]>[0]): void {
	harness.faux.setResponses([...first, ...Array.from({ length: 12 }, () => fauxAssistantMessage("answered"))]);
}

/** A folder of the registered workspace, or one beside it that no workspace holds. */
function folder(harness: DaemonHarness, name: string, inside = true): string {
	const path = join(inside ? harness.workspacePath : dirname(harness.workspacePath), name);
	mkdirSync(path);
	return path;
}

/** Store a conversation of `cwd`; `gone` removes the folder again. */
async function store(harness: DaemonHarness, cwd: string, options: { gone?: boolean } = {}): Promise<string> {
	mkdirSync(cwd, { recursive: true });
	const manager = await SessionManager.create(cwd, getDefaultSessionDirPath(harness.agentDir));
	await manager.logWriter.appendMessage({ role: "user", content: "stored question", timestamp: 1 });
	const sessionId = manager.getSessionId();
	await manager.closePersistence();
	if (options.gone) rmSync(cwd, { recursive: true });
	return sessionId;
}

/** What `volt -r` opens after Continue: the stored conversation `sessionId`, in the folder `confirmed`. */
function continued(harness: DaemonHarness, sessionId: string, confirmed: string): ConversationOpenTarget {
	const sessionDir = getDefaultSessionDirPath(harness.agentDir);
	return { kind: "session", sessionId, sessionDir, cwdOverride: confirmed };
}

function daemonConnector(
	harness: DaemonHarness,
	cwd: string,
	target: ConversationOpenTarget = { kind: "new" },
	config: WorkerSpawnOptions["config"] = {},
): DaemonConnector {
	const connector = new DaemonConnector({
		agentDir: harness.agentDir,
		startup: { target, cwd },
		spawn: { env: {}, config, cwd, persist: true, session: {} },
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

/** A terminal in `cwd`, on a new conversation unless `target` names one: its client, without a screen. */
async function openTerminal(
	harness: DaemonHarness,
	cwd: string,
	options: { target?: ConversationOpenTarget; config?: WorkerSpawnOptions["config"] } = {},
) {
	const connector = daemonConnector(harness, cwd, options.target, options.config);
	const heard = {
		notice: vi.fn<(notice: string) => void>(),
		moveFailed: vi.fn<(error: Error) => void>(),
		reconnecting: vi.fn(),
		reconnected: vi.fn(),
		stopped: vi.fn(),
		/** What the daemon asks while it opens a conversation; it is answered Yes. */
		asked: vi.fn<(request: HostPromptRequest) => Promise<HostResponse>>(async () => ({ confirmed: true })),
	};
	const client = await connectThrough(connector, {
		onNotice: heard.notice,
		onMoveFailed: heard.moveFailed,
		onReconnecting: heard.reconnecting,
		onReconnected: heard.reconnected,
		onStopped: heard.stopped,
		askHostRequest: heard.asked,
	});
	cleanups.push(() => client.stop());
	const source = client.conversation;
	if (source === undefined) throw new Error("The terminal is on no conversation");
	/** Quit as Ctrl+D does: the conversation stays open in its worker. */
	const quit = async (): Promise<void> => {
		connector.stopServing();
		await connector.dispose();
		await client.stop();
	};
	return { connector, client, source, quit, ...heard };
}

type Terminal = Awaited<ReturnType<typeof openTerminal>>;

function texts(client: ProtocolClient, role: "user" | "assistant"): string[] {
	return client.state.entries.flatMap((entry) => {
		const message = entry.type === "message" ? entry.payload?.message : undefined;
		if (message?.role !== role) return [];
		const { content } = message;
		return [
			typeof content === "string" ? content : content.map((part) => ("text" in part ? part.text : "")).join(""),
		];
	});
}

async function cwdOf(client: ProtocolClient): Promise<string> {
	return (await client.query("conversation_info")).cwd;
}

/** The id of the worker that has `sessionId` open. */
async function workerOf(harness: DaemonHarness, sessionId: string): Promise<string | undefined> {
	return (await harness.status()).workers.find((worker) => worker.sessionIds.includes(sessionId))?.workerId;
}

/** Wait until the daemon has `sessionId` open for no client, and as `runtimeActivity`, which its worker samples. */
async function left(
	harness: DaemonHarness,
	sessionId: string,
	runtimeActivity: WorkerSessionRuntime["runtimeActivity"] = "idle",
): Promise<void> {
	await vi.waitFor(() => {
		const workspace = harness.workers.workspaceHosting(sessionId) ?? "";
		expect(harness.workers.runtimeStates(workspace).get(sessionId)).toEqual({
			runtimeState: "detached",
			runtimeActivity,
		});
	}, WAIT);
}

async function expectAnswers(client: ProtocolClient): Promise<void> {
	const before = texts(client, "assistant").length;
	await client.promptAndWait("are you there?", { timeoutMs: WAIT.timeout });
	expect(texts(client, "assistant")).toHaveLength(before + 1);
}

/** A conversation with a turn in `cwd`, whose terminal quit: it idles in its worker. */
async function converseAndQuit(harness: DaemonHarness, cwd: string, name?: string): Promise<string> {
	const { client, source, quit } = await openTerminal(harness, cwd);
	await client.promptAndWait("remember me", { timeoutMs: WAIT.timeout });
	if (name !== undefined) await client.intent("set_session_name", { name });
	await quit();
	await left(harness, source);
	return source;
}

/** Resume `sessionId` as `/resume` does, in the folder the user confirmed when one is given. */
async function resume(client: ProtocolClient, sessionId: string, confirmed?: string): Promise<void> {
	await client.intent("switch_session", {
		sessionId,
		...(confirmed === undefined ? {} : { cwdOverride: confirmed }),
	});
	await arrived(client, sessionId);
}

async function arrived(client: ProtocolClient, sessionId: string): Promise<void> {
	await vi.waitFor(() => {
		expect(client.moving).toBeUndefined();
		expect(client.conversation).toBe(sessionId);
	}, WAIT);
	await client.caughtUp();
}

/** The host said where the conversation `client` was led to runs: what the terminal says of it was said. */
async function toldWhereItRuns(client: ProtocolClient): Promise<string> {
	// The connector's own question went out before this one, and is answered before it.
	return cwdOf(client);
}

async function endWorker(harness: DaemonHarness, sessionId: string): Promise<void> {
	const workerId = await workerOf(harness, sessionId);
	if (workerId === undefined) throw new Error("The conversation is not open");
	await harness.workers.retireWorker(workerId, "retention");
}

/** The terminal goes on in `sessionId` and in `cwd` after the worker that had it open exited. */
async function expectGoesOn(
	harness: DaemonHarness,
	{ client, reconnected, stopped }: Terminal,
	sessionId: string,
	cwd: string,
): Promise<void> {
	await endWorker(harness, sessionId);
	await vi.waitFor(() => expect(reconnected).toHaveBeenCalled(), WAIT);
	expect(stopped).not.toHaveBeenCalled();
	expect(client.conversation).toBe(sessionId);
	expect(await cwdOf(client)).toBe(cwd);
	await expectAnswers(client);
}

/** The terminal said once that the conversation still runs in `cwd`, why, and what happens next. */
function expectOneNotice({ notice }: Terminal, cwd: string): void {
	expect(notice).toHaveBeenCalledOnce();
	const said = notice.mock.calls[0]?.[0];
	expect(said).toContain(`still runs in ${cwd}:`);
	expect(said).toContain("another terminal or phone shows it, or work runs in it");
	expect(said).toContain("Once it has closed, it opens in the current folder");
	expect(said).not.toContain("\n");
}

/** The daemon asked whether to continue a conversation of the folder `missing` in `current`. */
function expectQuestion(request: HostPromptRequest | undefined, missing: string, current: string): void {
	expect(request).toMatchObject({ kind: "confirm", title: QUESTION });
	const message = request?.kind === "confirm" ? request.message : "";
	expect(message).toContain(missing);
	expect(message).toContain(current);
}

describe("regression #1849: a conversation whose project folder was renamed while its worker holds it", () => {
	it.each([
		["with a workspace of its own", false],
		["inside a registered workspace", true],
	])(
		"opens in the folder confirmed in volt -r, and goes on there after its worker exited (a folder %s)",
		async (_where, inside) => {
			const harness = await start();
			const oldname = folder(harness, "oldname", inside);
			const newname = join(dirname(oldname), "newname");
			const sessionId = await converseAndQuit(harness, oldname);
			renameSync(oldname, newname);

			const terminal = await openTerminal(harness, newname, { target: continued(harness, sessionId, newname) });
			expect(terminal.source).toBe(sessionId);
			expect(texts(terminal.client, "user")).toEqual(["remember me"]);
			expect(texts(terminal.client, "assistant")).toEqual(["answered"]);
			expect(await toldWhereItRuns(terminal.client)).toBe(newname);
			await expectAnswers(terminal.client);
			expect(terminal.notice).not.toHaveBeenCalled();
			expect(terminal.asked).not.toHaveBeenCalled();
			expect(sessionLifetimes().get(sessionId)).toEqual(["start", "shutdown", "start"]);

			await expectGoesOn(harness, terminal, sessionId, newname);
			expect(terminal.notice).not.toHaveBeenCalled();
			expect(existsSync(oldname)).toBe(false);
		},
		TEST_TIMEOUT_MS,
	);

	it.each(["regular", "fullscreen"] as const)(
		"is asked about in /resume: stays after Escape and No, and opens in the folder named after Yes (%s)",
		async (tuiMode) => {
			const harness = await start();
			const oldname = folder(harness, "oldname", false);
			const newname = join(dirname(oldname), "newname");
			// An answered question leaves the conversation closed: each answer gets one that a worker still holds.
			const forEscape = await converseAndQuit(harness, oldname, "first-renamed");
			const forNo = await converseAndQuit(harness, oldname, "second-renamed");
			const forYes = await converseAndQuit(harness, oldname, "third-renamed");
			renameSync(oldname, newname);

			const tui = await openTui(harness, newname, tuiMode);
			const source = tui.store.conversation;
			const pick = async (sessionId: string, name: string): Promise<void> => {
				expect(await workerOf(harness, sessionId)).toBeDefined();
				await pickInResume(tui, name);
				await expectShown(tui, QUESTION, oldname, "continue in current cwd", newname);
				// Keys pressed as a question of an open appears do not answer it.
				await new Promise((resolve) => setTimeout(resolve, OPEN_QUESTION_TYPING_GUARD_MS + 100));
			};
			const expectStayed = async (sessionId: string): Promise<void> => {
				await vi.waitFor(async () => expect(await renderedScreen(tui)).not.toContain(QUESTION), WAIT);
				await arrived(tui.store.client, source ?? "");
				await expectShown(tui, "Could not open the conversation", oldname);
				await expectAnswers(tui.store.client);
				expect(tui.store.conversation).toBe(source);
				expect(await workerOf(harness, sessionId)).toBeUndefined();
			};

			await pick(forEscape, "first-renamed");
			tui.terminal.sendInput(ESCAPE);
			await expectStayed(forEscape);

			await pick(forNo, "second-renamed");
			await choose(tui, "No");
			await expectStayed(forNo);

			await pick(forYes, "third-renamed");
			await choose(tui, "Yes");
			await expectShown(tui, "Resumed session");
			expect(tui.store.conversation).toBe(forYes);
			expect(texts(tui.store.client, "user")).toEqual(["remember me"]);
			expect(await toldWhereItRuns(tui.store.client)).toBe(newname);
			expect(await renderedScreen(tui)).not.toContain("still runs in");

			const before = await workerOf(harness, forYes);
			await endWorker(harness, forYes);
			await vi.waitFor(async () => {
				const after = await workerOf(harness, forYes);
				expect(after).toBeDefined();
				expect(after).not.toBe(before);
			}, WAIT);
			await expectAnswers(tui.store.client);
			expect(tui.store.conversation).toBe(forYes);
			expect(await cwdOf(tui.store.client)).toBe(newname);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"says below its history that it still runs in the renamed folder, when another terminal shows it",
		async ({ onTestFinished }) => {
			const harness = await start();
			const oldname = folder(harness, "oldname", false);
			const newname = join(dirname(oldname), "newname");
			const { client, source } = await openTerminal(harness, oldname);
			await client.promptAndWait("remember me", { timeoutMs: WAIT.timeout });
			await client.intent("set_session_name", { name: "held-renamed" });
			renameSync(oldname, newname);

			const tui = await openTui(harness, newname, "regular");
			await pickInResume(tui, "held-renamed");
			const line = `Warning: This conversation still runs in ${oldname}:`;
			await expectShown(tui, "Resumed session", line);
			const screen = await renderedScreen(tui);
			expect(screen).not.toContain(QUESTION);
			expect(screen.indexOf("remember me")).toBeGreaterThanOrEqual(0);
			expect(screen.indexOf(line)).toBeGreaterThan(screen.indexOf("remember me"));
			expect(tui.store.conversation).toBe(source);

			// A disconnect during teardown would start a reconnect against the disposed connector.
			const disconnected = vi.fn();
			tui.store.client.onChange((change) => {
				if (change?.type === "disconnected") disconnected(change);
			});
			onTestFinished(() => expect(disconnected).not.toHaveBeenCalled());
		},
		TEST_TIMEOUT_MS,
	);

	/** Leaves the conversation in use, its folder about to be renamed; resolves what shows its user noticed nothing. */
	type Hold = (harness: DaemonHarness, terminal: Terminal) => Promise<() => Promise<void>>;

	const byTerminal: Hold = async (_harness, { client, source, moveFailed, reconnecting }) => {
		const ended = vi.fn();
		client.onChange((change) => {
			if (change?.type === "ended" || change?.type === "disconnected") ended(change);
		});
		return async () => {
			expect(client.conversation).toBe(source);
			for (const heard of [ended, moveFailed, reconnecting]) expect(heard).not.toHaveBeenCalled();
			await expectAnswers(client);
		};
	};

	const byPhone: Hold = async (harness, { source, quit }) => {
		const attached = await harness.workers.open(
			{ workspaceName: "ws", workspaceGeneration: harness.generation(), sessionId: source },
			{
				compatibility: {
					origin: "phone",
					toolPolicy: { tools: ["read"], allowUnlistedExtensionTools: false },
					projectTrusted: false,
				},
				prepare: () => Promise.reject(new Error("The conversation is open")),
				attach: (worker) => ({ worker, release: worker.attach("remote") }),
			},
		);
		cleanups.push(attached.release);
		await quit();
		return async () => {
			const worker = (await harness.status()).workers.find(({ workerId }) => workerId === attached.worker.workerId);
			expect(worker?.clients.remote).toBe(1);
		};
	};

	const byTurn: Hold = async (harness, { client, source, quit }) => {
		const reply = Promise.withResolvers<AssistantMessage>();
		cleanups.push(() => reply.resolve(fauxAssistantMessage("the test ended")));
		let aborted = false;
		answerTurns(harness, (_context, options) => {
			options?.signal?.addEventListener("abort", () => {
				aborted = true;
			});
			return reply.promise;
		});
		await client.prompt("take your time");
		await vi.waitFor(() => expect(harness.faux.state.callCount).toBe(2), WAIT);
		await quit();
		await left(harness, source, "running");
		return async () => expect(aborted).toBe(false);
	};

	const byGoal: Hold = async (harness, { client, source, quit }) => {
		// Its turn fails, so the goal waits a minute for the next one: nothing but the goal keeps the conversation.
		answerTurns(
			harness,
			fauxAssistantMessage("", {
				stopReason: "error",
				error: { kind: "overloaded", retryable: false, message: "overloaded_error" },
			}),
		);
		await client.intent("start_goal", { objective: "Complete the CSV export" });
		await vi.waitFor(() => {
			const phase = client.live.values.get("phase");
			expect(harness.faux.state.callCount).toBe(2);
			expect(phase?.kind === "phase" && phase.busy).toBe(false);
		}, WAIT);
		expect(client.state.planning?.goal?.status).toBe("active");
		await quit();
		await left(harness, source, "running");
		return async () => {};
	};

	it.each<[string, "volt -r" | "/resume", Hold]>([
		["another terminal shows it", "volt -r", byTerminal],
		["a phone shows it", "volt -r", byPhone],
		["a turn runs in it", "volt -r", byTurn],
		["its goal is active", "volt -r", byGoal],
		["another terminal shows it", "/resume", byTerminal],
		["a turn runs in it", "/resume", byTurn],
	])(
		"is joined where it runs, and says so in one line, while %s (%s)",
		async (_holder, how, hold) => {
			const harness = await start();
			const oldname = folder(harness, "oldname");
			const newname = join(dirname(oldname), "newname");
			const holder = await openTerminal(harness, oldname);
			const sessionId = holder.source;
			await holder.client.promptAndWait("remember me", { timeoutMs: WAIT.timeout });
			const expectUnnoticed = await hold(harness, holder);
			const worker = await workerOf(harness, sessionId);
			renameSync(oldname, newname);

			const target = how === "volt -r" ? { target: continued(harness, sessionId, newname) } : {};
			const terminal = await openTerminal(harness, newname, target);
			if (how === "/resume") await resume(terminal.client, sessionId);
			expect(terminal.client.conversation).toBe(sessionId);
			expect(await toldWhereItRuns(terminal.client)).toBe(oldname);

			expectOneNotice(terminal, oldname);
			expect(terminal.asked).not.toHaveBeenCalled();
			expect(await workerOf(harness, sessionId)).toBe(worker);
			expect(sessionLifetimes().get(sessionId)).toEqual(["start"]);
			await expectUnnoticed();
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"goes on in the folder of the terminal that joined it by /resume, once nobody else shows it and its worker exited",
		async () => {
			const harness = await start();
			const oldname = folder(harness, "oldname");
			const newname = join(dirname(oldname), "newname");
			const holder = await openTerminal(harness, oldname);
			await holder.client.promptAndWait("remember me", { timeoutMs: WAIT.timeout });
			renameSync(oldname, newname);

			const terminal = await openTerminal(harness, newname);
			await resume(terminal.client, holder.source);
			expect(await toldWhereItRuns(terminal.client)).toBe(oldname);
			expectOneNotice(terminal, oldname);

			await holder.quit();
			await expectGoesOn(harness, terminal, holder.source, newname);
			expect(texts(terminal.client, "user")[0]).toBe("remember me");
			expectOneNotice(terminal, oldname);
			expect(terminal.asked).not.toHaveBeenCalled();
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"leaves a terminal that joined it by /resume in its own folder: the next one is asked about, naming that",
		async () => {
			const harness = await start();
			const oldname = folder(harness, "oldname");
			const newname = join(dirname(oldname), "newname");
			const forNo = await converseAndQuit(harness, oldname);
			const forYes = await converseAndQuit(harness, oldname);
			const holder = await openTerminal(harness, oldname);
			await holder.client.promptAndWait("remember me", { timeoutMs: WAIT.timeout });
			renameSync(oldname, newname);

			const terminal = await openTerminal(harness, newname);
			const { client, asked, moveFailed } = terminal;
			await resume(client, holder.source);
			expect(await toldWhereItRuns(client)).toBe(oldname);

			asked.mockResolvedValueOnce({ confirmed: false });
			await client.intent("switch_session", { sessionId: forNo });
			await vi.waitFor(() => expect(moveFailed).toHaveBeenCalledOnce(), WAIT);
			await arrived(client, holder.source);
			expect(await toldWhereItRuns(client)).toBe(oldname);
			expect(asked).toHaveBeenCalledOnce();

			await resume(client, forYes);
			expect(await toldWhereItRuns(client)).toBe(newname);
			expect(asked).toHaveBeenCalledTimes(2);
			for (const [request] of asked.mock.calls) expectQuestion(request, oldname, newname);
			expect(moveFailed).toHaveBeenCalledOnce();
			expectOneNotice(terminal, oldname);
			expect(sessionLifetimes().get(holder.source)).toEqual(["start"]);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"is joined where it runs while only a background job runs in it, in another folder than the one confirmed now",
		async () => {
			const harness = await start();
			// Nothing is renamed: the job is a process in the folder, which Windows does not rename then.
			const sessionId = await store(harness, join(harness.workspacePath, "gone"), { gone: true });
			const p = folder(harness, "p");
			const q = folder(harness, "q");
			const first = await openTerminal(harness, p, { target: continued(harness, sessionId, p) });
			answerTurns(
				harness,
				fauxAssistantMessage(
					fauxToolCall("bash", {
						command: "until [ -f stop ]; do sleep 0.1; done",
						description: "Wait for the stop file",
						background: true,
					}),
					{ stopReason: "toolUse" },
				),
			);
			try {
				await first.client.promptAndWait("start the job", { timeoutMs: WAIT.timeout });
				const jobs = (client: ProtocolClient) =>
					[...client.state.work.values()].map(({ kind, outcome }) => ({ kind, outcome }));
				expect(jobs(first.client)).toEqual([{ kind: "job", outcome: undefined }]);
				await first.quit();
				await left(harness, sessionId, "running");
				const worker = await workerOf(harness, sessionId);

				const second = await openTerminal(harness, q, { target: continued(harness, sessionId, q) });
				expect(await toldWhereItRuns(second.client)).toBe(p);
				expectOneNotice(second, p);
				expect(await workerOf(harness, sessionId)).toBe(worker);
				expect(sessionLifetimes().get(sessionId)).toEqual(["start"]);
				expect(jobs(second.client)).toEqual([{ kind: "job", outcome: undefined }]);
				await second.quit();
			} finally {
				// The job ends before the folders are removed.
				writeFileSync(join(p, "stop"), "");
				await vi.waitFor(
					() => expect(harness.workers.runtimeStates("ws").get(sessionId)?.runtimeActivity).not.toBe("running"),
					WAIT,
				);
			}
		},
		TEST_TIMEOUT_MS,
	);
});

describe("regression #1849: what closes no conversation", () => {
	it(
		"joins one that idles in a confirmed folder that exists, also when this terminal confirmed another one before",
		async () => {
			const harness = await start();
			const sessionId = await store(harness, join(harness.workspacePath, "gone"), { gone: true });
			const p = folder(harness, "p");
			const q = folder(harness, "q");
			const first = await openTerminal(harness, p);
			await resume(first.client, sessionId, p);
			await resume(first.client, first.source);
			await harness.workers.closeConversation("ws", sessionId, "retention");
			await vi.waitFor(async () => expect(await workerOf(harness, sessionId)).toBeUndefined(), WAIT);
			const second = await openTerminal(harness, q);
			await resume(second.client, sessionId, q);
			await resume(second.client, second.source);
			await left(harness, sessionId);
			const worker = await workerOf(harness, sessionId);
			const lifetimes = sessionLifetimes().get(sessionId);

			await resume(first.client, sessionId);
			expect(await toldWhereItRuns(first.client)).toBe(q);
			expect(await workerOf(harness, sessionId)).toBe(worker);
			expect(sessionLifetimes().get(sessionId)).toEqual(lifetimes);
			for (const heard of [first.asked, first.notice, first.moveFailed]) expect(heard).not.toHaveBeenCalled();

			// Confirmed for this open, the other folder is where it goes.
			await resume(first.client, first.source);
			await left(harness, sessionId);
			const third = await openTerminal(harness, p, { target: continued(harness, sessionId, p) });
			expect(await toldWhereItRuns(third.client)).toBe(p);
			expect(sessionLifetimes().get(sessionId)).toEqual([...(lifetimes ?? []), "shutdown", "start"]);
			expect(third.notice).not.toHaveBeenCalled();
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"leads a terminal back to its own after a move that failed, unasked and still open",
		async () => {
			const harness = await start();
			const oldname = folder(harness, "oldname");
			const checkout = join(getWorktreesRoot(harness.agentDir), "ws", "forgotten");
			const unreachable = await store(harness, checkout, { gone: true });
			const { client, source, moveFailed, asked, notice, stopped } = await openTerminal(harness, oldname);
			const worker = await workerOf(harness, source);
			renameSync(oldname, join(dirname(oldname), "newname"));

			await client.intent("switch_session", { sessionId: unreachable });
			await vi.waitFor(() => expect(moveFailed).toHaveBeenCalledOnce(), WAIT);
			await arrived(client, source);
			expect(await toldWhereItRuns(client)).toBe(oldname);
			await expectAnswers(client);
			expect(await workerOf(harness, source)).toBe(worker);
			expect(sessionLifetimes().get(source)).toEqual(["start"]);
			for (const heard of [asked, notice, stopped]) expect(heard).not.toHaveBeenCalled();
		},
		TEST_TIMEOUT_MS,
	);

	it.each([
		["no session change", undefined],
		["opened work", "new" as const],
	])(
		"joins an unused one without a word for an open that is no /resume (%s)",
		async (_why, reason) => {
			const harness = await start();
			const oldname = folder(harness, "oldname");
			const newname = join(dirname(oldname), "newname");
			const sessionId = await converseAndQuit(harness, oldname);
			renameSync(oldname, newname);
			const worker = await workerOf(harness, sessionId);
			const { connector, source, asked, notice } = await openTerminal(harness, newname);

			const opened = await connector.open(
				{
					kind: "session",
					sessionId,
					...(reason === undefined ? {} : { cause: { reason, previousSessionId: source } }),
				},
				{ askHostRequest: asked, onNotice: notice },
			);
			opened.runsIn?.(oldname);
			await opened.transport.close();
			expect(await workerOf(harness, sessionId)).toBe(worker);
			expect(sessionLifetimes().get(sessionId)).toEqual(["start"]);
			for (const heard of [asked, notice]) expect(heard).not.toHaveBeenCalled();
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"joins an unused one without a word from a terminal whose own folder is the renamed one",
		async () => {
			const harness = await start();
			const oldname = folder(harness, "oldname");
			const { client, source, asked, notice, moveFailed } = await openTerminal(harness, oldname);
			await client.promptAndWait("remember me", { timeoutMs: WAIT.timeout });
			const next = (await client.intent("new_session", {})).conversation;
			await arrived(client, next ?? "");
			await left(harness, source);
			const worker = await workerOf(harness, source);
			renameSync(oldname, join(dirname(oldname), "newname"));

			await resume(client, source);
			expect(await toldWhereItRuns(client)).toBe(oldname);
			expect(texts(client, "user")).toEqual(["remember me"]);
			expect(await workerOf(harness, source)).toBe(worker);
			expect(sessionLifetimes().get(source)).toEqual(["start"]);
			for (const heard of [asked, notice, moveFailed]) expect(heard).not.toHaveBeenCalled();
		},
		TEST_TIMEOUT_MS,
	);
});

describe("regression #1849: --approve and --no-approve after Yes", () => {
	/** The CLI options the worker that has `sessionId` open was sent it with. */
	async function configOf(harness: DaemonHarness, sessionId: string) {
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
	}

	function expectAskedOnce({ asked, notice, moveFailed }: Terminal, missing: string, current: string): void {
		expect(asked).toHaveBeenCalledOnce();
		expectQuestion(asked.mock.calls[0]?.[0], missing, current);
		for (const heard of [notice, moveFailed]) expect(heard).not.toHaveBeenCalled();
	}

	it(
		"applies the flag when the conversation opens in the startup project",
		async () => {
			const harness = await start();
			const oldname = folder(harness, "oldname");
			const newname = join(dirname(oldname), "newname");
			const sessionId = await converseAndQuit(harness, oldname);
			renameSync(oldname, newname);

			const terminal = await openTerminal(harness, newname, { config: { trust: false } });
			await resume(terminal.client, sessionId);
			expectAskedOnce(terminal, oldname, newname);
			expect(await toldWhereItRuns(terminal.client)).toBe(newname);
			expect(await configOf(harness, sessionId)).toEqual({ trust: false });
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"leaves the flag out when it opens in another project, although its own folder was the startup project",
		async () => {
			const harness = await start();
			const oldname = folder(harness, "oldname");
			const q = folder(harness, "q");
			const inQ = await store(harness, q);
			const terminal = await openTerminal(harness, oldname, { config: { trust: true } });
			await terminal.client.promptAndWait("remember me", { timeoutMs: WAIT.timeout });
			await resume(terminal.client, inQ);
			await left(harness, terminal.source);
			renameSync(oldname, join(dirname(oldname), "newname"));

			await resume(terminal.client, terminal.source);
			expectAskedOnce(terminal, oldname, q);
			expect(await toldWhereItRuns(terminal.client)).toBe(q);
			expect(await configOf(harness, terminal.source)).toEqual({});
		},
		TEST_TIMEOUT_MS,
	);
});

/** The TUI on a new conversation in `cwd`, through the daemon. */
async function openTui(
	harness: DaemonHarness,
	cwd: string,
	tuiMode: "regular" | "fullscreen",
): Promise<TuiModeFixture> {
	const host = await createTuiHarness({
		globalSettings: { theme: "dark", quietStartup: true, lsp: { enabled: false } },
	});
	cleanups.push(() => host.cleanup());
	const connector = daemonConnector(harness, cwd);
	const tui = await host.startMode({ connector, connect: false, tuiMode, columns: 200, rows: 40 });
	vi.stubEnv("VOLT_CODING_AGENT_DIR", harness.agentDir);
	await tui.connect();
	// Stop the client before disposing its connector, or it tries to reconnect during teardown.
	cleanups.push(() => tui.store.client.stop());
	return tui;
}

/** Type `/resume`, Tab for every folder's conversations, and pick the one named `name`. */
async function pickInResume(tui: TuiModeFixture, name: string): Promise<void> {
	tui.terminal.sendInput("/resume");
	tui.terminal.sendInput(ENTER);
	await expectShown(tui, "Resume Session (Current Folder)");
	tui.terminal.sendInput(TAB);
	await expectShown(tui, "Resume Session (All)", name);
	tui.terminal.sendInput(name);
	await vi.waitFor(async () => expect(await renderedScreen(tui)).not.toContain("(no messages)"), WAIT);
	tui.terminal.sendInput(ENTER);
}

async function expectShown(tui: TuiModeFixture, ...shown: string[]): Promise<void> {
	await vi.waitFor(async () => {
		const screen = await renderedScreen(tui);
		for (const text of shown) expect(screen).toContain(text);
	}, WAIT);
}
