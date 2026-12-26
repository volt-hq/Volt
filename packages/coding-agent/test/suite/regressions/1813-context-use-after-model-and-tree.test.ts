/**
 * What depends on the conversation's model and branch follows /model and
 * /tree at once (#1813): the context use in the footer, and the warning that a
 * Claude model draws on an Anthropic subscription's extra usage.
 */

import { type AssistantMessage, fauxAssistantMessage, getModels } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSession } from "../../../src/core/agent-session.ts";
import { usesAnthropicSubscription } from "../../../src/core/host/host-notices.ts";
import { feedLiveState, type LiveFeed } from "../../../src/core/host/live-feed.ts";
import { SessionManager, type SessionReference } from "../../../src/core/session-manager.ts";
import type { TranscriptRows } from "../../../src/modes/interactive/client/transcript-rows.ts";
import { createLiveRecorder, type LiveRecorder } from "../../utilities/live-recorder.ts";
import { createHarness, type Harness } from "../harness.ts";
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
	compaction: { enabled: false },
	retry: { enabled: false },
	defaultProvider: "faux",
	defaultModel: "small",
};
const MODELS = [
	{ id: "small", contextWindow: 128_000, reasoning: false },
	{ id: "large", contextWindow: 1_000_000, reasoning: false },
];
const COLUMNS = 200;
/** What the footer shows after an answer of `answer()` on each model. */
const ANSWERED_ON_SMALL = "10.0%/128k";
const ANSWERED_ON_LARGE = "1.3%/1.0M";

const EXTRA_USAGE = "Anthropic subscription auth is active";
const [claude, otherClaude] = getModels("anthropic").map((model) => `anthropic/${model.id}`);
if (!claude || !otherClaude) throw new Error("Volt lists fewer than two Anthropic models");

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

/** An answer after which the context holds 12,800 tokens. */
function answer(text: string): AssistantMessage {
	return fauxAssistantMessage(text, {
		usage: {
			input: 12_000,
			output: 800,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 12_800,
			cost: { input: 0.008, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.01 },
		},
	});
}

/** The entry of the user's message `text`, or of the answer `text`. */
function entryOf(session: AgentSession, role: "user" | "assistant", text: string): string {
	const entry = session.sessionManager
		.getEntries()
		.find(
			(candidate) =>
				candidate.type === "message" &&
				candidate.message.role === role &&
				JSON.stringify(candidate.message.content).includes(text),
		);
	if (!entry) throw new Error(`No ${role} message ${text}`);
	return entry.id;
}

function extraUsageNotices(live: LiveRecorder): number {
	return live.notices().filter(([, message]) => message.startsWith(EXTRA_USAGE)).length;
}

describe.each(["regular", "fullscreen"] as const)("regression #1813: after /model and /tree, %s mode", (tuiMode) => {
	async function start(options: TuiHarnessOptions = {}): Promise<{ harness: TuiHarness; tui: TuiModeFixture }> {
		const harness = await createTuiHarness({
			globalSettings: SETTINGS,
			models: MODELS,
			modelFromLog: true,
			...options,
		});
		cleanups.push(() => harness.cleanup());
		harness.faux.setResponses(["first reply", "second reply"].map(answer));
		harness.startup.session.modelRegistry.authStorage.setRuntimeApiKey("anthropic", "sk-ant-oat01-test");
		return { harness, tui: await harness.startMode({ tuiMode, columns: COLUMNS }) };
	}

	async function ask(tui: TuiModeFixture, question: string, reply: string): Promise<void> {
		await tui.submit(question);
		await waitForScreen(tui, reply);
		await tui.store.client.waitForIdle();
	}

	function liveUsage(tui: TuiModeFixture) {
		const usage = tui.store.value("usage");
		if (usage?.kind !== "usage") throw new Error("The client holds no usage");
		return usage;
	}

	/** Expect the footer to show `share` of `window`, and the client to hold what the session works out now. */
	async function expectContextUse(harness: TuiHarness, tui: TuiModeFixture, shown: string): Promise<void> {
		await waitForScreen(tui, `context ${shown}`);
		expect(liveUsage(tui).contextUsage).toEqual(harness.startup.session.getContextUsage());
	}

	/** The share of its context window the session uses now, as the footer shows it. */
	function shareOf({ startup }: TuiHarness): string {
		const percent = startup.session.getContextUsage()?.percent;
		if (typeof percent !== "number") throw new Error("The session does not know its context use");
		return `${percent.toFixed(1)}%`;
	}

	describe("the footer's context use", () => {
		it("is that of the model /model chose in a new conversation, before any answer", async () => {
			const { harness, tui } = await start();
			await waitForScreen(tui, "%/128k");
			const onSmall = shareOf(harness);
			await tui.submit("/model large");
			expect(shareOf(harness)).not.toBe(onSmall);
			await expectContextUse(harness, tui, `${shareOf(harness)}/1.0M`);
			await tui.submit("/model small");
			await expectContextUse(harness, tui, `${onSmall}/128k`);
		});

		it("is that of the model /model chose after an answer, in both directions", async () => {
			const { harness, tui } = await start();
			await ask(tui, "a question", "first reply");
			await expectContextUse(harness, tui, ANSWERED_ON_SMALL);
			await tui.submit("/model large");
			await expectContextUse(harness, tui, ANSWERED_ON_LARGE);
			await tui.submit("/model small");
			await expectContextUse(harness, tui, ANSWERED_ON_SMALL);
		});

		it("is that of the branch /tree moved to, while tokens and cost count the whole conversation", async () => {
			const { harness, tui } = await start();
			const { session } = harness.startup;
			await ask(tui, "question on small", "first reply");
			await tui.submit("/model large");
			await ask(tui, "question on large", "second reply");
			await expectContextUse(harness, tui, ANSWERED_ON_LARGE);
			const { tokens, cost } = liveUsage(tui);
			expect({ tokens, cost }).toMatchObject({ tokens: { input: 24_000, output: 1_600 }, cost: 0.02 });

			await tui.store.client.intent("navigate_tree", { entryId: entryOf(session, "assistant", "first reply") });
			await expectContextUse(harness, tui, ANSWERED_ON_SMALL);
			expect(liveUsage(tui)).toMatchObject({ tokens, cost });

			await tui.store.client.intent("navigate_tree", { entryId: entryOf(session, "user", "question on small") });
			expect(shareOf(harness)).not.toBe("10.0%");
			await expectContextUse(harness, tui, `${shareOf(harness)}/128k`);
			expect(liveUsage(tui)).toMatchObject({ tokens, cost });
		});

		it("is unknown after a compaction until the next answer, also on another model", async () => {
			const { harness, tui } = await start({
				startup: {
					seed: async (writer) => {
						const kept = await writer.appendMessage({ role: "user", content: "before", timestamp: Date.now() });
						await writer.appendMessage(answer("earlier reply"));
						await writer.appendCompaction("summary", kept, 12_800);
					},
				},
			});
			await expectContextUse(harness, tui, "?/128k");
			await tui.submit("/model large");
			await expectContextUse(harness, tui, "?/1.0M");
			await ask(tui, "a question", "first reply");
			await expectContextUse(harness, tui, ANSWERED_ON_LARGE);
		});
	});

	describe("the warning about an Anthropic subscription's extra usage", () => {
		const TURNED_OFF = { globalSettings: { ...SETTINGS, warnings: { anthropicExtraUsage: false } } };

		function record(session: AgentSession): LiveRecorder {
			const live = createLiveRecorder();
			cleanups.push(session.liveState.attach("recorder", live));
			return live;
		}

		/** Switch models, and wait until the check each switch made has answered: a later query's check came after it. */
		async function switchTo(tui: TuiModeFixture, ...models: string[]): Promise<void> {
			for (const model of models) {
				await tui.submit(`/model ${model}`);
				expect(`${tui.store.state.model?.provider}/${tui.store.state.model?.modelId}`).toBe(
					model.includes("/") ? model : `faux/${model}`,
				);
				await tui.store.client.query("resources");
			}
		}

		/** How often the chat says it. */
		async function timesShown(tui: TuiModeFixture): Promise<number> {
			await renderedScreen(tui);
			const { chatContainer } = tui.mode as unknown as { chatContainer: TranscriptRows };
			return chatContainer.render(COLUMNS).lines.join("\n").split(EXTRA_USAGE).length - 1;
		}

		async function storeOnClaude(harness: TuiHarness): Promise<SessionReference> {
			const manager = await SessionManager.create(harness.startup.cwd, harness.sessionDir);
			await manager.logWriter.appendMessage({ role: "user", content: "stored", timestamp: Date.now() });
			await manager.logWriter.appendMessage(answer("stored reply"));
			const [provider, id] = claude!.split("/");
			await manager.logWriter.appendModelChange(provider!, id!);
			const ref = manager.getSessionRef();
			if (!ref) throw new Error("The session is not stored");
			await manager.closePersistence();
			return ref;
		}

		/** Open a stored conversation on a Claude model, as /resume does, and record its notices from then on. */
		async function resumeOnClaude(harness: TuiHarness, tui: TuiModeFixture): Promise<LiveRecorder> {
			const ref = await storeOnClaude(harness);
			expect(await tui.resume(ref)).toMatchObject({ cancelled: false });
			await waitForScreen(tui, "stored reply");
			await tui.store.client.query("resources");
			expect(tui.store.state.model).toMatchObject({ provider: "anthropic" });
			const opened = harness.host.get(ref.sessionId);
			if (!opened) throw new Error("The stored conversation is not open");
			return record(opened.session);
		}

		it("shows once at the first switch to a Claude model", async () => {
			const { harness, tui } = await start();
			const live = record(harness.startup.session);
			await switchTo(tui, claude);
			expect(extraUsageNotices(live)).toBe(1);
			await waitForScreen(tui, EXTRA_USAGE);
			expect(await timesShown(tui)).toBe(1);
		});

		it("does not show when the user leaves the Claude model, returns, or takes another", async () => {
			const { harness, tui } = await start();
			const live = record(harness.startup.session);
			await switchTo(tui, claude);
			const warned = extraUsageNotices(live);
			for (const model of ["small", claude, otherClaude]) {
				await switchTo(tui, model);
				expect(extraUsageNotices(live), model).toBe(warned);
			}
			expect(await timesShown(tui)).toBe(1);
		});

		it("shows once in a conversation opened on a Claude model, whatever model it is switched to", async () => {
			const { harness, tui } = await start();
			const live = await resumeOnClaude(harness, tui);
			await waitForScreen(tui, EXTRA_USAGE);
			await switchTo(tui, otherClaude, "small", claude);
			expect(extraUsageNotices(live)).toBe(0);
			expect(await timesShown(tui)).toBe(1);
		});

		it("does not show at a switch when the user turned it off", async () => {
			const { harness, tui } = await start(TURNED_OFF);
			const live = record(harness.startup.session);
			await switchTo(tui, claude, "small", claude, otherClaude);
			expect(extraUsageNotices(live)).toBe(0);
			expect(await timesShown(tui)).toBe(0);
		});

		it("does not show in a conversation opened on a Claude model when the user turned it off", async () => {
			const { harness, tui } = await start(TURNED_OFF);
			const live = await resumeOnClaude(harness, tui);
			await switchTo(tui, otherClaude, "small", claude);
			expect(extraUsageNotices(live)).toBe(0);
			expect(await timesShown(tui)).toBe(0);
		});
	});
});

describe("regression #1813: what the live state holds after a change of model or branch", () => {
	async function create(): Promise<Harness> {
		const harness = await createHarness({ models: MODELS, settings: { retry: { enabled: false } } });
		cleanups.push(() => harness.cleanup());
		return harness;
	}

	function feed(harness: Harness): void {
		const live: LiveFeed = feedLiveState(harness.session);
		cleanups.push(() => live.close());
	}

	it("counts the tools the model has, which only Codex models get image_gen among", async () => {
		const harness = await create();
		const { session } = harness;
		harness.authStorage.setRuntimeApiKey("openai-codex", "codex-key");
		session.modelRegistry.registerProvider("openai-codex", {
			baseUrl: "https://chatgpt.com/backend-api",
			apiKey: "codex-key",
			api: "openai-codex-responses",
			models: [
				{
					id: "gpt-codex-test",
					name: "GPT Codex Test",
					api: "openai-codex-responses",
					reasoning: false,
					input: ["text", "image"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128_000,
					maxTokens: 16_384,
					baseUrl: "https://chatgpt.com/backend-api",
				},
			],
		});
		const codex = session.modelRegistry.find("openai-codex", "gpt-codex-test");
		if (!codex) throw new Error("The Codex model is not registered");
		feed(harness);
		/** Expect the live context use to be the session's, and resolve its tokens. */
		const contextTokens = (): number => {
			const usage = session.liveState.get("usage");
			const contextUsage = session.getContextUsage();
			expect(usage?.kind === "usage" && usage.contextUsage).toEqual(contextUsage);
			if (typeof contextUsage?.tokens !== "number") throw new Error("The session does not know its context use");
			return contextUsage.tokens;
		};

		const withoutImageGen = contextTokens();
		await session.setModel(codex);
		expect(contextTokens()).toBeGreaterThan(withoutImageGen);
		await session.setModel(harness.getModel());
		expect(contextTokens()).toBe(withoutImageGen);

		harness.setResponses([answer("a reply")]);
		await session.prompt("a question");
		await session.waitForIdle();
		await session.setModel(codex);
		await session.navigateTree(entryOf(session, "user", "a question"));
		expect(session.model?.id).toBe("small");
		expect(contextTokens()).toBe(withoutImageGen);
	});

	it("warns once of a subscription's extra usage when a move reaches a branch on a Claude model", async () => {
		const harness = await create();
		const { session, sessionManager } = harness;
		harness.authStorage.setRuntimeApiKey("anthropic", "sk-ant-oat01-test");
		const model = getModels("anthropic")[0]!;
		const onFaux = sessionManager.getLeafId()!;
		await session.setModel(model);
		const onClaude = sessionManager.getLeafId()!;
		await session.navigateTree(onFaux);
		feed(harness);
		const live = createLiveRecorder();
		cleanups.push(session.liveState.attach("recorder", live));

		for (const { target, provider } of [
			{ target: onClaude, provider: "anthropic" },
			{ target: onFaux, provider: "faux" },
			{ target: onClaude, provider: "anthropic" },
		]) {
			await session.navigateTree(target);
			expect(session.model?.provider).toBe(provider);
			// The feed asked the same before: its answer came first.
			await usesAnthropicSubscription(session, model);
			expect(extraUsageNotices(live)).toBe(1);
		}
	});
});
