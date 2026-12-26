/**
 * #1791: a daemon worker that stops what still runs, at the end of the 60
 * seconds a stop leaves it or at once for lost authority, closes the work of
 * its conversations before it aborts their turns. Subagents stay open in the
 * log, suspended, and a reopened conversation resumes them; other work ends
 * `interrupted`. The worker used to abort first, so most of it was recorded
 * `cancelled`. What finished in time, or was cancelled before, keeps its
 * outcome.
 */

import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { WorkRecord } from "@hansjm10/volt-agent-core";
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall, type JsonObject } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ConversationOpenRequest, openDaemonConversation } from "../../../src/client/daemon-conversation.ts";
import { ProtocolClient } from "../../../src/client/protocol-client.ts";
import { ExtensionPermissionStore, extensionFingerprint } from "../../../src/core/extensions/permissions.ts";
import type { HostedConversation } from "../../../src/core/host/hosted-conversation.ts";
import { reviewWorkInput } from "../../../src/core/review-work.ts";
import { getDefaultSessionDirPath, SessionManager, type SessionReference } from "../../../src/core/session-manager.ts";
import { WORKER_TURN_CAP_MS } from "../../../src/daemon/worker/host.ts";
import { WorkerConversations } from "../../../src/daemon/worker/hosted.ts";
import type { WorkerExitReason } from "../../../src/daemon/worker-launcher.ts";
import { delegatedTasks, manifest as delegatingManifest } from "../../fixtures/delegating-extension.ts";
import { createDaemonHarness, type DaemonHarness } from "../daemon-harness.ts";
import { delegating, heldChildren } from "../delegated-subagents.ts";
import { InProcessWorkerLauncher } from "../in-process-worker-launcher.ts";

const DELEGATING_EXTENSION_PATH = realpathSync.native(
	fileURLToPath(new URL("../../fixtures/delegating-extension.ts", import.meta.url)),
);
const WAIT = { timeout: 20_000 };
const TEST_TIMEOUT_MS = 90_000;

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

interface Fixture {
	readonly harness: DaemonHarness;
	/** The conversation the first client is on. */
	readonly client: ProtocolClient;
	readonly sessionId: string;
	/** Why each worker began to stop, in order. */
	readonly stopping: readonly WorkerExitReason[];
	/** Open the conversation again, in the worker that replaced its first. */
	reopen(): Promise<ProtocolClient>;
	/** The open conversation `id` of the worker that hosts the client's. */
	hosted(id: string): HostedConversation;
	/** Answer the model's requests from now on; the set holds the signals of those it has not answered yet. */
	answer(respond: FauxResponseFactory): ReadonlySet<AbortSignal>;
}

/** A TUI's new conversation in a worker of the test's own process. `signal` asks its worker to exit. */
async function fixture(signal?: AbortSignal): Promise<Fixture> {
	const stopping: WorkerExitReason[] = [];
	const onStopping = (reason: WorkerExitReason): void => void stopping.push(reason);
	const harness = await createDaemonHarness({
		workerExtensions: [DELEGATING_EXTENSION_PATH],
		workerLauncher: new InProcessWorkerLauncher({ onStopping, ...(signal === undefined ? {} : { signal }) }),
	});
	cleanups.push(() => harness.dispose());
	new ExtensionPermissionStore(harness.agentDir).acknowledge({
		id: delegatingManifest.id,
		fingerprint: extensionFingerprint({ id: delegatingManifest.id, path: DELEGATING_EXTENSION_PATH }),
		permissions: [...delegatingManifest.permissions],
		version: "local",
	});
	// A test that fails leaves no request held, which its daemon would give 60 s.
	const ended = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
	cleanups.push(async () => ended.resolve(fauxAssistantMessage("the test ended")));
	const adopted = vi.spyOn(WorkerConversations.prototype, "adoptTop");
	const tui = await harness.connect("tui");
	const open = async (target: ConversationOpenRequest["target"]) => {
		const { opened, transport } = await openDaemonConversation(tui, {
			target,
			spawn: { env: {}, config: {}, cwd: harness.workspacePath, persist: true, session: {} },
			clientKey: "tui-1791",
		});
		const client = new ProtocolClient();
		cleanups.push(() => client.stop());
		await client.connect(transport);
		return { client, sessionId: opened.sessionId };
	};
	const { client, sessionId } = await open({ kind: "new" });
	return {
		harness,
		client,
		sessionId,
		stopping,
		reopen: async () => (await open({ kind: "session", sessionId })).client,
		hosted: (id) => {
			const conversation = (adopted.mock.contexts.at(-1) as WorkerConversations).get(id)?.conversation;
			if (conversation === undefined) throw new Error(`No worker hosts ${id}`);
			return conversation;
		},
		answer: (respond) => {
			const held = new Set<AbortSignal>();
			const step: FauxResponseFactory = async (...request) => {
				const requested = request[1]?.signal;
				if (requested === undefined) throw new Error("A model request has no abort signal");
				held.add(requested);
				try {
					return await Promise.race([respond(...request), ended.promise]);
				} finally {
					held.delete(requested);
				}
			};
			harness.faux.setResponses(Array.from({ length: 50 }, () => step));
			return held;
		},
	};
}

/** Answers of held `children` only: no other conversation asks its model. */
function only(children: ReturnType<typeof heldChildren>): FauxResponseFactory {
	return async (...request) => {
		const answer = await children.answer(...request);
		if (answer === undefined) throw new Error("A conversation other than the held subagents asked its model");
		return answer;
	};
}

/** An answer that lasts until its request is aborted. */
const untilAborted: FauxResponseFactory = (_context, options) =>
	new Promise((resolve) => {
		const stop = (): void => resolve(fauxAssistantMessage("", { stopReason: "aborted" }));
		options?.signal?.addEventListener("abort", stop, { once: true });
		if (options?.signal?.aborted) stop();
	});

/** Answers a prompt with a background `bash` job that runs `command`, and the tool's result with a text. */
function startsJob(command: string): FauxResponseFactory {
	return ({ messages }) =>
		messages.at(-1)?.role === "toolResult"
			? fauxAssistantMessage("It runs.")
			: fauxAssistantMessage(fauxToolCall("bash", { description: "Run the job", command, background: true }), {
					stopReason: "toolUse",
				});
}

/** Wait until the model holds `count` requests; resolves with their signals. */
async function holds(held: ReadonlySet<AbortSignal>, count: number): Promise<AbortSignal[]> {
	await vi.waitFor(() => expect(held.size).toBe(count), WAIT);
	return [...held];
}

/** Start `/delegate <count>`, and wait until every subagent holds its model's answer. */
async function delegate({ client, answer }: Fixture, count: number): Promise<AbortSignal[]> {
	const held = answer(only(heldChildren(delegatedTasks(count))));
	await client.prompt(`/delegate ${count}`);
	return holds(held, count);
}

/** Stop the conversation's worker as `volt daemon restart` does, which leaves this daemon to open it again. */
async function stopWorker({ harness, stopping }: Fixture): Promise<void> {
	const [worker] = harness.workers.list();
	if (worker === undefined) throw new Error("No worker");
	const before = stopping.length;
	void harness.workers.retireWorker(worker.workerId, "shutdown");
	await vi.waitFor(() => expect(stopping.slice(before)).toEqual(["stopped"]), WAIT);
}

/** The clock the limits run on is a fake one from here; sockets and files stay real. */
function fakeClock(): void {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
}

async function gone({ harness }: Fixture): Promise<void> {
	await vi.waitFor(() => expect(harness.workers.list()).toEqual([]), WAIT);
	vi.useRealTimers();
}

/**
 * Have the worker stop, with `stop`, and let its limit pass. What runs has its time until then: halfway there, no
 * request of `held` is aborted.
 */
async function stopAtLimit(f: Fixture, held: readonly AbortSignal[], stop = () => stopWorker(f)): Promise<void> {
	fakeClock();
	await stop();
	await vi.advanceTimersByTimeAsync(WORKER_TURN_CAP_MS / 2);
	expect(held.map(({ aborted }) => aborted)).toEqual(held.map(() => false));
	await vi.advanceTimersByTimeAsync(WORKER_TURN_CAP_MS / 2);
	await vi.waitFor(() => expect(held.map(({ aborted }) => aborted)).toEqual(held.map(() => true)), WAIT);
	await gone(f);
}

/** The work a stored conversation's log holds, in start order. */
async function storedWork(f: Fixture, ref?: SessionReference): Promise<WorkRecord[]> {
	const stored =
		ref ?? (await SessionManager.findForResume(getDefaultSessionDirPath(f.harness.agentDir), f.sessionId));
	if (stored === undefined) throw new Error("The conversation is not stored");
	const manager = await SessionManager.openReadOnly(stored);
	try {
		return [...manager.getConversationState().work.values()];
	} finally {
		await manager.closePersistence();
	}
}

const ofKind = (work: readonly WorkRecord[], kind: string) => work.filter((record) => record.kind === kind);
const outcomes = (work: readonly WorkRecord[]) => work.map(({ outcome }) => outcome);

/** Expect a stored conversation's log to hold `count` subagents, each still open and running, as a resume needs it. */
async function expectStoredOpen(f: Fixture, count: number, ref?: SessionReference): Promise<WorkRecord[]> {
	const subagents = ofKind(await storedWork(f, ref), "subagent");
	expect(subagents.map(({ outcome, state }) => ({ outcome, state }))).toEqual(
		Array.from({ length: count }, () => ({ outcome: undefined, state: "running" })),
	);
	return subagents;
}

/**
 * Expect the subagents that ran `tasks` to be suspended: open in the log, and in the conversation once it is opened
 * again, where nothing runs them. Then resume each, and let it finish.
 */
async function expectSuspendedThenResumed(f: Fixture, tasks: readonly string[]): Promise<void> {
	const subagents = await expectStoredOpen(f, tasks.length);
	const children = heldChildren(tasks);
	const held = f.answer(only(children));
	const client = await f.reopen();
	for (const { workId } of subagents) {
		expect(client.state.work.get(workId)).toMatchObject({ kind: "subagent", state: "running", resume: true });
		expect(client.state.work.get(workId)?.outcome).toBeUndefined();
		expect(client.live.values.has(`work/${workId}`)).toBe(false);
	}
	expect(held.size).toBe(0);

	for (const { workId } of subagents) {
		expect(await client.intent("resume_work", { workId })).toMatchObject({ type: "accepted" });
	}
	await holds(held, tasks.length);
	for (const task of tasks) children.release(task);
	await vi.waitFor(
		() =>
			expect(subagents.map(({ workId }) => client.state.work.get(workId)?.outcome)).toEqual(
				tasks.map(() => "completed"),
			),
		WAIT,
	);
	const reports: string[] = [];
	for (const { workId } of subagents) reports.push((await client.query("work_output", { workId })).text);
	expect(reports.sort()).toEqual(tasks.map((task) => `Report of ${task}`).sort());
}

describe("#1791 work still running when a daemon worker stops", () => {
	it(
		"suspends the subagents an extension command started at the time limit of a restart, and resumes them",
		async () => {
			const f = await fixture();
			await stopAtLimit(f, await delegate(f, 2));
			await expectSuspendedThenResumed(f, delegatedTasks(2));
		},
		TEST_TIMEOUT_MS,
	);

	it.each([1, 3, 5])(
		"suspends %i subagents a client started",
		async (count) => {
			const f = await fixture();
			const tasks = delegatedTasks(count);
			const held = f.answer(only(heldChildren(tasks)));
			for (const task of tasks) await f.client.intent("start_subagent", { agent: "general", prompt: task });
			await stopAtLimit(f, await holds(held, count));
			await expectSuspendedThenResumed(f, tasks);
		},
		TEST_TIMEOUT_MS,
	);

	const [first, second] = delegatedTasks(2);
	const calls: Array<{ name: string; call: JsonObject; tasks: string[]; jobs: string[] }> = [
		{
			name: "a single subagent",
			call: { background: false, agent: "general", task: first },
			tasks: [first],
			jobs: [],
		},
		{
			name: "parallel subagents",
			call: { background: false, tasks: [first, second].map((task) => ({ agent: "general", task })) },
			tasks: [first, second],
			jobs: [],
		},
		{
			name: "a background subagent",
			call: { background: true, description: "Work", agent: "general", task: first },
			tasks: [first],
			jobs: ["interrupted"],
		},
	];
	it.each(calls)(
		"suspends $name the subagent tool started",
		async ({ call, tasks, jobs }) => {
			const f = await fixture();
			const held = f.answer(delegating(call, heldChildren(tasks)));
			await f.client.prompt("Delegate the work");
			// The parent asks for its call and confirms it. Only a background call ends its turn.
			await vi.waitFor(
				() => expect(f.harness.faux.state.callCount).toBe(2 + tasks.length + (call.background === true ? 1 : 0)),
				WAIT,
			);
			await stopAtLimit(f, await holds(held, tasks.length));
			expect(outcomes(ofKind(await storedWork(f), "job"))).toEqual(jobs);
			await expectSuspendedThenResumed(f, tasks);
		},
		TEST_TIMEOUT_MS,
	);

	const outerTask = "outer task";
	const nestedTask = "nested task";
	/** Stop a worker at its limit while a subagent waits for one it started itself; resolves with both records. */
	const stopNested = async (f: Fixture): Promise<{ outer: WorkRecord; nested: WorkRecord }> => {
		const call = { background: false, agent: "researcher", task: nestedTask };
		const held = f.answer(delegating(call, heldChildren([nestedTask])));
		await f.client.intent("start_subagent", { agent: "researcher", prompt: outerTask });
		await vi.waitFor(() => expect(f.harness.faux.state.callCount).toBe(3), WAIT);
		await stopAtLimit(f, await holds(held, 1));
		const [outer] = await expectStoredOpen(f, 1);
		const [nested] = await expectStoredOpen(f, 1, outer.child?.ref);
		expect(nested.input).toMatchObject({ task: nestedTask });
		return { outer, nested };
	};

	it(
		"suspends a subagent another subagent started, in that subagent's own log",
		async () => {
			const f = await fixture();
			const { outer, nested } = await stopNested(f);

			const children = heldChildren([outerTask, nestedTask]);
			const held = f.answer(only(children));
			const client = await f.reopen();
			await client.intent("resume_work", { workId: outer.workId });
			await holds(held, 1);
			// The nested one is work of the outer subagent's conversation, which its resume opened.
			const { work } = f.hosted(outer.child!.conversation);
			await work.resume(nested.workId);
			await holds(held, 2);
			children.release(nestedTask);
			await vi.waitFor(() => expect(work.get(nested.workId)?.outcome).toBe("completed"), WAIT);
			children.release(outerTask);
			await vi.waitFor(() => expect(client.state.work.get(outer.workId)?.outcome).toBe("completed"), WAIT);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"suspends a nested subagent again that its own parent resumed, whose tool call cancels it as it aborts",
		async () => {
			const f = await fixture();
			const { outer, nested } = await stopNested(f);

			const children = heldChildren([nestedTask]);
			const resume = fauxAssistantMessage(fauxToolCall("subagent_registry", { resume: nested.workId }), {
				stopReason: "toolUse",
			});
			const held = f.answer(async (...request) => (await children.answer(...request)) ?? resume);
			const client = await f.reopen();
			await client.intent("resume_work", { workId: outer.workId });
			await stopAtLimit(f, await holds(held, 1));
			await expectStoredOpen(f, 1);
			await expectStoredOpen(f, 1, outer.child?.ref);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"suspends subagents when the worker is asked to exit",
		async () => {
			const exit = new AbortController();
			const f = await fixture(exit.signal);
			await stopAtLimit(f, await delegate(f, 2), async () => {
				exit.abort();
				await vi.waitFor(() => expect(f.stopping).toEqual(["stopped"]), WAIT);
			});
			await expectStoredOpen(f, 2);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"suspends subagents when the worker loses its daemon",
		async () => {
			const f = await fixture();
			await stopAtLimit(f, await delegate(f, 2), async () => {
				const [worker] = f.harness.workers.list();
				f.harness.services.controlServer
					.connections()
					.find((connection) => connection.workerId === worker?.workerId)
					?.close();
				await vi.waitFor(() => expect(f.stopping).toEqual(["daemon_lost"]), WAIT);
			});
			await expectStoredOpen(f, 2);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"stops the subagents of a conversation that lost its authority at once, and suspends them",
		async () => {
			const f = await fixture();
			const held = await delegate(f, 2);
			await f.harness.workers.closeConversation("ws", f.sessionId, "authority");
			expect(held.map(({ aborted }) => aborted)).toEqual([true, true]);
			expect(f.harness.workers.hosts("ws", f.sessionId)).toBe(false);
			await expectSuspendedThenResumed(f, delegatedTasks(2));
		},
		TEST_TIMEOUT_MS,
	);

	it.each([
		{
			name: "a conversation",
			lose: ({ harness, sessionId }: Fixture) => harness.workers.closeConversation("ws", sessionId, "authority"),
		},
		{
			name: "the whole worker",
			lose: ({ harness }: Fixture) => harness.workers.fenceWorkspace("ws", { all: true }),
		},
	])(
		"suspends subagents when $name loses its authority while a stop still waits for them",
		async ({ lose }) => {
			const f = await fixture();
			const held = await delegate(f, 2);
			await stopWorker(f);
			expect(held.map(({ aborted }) => aborted)).toEqual([false, false]);
			// The wait is shorter than the 60 s the stop left them, which would end them too.
			const lost = lose(f);
			await vi.waitFor(() => expect(held.map(({ aborted }) => aborted)).toEqual([true, true]), WAIT);
			await lost;
			await gone(f);
			await expectStoredOpen(f, 2);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"ends a background job, a review and extension work interrupted at the time limit",
		async () => {
			const f = await fixture();
			f.answer(startsJob("sleep 600"));
			await f.client.promptAndWait("Start a job");
			await f.client.prompt("/hold");
			const { work } = f.hosted(f.sessionId);
			await work.start("review", reviewWorkInput("review.uncommitted", "changes"), async ({ signal }) => {
				await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
				return { outcome: "cancelled" };
			});
			await vi.waitFor(() => expect(work.running()).toHaveLength(3), WAIT);

			await stopAtLimit(f, []);
			const stored = await storedWork(f);
			expect(stored.map(({ kind, outcome }) => [kind, outcome])).toEqual([
				["job", "interrupted"],
				[`ext:${delegatingManifest.id}/hold`, "interrupted"],
				["review", "interrupted"],
			]);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"keeps the results of a turn, a job and a subagent that finish before the time limit",
		async () => {
			const f = await fixture();
			f.answer(startsJob('until [ -e release ]; do sleep 0.1; done; echo "The job finished"'));
			await f.client.promptAndWait("Start a job");
			const [task] = delegatedTasks(1);
			const children = heldChildren([task]);
			const turn = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
			const held = f.answer(async (...request) => (await children.answer(...request)) ?? turn.promise);
			await f.client.prompt(`/delegate 1`);
			await f.client.prompt("Take your time");
			const signals = await holds(held, 2);

			fakeClock();
			await stopWorker(f);
			await vi.advanceTimersByTimeAsync(WORKER_TURN_CAP_MS / 2);
			turn.resolve(fauxAssistantMessage("The turn finished"));
			writeFileSync(join(f.harness.workspacePath, "release"), "");
			children.release(task);
			await gone(f);

			expect(signals.map(({ aborted }) => aborted)).toEqual([false, false]);
			expect(await storedWork(f)).toMatchObject([
				{
					kind: "job",
					outcome: "completed",
					result: { output: { text: expect.stringContaining("The job finished") } },
				},
				{ kind: "subagent", outcome: "completed", result: { output: { text: `Report of ${task}` } } },
			]);
			const client = await f.reopen();
			expect(JSON.stringify(client.state.entries)).toContain("The turn finished");
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"keeps work cancelled before the stop cancelled, beside a subagent it suspends",
		async () => {
			const f = await fixture();
			f.answer(startsJob("sleep 600"));
			await f.client.promptAndWait("Start a job");
			await delegate(f, 2);
			const outcomeOf = (index: number) => [...f.client.state.work.values()][index]?.outcome;
			// What Escape sends stops the job and leaves the subagents running.
			await f.client.intent("abort");
			await vi.waitFor(() => expect(outcomeOf(0)).toBe("cancelled"), WAIT);
			const [, cancelled] = [...f.client.state.work.values()];
			await f.client.intent("cancel_work", { workId: cancelled.workId });
			await vi.waitFor(() => expect(outcomeOf(1)).toBe("cancelled"), WAIT);
			expect(outcomeOf(2)).toBeUndefined();

			await stopAtLimit(f, []);
			const expected = [
				["job", "cancelled"],
				["subagent", "cancelled"],
				["subagent", undefined],
			];
			expect((await storedWork(f)).map(({ kind, outcome }) => [kind, outcome])).toEqual(expected);
			const client = await f.reopen();
			expect([...client.state.work.values()].map(({ kind, outcome }) => [kind, outcome])).toEqual(expected);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"goes on with an active goal whose turn the time limit stopped once its conversation is opened again",
		async () => {
			const f = await fixture();
			const held = f.answer(untilAborted);
			await f.client.intent("start_goal", { objective: "Complete the CSV export" });
			await stopAtLimit(f, await holds(held, 1));

			const next = f.answer(untilAborted);
			const client = await f.reopen();
			expect(client.state.planning?.goal?.status).toBe("active");
			await holds(next, 1);
			await client.intent("abort");
			await vi.waitFor(() => expect(client.state.planning?.goal?.status).toBe("stopped"), WAIT);
		},
		TEST_TIMEOUT_MS,
	);
});
