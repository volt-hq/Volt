/**
 * Issue #1799: Alt+Up (`withdraw_queued`) takes back what the queue shows as
 * `Steering:` and `Follow-up:`, and nothing else. It used to withdraw what the
 * host had queued for the model too: the notices of finished work and the
 * messages of extensions, which neither the model nor the user was told of.
 * What stops the run, and the SDK's `clearQueue()`, still withdraw it all.
 */

import {
	type AssistantMessage,
	type Context,
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxToolCall,
	type ImageContent,
	type Message,
} from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionFactory } from "../../../src/core/extensions/index.ts";
import type { BashOperations } from "../../../src/core/tools/bash.ts";
import * as nativeTools from "../../../src/core/tools/index.ts";
import { queuedInput } from "../../../src/modes/interactive/client/input.ts";
import type { CustomEditor } from "../../../src/modes/interactive/components/custom-editor.ts";
import {
	createTuiHarness,
	renderedScreen,
	type TuiHarness,
	type TuiHarnessOptions,
	type TuiModeFixture,
	waitForScreen,
} from "../tui-harness.ts";

const ESC = "\x1b";
const ENTER = "\r";
const ALT_ENTER = "\x1b\r";
const ALT_UP = "\x1b[1;3A";
const IMAGE: ImageContent = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
const JOB_COMMAND = "sh job.sh";
const NOTICE_LINE = "Notice for the next turn: Slow job completed";
const NOTHING_RESTORED = "No queued messages to restore";
const ONE_RESTORED = "Restored 1 queued message to editor";

const harnesses: TuiHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	vi.restoreAllMocks();
});

async function start(options: TuiHarnessOptions = {}) {
	const harness = await createTuiHarness({
		globalSettings: {
			theme: "dark",
			quietStartup: true,
			lsp: { enabled: false },
			compaction: { enabled: false },
			retry: { enabled: false },
		},
		...options,
	});
	harnesses.push(harness);
	const tui = await harness.startMode({ columns: 100, rows: 40 });
	const { session } = harness.startup;
	/** The messages of each request the model got. */
	const requests: Message[][] = [];
	return {
		tui,
		session,
		requests,
		editor: (tui.mode as unknown as { editor: CustomEditor }).editor,
		answer(...steps: Array<AssistantMessage | FauxResponseFactory>): void {
			harness.faux.setResponses(
				steps.map(
					(step): FauxResponseFactory =>
						(context: Context, ...rest) => {
							requests.push(structuredClone(context.messages));
							return typeof step === "function" ? step(context, ...rest) : step;
						},
				),
			);
		},
		/** What the host queued for the model, and what became of it. */
		hostInputs: () =>
			[...session.sessionManager.getConversationState().clientInputs.inputs.values()]
				.filter((input) => input.origin === "host")
				.map((input) => input.state),
		inputState: (message: string) =>
			[...session.sessionManager.getConversationState().clientInputs.inputs.values()].find(
				(input) => input.input.message === message,
			)?.state,
	};
}

/** Wait for `check` to pass, also on a machine that stalls. */
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000 });

/** An answer the model holds back until it is released, or its request is aborted. */
function held(reply: AssistantMessage) {
	const asked = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const step: FauxResponseFactory = (_context, options) =>
		new Promise((resolve, reject) => {
			asked.resolve();
			options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			void released.promise.then(() => resolve(reply));
		});
	return { step, asked: asked.promise, release: () => released.resolve() };
}

/** Replace only the shell backend: the job's command runs until `finish` is called, any other ends at once. */
function controlledJob(): { finish(): void } {
	const finished = Promise.withResolvers<void>();
	const operations: BashOperations = {
		exec: async (command, _cwd, { signal }) => {
			if (command !== JOB_COMMAND) return { exitCode: 0 };
			signal?.addEventListener("abort", () => finished.resolve(), { once: true });
			await finished.promise;
			if (signal?.aborted) throw new Error("aborted");
			return { exitCode: 0 };
		},
	};
	const createDefinitions = nativeTools.createAllToolDefinitions;
	vi.spyOn(nativeTools, "createAllToolDefinitions").mockImplementation((cwd, options) =>
		createDefinitions(cwd, { ...options, bash: { ...options?.bash, operations } }),
	);
	return { finish: () => finished.resolve() };
}

const bash = (args: { command: string; description: string; background?: true }) =>
	fauxAssistantMessage(fauxToolCall("bash", args), { stopReason: "toolUse" });
const startJob = () => bash({ command: JOB_COMMAND, description: "Slow job", background: true });

function submit(tui: TuiModeFixture, text: string, key = ENTER): void {
	tui.terminal.sendInput(text);
	tui.terminal.sendInput(key);
}

function textOf(message: Message): string {
	if (typeof message.content === "string") return message.content;
	return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/** In how many messages of each request the model read `text` as input. */
function timesRead(requests: readonly Message[][], text: string): number[] {
	return requests.map(
		(messages) => messages.filter((message) => message.role === "user" && textOf(message).includes(text)).length,
	);
}

/** `/note steer` and `/note followUp` send the model a message, `/sweep` runs work whose notice waits, `/stop` aborts. */
const extension: ExtensionFactory = (volt) => {
	volt.registerWorkKind("sweep", { delivery: "message" });
	volt.registerCommand("sweep", {
		handler: async (_args, ctx) => {
			await ctx.startWork("sweep", { title: "Sweep the repo" }, async () => ({ outcome: "completed" }));
		},
	});
	volt.registerCommand("note", {
		handler: async (deliverAs) => {
			volt.sendMessage(
				{ customType: "note", content: "Extension note", display: true },
				{ deliverAs: deliverAs === "followUp" ? "followUp" : "steer" },
			);
		},
	});
	volt.registerCommand("stop", { handler: async (_args, ctx) => ctx.abort() });
};

describe("regression #1799: Alt+Up leaves what the host queued for the model", () => {
	describe.each(["this turn", "an earlier turn"] as const)("the notice of a job from %s", (startedIn) => {
		describe.each([
			["beside a queued message", "my own words"],
			["alone", undefined],
		] as const)("%s", (_name, mine) => {
			it.each([
				["the turn's next request", bash({ command: "true", description: "Go on" }), "toolResult"],
				["a request made for it once the turn would end", fauxAssistantMessage("I am done"), "assistant"],
			] as const)("reaches the model once, with %s", async (_when, reply, before) => {
				const job = controlledJob();
				const { tui, session, requests, editor, answer, hostInputs, inputState } = await start();
				const turn = held(reply);
				const earlier = startedIn === "this turn" ? [] : [fauxAssistantMessage("It runs")];
				answer(startJob(), ...earlier, turn.step, fauxAssistantMessage("I saw it"));
				submit(tui, "Start the job");
				if (startedIn === "an earlier turn") {
					await waitForScreen(tui, "It runs");
					await tui.store.client.waitForIdle(10_000);
					submit(tui, "Work on something else");
				}
				await turn.asked;
				const asked = requests.length;
				job.finish();
				await waitForScreen(tui, NOTICE_LINE);
				if (mine !== undefined) {
					submit(tui, mine);
					await waitForScreen(tui, `Steering: ${mine}`);
				}

				tui.terminal.sendInput(ALT_UP);
				await waitForScreen(tui, mine === undefined ? NOTHING_RESTORED : ONE_RESTORED);
				expect(hostInputs()).toEqual(["accepted"]);
				expect(editor.getText()).toBe(mine ?? "");
				await until(() => expect(queuedInput(tui.store.state).steering).toEqual([]));
				const shown = await renderedScreen(tui);
				expect(shown).toContain(NOTICE_LINE);
				expect(shown).not.toContain("Steering:");
				expect(tui.store.phase?.operation).toBe("turn");
				expect(requests).toHaveLength(asked);

				turn.release();
				await until(() => expect(hostInputs()).toEqual(["completed"]));
				await tui.store.client.waitForIdle(10_000);
				expect(requests).toHaveLength(asked + 1);
				expect(timesRead(requests, "Slow job")).toEqual([...requests.slice(1).map(() => 0), 1]);
				expect(requests.at(-1)?.at(-2)?.role).toBe(before);
				expect(session.messages.at(-1)).toMatchObject({ content: [{ type: "text", text: "I saw it" }] });
				expect(await renderedScreen(tui)).not.toContain(NOTICE_LINE);
				if (mine === undefined) return;
				expect(timesRead(requests, mine)).toEqual(requests.map(() => 0));
				expect(inputState(mine)).toBe("withdrawn");
				expect(editor.getText()).toBe(mine);
			});
		});
	});

	it("the notice of an extension's work in an idle conversation, which enters the next prompt", async () => {
		const { tui, requests, answer, hostInputs } = await start({ extension });
		answer(fauxAssistantMessage("Hello"), fauxAssistantMessage("One request too many"));
		const notice = "Notice for the next turn: Sweep the repo completed";
		await tui.submit("/sweep");
		await waitForScreen(tui, notice);

		tui.terminal.sendInput(ALT_UP);
		await waitForScreen(tui, NOTHING_RESTORED, notice);
		expect(hostInputs()).toEqual(["accepted"]);
		expect(tui.store.phase?.operation ?? null).toBeNull();
		expect(requests).toEqual([]);

		submit(tui, "hello there");
		await until(() => expect(hostInputs()).toEqual(["completed"]));
		await tui.store.client.waitForIdle(10_000);
		expect(timesRead(requests, "hello there")).toEqual([1]);
		expect(timesRead(requests, "Sweep the repo")).toEqual([1]);
		expect(await renderedScreen(tui)).not.toContain(notice);
	});

	it.each(["steer", "followUp"] as const)("the message an extension sent as %s", async (deliverAs) => {
		const { tui, requests, editor, answer, hostInputs, inputState } = await start({ extension });
		const turn = held(fauxAssistantMessage("I am done"));
		answer(turn.step, fauxAssistantMessage("Noted"));
		submit(tui, "Work on it");
		await turn.asked;
		await tui.submit(`/note ${deliverAs}`);
		await until(() => expect(hostInputs()).toEqual(["accepted"]));
		submit(tui, "my own words");
		await waitForScreen(tui, "Steering: my own words");

		tui.terminal.sendInput(ALT_UP);
		await waitForScreen(tui, ONE_RESTORED);
		expect(editor.getText()).toBe("my own words");
		expect(hostInputs()).toEqual(["accepted"]);

		turn.release();
		await until(() => expect(hostInputs()).toEqual(["completed"]));
		await tui.store.client.waitForIdle(10_000);
		expect(timesRead(requests, "Extension note")).toEqual([0, 1]);
		expect(timesRead(requests, "my own words")).toEqual([0, 0]);
		expect(inputState("my own words")).toBe("withdrawn");
	});

	it("and gives back every message of the user beside it: steering first, with its images", async () => {
		const job = controlledJob();
		const { tui, requests, answer, hostInputs, inputState } = await start();
		const { client } = tui.store;
		const turn = held(fauxAssistantMessage("I am done"));
		answer(startJob(), turn.step, fauxAssistantMessage("I saw it"));
		submit(tui, "Start the job");
		await turn.asked;
		await client.prompt("then this", { streamingBehavior: "followUp" });
		job.finish();
		await waitForScreen(tui, NOTICE_LINE);
		await client.prompt("look at this", { images: [IMAGE], streamingBehavior: "steer" });
		await waitForScreen(tui, "Steering: look at this", "Follow-up: then this");

		expect((await client.intent("withdraw_queued")).result?.messages).toEqual([
			{ text: "look at this", images: [IMAGE] },
			{ text: "then this" },
		]);
		expect(["look at this", "then this"].map(inputState)).toEqual(["withdrawn", "withdrawn"]);

		turn.release();
		await until(() => expect(hostInputs()).toEqual(["completed"]));
		await client.waitForIdle(10_000);
		expect(timesRead(requests, "Slow job")).toEqual([0, 0, 1]);
		expect(timesRead(requests, "look at this")).toEqual([0, 0, 0]);
		expect(timesRead(requests, "then this")).toEqual([0, 0, 0]);
	});
});

describe("the whole queue is still withdrawn, extension messages included", () => {
	type Started = Awaited<ReturnType<typeof start>>;
	/** Each way, and how the text of the user's message comes back. */
	const WAYS: Record<string, (started: Started) => Promise<void>> = {
		"by Escape, which stops the run": async ({ tui, editor }) => {
			tui.terminal.sendInput(ESC);
			await until(() => expect(editor.getText()).toBe("take me back"));
		},
		"by abort{withdrawQueued}": async ({ tui }) => {
			const aborted = await tui.store.client.intent("abort", { withdrawQueued: true });
			expect(aborted.result?.messages).toEqual([{ text: "take me back" }]);
		},
		"by an extension's ctx.abort()": async ({ tui, editor }) => {
			await tui.submit("/stop");
			await until(() => expect(editor.getText()).toBe("take me back"));
		},
		"by the SDK's session.clearQueue()": async ({ session }) => {
			await expect(session.clearQueue()).resolves.toEqual({ steering: [], followUp: ["take me back"] });
		},
	};

	it.each(Object.keys(WAYS))("%s", async (way) => {
		const started = await start({ extension });
		const { tui, requests, answer, hostInputs, inputState } = started;
		const turn = held(fauxAssistantMessage("I am done"));
		answer(turn.step, fauxAssistantMessage("Hello"));
		submit(tui, "Work on it");
		await turn.asked;
		await tui.submit("/note steer");
		await until(() => expect(hostInputs()).toEqual(["accepted"]));
		submit(tui, "take me back", ALT_ENTER);
		await waitForScreen(tui, "Follow-up: take me back");

		await WAYS[way]!(started);
		expect(hostInputs()).toEqual(["withdrawn"]);
		expect(inputState("take me back")).toBe("withdrawn");

		turn.release();
		await tui.store.client.waitForIdle(10_000);
		expect(requests).toHaveLength(1);
		await tui.store.client.promptAndWait("hello there", { timeoutMs: 10_000 });
		expect(timesRead(requests, "hello there")).toEqual([0, 1]);
		expect(timesRead(requests, "Extension note")).toEqual([0, 0]);
		expect(timesRead(requests, "take me back")).toEqual([0, 0]);
	});
});
