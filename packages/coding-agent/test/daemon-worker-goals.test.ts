/**
 * Goals in the daemon's workers (`/goal`): a conversation stays open and the
 * computer awake while its goal is active, also between the goal's turns and
 * with no client, and neither once the goal ended. A turn fails without a
 * retry here, so that the goal waits a minute for its next one while nothing
 * else keeps its conversation.
 */

import { EventEmitter } from "node:events";
import { type AssistantMessage, fauxAssistantMessage } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type ConversationOpened,
	type ConversationOpenRequest,
	openDaemonConversation,
} from "../src/client/daemon-conversation.ts";
import { ProtocolClient } from "../src/client/protocol-client.ts";
import type { DaemonClient } from "../src/daemon/control-client.ts";
import { KeepAwakeController, type KeepAwakeControllerOptions } from "../src/daemon/keep-awake.ts";
import { WorkerConversations } from "../src/daemon/worker/hosted.ts";
import { createDaemonHarness, type DaemonHarness, type DaemonHarnessOptions } from "./suite/daemon-harness.ts";
import { InProcessWorkerLauncher } from "./suite/in-process-worker-launcher.ts";

const TTL_MS = 300;
const OBJECTIVE = "Complete the CSV export";

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

async function startHarness(options: DaemonHarnessOptions = {}): Promise<DaemonHarness> {
	const harness = await createDaemonHarness({ detachedRuntimeTtlMs: TTL_MS, ...options });
	cleanups.push(() => harness.dispose());
	return harness;
}

/** Open a conversation as a TUI, a new one by default, and connect a protocol client on its stream. */
async function openTui(
	harness: DaemonHarness,
	tui: DaemonClient,
	target: ConversationOpenRequest["target"] = { kind: "new" },
): Promise<{ sessionId: ConversationOpened["sessionId"]; client: ProtocolClient }> {
	const { opened, transport } = await openDaemonConversation(tui, {
		target,
		spawn: { env: {}, config: {}, cwd: harness.workspacePath, persist: true, session: {} },
		clientKey: "tui-1",
	});
	const client = new ProtocolClient({ followMoves: "reconnect" });
	cleanups.push(() => client.stop());
	await client.connect(transport);
	await client.caughtUp();
	return { sessionId: opened.sessionId, client };
}

/** A response that fails and is not repeated: the goal waits a minute, and the turn does not count against it. */
const overloaded = (): AssistantMessage =>
	fauxAssistantMessage("", {
		stopReason: "error",
		error: { kind: "overloaded", retryable: false, message: "overloaded_error" },
	});

const goalStatus = (client: ProtocolClient) => client.state.planning?.goal?.status;

/** Whether a turn or another operation holds the conversation `client` shows. */
function busy(client: ProtocolClient): boolean | undefined {
	const phase = client.live.values.get("phase");
	return phase?.kind === "phase" ? phase.busy : undefined;
}

/** Start a goal whose first turn fails, and wait until only the goal's wait is left. */
async function waitingGoal(harness: DaemonHarness, client: ProtocolClient): Promise<void> {
	const { callCount } = harness.faux.state;
	harness.faux.setResponses([overloaded]);
	await client.intent("start_goal", { objective: OBJECTIVE });
	await vi.waitFor(
		() => {
			expect(harness.faux.state.callCount).toBe(callCount + 1);
			expect(busy(client)).toBe(false);
		},
		{ timeout: 10_000 },
	);
	expect(goalStatus(client)).toBe("active");
}

const hosted = (harness: DaemonHarness) => harness.workers.list().flatMap(({ sessionIds }) => sessionIds);
/** What the audit says of the conversations the daemon asked a worker to close. */
const closes = (harness: DaemonHarness) =>
	harness
		.audit()
		.filter(({ type, details }) => type === "worker_close" && details?.requested !== true)
		.map(({ success, error, details }) => ({ sessionId: details?.sessionId, success, error }));

/**
 * Have `client`, the only one on `sessionId`, leave its active goal running. It stays until the worker reported the
 * goal, which it samples: a daemon that still has the conversation as idle starts its TTL as the client leaves.
 */
async function leaveRunning(harness: DaemonHarness, sessionId: string, client: ProtocolClient): Promise<void> {
	await vi.waitFor(() => expect(harness.workers.runtimeStates("ws").get(sessionId)?.runtimeActivity).toBe("running"), {
		timeout: 10_000,
	});
	await client.stop();
	await vi.waitFor(
		() =>
			expect(harness.workers.runtimeStates("ws").get(sessionId)).toEqual({
				runtimeState: "detached",
				runtimeActivity: "running",
			}),
		{ timeout: 10_000 },
	);
}

describe("a goal in a worker", () => {
	it("keeps its detached conversation open while it waits, which closes after the TTL once it stopped", async () => {
		const harness = await startHarness();
		const tui = await harness.connect("tui");
		const { sessionId, client } = await openTui(harness, tui);
		await waitingGoal(harness, client);
		await leaveRunning(harness, sessionId, client);
		await new Promise((resolve) => setTimeout(resolve, 5 * TTL_MS));
		expect(hosted(harness)).toEqual([sessionId]);
		expect(closes(harness)).toEqual([]);

		const attached = await openTui(harness, tui, { kind: "session", sessionId });
		expect(goalStatus(attached.client)).toBe("active");
		await attached.client.intent("abort");
		await vi.waitFor(() => expect(goalStatus(attached.client)).toBe("stopped"), { timeout: 10_000 });
		await attached.client.stop();
		await vi.waitFor(
			() => {
				expect(hosted(harness)).toEqual([]);
				expect(closes(harness)).toEqual([{ sessionId, success: true, error: undefined }]);
			},
			{ timeout: 15_000 },
		);
	}, 60_000);

	it("refuses an unforced close of its conversation while it waits, and not a forced stop", async () => {
		const adopted = vi.spyOn(WorkerConversations.prototype, "adoptTop");
		const harness = await startHarness();
		const { sessionId, client } = await openTui(harness, await harness.connect("tui"));
		await waitingGoal(harness, client);
		// What an unforced stop of the worker is refused by.
		const conversations = adopted.mock.contexts[0] as WorkerConversations;
		expect(conversations.active()).toBe(true);
		await leaveRunning(harness, sessionId, client);

		// The daemon has it as idle, as when the goal began only now: its TTL runs, and the worker refuses the close.
		const [worker] = harness.workers.list();
		const connectionId = harness.workers.connectionOf(worker!.workerId)!;
		await harness.workers.handleWorkerRequest(connectionId, {
			type: "worker_activity",
			id: "idle",
			activeSessionIds: [],
		});
		await vi.waitFor(
			() => expect(closes(harness)).toEqual([{ sessionId, success: false, error: "refused_active" }]),
			{ timeout: 10_000 },
		);
		expect(hosted(harness)).toEqual([sessionId]);
		expect(conversations.get(sessionId)?.conversation.closed).toBe(false);
		expect(harness.workers.runtimeStates("ws").get(sessionId)?.runtimeActivity).toBe("running");

		expect(await harness.shutdown()).toBe(0);
		expect(conversations.list()).toEqual([]);
	}, 60_000);

	it("refuses to rename or delete its conversation from another while it waits, and goes on (#1844)", async () => {
		// The TTL does not run out here.
		const harness = await startHarness({ detachedRuntimeTtlMs: 600_000 });
		const tui = await harness.connect("tui");
		const { sessionId, client } = await openTui(harness, tui);
		await waitingGoal(harness, client);
		await leaveRunning(harness, sessionId, client);

		const other = await openTui(harness, tui);
		const inUse = { reason: { code: "unavailable", message: expect.stringContaining("is in use") } };
		await expect(other.client.intent("set_session_name", { name: "Renamed", sessionId })).rejects.toMatchObject(
			inUse,
		);
		await expect(other.client.intent("delete_session", { sessionId })).rejects.toMatchObject(inUse);
		expect(hosted(harness)).toContain(sessionId);
		expect(closes(harness)).toEqual([]);

		const attached = await openTui(harness, tui, { kind: "session", sessionId });
		expect(goalStatus(attached.client)).toBe("active");
		expect(attached.client.state.name).not.toBe("Renamed");
	}, 60_000);

	it("keeps the computer awake for as long as each goal is active, and leaves the user's setting alone", async () => {
		/** The processes that keep the computer awake, in the order they started. */
		const awake: Array<{ killed: boolean }> = [];
		const spawn = () => {
			const child = Object.assign(new EventEmitter(), {
				pid: awake.length + 1,
				exitCode: null,
				killed: false,
				unref: () => {},
				kill: () => {
					child.killed = true;
					return true;
				},
			});
			awake.push(child);
			return child;
		};
		const createKeepAwake = () =>
			new KeepAwakeController({
				platform: "darwin",
				spawn: spawn as unknown as KeepAwakeControllerOptions["spawn"],
			});
		const harness = await startHarness({
			detachedRuntimeTtlMs: 60_000,
			workerLauncher: new InProcessWorkerLauncher({ createKeepAwake }),
		});
		const running = () => awake.map(({ killed }) => !killed);
		const settingIsOff = async () =>
			expect((await harness.status()).keepAwake).toMatchObject({ enabled: false, state: "disabled" });
		const tui = await harness.connect("tui");
		const first = await openTui(harness, tui);
		const second = await openTui(harness, tui);
		const done = () => fauxAssistantMessage("Done.");
		harness.faux.setResponses([done]);
		await first.client.promptAndWait("Hello");
		expect(awake).toEqual([]);

		// One process for the first goal's three turns, and one for the goal of another conversation.
		const { callCount } = harness.faux.state;
		harness.faux.setResponses([done, done, overloaded]);
		await first.client.intent("start_goal", { objective: OBJECTIVE });
		expect(running()).toEqual([true]);
		await vi.waitFor(
			() => {
				expect(harness.faux.state.callCount).toBe(callCount + 3);
				expect(busy(first.client)).toBe(false);
			},
			{ timeout: 10_000 },
		);
		expect(running()).toEqual([true]);
		await waitingGoal(harness, second.client);
		expect(running()).toEqual([true, true]);
		await settingIsOff();

		await first.client.intent("abort");
		expect(running()).toEqual([false, true]);

		// Resumed, the goal ends by itself after five turns without progress.
		harness.faux.setResponses([done, done, done, done, done]);
		await first.client.intent("start_goal", {});
		expect(running()).toEqual([false, true, true]);
		await vi.waitFor(() => expect(goalStatus(first.client)).toBe("incomplete"), { timeout: 10_000 });
		expect(running()).toEqual([false, true, false]);

		await waitingGoal(harness, first.client);
		expect(running()).toEqual([false, true, false, true]);
		await harness.workers.closeConversation("ws", second.sessionId, "retention");
		expect(running()).toEqual([false, false, false, true]);
		await settingIsOff();
		await harness.shutdown();
		expect(running()).toEqual([false, false, false, false]);
	}, 60_000);
});
