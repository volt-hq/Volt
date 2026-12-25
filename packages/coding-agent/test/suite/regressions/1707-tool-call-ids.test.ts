/**
 * Regression #1707: Volt looks tool calls up by the id the provider sent, in
 * the terminal's rows, the replay to the model and the log. A provider that
 * sent no ids ended the conversation at its first call, and one that repeated
 * an id left commands out of the terminal and results out of the next request.
 * A call now keeps its provider's id only while no other call of the
 * conversation has it, and gets a fresh one otherwise.
 */

import {
	type AssistantMessage,
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type Message,
	type ToolCall,
} from "@hansjm10/volt-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../../src/core/agent-session.ts";
import { defineTool } from "../../../src/core/extensions/types.ts";
import {
	createTuiHarness,
	renderedScreen,
	type TuiHarness,
	type TuiHarnessOptions,
	type TuiModeFixture,
	waitForScreen,
} from "../tui-harness.ts";

const SETTINGS = {
	theme: "dark",
	quietStartup: true,
	lsp: { enabled: false },
	compaction: { enabled: false, keepRecentTokens: 1 },
	retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
	// Fullscreen would fold the finished turns' calls.
	collapseFinishedTurns: false,
};
const TUI_MODES = ["regular", "fullscreen"] as const;

interface Conversation {
	readonly harness: TuiHarness;
	readonly tui: TuiModeFixture;
	/** The messages of every request answered through `answer`. */
	readonly requests: Message[][];
	/** The session the terminal shows: another one once the conversation was reopened. */
	session: AgentSession;
}

const harnesses: TuiHarness[] = [];
/** Steps that run until the test releases them. */
const held = new Map<string, Promise<void>>();

afterEach(async () => {
	held.clear();
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	vi.restoreAllMocks();
});

/** A tool whose card names its step, and whose output names it too. */
const stepTool = defineTool({
	name: "step",
	label: "Step",
	description: "Run one step",
	parameters: Type.Object({ name: Type.String() }),
	async execute(_toolCallId, { name }) {
		await held.get(name);
		return { content: [{ type: "text", text: `out-${name}` }] };
	},
	present: ({ args, result }) => ({
		title: `step ${args.name ?? ""}`,
		...(result === undefined ? {} : { summary: [{ type: "text", key: "output", text: textOf(result.content) }] }),
	}),
});

function textOf(content: readonly { type: string; text?: string }[]): string {
	return content.map((block) => block.text ?? "").join("");
}

function step(name: string, id: string): ToolCall {
	return fauxToolCall("step", { name }, { id });
}

function calling(...calls: ToolCall[]): AssistantMessage {
	return fauxAssistantMessage(calls, { stopReason: "toolUse" });
}

async function start(
	options: Omit<TuiHarnessOptions, "customTools"> & { tuiMode?: (typeof TUI_MODES)[number] } = {},
): Promise<Conversation> {
	const { tuiMode, ...harnessOptions } = options;
	const harness = await createTuiHarness({ globalSettings: SETTINGS, customTools: [stepTool], ...harnessOptions });
	harnesses.push(harness);
	const tui = await harness.startMode({ tuiMode: tuiMode ?? "regular", columns: 100, rows: 60 });
	return { harness, tui, requests: [], session: harness.startup.session };
}

/** Answer the next requests with `messages`, and record what each request held. */
function answer({ harness, requests }: Conversation, ...messages: AssistantMessage[]): void {
	harness.faux.setResponses(
		messages.map(
			(message): FauxResponseFactory =>
				(context) => {
					requests.push(structuredClone(context.messages) as Message[]);
					return message;
				},
		),
	);
}

async function run(conversation: Conversation, prompt: string): Promise<void> {
	await conversation.session.prompt(prompt);
	await conversation.session.waitForIdle();
}

/** Close the conversation, and show it again from its log. */
async function reopen(conversation: Conversation): Promise<void> {
	const { harness, tui, session } = conversation;
	const ref = session.sessionManager.getSessionRef();
	if (!ref) throw new Error("The conversation is not stored");
	// The host opens the conversation again only once it let go of it, which is after it reports itself closed.
	const released = Promise.withResolvers<void>();
	const unsubscribe = harness.host.onClosed((closed) => {
		if (closed.id === ref.sessionId) released.resolve();
	});
	await tui.resume(await harness.storeSession());
	await released.promise;
	unsubscribe();
	expect(await tui.resume(ref)).toEqual({ cancelled: false, sessionId: ref.sessionId });
	conversation.session = harness.connector.conversation.session;
	expect(conversation.session).not.toBe(session);
}

/** The calls of `messages` by the step they name, each with the text of every result that carries its id. */
function resultsByStep(messages: readonly Message[] | undefined): Record<string, string[]> {
	const results = (messages ?? []).filter((message) => message.role === "toolResult");
	const calls = (messages ?? []).flatMap((message) =>
		message.role === "assistant" ? message.content.filter((block) => block.type === "toolCall") : [],
	);
	return Object.fromEntries(
		calls.map((call) => [
			call.arguments.name,
			results.filter((result) => result.toolCallId === call.id).map((result) => textOf(result.content)),
		]),
	);
}

/** The ids of all calls in the log, those of failed responses and those before a compaction among them. */
function loggedCallIds(session: AgentSession): string[] {
	return session.sessionManager
		.getEntries()
		.flatMap((entry) =>
			entry.type === "message" && entry.message.role === "assistant"
				? entry.message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : []))
				: [],
		);
}

function occurrences(text: string, part: string): number {
	return text.split(part).length - 1;
}

/** Expect one finished row for each of `steps`, with its own output below it. */
async function expectRows(tui: TuiModeFixture, steps: readonly string[]): Promise<void> {
	const shown = await waitForScreen(tui, ...steps.flatMap((name) => [`⢾⡷ step ${name}`, `out-${name}`]));
	for (const name of steps) {
		expect(occurrences(shown, `step ${name}`), `rows of ${name}`).toBe(1);
		expect(occurrences(shown, `out-${name}`), `outputs of ${name}`).toBe(1);
	}
	const placed = steps.flatMap((name) => [shown.indexOf(`step ${name}`), shown.indexOf(`out-${name}`)]);
	expect(placed).toEqual([...placed].sort((left, right) => left - right));
}

// Running marks hold still, so a test can name the one it expects.
beforeEach(() => {
	vi.stubEnv("REDUCE_MOTION", "1");
});
afterEach(() => {
	vi.unstubAllEnvs();
});

describe("regression #1707: every tool call has an id of its own", () => {
	it("runs a conversation to its end when the provider sends no ids", async () => {
		const conversation = await start();
		const executed: string[] = [];
		const ended: string[] = [];
		conversation.session.subscribe((event) => {
			if (event.type === "tool_execution_start") executed.push(event.toolCallId);
			if (event.type === "tool_execution_end") ended.push(event.toolCallId);
		});
		answer(
			conversation,
			calling(step("a1", "")),
			calling(step("b1", ""), step("b2", "")),
			calling(step("c1", ""), step("c2", ""), step("c3", "")),
			fauxAssistantMessage("finished"),
		);

		await run(conversation, "go");

		const { session, requests, tui } = conversation;
		expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		const steps = ["a1", "b1", "b2", "c1", "c2", "c3"];
		expect(requests.map(resultsByStep)).toEqual(
			[0, 1, 3, 6].map((count) => Object.fromEntries(steps.slice(0, count).map((name) => [name, [`out-${name}`]]))),
		);
		await expectRows(tui, steps);

		// A call has one id in its message, its result and the events of its execution.
		const ids = loggedCallIds(session);
		expect(new Set(ids).size).toBe(6);
		for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-]{1,40}$/);
		expect([...executed].sort()).toEqual([...ids].sort());
		expect([...ended].sort()).toEqual([...ids].sort());
		const results = session.messages.flatMap((message) =>
			message.role === "toolResult" ? [message.toolCallId] : [],
		);
		expect([...results].sort()).toEqual([...ids].sort());
	});

	it.each(TUI_MODES)("shows each call of a provider that counts ids per response in %s", async (tuiMode) => {
		const conversation = await start({ tuiMode });
		const { tui, requests } = conversation;
		const gate = Promise.withResolvers<void>();
		held.set("b2", gate.promise);
		answer(
			conversation,
			calling(step("a1", "call_0"), step("a2", "call_1")),
			calling(step("b1", "call_0"), step("b2", "call_1")),
			fauxAssistantMessage("finished"),
		);

		const running = run(conversation, "go");
		try {
			const shown = await waitForScreen(tui, "⢾⡷ step a1", "⢾⡷ step a2", "⢾⡷ step b1", "⠊⠱ step b2");
			expect(shown).not.toContain("out-b2");
		} finally {
			gate.resolve();
			await running;
		}

		const steps = ["a1", "a2", "b1", "b2"];
		await waitForScreen(tui, "finished");
		await expectRows(tui, steps);
		expect(resultsByStep(requests.at(-1))).toEqual(Object.fromEntries(steps.map((name) => [name, [`out-${name}`]])));

		await reopen(conversation);
		await waitForScreen(tui, "finished");
		await expectRows(tui, steps);
	});

	it("gives the model the result of each call of one response that holds one id three times", async () => {
		const conversation = await start();
		answer(
			conversation,
			calling(step("a1", "call_x"), step("a2", "call_x"), step("a3", "call_x")),
			fauxAssistantMessage("finished"),
		);

		await run(conversation, "go");

		expect(resultsByStep(conversation.requests.at(-1))).toEqual({
			a1: ["out-a1"],
			a2: ["out-a2"],
			a3: ["out-a3"],
		});
		await expectRows(conversation.tui, ["a1", "a2", "a3"]);
		// The first call with an id keeps it.
		expect(loggedCallIds(conversation.session)[0]).toBe("call_x");
	});

	/** What the conversation holds before a response repeats the id of its call `early`. */
	const EARLIER: ReadonlyArray<{ was: string; before: (conversation: Conversation) => Promise<AssistantMessage[]> }> =
		[
			{
				was: "in a response that failed and was retried",
				before: async () => [
					fauxAssistantMessage([step("early", "call_0")], {
						stopReason: "error",
						error: { kind: "network", retryable: true, message: "connection lost" },
					}),
				],
			},
			{
				was: "in a response that was cut off at its length limit",
				before: async () => [fauxAssistantMessage([step("early", "call_0")], { stopReason: "length" })],
			},
			{
				was: "in a response that was stopped",
				before: async (conversation) => {
					const { session } = conversation;
					const unsubscribe = session.subscribe((event) => {
						if (event.type === "message_update" && event.assistantMessageEvent.type === "toolcall_end") {
							void session.abort();
						}
					});
					answer(
						conversation,
						fauxAssistantMessage([step("early", "call_0"), fauxText("more text ".repeat(200))]),
					);
					await run(conversation, "start");
					unsubscribe();
					expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
					return [];
				},
			},
			{
				was: "before a compaction",
				before: async (conversation) => {
					answer(conversation, calling(step("early", "call_0")), fauxAssistantMessage("first reply"));
					await run(conversation, "start");
					answer(conversation, fauxAssistantMessage("The conversation so far, summarized."));
					await conversation.session.compact();
					await conversation.session.waitForIdle();
					expect(resultsByStep(conversation.session.messages as Message[])).toEqual({});
					return [];
				},
			},
			{
				was: "made before the conversation was reopened",
				before: async (conversation) => {
					answer(conversation, calling(step("early", "call_0")), fauxAssistantMessage("first reply"));
					await run(conversation, "start");
					await reopen(conversation);
					return [];
				},
			},
		];

	describe.each(TUI_MODES)("in %s", (tuiMode) => {
		it.each(EARLIER)("shows and answers later calls with the id of a call $was", async ({ before }) => {
			const conversation = await start({ tuiMode });
			const earlier = await before(conversation);
			answer(
				conversation,
				...earlier,
				calling(step("b1", "call_0"), step("b2", "call_0")),
				fauxAssistantMessage("finished"),
			);

			await run(conversation, "go on");

			await waitForScreen(conversation.tui, "finished");
			await expectRows(conversation.tui, ["b1", "b2"]);
			expect(resultsByStep(conversation.requests.at(-1))).toMatchObject({ b1: ["out-b1"], b2: ["out-b2"] });
			const ids = loggedCallIds(conversation.session);
			expect(ids[0]).toBe("call_0");
			expect(ids).toHaveLength(3);
			expect(new Set(ids).size).toBe(3);
		});
	});

	it("opens a stored conversation that holds an id twice, and gives a new call with that id its own", async () => {
		const stored = (name: string): AssistantMessage => ({ ...calling(step(name, "call_0")), timestamp: Date.now() });
		const conversation = await start({
			startup: {
				seed: async (writer) => {
					await writer.appendMessage({ role: "user", content: "start", timestamp: Date.now() });
					for (const name of ["s1", "s2"]) {
						await writer.appendMessage(stored(name));
						await writer.appendMessage({
							role: "toolResult",
							toolCallId: "call_0",
							toolName: "step",
							content: [{ type: "text", text: `out-${name}` }],
							isError: false,
							timestamp: Date.now(),
						});
					}
				},
			},
		});
		answer(conversation, calling(step("b1", "call_0")), fauxAssistantMessage("finished"));

		await run(conversation, "go on");

		await expectRows(conversation.tui, ["b1"]);
		expect(resultsByStep(conversation.requests.at(-1))).toMatchObject({ b1: ["out-b1"] });
		const ids = loggedCallIds(conversation.session);
		expect(ids.slice(0, 2)).toEqual(["call_0", "call_0"]);
		expect(ids[2]).not.toBe("call_0");
	});

	it.each(TUI_MODES)("keeps one row for a call whose id changes while it streams in %s", async (tuiMode) => {
		const { harness, tui, session } = await start({ tuiMode });
		const model = harness.faux.getModel();
		const message = (content: AssistantMessage["content"]): AssistantMessage => ({
			...fauxAssistantMessage(content, { stopReason: "toolUse", timestamp: 1 }),
			api: model.api,
			provider: model.provider,
			model: model.id,
		});
		const live = harness.startup.liveState;
		live.stream([
			{ type: "assistant_start", message: message([]) },
			{ type: "assistant_delta", event: { type: "toolcall_start", contentIndex: 0, id: "fresh", name: "step" } },
			{ type: "toolcall_presentation", toolCallId: "fresh", presentation: { title: "step late" } },
		]);
		await waitForScreen(tui, "⢎⡱ step late");

		live.stream([
			{
				type: "assistant_delta",
				event: { type: "toolcall_delta", contentIndex: 0, argsTextDelta: '{"name":"late"}', id: "sent" },
			},
			{ type: "toolcall_presentation", toolCallId: "sent", presentation: { title: "step late" } },
		]);
		await vi.waitFor(async () => expect(occurrences(await renderedScreen(tui), "step late")).toBe(1));

		await session.sessionWriter.appendMessage(message([step("late", "sent")]));
		await session.sessionWriter.appendMessage({
			role: "toolResult",
			toolCallId: "sent",
			toolName: "step",
			content: [{ type: "text", text: "out-late" }],
			isError: false,
			timestamp: 2,
		});
		await expectRows(tui, ["late"]);
	});
});
