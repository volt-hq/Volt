/**
 * #1814: a daemon that stops while a conversation is opening ends that open
 * at once, and its terminal waits for the daemon to be back. The terminal
 * used to quit, and the daemon waited 90 s for its own worker's answer, which
 * it had refused.
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import type { BuiltinIntentName } from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ConversationUnavailableError,
	connectThrough,
	type ReconnectAttempt,
} from "../../../src/client/conversation-connector.ts";
import type { ProtocolClient } from "../../../src/client/protocol-client.ts";
import { runVoltDaemon, type VoltdRuntimeServices } from "../../../src/daemon/main.ts";
import { probeDaemon } from "../../../src/daemon/spawn.ts";
import { DaemonConnector } from "../../../src/modes/interactive/daemon-connector.ts";
import { type HeldLoads, holdLoads } from "../../fixtures/held-load-extension.ts";
import { createDaemonHarness, type DaemonHarness } from "../daemon-harness.ts";
import { goalWithOutcome, move, planningSnapshot, resumeGoal } from "../daemon-planning.ts";
import { InProcessWorkerLauncher } from "../in-process-worker-launcher.ts";

const HELD_LOAD_EXTENSION_PATH = realpathSync.native(
	fileURLToPath(new URL("../../fixtures/held-load-extension.ts", import.meta.url)),
);
const WAIT = { timeout: 30_000 };
const TEST_TIMEOUT_MS = 60_000;
const DAEMON_STOPS = "The daemon is shutting down";

const cleanups: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await Promise.resolve(cleanup()).catch(() => undefined);
	vi.unstubAllEnvs();
});

async function startHarness(): Promise<DaemonHarness> {
	const harness = await createDaemonHarness({ workerExtensions: [HELD_LOAD_EXTENSION_PATH] });
	cleanups.push(() => harness.dispose());
	// Moves look for stored conversations under the agent directory's sessions.
	vi.stubEnv("VOLT_CODING_AGENT_DIR", harness.agentDir);
	harness.faux.setResponses(["first reply", "second reply"].map((text) => fauxAssistantMessage(text)));
	return harness;
}

/** Hold every load of a conversation's extensions; one a failed test left held does not hold up the cleanup. */
function hold(): HeldLoads {
	const loads = holdLoads();
	cleanups.push(() => loads.release());
	return loads;
}

/** Another daemon on the harness's agent directory, once the one before it stopped. */
async function startDaemon({ agentDir }: DaemonHarness): Promise<{ stop(): Promise<number> }> {
	let services: VoltdRuntimeServices | undefined;
	const exited = runVoltDaemon({ agentDir, foreground: false, workerLauncher: new InProcessWorkerLauncher() }, [
		(runtime) => {
			services = runtime;
			return {};
		},
	]);
	const stop = (): Promise<number> => {
		services?.requestShutdown("cli");
		return exited;
	};
	cleanups.push(stop);
	await vi.waitFor(async () => expect((await probeDaemon(agentDir)).healthy).toBe(true), WAIT);
	return { stop };
}

/** A terminal on a new conversation of the harness's workspace, and what it heard of its connection. */
async function startTerminal(harness: DaemonHarness, options: { persist?: boolean; plan?: boolean } = {}) {
	const cwd = harness.workspacePath;
	const connector = new DaemonConnector({
		agentDir: harness.agentDir,
		startup: { target: { kind: "new" }, cwd },
		spawn: {
			env: {},
			config: {},
			cwd,
			persist: options.persist ?? true,
			session: options.plan ? { plan: true } : {},
		},
		daemon: {
			ensure: async () => ({ ...(await probeDaemon(harness.agentDir)), spawned: false }),
			probe: (agentDir) => probeDaemon(agentDir),
			waitForExit: async () => "exited",
			isServiceProcess: async () => false,
		},
	});
	cleanups.push(() => connector.dispose());
	const reach = connector.open.bind(connector);
	const open = vi.spyOn(connector, "open").mockImplementation(reach);
	const attempts: ReconnectAttempt[] = [];
	const heard = { moveFailed: vi.fn(), reconnected: vi.fn(), stopped: vi.fn() };
	const client = await connectThrough(connector, {
		onReconnecting: (attempt) => attempts.push(attempt),
		onReconnected: heard.reconnected,
		onMoveFailed: heard.moveFailed,
		onStopped: heard.stopped,
	});
	cleanups.push(() => client.stop());
	const source = client.conversation;
	if (source === undefined) throw new Error("The terminal is on no conversation");
	await client.promptAndWait("first");
	return {
		client,
		source,
		attempts,
		...heard,
		open,
		reach,
		/** The conversations the terminal asked for, by id, in order; the startup one has none yet. */
		asked: () => open.mock.calls.map(([target]) => (target.kind === "startup" ? "startup" : target.sessionId)),
	};
}

function assistantTexts(client: ProtocolClient): string[] {
	return client.state.entries.flatMap((entry) => {
		const message = entry.type === "message" ? entry.payload?.message : undefined;
		if (message?.role !== "assistant") return [];
		return [message.content.map((block) => ("text" in block ? block.text : "")).join("")];
	});
}

const moves: ReadonlyArray<{
	readonly how: string;
	readonly intent: BuiltinIntentName;
	input(harness: DaemonHarness): Promise<Record<string, unknown>>;
}> = [
	{ how: "/clear", intent: "new_session", input: async () => ({}) },
	{
		how: "/resume",
		intent: "switch_session",
		// A stored conversation no worker hosts: opening it loads its extensions.
		input: async (harness) => ({ sessionId: (await harness.createSession()).sessionId }),
	},
];

it.each(["initial", "later"])(
	"#2032: restarting the daemon preserves the %s conversation's incomplete Build goal after --plan",
	async (which) => {
		const harness = await startHarness();
		const { client, source, reconnected } = await startTerminal(harness, { plan: true });
		await client.intent("set_agent_mode", { mode: "build" });
		const sessionId = which === "initial" ? source : await move(client);
		if (which === "later") expect(sessionId).not.toBe(source);
		const goal = await goalWithOutcome(harness, client, "incomplete");
		const before = planningSnapshot(client);

		expect(await harness.shutdown()).toBe(0);
		await startDaemon(harness);
		await vi.waitFor(() => expect(reconnected).toHaveBeenCalledOnce(), WAIT);
		await client.caughtUp();
		expect(client.conversation).toBe(sessionId);
		expect(planningSnapshot(client)).toEqual(before);
		await resumeGoal(harness, client, goal);
	},
	TEST_TIMEOUT_MS,
);

describe("regression #1814: a daemon that stops while a conversation is opening", () => {
	it.each(moves)(
		"does not wait for the target of $how, and its terminal goes back to the conversation it left",
		async ({ intent, input }) => {
			const harness = await startHarness();
			const { client, source, reconnected, moveFailed, stopped, asked } = await startTerminal(harness);
			const loads = hold();
			const target = (await client.intent(intent, await input(harness))).conversation;
			await vi.waitFor(() => expect(loads.waiting).toBe(1), WAIT);
			expect((await harness.status()).workers).toMatchObject([{ state: "live", sessionIds: [source, target] }]);

			const stopping = harness.shutdown();
			await vi.waitFor(() => expect(moveFailed).toHaveBeenCalledOnce(), WAIT);
			expect(moveFailed.mock.calls[0]).toEqual([expect.objectContaining({ message: DAEMON_STOPS }), target]);
			expect(await stopping).toBe(0);
			// Neither the daemon nor its worker waited for the target, which still loads.
			expect(loads.waiting).toBe(1);

			loads.release();
			await startDaemon(harness);
			await vi.waitFor(() => expect(reconnected).toHaveBeenCalled(), WAIT);
			expect(client.moving).toBeUndefined();
			expect(client.conversation).toBe(source);
			await client.promptAndWait("second");
			expect(assistantTexts(client)).toEqual(["first reply", "second reply"]);
			expect(asked().filter((conversation) => conversation === target)).toHaveLength(1);
			expect(moveFailed).toHaveBeenCalledOnce();
			expect(stopped).not.toHaveBeenCalled();
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"leaves a terminal that is reconnecting waiting for the next daemon, when it stops again",
		async () => {
			const harness = await startHarness();
			const { client, source, attempts, reconnected, stopped } = await startTerminal(harness);
			const loads = hold();
			expect(await harness.shutdown()).toBe(0);
			const second = await startDaemon(harness);
			// The second daemon's worker opens the conversation again for the terminal.
			await vi.waitFor(() => expect(loads.waiting).toBe(1), WAIT);

			expect(await second.stop()).toBe(0);
			expect(loads.waiting).toBe(1);
			await vi.waitFor(() => expect(attempts.map(({ error }) => error?.message)).toContain(DAEMON_STOPS), WAIT);
			expect(client.disconnected).toBe(true);
			expect(stopped).not.toHaveBeenCalled();
			expect(reconnected).not.toHaveBeenCalled();

			loads.release();
			await startDaemon(harness);
			await vi.waitFor(() => expect(reconnected).toHaveBeenCalled(), WAIT);
			expect(client.conversation).toBe(source);
			await client.promptAndWait("second");
			expect(assistantTexts(client)).toEqual(["first reply", "second reply"]);
			expect(stopped).not.toHaveBeenCalled();
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"ends the way back when the conversation left was only in the memory of a worker of the daemon before",
		async () => {
			const harness = await startHarness();
			const { client, attempts, moveFailed, stopped, open, reach } = await startTerminal(harness, {
				persist: false,
			});
			// The daemon is replaced while the terminal moves.
			open.mockImplementationOnce(async (...target) => {
				await harness.shutdown();
				return reach(...target);
			});
			await client.intent("new_session", {});
			await vi.waitFor(() => expect(attempts).not.toEqual([]), WAIT);
			expect(moveFailed).toHaveBeenCalledOnce();
			expect(stopped).not.toHaveBeenCalled();

			await startDaemon(harness);
			await vi.waitFor(() => expect(stopped).toHaveBeenCalledOnce(), WAIT);
			const [error] = stopped.mock.calls[0] ?? [];
			expect(error).toBeInstanceOf(ConversationUnavailableError);
			expect(String(error)).toContain(
				"This conversation was kept only in its worker's memory (--no-session), and that worker exited",
			);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"goes back at once with the extension load error, without reapplying --plan (#2032)",
		async () => {
			const harness = await startHarness();
			const { client, source, attempts, moveFailed, stopped, asked } = await startTerminal(harness, { plan: true });
			await client.intent("set_agent_mode", { mode: "build" });
			await vi.waitFor(() => expect(client.state.planning?.mode).toBe("build"), WAIT);
			const before = planningSnapshot(client);
			const loads = hold();
			const target = (await client.intent("new_session", {})).conversation;
			await vi.waitFor(() => expect(loads.waiting).toBe(1), WAIT);
			loads.fail(new Error("held-load broke"));

			await vi.waitFor(() => {
				expect(moveFailed).toHaveBeenCalledOnce();
				expect(client.conversation).toBe(source);
				expect(client.moving).toBeUndefined();
			}, WAIT);
			await client.caughtUp();
			await client.promptAndWait("second");
			expect(planningSnapshot(client)).toEqual(before);
			expect(assistantTexts(client)).toEqual(["first reply", "second reply"]);
			expect(moveFailed).toHaveBeenCalledOnce();
			const [error, failed] = moveFailed.mock.calls[0] ?? [];
			expect(failed).toBe(target);
			expect(String(error)).toContain("Failed to load extension");
			expect(String(error)).toContain("held-load broke");
			expect(asked()).toEqual(["startup", target, source]);
			expect(attempts).toEqual([]);
			expect(stopped).not.toHaveBeenCalled();
		},
		TEST_TIMEOUT_MS,
	);
});
