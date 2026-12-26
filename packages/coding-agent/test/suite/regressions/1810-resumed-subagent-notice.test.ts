/**
 * #1810: the agent is told how a subagent ended that it had started and that a
 * client resumed after a restart. The call that would have returned the result
 * is over by then, so the end waits as a quiet notice for the next turn, which
 * says how to read the result. A run the model resumes itself returns its
 * result to that call, and the agent never knew of one that an extension or a
 * client started: neither queues a notice.
 */

import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxToolCall,
	type JsonObject,
	type Message,
} from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLoopbackClient, type ProtocolClient } from "../../../src/client/protocol-client.ts";
import type { ExtensionFactory } from "../../../src/core/extensions/index.ts";
import type { HostedConversation } from "../../../src/core/host/hosted-conversation.ts";
import type { SessionReference } from "../../../src/core/session-manager.ts";
import { queueOf } from "../../utilities/session-reads.ts";
import { delegating, heldChildren, scout } from "../delegated-subagents.ts";
import { getMessageText } from "../harness.ts";
import {
	createTuiHarness,
	renderedScreen,
	type TuiHarness,
	type TuiModeFixture,
	waitForScreen,
} from "../tui-harness.ts";

const TASK = "inspect the login flow";
const OTHER = "inspect the logout flow";
const FOREGROUND = { agent: "scout", task: TASK, background: false };
const BACKGROUND = { agent: "scout", task: TASK, background: true, description: "Look around" };
const PARALLEL = { tasks: [TASK, OTHER].map((task) => ({ agent: "scout", task })), background: false };

const NOTICE = "Notice for the next turn: ";
const ESCAPE = "\x1b";
const CTRL_R = "\x12";
const WAIT = { timeout: 10_000 };

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** `/run <task>` starts a subagent of the extension's own. */
const runs: ExtensionFactory = (volt) => {
	volt.registerCommand("run", {
		handler: async (task, ctx) => {
			await ctx.subagents.start({ agent: "scout", task });
		},
	});
};

async function createHarness(): Promise<TuiHarness> {
	const harness = await createTuiHarness({
		globalSettings: {
			theme: "dark",
			quietStartup: true,
			lsp: { enabled: false },
			compaction: { enabled: false },
			retry: { enabled: false },
		},
		subagents: [scout()],
		whenUnattached: "keep",
		permissions: ["exec"],
		extension: runs,
	});
	cleanups.push(() => harness.cleanup());
	return harness;
}

async function connect(harness: TuiHarness, conversation: HostedConversation): Promise<ProtocolClient> {
	const client = await createLoopbackClient(harness.host, conversation);
	cleanups.push(() => client.stop());
	return client;
}

/** What starts subagents in a conversation, and how many requests the model has taken once each of them holds its own. */
interface Start {
	readonly requests: number;
	run(harness: TuiHarness, conversation: HostedConversation): Promise<unknown>;
}

/** The agent's own `subagent` call, which starts a subagent for each of `tasks`. */
function called(call: Parameters<typeof delegating>[0], tasks: readonly string[]): Start {
	return {
		// The call, its confirmation, and, of a background call, the end of the turn.
		requests: 2 + tasks.length + (call.background === true ? 1 : 0),
		run: async (harness, { session }) => {
			const children = heldChildren(tasks);
			harness.faux.setResponses(Array.from({ length: 20 }, () => delegating(call, children)));
			await session.prompt("Delegate it");
		},
	};
}

/** Store a conversation that closed while the subagents that `start` started ran, as a restart leaves it. */
async function suspended(harness: TuiHarness, start: Start): Promise<SessionReference> {
	const conversation = await harness.openStartup();
	const ref = conversation.session.sessionRef;
	if (!ref) throw new Error("The conversation is not stored");
	const run = start.run(harness, conversation);
	// Closing the conversation ends a call that still waits for its subagents.
	run.catch(() => undefined);
	await vi.waitFor(() => expect(harness.faux.state.callCount).toBe(start.requests), WAIT);
	await harness.host.close(conversation);
	await run.catch(() => undefined);
	return ref;
}

/**
 * The model from now on: the subagents of `tasks` wait for the test, and any
 * other request is the agent's, kept in `requests` and answered by `agent`.
 */
function model(harness: TuiHarness, tasks: readonly string[]) {
	const children = heldChildren(tasks);
	const requests: Message[][] = [];
	const answers: { agent: FauxResponseFactory } = { agent: () => fauxAssistantMessage("The agent goes on.") };
	harness.faux.setResponses(
		Array.from(
			{ length: 40 },
			(): FauxResponseFactory =>
				async (...request) => {
					const child = await children.answer(...request);
					if (child) return child;
					requests.push(structuredClone(request[0].messages));
					return await answers.agent(...request);
				},
		),
	);
	return { children, requests, answers };
}

async function open(harness: TuiHarness, ref: SessionReference): Promise<HostedConversation> {
	const opened = await harness.host.open({ kind: "session", ref });
	if (opened.cancelled) throw new Error("Expected the conversation to open again");
	return opened.conversation;
}

/** A conversation opened again, with a client that can resume what `start` left suspended there. */
async function reopened(start: Start, tasks: readonly string[] = [TASK]) {
	const harness = await createHarness();
	const ref = await suspended(harness, start);
	const answered = model(harness, tasks);
	const conversation = await open(harness, ref);
	const client = await connect(harness, conversation);
	const ids = tasks.map((task) => subagent(conversation, task).workId);
	return { harness, ref, conversation, client, ids, ...answered };
}

function subagent(conversation: HostedConversation, task = TASK) {
	const record = conversation.work.list().find(({ kind, title }) => kind === "subagent" && title.includes(task));
	if (!record) throw new Error(`No subagent was started for ${task}`);
	return record;
}

/** Wait until the runs `ids` ended with `outcome` and nothing the conversation did about it still runs. */
async function ended(
	{ work, session }: HostedConversation,
	ids: readonly string[],
	outcome: "completed" | "failed" | "cancelled" = "completed",
): Promise<void> {
	await vi.waitFor(() => expect(ids.map((id) => work.get(id)?.outcome)).toEqual(ids.map(() => outcome)), WAIT);
	await work.waitForIdle();
	await session.waitForIdle();
}

/** The runs whose notices wait for the conversation's next turn. */
const waiting = ({ session }: HostedConversation) => queueOf(session).notices.map(({ workId }) => workId);

/** Every line of a request that says how the run `workId` ended. */
function endsOf(request: readonly Message[], workId: string): string[] {
	return request
		.flatMap((message) => getMessageText(message).split("\n"))
		.filter((line) => line.includes(`(subagent ${workId}) `));
}

const endOf = (task: string, workId: string, outcome = "completed") =>
	`scout: ${task} (subagent ${workId}) ${outcome}.`;

/** A model that makes each call a notice new to it names, and ends its turn once there is none. */
const readsResults: FauxResponseFactory = ({ messages }) => {
	const news = messages.slice(messages.findLastIndex(({ role }) => role === "assistant") + 1).map(getMessageText);
	const calls = [...news.join("\n").matchAll(/with the `subagent` tool: `(\{[^`]+\})`/g)];
	if (calls.length === 0) return fauxAssistantMessage("I read them.");
	return fauxAssistantMessage(
		calls.map(([, call]) => fauxToolCall("subagent", JSON.parse(call!))),
		{ stopReason: "toolUse" },
	);
};

/** A model that makes one `subagent` call with `args`, and then ends its turn. */
function makesCall(args: JsonObject): FauxResponseFactory {
	return ({ messages }) =>
		messages.at(-1)?.role === "toolResult"
			? fauxAssistantMessage("It is done.")
			: fauxAssistantMessage(fauxToolCall("subagent", args), { stopReason: "toolUse" });
}

/** The newest `count` tool results of a request. */
const results = (request: readonly Message[], count: number) =>
	request
		.filter(({ role }) => role === "toolResult")
		.slice(-count)
		.map(getMessageText);

describe("#1810 the next request after a client resumed the agent's subagents", () => {
	it.each([
		{ name: "foreground", call: FOREGROUND },
		{ name: "background", call: BACKGROUND },
	])("says once that the run of a $name call completed and how to read its result", async ({ call }) => {
		const { conversation, client, ids, children, requests, answers } = await reopened(called(call, [TASK]));
		const [workId] = ids as [string];
		await client.intent("resume_work", { workId });
		expect(waiting(conversation)).toEqual([]);
		children.release(TASK);
		await ended(conversation, ids);
		// No turn starts by itself.
		expect(requests).toEqual([]);
		expect(waiting(conversation)).toEqual([workId]);

		answers.agent = readsResults;
		await conversation.session.prompt("What did it find?");
		expect(requests).toHaveLength(2);
		for (const request of requests) expect(endsOf(request, workId)).toEqual([endOf(TASK, workId)]);
		expect(results(requests[1]!, 1)[0]).toContain(`Report of ${TASK}`);
		expect(waiting(conversation)).toEqual([]);
	});

	it("says it once of each run of a parallel call, both in one request, and how to read each result", async () => {
		const tasks = [TASK, OTHER];
		const { conversation, client, ids, children, requests, answers } = await reopened(called(PARALLEL, tasks), tasks);
		for (const workId of ids) await client.intent("resume_work", { workId });
		for (const task of tasks) children.release(task);
		await ended(conversation, ids);
		expect(requests).toEqual([]);
		expect(waiting(conversation).sort()).toEqual([...ids].sort());

		answers.agent = readsResults;
		await conversation.session.prompt("What did they find?");
		expect(requests).toHaveLength(2);
		for (const request of requests) {
			expect(ids.map((id) => endsOf(request, id))).toEqual(tasks.map((task, index) => [endOf(task, ids[index]!)]));
		}
		const reports = results(requests[1]!, tasks.length).join("\n");
		for (const task of tasks) expect(reports).toContain(`Report of ${task}`);
		expect(waiting(conversation)).toEqual([]);
	});

	it("says that a run failed", async () => {
		const { conversation, client, ids, children, requests, answers } = await reopened(called(FOREGROUND, [TASK]));
		const [workId] = ids as [string];
		await client.intent("resume_work", { workId });
		children.fail(TASK);
		await ended(conversation, ids, "failed");
		expect(requests).toEqual([]);
		expect(queueOf(conversation.session).notices).toMatchObject([{ workId, outcome: "failed" }]);

		answers.agent = readsResults;
		await conversation.session.prompt("What did it find?");
		expect(endsOf(requests[0]!, workId)).toEqual([endOf(TASK, workId, "failed")]);
		expect(results(requests[1]!, 1)[0]).toContain(`No answer for ${TASK}`);
	});

	it("says nothing of a run the user cancelled", async () => {
		const { conversation, client, ids, requests } = await reopened(called(FOREGROUND, [TASK]));
		const [workId] = ids as [string];
		await client.intent("resume_work", { workId });
		await client.intent("cancel_work", { workId });
		await ended(conversation, ids, "cancelled");
		expect(waiting(conversation)).toEqual([]);

		await conversation.session.prompt("Go on");
		expect(requests).toHaveLength(1);
		expect(endsOf(requests[0]!, workId)).toEqual([]);
	});

	it("tells it too when the user had sent a prompt before resuming the run", async () => {
		const { conversation, client, ids, children, requests } = await reopened(called(FOREGROUND, [TASK]));
		const [workId] = ids as [string];
		await conversation.session.prompt("Where were we?");
		expect(endsOf(requests[0]!, workId)).toEqual([]);
		await client.intent("resume_work", { workId });
		children.release(TASK);
		await ended(conversation, ids);
		expect(requests).toHaveLength(1);

		await conversation.session.prompt("What did it find?");
		expect(requests).toHaveLength(2);
		expect(endsOf(requests[1]!, workId)).toEqual([endOf(TASK, workId)]);
	});

	it("tells it once when the conversation closed and opened again between the end and the prompt", async () => {
		const { harness, ref, conversation, client, ids, children, requests, answers } = await reopened(
			called(FOREGROUND, [TASK]),
		);
		const [workId] = ids as [string];
		await client.intent("resume_work", { workId });
		children.release(TASK);
		await ended(conversation, ids);
		await client.stop();
		await harness.host.close(conversation);

		const again = await open(harness, ref);
		await connect(harness, again);
		await again.startRecoveredClientInputs();
		await again.session.waitForIdle();
		expect(requests).toEqual([]);
		expect(waiting(again)).toEqual([workId]);

		await again.session.prompt("Where were we?");
		answers.agent = makesCall({ follow: workId });
		await again.session.prompt("What did it find?");
		expect(requests).toHaveLength(3);
		for (const request of requests) expect(endsOf(request, workId)).toEqual([endOf(TASK, workId)]);
		expect(results(requests[2]!, 1)[0]).toContain(`Report of ${TASK}`);
	});

	it("says nothing of a run the model resumed itself, whose call returned the result", async () => {
		const { conversation, ids, children, requests, answers } = await reopened(called(FOREGROUND, [TASK]));
		const [workId] = ids as [string];
		answers.agent = makesCall({ resume: workId });
		children.release(TASK);
		await conversation.session.prompt("Finish it");
		await ended(conversation, ids);
		const [result] = results(requests[1]!, 1);
		expect(result).toContain(`Resumed subagent run ${workId}`);
		expect(result).toContain(`Report of ${TASK}`);
		expect(waiting(conversation)).toEqual([]);

		answers.agent = () => fauxAssistantMessage("Nothing more.");
		await conversation.session.prompt("Go on");
		expect(requests).toHaveLength(3);
		expect(endsOf(requests[2]!, workId)).toEqual([]);
	});
});

describe.each(["regular", "fullscreen"] as const)("#1810 the terminal (%s)", (tuiMode) => {
	/** The terminal on a conversation opened again, with what `start` left suspended there. */
	async function terminal(start: Start) {
		const harness = await createHarness();
		const ref = await suspended(harness, start);
		const answered = model(harness, [TASK]);
		const tui = await harness.startMode({ tuiMode, columns: 100, rows: 40 });
		expect(await tui.resume(ref)).toMatchObject({ cancelled: false });
		const conversation = harness.host.get(ref.sessionId);
		if (!conversation) throw new Error("The terminal's conversation is not open");
		return { tui, conversation, workId: subagent(conversation).workId, ...answered };
	}

	/** Resume the one suspended subagent from `/work`, and close the inspector. */
	async function resumeFromWork(tui: TuiModeFixture): Promise<void> {
		await tui.submit("/work");
		await waitForScreen(tui, "─ Work ", "suspended · subagent · ");
		tui.terminal.sendInput(CTRL_R);
		await waitForScreen(tui, "─ Work ", "running · subagent · ");
		tui.terminal.sendInput(ESCAPE);
		await vi.waitFor(async () => expect(await renderedScreen(tui)).not.toContain("─ Work "), WAIT);
	}

	it.each([
		{ name: "foreground", call: FOREGROUND },
		{ name: "background", call: BACKGROUND },
	])("shows the notice above the editor once a resumed $name subagent completed", async ({ call }) => {
		const { tui, conversation, workId, children, requests } = await terminal(called(call, [TASK]));
		await resumeFromWork(tui);
		expect(await renderedScreen(tui)).not.toContain(NOTICE);
		children.release(TASK);
		const shown = await waitForScreen(tui, `${NOTICE}scout: ${TASK} completed`, "ASK VOLT");
		expect(shown.indexOf(NOTICE)).toBeLessThan(shown.indexOf("ASK VOLT"));
		await ended(conversation, [workId]);
		expect(requests).toEqual([]);
	});

	it("shows it too after Escape stopped the turn during which the user resumed the run", async () => {
		const { tui, conversation, workId, children, requests, answers } = await terminal(called(FOREGROUND, [TASK]));
		answers.agent = (_context, options) =>
			new Promise((resolve) => {
				const stop = (): void => resolve(fauxAssistantMessage("", { stopReason: "aborted" }));
				options?.signal?.addEventListener("abort", stop, { once: true });
				if (options?.signal?.aborted) stop();
			});
		await tui.submit("Take your time");
		await vi.waitFor(() => expect(requests).toHaveLength(1), WAIT);
		await resumeFromWork(tui);
		expect(conversation.session.isStreaming).toBe(true);
		tui.terminal.sendInput(ESCAPE);
		await vi.waitFor(() => expect(conversation.session.isStreaming).toBe(false), WAIT);
		await conversation.session.waitForIdle();
		expect(conversation.work.running().map((record) => record.workId)).toEqual([workId]);
		expect(conversation.work.get(workId)?.outcome).toBeUndefined();

		children.release(TASK);
		await waitForScreen(tui, `${NOTICE}scout: ${TASK} completed`);
		await ended(conversation, [workId]);
		expect(requests).toHaveLength(1);
	});

	const others: Array<{ name: string; start: Start }> = [
		{
			name: "a client",
			start: {
				requests: 1,
				run: async (harness, conversation) => {
					harness.faux.setResponses([heldAnswer()]);
					const client = await connect(harness, conversation);
					await client.intent("start_subagent", { agent: "scout", prompt: TASK });
				},
			},
		},
		{
			name: "an extension",
			start: {
				requests: 1,
				run: async (harness, { session }) => {
					harness.faux.setResponses([heldAnswer()]);
					await session.prompt(`/run ${TASK}`);
				},
			},
		},
	];
	it.each(others)("shows only the line about its end for a resumed run $name had started", async ({ start }) => {
		const { tui, conversation, workId, children, requests } = await terminal(start);
		await resumeFromWork(tui);
		children.release(TASK);
		await ended(conversation, [workId]);
		expect(await waitForScreen(tui, `scout: ${TASK} completed`)).not.toContain(NOTICE);
		expect(waiting(conversation)).toEqual([]);
		expect(requests).toEqual([]);
	});
});

/** The answer of a subagent for `TASK` that waits until it is stopped. */
function heldAnswer(): FauxResponseFactory {
	const children = heldChildren([TASK]);
	return async (...request) => (await children.answer(...request)) ?? fauxAssistantMessage("Not a subagent");
}
