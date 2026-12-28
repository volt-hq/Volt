/**
 * #1838: a conversation whose folder no longer exists runs in another folder
 * only once the user said so. Through a daemon, `/resume` used to run it in
 * the terminal's folder without a word. Now the host asks first, the answer
 * travels with the move, a conversation still open is joined where it runs,
 * and it goes on there after a lost connection. #1871: when the folder is gone
 * by then, the terminal that shows the conversation asks too, instead of
 * quitting, and offers the folder it was started in.
 */

import { existsSync, mkdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import type { HostPromptRequest, HostResponse } from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type ConnectorOpenOptions,
	ConversationUnavailableError,
	connectThrough,
} from "../../../src/client/conversation-connector.ts";
import type { ProtocolClient } from "../../../src/client/protocol-client.ts";
import type { HostClient } from "../../../src/core/host/targets.ts";
import { MissingSessionCwdError } from "../../../src/core/session-cwd.ts";
import { getDefaultSessionDirPath, SessionManager, type SessionReference } from "../../../src/core/session-manager.ts";
import type { DaemonClient } from "../../../src/daemon/control-client.ts";
import type { ConversationOpenTarget } from "../../../src/daemon/control-protocol.ts";
import { probeDaemon } from "../../../src/daemon/spawn.ts";
import { getWorktreesRoot } from "../../../src/daemon/worktree-manager.ts";
import { formatCwdForFooter } from "../../../src/modes/interactive/components/footer.ts";
import { DaemonConnector } from "../../../src/modes/interactive/daemon-connector.ts";
import { OPEN_QUESTION_TYPING_GUARD_MS } from "../../../src/modes/interactive/interactive-mode.ts";
import { createDaemonHarness, type DaemonHarness } from "../daemon-harness.ts";
import { createHostHarness } from "../host-harness.ts";
import { choose, createTuiHarness, renderedScreen, type TuiModeFixture } from "../tui-harness.ts";

const SWITCH_EXTENSION_PATH = realpathSync.native(
	fileURLToPath(new URL("../../fixtures/switch-command-extension.ts", import.meta.url)),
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
});

/** A daemon with two registered workspaces: the harness's, P, and Q beside it. */
async function start(): Promise<{ harness: DaemonHarness; p: string; q: string }> {
	const harness = await createDaemonHarness({ workerExtensions: [SWITCH_EXTENSION_PATH] });
	cleanups.push(() => harness.dispose());
	// Moves look for stored conversations under the agent directory's sessions.
	vi.stubEnv("VOLT_CODING_AGENT_DIR", harness.agentDir);
	harness.faux.setResponses(Array.from({ length: 8 }, () => fauxAssistantMessage("answered")));
	const q = join(dirname(harness.workspacePath), "q");
	mkdirSync(q);
	const registered = await harness.control.request({ type: "workspace_register", name: "q", path: q });
	expect(registered.type).toBe("ok");
	return { harness, p: harness.workspacePath, q };
}

/** Store a conversation of `cwd`, created when it does not exist; `gone` removes the folder again. */
async function store(
	harness: DaemonHarness,
	cwd: string,
	options: { gone?: boolean; name?: string } = {},
): Promise<SessionReference> {
	mkdirSync(cwd, { recursive: true });
	const manager = await SessionManager.create(cwd, getDefaultSessionDirPath(harness.agentDir));
	await manager.logWriter.appendMessage({ role: "user", content: "stored question", timestamp: 1 });
	if (options.name !== undefined) await manager.logWriter.appendSessionInfo(options.name);
	const ref = manager.getSessionRef();
	await manager.closePersistence();
	if (ref === undefined) throw new Error("The session is not stored");
	if (options.gone) rmSync(cwd, { recursive: true });
	return ref;
}

function daemonConnector(
	harness: DaemonHarness,
	cwd: string,
	startup: { target: ConversationOpenTarget; cwd: string } = { target: { kind: "new" }, cwd },
): DaemonConnector {
	const connector = new DaemonConnector({
		agentDir: harness.agentDir,
		startup,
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

/** A terminal in `cwd`, on a new conversation unless its `connector` opens another: its client, without a screen. */
async function openTerminal(
	harness: DaemonHarness,
	cwd: string,
	askHostRequest?: ConnectorOpenOptions["askHostRequest"],
	connector = daemonConnector(harness, cwd),
) {
	const heard = {
		moveFailed: vi.fn(),
		reconnected: vi.fn(),
		stopped: vi.fn(),
		/** Asked for a folder no workspace holds that is sensitive: the agent directory, or one that holds it. */
		askedToRegister: vi.fn(async () => "local" as const),
	};
	const client = await connectThrough(connector, {
		...(askHostRequest === undefined ? {} : { askHostRequest }),
		askWorkspaceRegistration: heard.askedToRegister,
		onMoveFailed: heard.moveFailed,
		onReconnected: heard.reconnected,
		onStopped: heard.stopped,
	});
	cleanups.push(() => client.stop());
	const source = client.conversation;
	if (source === undefined) throw new Error("The terminal is on no conversation");
	return { connector, client, source, ...heard };
}

/** The TUI on a new conversation in the harness's workspace, through the daemon. */
async function openTui(harness: DaemonHarness, tuiMode: "regular" | "fullscreen"): Promise<TuiModeFixture> {
	const host = await createTuiHarness({
		globalSettings: { theme: "dark", quietStartup: true, lsp: { enabled: false } },
	});
	cleanups.push(() => host.cleanup());
	const connector = daemonConnector(harness, harness.workspacePath);
	const tui = await host.startMode({ connector, connect: false, tuiMode, columns: 200, rows: 40 });
	vi.stubEnv("VOLT_CODING_AGENT_DIR", harness.agentDir);
	await tui.connect();
	// Stop the client before disposing its connector, or it tries to reconnect during teardown.
	cleanups.push(() => tui.store.client.stop());
	return tui;
}

async function expectShown(tui: TuiModeFixture, ...texts: string[]): Promise<void> {
	await vi.waitFor(async () => {
		const shown = await renderedScreen(tui);
		for (const text of texts) expect(shown).toContain(text);
	}, WAIT);
}

async function arrived(client: ProtocolClient, sessionId: string): Promise<void> {
	await vi.waitFor(() => {
		expect(client.moving).toBeUndefined();
		expect(client.conversation).toBe(sessionId);
	}, WAIT);
	await client.caughtUp();
}

/** Resume `sessionId` as `/resume` does, in the folder the user confirmed when one is given. */
async function resume(client: ProtocolClient, sessionId: string, confirmed?: string): Promise<void> {
	const accepted = await client.intent("switch_session", {
		sessionId,
		...(confirmed === undefined ? {} : { cwdOverride: confirmed }),
	});
	expect(accepted.conversation).toBe(sessionId);
	await arrived(client, sessionId);
}

/** The host has the user asked: it names the missing folder and the one the client is in, and moves nobody. */
async function expectAsked(client: ProtocolClient, sessionId: string, missing: string, current: string): Promise<void> {
	const before = client.conversation;
	const rejected = client.intent("switch_session", { sessionId });
	await expect(rejected).rejects.toMatchObject({ reason: { code: "unavailable" } });
	await expect(rejected).rejects.toThrow(missing);
	await expect(rejected).rejects.toThrow(`Current working directory: ${current}`);
	expect(client.conversation).toBe(before);
}

async function cwdOf(client: ProtocolClient): Promise<string> {
	return (await client.query("conversation_info")).cwd;
}

/** The id of the worker that has `sessionId` open. */
async function workerOf(harness: DaemonHarness, sessionId: string): Promise<string | undefined> {
	return (await harness.status()).workers.find((worker) => worker.sessionIds.includes(sessionId))?.workerId;
}

/** Close `sessionId`, as Volt does some time after its last client left. */
async function close(harness: DaemonHarness, sessionId: string): Promise<void> {
	const workspace = harness.workers.workspaceHosting(sessionId);
	if (workspace === undefined) throw new Error("The conversation is not open");
	await harness.workers.closeConversation(workspace, sessionId, "retention");
	await vi.waitFor(async () => expect(await workerOf(harness, sessionId)).toBeUndefined(), WAIT);
}

/** End the worker that has `sessionId` open. */
async function endWorker(harness: DaemonHarness, sessionId: string): Promise<void> {
	const workerId = await workerOf(harness, sessionId);
	if (workerId === undefined) throw new Error("The conversation is not open");
	await harness.workers.retireWorker(workerId, "retention");
}

function answers(client: ProtocolClient): number {
	return client.state.entries.filter(
		(entry) => entry.type === "message" && entry.payload?.message.role === "assistant",
	).length;
}

async function expectAnswers(client: ProtocolClient): Promise<void> {
	const before = answers(client);
	await client.promptAndWait("are you there?", { timeoutMs: WAIT.timeout });
	expect(answers(client)).toBe(before + 1);
}

/** The terminal goes on in `sessionId` and in `folder` after the worker that had it open exited. */
async function expectGoesOn(
	terminal: Awaited<ReturnType<typeof openTerminal>>,
	sessionId: string,
	folder: string,
): Promise<void> {
	await vi.waitFor(() => expect(terminal.reconnected).toHaveBeenCalled(), WAIT);
	expect(terminal.stopped).not.toHaveBeenCalled();
	expect(terminal.client.conversation).toBe(sessionId);
	expect(await cwdOf(terminal.client)).toBe(folder);
	await expectAnswers(terminal.client);
}

describe("regression #1838: resuming a conversation whose folder is gone, through the daemon", () => {
	it.each(["regular", "fullscreen"] as const)(
		"asks in /resume, stays after Escape and No, and opens in the folder named after Yes (%s)",
		async (tuiMode) => {
			const { harness, p } = await start();
			const missing = join(dirname(p), "gone");
			const { sessionId } = await store(harness, missing, { gone: true, name: "homeless" });
			const tui = await openTui(harness, tuiMode);
			const source = tui.store.conversation;
			const pick = async (): Promise<void> => {
				tui.terminal.sendInput("/resume");
				tui.terminal.sendInput(ENTER);
				await expectShown(tui, "Resume Session (Current Folder)");
				tui.terminal.sendInput(TAB);
				await expectShown(tui, "Resume Session (All)", "homeless");
				tui.terminal.sendInput("homeless");
				await vi.waitFor(async () => expect(await renderedScreen(tui)).not.toContain("(no messages)"), WAIT);
				tui.terminal.sendInput(ENTER);
				await expectShown(tui, QUESTION, missing, "continue in current cwd", p);
			};
			const expectStayed = async (): Promise<void> => {
				await vi.waitFor(async () => expect(await renderedScreen(tui)).not.toContain(QUESTION), WAIT);
				await expectShown(tui, "Resume cancelled");
				expect(tui.store.conversation).toBe(source);
				await expectAnswers(tui.store.client);
				expect(await workerOf(harness, sessionId)).toBeUndefined();
			};

			await pick();
			tui.terminal.sendInput(ESCAPE);
			await expectStayed();

			await pick();
			await choose(tui, "No");
			await expectStayed();

			await pick();
			await choose(tui, "Yes");
			await expectShown(tui, "Resumed session in current cwd");
			expect(tui.store.conversation).toBe(sessionId);
			expect(await cwdOf(tui.store.client)).toBe(p);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"joins it without a question where it is still open, and asks again, naming the folder of then, once it closed",
		async () => {
			const { harness, p, q } = await start();
			const missing = join(dirname(p), "gone");
			const { sessionId } = await store(harness, missing, { gone: true });
			const inQ = await store(harness, q);
			const { client } = await openTerminal(harness, p);

			await expectAsked(client, sessionId, missing, p);
			await resume(client, sessionId, p);
			expect(await cwdOf(client)).toBe(p);
			const worker = await workerOf(harness, sessionId);

			await resume(client, inQ.sessionId);
			expect(await cwdOf(client)).toBe(q);
			await resume(client, sessionId);
			expect(await cwdOf(client)).toBe(p);
			expect(await workerOf(harness, sessionId)).toBe(worker);

			await resume(client, inQ.sessionId);
			await close(harness, sessionId);
			await expectAsked(client, sessionId, missing, q);
			await resume(client, sessionId, q);
			expect(await cwdOf(client)).toBe(q);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"asks for one this terminal had open before its folder was removed",
		async () => {
			const { harness, p } = await start();
			const folder = join(dirname(p), "removed-later");
			const { sessionId } = await store(harness, folder);
			const { client, source, moveFailed } = await openTerminal(harness, p);
			await resume(client, sessionId);
			expect(await cwdOf(client)).toBe(folder);
			await resume(client, source);
			await close(harness, sessionId);
			rmSync(folder, { recursive: true });

			await expectAsked(client, sessionId, folder, p);
			await resume(client, sessionId, p);
			expect(await cwdOf(client)).toBe(p);
			expect(moveFailed).not.toHaveBeenCalled();
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"goes on in the confirmed folder after its worker exited, for the terminal that confirmed and one that joined",
		async () => {
			const { harness, p, q } = await start();
			const { sessionId } = await store(harness, join(dirname(p), "gone"), { gone: true });
			const confirmed = await openTerminal(harness, p);
			await resume(confirmed.client, sessionId, p);
			const joined = await openTerminal(harness, q);
			await resume(joined.client, sessionId);
			for (const { client } of [confirmed, joined]) expect(await cwdOf(client)).toBe(p);

			await endWorker(harness, sessionId);
			for (const terminal of [confirmed, joined]) await expectGoesOn(terminal, sessionId, p);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"asks in the conversation for ctx.switchSession(), and goes on in the confirmed folder after its worker exited",
		async () => {
			const { harness, p } = await start();
			const missing = join(p, "gone");
			const ref = await store(harness, missing, { gone: true });
			const tui = await openTui(harness, "regular");

			// It is answered once the command ended, which asks first.
			void tui.submit(`/switch-to ${JSON.stringify(ref)}`);
			await expectShown(tui, QUESTION, missing, "continue in current cwd", p);
			await choose(tui, "Yes");
			await vi.waitFor(() => expect(tui.store.conversation).toBe(ref.sessionId), WAIT);
			expect(await cwdOf(tui.store.client)).toBe(p);

			const before = await workerOf(harness, ref.sessionId);
			await endWorker(harness, ref.sessionId);
			await vi.waitFor(async () => {
				const after = await workerOf(harness, ref.sessionId);
				expect(after).toBeDefined();
				expect(after).not.toBe(before);
			}, WAIT);
			await expectAnswers(tui.store.client);
			expect(tui.store.conversation).toBe(ref.sessionId);
			expect(await cwdOf(tui.store.client)).toBe(p);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"never runs one of a managed worktree that cannot be restored elsewhere",
		async () => {
			const { harness, p } = await start();
			const checkout = join(getWorktreesRoot(harness.agentDir), "ws", "forgotten");
			const { sessionId } = await store(harness, checkout, { gone: true });
			const { client, source, moveFailed, stopped } = await openTerminal(harness, p);

			await client.intent("switch_session", { sessionId });
			await vi.waitFor(() => expect(moveFailed).toHaveBeenCalledOnce(), WAIT);
			expect(String(moveFailed.mock.calls[0]?.[0])).toContain("Cannot restore the session's managed worktree");
			await arrived(client, source);
			await expectAnswers(client);
			expect(await workerOf(harness, sessionId)).toBeUndefined();
			expect(existsSync(checkout)).toBe(false);
			expect(stopped).not.toHaveBeenCalled();
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"stays where it is open after its own folder came back, and opens there again once it closed",
		async () => {
			const { harness, p, q } = await start();
			const folder = join(q, "comes-back");
			const { sessionId } = await store(harness, folder, { gone: true });
			const confirmed = await openTerminal(harness, p);
			await expectAsked(confirmed.client, sessionId, folder, p);
			await resume(confirmed.client, sessionId, p);
			await resume(confirmed.client, confirmed.source);
			mkdirSync(folder);

			const joined = await openTerminal(harness, q);
			for (const { client } of [confirmed, joined]) {
				await resume(client, sessionId);
				expect(await cwdOf(client)).toBe(p);
			}
			await endWorker(harness, sessionId);
			for (const terminal of [confirmed, joined]) await expectGoesOn(terminal, sessionId, p);

			for (const { client, source } of [confirmed, joined]) await resume(client, source);
			await close(harness, sessionId);
			await resume(confirmed.client, sessionId);
			expect(await cwdOf(confirmed.client)).toBe(folder);
			for (const terminal of [confirmed, joined]) expect(terminal.moveFailed).not.toHaveBeenCalled();
		},
		TEST_TIMEOUT_MS,
	);
});

describe("regression #1871: the folder of the conversation a terminal shows is gone when its worker exits", () => {
	type Ask = NonNullable<ConnectorOpenOptions["askHostRequest"]>;

	/** Answers every question with `response`. */
	const answering = (response: HostResponse | undefined) => vi.fn<Ask>(async () => response);

	/** The daemon asked whether to continue a conversation of the folder `missing` in `current`. */
	function expectQuestion(request: HostPromptRequest | undefined, missing: string, current: string): void {
		expect(request).toMatchObject({ kind: "confirm", title: QUESTION });
		const message = request?.kind === "confirm" ? request.message : "";
		expect(message).toContain(missing);
		expect(message).toContain(`continue in current cwd\n${current}`);
	}

	/** The terminal stopped once, and said of the conversation of `missing` what to do; no worker opened it. */
	async function expectClosed(
		harness: DaemonHarness,
		{ stopped, reconnected }: Awaited<ReturnType<typeof openTerminal>>,
		sessionId: string,
		missing: string,
	): Promise<void> {
		await vi.waitFor(() => expect(stopped).toHaveBeenCalled(), WAIT);
		expect(stopped).toHaveBeenCalledOnce();
		const error: unknown = stopped.mock.calls[0]?.[0];
		expect(error).toBeInstanceOf(ConversationUnavailableError);
		for (const text of [missing, "The conversation is kept", "`volt -r` in another folder"]) {
			expect(String(error)).toContain(text);
		}
		expect(reconnected).not.toHaveBeenCalled();
		expect(await workerOf(harness, sessionId)).toBeUndefined();
	}

	/** The folder `folder` is renamed, and the worker that has its conversation `sessionId` open exits. */
	async function renameAndEndWorker(harness: DaemonHarness, folder: string, sessionId: string): Promise<void> {
		renameSync(folder, `${folder}-renamed`);
		await endWorker(harness, sessionId);
	}

	it.each(["regular", "fullscreen"] as const)(
		"asks, opens nothing before the answer, and shows it going on in the folder Volt was started in after Yes (%s)",
		async (tuiMode) => {
			const { harness, p } = await start();
			const folder = join(dirname(p), "shown-folder");
			const ref = await store(harness, folder);
			const tui = await openTui(harness, tuiMode);
			const footer = async (): Promise<string> =>
				(await renderedScreen(tui)).trimEnd().split("\n").slice(-4).join("\n");
			const inFooter = (cwd: string): string => formatCwdForFooter(cwd, process.env.HOME || process.env.USERPROFILE);
			await tui.resume(ref);
			await expectAnswers(tui.store.client);
			await vi.waitFor(async () => expect(await footer()).toContain(inFooter(folder)), WAIT);

			await renameAndEndWorker(harness, folder, ref.sessionId);
			await expectShown(tui, QUESTION, folder, "continue in current cwd", p);
			expect(await workerOf(harness, ref.sessionId)).toBeUndefined();

			// Keys pressed as a question of an open appears do not answer it.
			await new Promise((resolve) => setTimeout(resolve, OPEN_QUESTION_TYPING_GUARD_MS + 100));
			await choose(tui, "Yes");
			await vi.waitFor(async () => {
				const shown = await footer();
				expect(shown).toContain(inFooter(p));
				expect(shown).not.toContain(inFooter(folder));
			}, WAIT);
			expect(tui.store.conversation).toBe(ref.sessionId);
			expect(await cwdOf(tui.store.client)).toBe(p);
			await expectShown(tui, "stored question", "are you there?", "answered");
			await expectAnswers(tui.store.client);

			const before = await workerOf(harness, ref.sessionId);
			await endWorker(harness, ref.sessionId);
			// A question would hold the open: nobody answers one here.
			await vi.waitFor(async () => {
				const after = await workerOf(harness, ref.sessionId);
				expect(after).toBeDefined();
				expect(after).not.toBe(before);
			}, WAIT);
			await expectAnswers(tui.store.client);
			expect(await cwdOf(tui.store.client)).toBe(p);
			expect(await footer()).toContain(inFooter(p));
		},
		TEST_TIMEOUT_MS,
	);

	it.each<[string, HostResponse | undefined]>([
		["No", { confirmed: false }],
		["Escape", { cancelled: true }],
		["no answer", undefined],
	])(
		"stops after %s, says what to do, and opens it nowhere",
		async (_answer, response) => {
			const { harness, p } = await start();
			const folder = join(dirname(p), "shown-folder");
			const { sessionId } = await store(harness, folder);
			const asked = answering(response);
			const terminal = await openTerminal(harness, p, asked);
			await resume(terminal.client, sessionId);

			await renameAndEndWorker(harness, folder, sessionId);
			await expectClosed(harness, terminal, sessionId, folder);
			expect(asked).toHaveBeenCalledOnce();
			expectQuestion(asked.mock.calls[0]?.[0], folder, p);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"stops with the same words, unasked, when the folder Volt was started in is the one that is gone",
		async () => {
			const { harness, p } = await start();
			const folder = join(dirname(p), "started-in");
			mkdirSync(folder);
			const asked = answering({ confirmed: true });
			const terminal = await openTerminal(harness, folder, asked);
			await expectAnswers(terminal.client);

			await renameAndEndWorker(harness, folder, terminal.source);
			await expectClosed(harness, terminal, terminal.source, folder);
			expect(asked).not.toHaveBeenCalled();
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"asks every terminal that shows it about its own folder, and they all go on where the first Yes opened it",
		async () => {
			const { harness, p, q } = await start();
			const folder = join(dirname(p), "shown-folder");
			const { sessionId } = await store(harness, folder);
			const terminals = [];
			for (const cwd of [p, q]) {
				const answer = Promise.withResolvers<HostResponse>();
				const asked = vi.fn<Ask>(() => answer.promise);
				const terminal = await openTerminal(harness, cwd, asked);
				await resume(terminal.client, sessionId);
				expect(await cwdOf(terminal.client)).toBe(folder);
				terminals.push({ ...terminal, cwd, asked, answer });
			}

			await renameAndEndWorker(harness, folder, sessionId);
			for (const { asked, cwd } of terminals) {
				await vi.waitFor(() => expect(asked).toHaveBeenCalled(), WAIT);
				expectQuestion(asked.mock.calls[0]?.[0], folder, cwd);
			}
			expect(await workerOf(harness, sessionId)).toBeUndefined();

			let worker: string | undefined;
			for (const terminal of terminals) {
				terminal.answer.resolve({ confirmed: true });
				await expectGoesOn(terminal, sessionId, p);
				worker ??= await workerOf(harness, sessionId);
				const hosting = (await harness.status()).workers.filter(({ sessionIds }) => sessionIds.includes(sessionId));
				expect(hosting.map(({ workerId }) => workerId)).toEqual([worker]);
			}

			for (const { reconnected } of terminals) reconnected.mockClear();
			await endWorker(harness, sessionId);
			for (const terminal of terminals) {
				await expectGoesOn(terminal, sessionId, p);
				expect(terminal.asked).toHaveBeenCalledOnce();
			}
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"asks again when the daemon goes away during the question, and goes on after Yes",
		async () => {
			const { harness, p } = await start();
			const folder = join(dirname(p), "shown-folder");
			const { sessionId } = await store(harness, folder);
			const asked = answering({ confirmed: true }).mockImplementationOnce(
				(_request, signal) =>
					new Promise((resolve) => signal.addEventListener("abort", () => resolve(undefined), { once: true })),
			);
			const terminal = await openTerminal(harness, p, asked);
			await resume(terminal.client, sessionId);
			await renameAndEndWorker(harness, folder, sessionId);
			await vi.waitFor(() => expect(asked).toHaveBeenCalledOnce(), WAIT);

			// As the connector notices a daemon that went away.
			await (terminal.connector as unknown as { control: DaemonClient }).control.close();
			expect(asked.mock.calls[0]?.[1].aborted).toBe(true);
			await expectGoesOn(terminal, sessionId, p);
			expect(asked).toHaveBeenCalledTimes(2);
			for (const [request] of asked.mock.calls) expectQuestion(request, folder, p);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"asks once when the folder Volt was started in has to be registered after Yes",
		async () => {
			const { harness, p } = await start();
			const folder = join(dirname(p), "shown-folder");
			const { sessionId, sessionDirectory: sessionDir } = await store(harness, folder);
			// It holds the agent directory, and Volt was started there on the other folder's conversation.
			const startedIn = dirname(p);
			const asked = answering({ confirmed: true });
			const target = { kind: "session", sessionId, sessionDir } as const;
			const connector = daemonConnector(harness, startedIn, { target, cwd: folder });
			const terminal = await openTerminal(harness, startedIn, asked, connector);
			expect(terminal.source).toBe(sessionId);
			expect(terminal.askedToRegister).not.toHaveBeenCalled();

			await renameAndEndWorker(harness, folder, sessionId);
			await expectGoesOn(terminal, sessionId, startedIn);
			expect(terminal.askedToRegister).toHaveBeenCalledOnce();
			expect(terminal.askedToRegister).toHaveBeenCalledWith(startedIn);
			expect(asked).toHaveBeenCalledOnce();
			expectQuestion(asked.mock.calls[0]?.[0], folder, startedIn);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"never offers another folder for one of a managed worktree that cannot be restored",
		async () => {
			const { harness, p } = await start();
			const checkout = join(getWorktreesRoot(harness.agentDir), "ws", "removed");
			await harness.services.stateManager.upsertWorktree({
				workspaceName: harness.workspaceName,
				id: "removed",
				path: checkout,
				branch: "volt/removed",
				createdAt: 1,
				disposable: true,
				sessionIds: [],
			});
			const { sessionId } = await store(harness, checkout);
			const asked = answering({ confirmed: true });
			const terminal = await openTerminal(harness, p, asked);
			await resume(terminal.client, sessionId);
			expect(await cwdOf(terminal.client)).toBe(checkout);

			await renameAndEndWorker(harness, checkout, sessionId);
			await vi.waitFor(() => expect(terminal.stopped).toHaveBeenCalledOnce(), WAIT);
			expect(String(terminal.stopped.mock.calls[0]?.[0])).toContain("Cannot restore the session's managed worktree");
			expect(asked).not.toHaveBeenCalled();
			expect(await workerOf(harness, sessionId)).toBeUndefined();
		},
		TEST_TIMEOUT_MS,
	);
});

describe("regression #1838: a host that redirects its clients", () => {
	it("has a local client asked before the source's extensions hear of the move, and redirects a phone as before", async () => {
		const harness = await createHostHarness({ whenUnattached: "keep" });
		cleanups.push(() => harness.cleanup());
		const source = await harness.openStartup();
		const missing = join(harness.tempDir, "gone");
		mkdirSync(missing);
		const manager = await SessionManager.create(missing, source.session.sessionManager.getSessionDir());
		await manager.logWriter.appendSessionInfo("homeless");
		const ref = manager.getSessionRef();
		await manager.closePersistence();
		if (ref === undefined) throw new Error("The session is not stored");
		rmSync(missing, { recursive: true });
		const redirects: string[] = [];
		const client = (id: string, remote: boolean): HostClient => ({
			id,
			...(remote ? { remote } : {}),
			move: { kind: "redirect", redirect: (sessionId) => void redirects.push(sessionId) },
		});
		const local = client("tui", false);
		const phone = client("phone", true);
		await harness.host.attach(local, source);
		await harness.host.attach(phone, source);

		const refused = harness.host.redirectFor(local, { kind: "session", ref });
		await expect(refused).rejects.toBeInstanceOf(MissingSessionCwdError);
		await expect(refused).rejects.toMatchObject({ issue: { sessionCwd: missing, fallbackCwd: source.cwd } });
		expect(redirects).toEqual([]);
		expect(harness.host.conversationOf(local)).toBe(source);
		expect(harness.events.map((event) => event.type)).not.toContain("session_before_switch");

		await expect(harness.host.redirectFor(phone, { kind: "session", ref })).resolves.toEqual({
			cancelled: false,
			sessionId: ref.sessionId,
		});
		expect(redirects).toEqual([ref.sessionId]);
	});
});
