/**
 * What is said while a conversation opens, and what loading it reported,
 * stands under its history (#1806): at start and after each move, once, and
 * nothing of the conversation left comes along.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, getModels } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectorTarget, ConversationConnector } from "../../../src/client/conversation-connector.ts";
import type { ExtensionDefinition } from "../../../src/core/extensions/index.ts";
import { HostedConversation } from "../../../src/core/host/hosted-conversation.ts";
import { SessionManager, type SessionReference } from "../../../src/core/session-manager.ts";
import type { LogWriter } from "../../../src/core/session-writer.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import type { TranscriptRows } from "../../../src/modes/interactive/client/transcript-rows.ts";
import type { TuiStoreChange } from "../../../src/modes/interactive/client/tui-store.ts";
import { createHostHarness } from "../host-harness.ts";
import { ResumingConnector } from "../resuming-connector.ts";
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
	defaultModel: "faux-1",
};
/** The user messages of a stored conversation: with their answers, more than the screen holds. */
const TURNS = 20;
const ROWS = 30;
const COLUMNS = 200;

const LOAD_PROBLEM = "guard cannot load";
const MODELS_ERROR = "models.json error:";
const EXTRA_USAGE = "Anthropic subscription auth is active";
const KEPT_OPTION = "The conversation was already running; it keeps its own --model.";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
	vi.restoreAllMocks();
});

/** The newest answer of the history `writeHistory` wrote for `name`. */
function lastAnswer(name: string): string {
	return `answer ${TURNS} of ${name}.`;
}

async function writeHistory(writer: LogWriter, name: string): Promise<void> {
	for (let turn = 1; turn <= TURNS; turn++) {
		await writer.appendMessage({ role: "user", content: `question ${turn} of ${name}.`, timestamp: Date.now() });
		await writer.appendMessage(fauxAssistantMessage(`answer ${turn} of ${name}.`));
	}
}

/** Store a conversation whose history fills the screen, and whose model is `model` where given (`provider/id`). */
async function store(harness: TuiHarness, name: string, model?: string): Promise<SessionReference> {
	const manager = await SessionManager.create(harness.startup.cwd, harness.sessionDir);
	await writeHistory(manager.logWriter, name);
	if (model !== undefined) await writeModel(manager.logWriter, model);
	const ref = manager.getSessionRef();
	if (!ref) throw new Error("The session is not stored");
	await manager.closePersistence();
	return ref;
}

async function writeModel(writer: LogWriter, model: string): Promise<void> {
	const [provider, id] = model.split("/");
	await writer.appendModelChange(provider!, id!);
}

/** An extension that cannot be loaded while `broken()` holds. */
function extension(id: string, broken: () => boolean): ExtensionDefinition {
	return {
		manifest: { id, displayName: id },
		factory: () => {
			if (broken()) throw new Error(`${id} cannot load`);
		},
	};
}

const unreadableModels = (manager: SessionManager): void =>
	writeFileSync(join(manager.getCwd(), "models.json"), "{ not json");

const HISTORY = { seed: (writer: LogWriter) => writeHistory(writer, "start") };

/** What the connector says of each conversation it opens, as the daemon's does; the in-process one says nothing. */
function sayOnOpen(harness: TuiHarness, say: (target: ConnectorTarget) => string[]): void {
	const open = harness.connector.open.bind(harness.connector);
	vi.spyOn(harness.connector, "open").mockImplementation(async (target, options) => ({
		...(await open(target, options)),
		notices: say(target),
	}));
}

/** Resolves once the client shows what the `resources` query it sent before answered. */
async function resourcesAnswered(tui: TuiModeFixture): Promise<string> {
	await tui.store.client.query("resources");
	return renderedScreen(tui);
}

function rowsOf(tui: TuiModeFixture): TranscriptRows {
	return (tui.mode as unknown as { chatContainer: TranscriptRows }).chatContainer;
}

/** Expect the terminal, its scrollback included, to hold each text once, one below the other. */
function expectOnceInOrder(tui: TuiModeFixture, ...texts: string[]): void {
	const written = tui.terminal.getScrollBuffer().join("\n");
	for (const text of texts) expect(written.split(text), text).toHaveLength(2);
	const places = texts.map((text) => written.indexOf(text));
	expect(places).toEqual(places.toSorted((a, b) => a - b));
}

describe.each(["regular", "fullscreen"] as const)("regression #1806: what an opening said, %s mode", (tuiMode) => {
	async function create(options: TuiHarnessOptions = {}): Promise<TuiHarness> {
		const harness = await createTuiHarness({ globalSettings: SETTINGS, startup: HISTORY, ...options });
		cleanups.push(() => harness.cleanup());
		return harness;
	}

	const startMode = (harness: TuiHarness): Promise<TuiModeFixture> =>
		harness.startMode({ tuiMode, columns: COLUMNS, rows: ROWS });

	it("shows under the history at start, in the order it was said", async () => {
		const harness = await create({
			extension: (volt) => volt.on("session_start", (event, ctx) => ctx.ui.notify(`hello ${event.reason}`)),
			extensions: [extension("guard", () => true)],
			beforeCreate: unreadableModels,
		});
		sayOnOpen(harness, () => [KEPT_OPTION]);
		const tui = await startMode(harness);
		const said = [
			lastAnswer("start"),
			KEPT_OPTION,
			"hello startup",
			"[Extension issues]",
			LOAD_PROBLEM,
			MODELS_ERROR,
		];
		await waitForScreen(tui, ...said);
		expectOnceInOrder(tui, ...said);
	});

	it("leaves the listing of loaded resources above the history", async () => {
		const harness = await create({
			globalSettings: { ...SETTINGS, quietStartup: false },
			extensions: [extension("guard", () => true)],
		});
		const tui = await startMode(harness);
		await waitForScreen(tui, LOAD_PROBLEM);
		const rows = rowsOf(tui).render(COLUMNS).lines.join("\n");
		const places = ["RESOURCES", "question 1 of start.", lastAnswer("start"), "[Extension issues]"].map((text) =>
			rows.indexOf(text),
		);
		expect(places).not.toContain(-1);
		expect(places).toEqual(places.toSorted((a, b) => a - b));
	});

	it("shows below the trust warning and the compactions of the history", async () => {
		vi.spyOn(SettingsManager.prototype, "isProjectTrusted").mockReturnValue(false);
		const harness = await create({
			startup: {
				seed: async (writer) => {
					const kept = await writer.appendMessage({ role: "user", content: "before", timestamp: Date.now() });
					await writer.appendCompaction("summary", kept, 1234);
					await writeHistory(writer, "start");
				},
			},
			beforeCreate: (manager) => {
				mkdirSync(join(manager.getCwd(), ".volt"), { recursive: true });
				writeFileSync(join(manager.getCwd(), ".volt", "settings.json"), "{}");
			},
		});
		sayOnOpen(harness, () => [KEPT_OPTION]);
		const tui = await startMode(harness);
		const said = [lastAnswer("start"), "This project is not trusted.", "Session compacted 1 time", KEPT_OPTION];
		await waitForScreen(tui, ...said);
		expectOnceInOrder(tui, ...said);
	});

	it("shows an extension that no longer loads after /resume, and the connector's line", async () => {
		let broken = false;
		const harness = await create({ extensions: [extension("guard", () => broken)] });
		sayOnOpen(harness, (target) => (target.kind === "startup" ? [] : [KEPT_OPTION]));
		const tui = await startMode(harness);
		broken = true;
		await tui.submit("/session");
		await waitForScreen(tui, "Session Info");

		expect(await tui.resume(await store(harness, "stored"))).toMatchObject({ cancelled: false });
		const said = [lastAnswer("stored"), KEPT_OPTION, "Resumed session", "[Extension issues]", LOAD_PROBLEM];
		await waitForScreen(tui, ...said);
		expectOnceInOrder(tui, ...said);
		// What stood in the chat before the move stayed with the conversation left.
		expect(tui.terminal.getScrollBuffer().join("\n")).not.toContain("Session Info");
		expect(rowsOf(tui).render(COLUMNS).lines.join("\n")).not.toContain("Session Info");
	});

	it("tells each conversation whose model is gone, also two in a row", async () => {
		const harness = await create({ modelFromLog: true });
		const first = await store(harness, "first", "gone/gone-1");
		const second = await store(harness, "second", "gone/gone-1");
		const tui = await startMode(harness);
		const notRestored = "Could not restore model gone/gone-1. Using faux/faux-1";
		for (const [name, ref] of [
			["first", first],
			["second", second],
		] as const) {
			await tui.resume(ref);
			await waitForScreen(tui, lastAnswer(name), notRestored);
			expectOnceInOrder(tui, lastAnswer(name), notRestored);
		}
	});

	it("does not repeat after a move what the conversation left reported too", async () => {
		let late = false;
		const harness = await create({
			extensions: [extension("guard", () => true), extension("late", () => late)],
			beforeCreate: unreadableModels,
		});
		const tui = await startMode(harness);
		await waitForScreen(tui, LOAD_PROBLEM, MODELS_ERROR);

		await tui.submit("/clear");
		await waitForScreen(tui, "New session started");
		const cleared = await resourcesAnswered(tui);
		for (const reported of ["[Extension issues]", LOAD_PROBLEM, MODELS_ERROR])
			expect(cleared).not.toContain(reported);

		// A problem that is new in the target shows, alone.
		late = true;
		await tui.resume(await store(harness, "stored"));
		const resumed = await waitForScreen(tui, lastAnswer("stored"), "[Extension issues]", "late cannot load");
		for (const reported of [LOAD_PROBLEM, MODELS_ERROR]) expect(resumed).not.toContain(reported);
	});

	it("says why a move's target could not be opened, under the history of the conversation it is back in", async () => {
		const harness = await create();
		const tui = await startMode(harness);
		const source = harness.startup.session.sessionManager.getSessionRef();
		if (!source) throw new Error("The startup session is not stored");
		const target = await store(harness, "stored");
		const open = harness.connector.open.bind(harness.connector);
		vi.spyOn(harness.connector, "open").mockImplementation(async (to, options) => {
			if (to.kind === "session" && to.sessionId === target.sessionId) throw new Error("the worker broke");
			// This host closed the conversation the client left; a daemon starts its worker again.
			if (!harness.host.get(source.sessionId)) await harness.host.open({ kind: "session", ref: source });
			return open(to, options);
		});
		expect(await tui.resume(target)).toEqual({ cancelled: true });
		const said = [
			lastAnswer("start"),
			"Could not open the conversation: the worker broke",
			`Failed to resume session: The conversation ${target.sessionId} could not be opened`,
		];
		await waitForScreen(tui, ...said);
		expectOnceInOrder(tui, ...said);
	});

	/** Resume `target` over connections `open` opens, with Ctrl+T pressed before the first of them opens. */
	async function resumeWithCtrlT(
		harness: TuiHarness,
		tui: TuiModeFixture,
		target: SessionReference,
		open: ConversationConnector["open"],
	): ReturnType<TuiModeFixture["resume"]> {
		const pressed = Promise.withResolvers<void>();
		vi.spyOn(harness.connector, "open").mockImplementation(async (to, options) => {
			await pressed.promise;
			return open(to, options);
		});
		const resuming = tui.resume(target);
		await vi.waitFor(() => expect(tui.store.moving).toBeDefined());
		tui.terminal.sendInput("\x14");
		await vi.waitFor(() => expect(rowsOf(tui).render(COLUMNS).lines.join("\n")).toContain("Thinking blocks: hidden"));
		pressed.resolve();
		return resuming;
	}

	// #1812: showing or hiding thinking removes no row, so what is said later in the move still finds its place.
	it("shows the connector's line after /resume when Ctrl+T was pressed while it opened", async () => {
		const harness = await create();
		const tui = await startMode(harness);
		await tui.submit("/session");
		await waitForScreen(tui, "Session Info");
		const open = harness.connector.open.bind(harness.connector);
		const outcome = await resumeWithCtrlT(harness, tui, await store(harness, "stored"), async (to, options) => ({
			...(await open(to, options)),
			notices: [KEPT_OPTION],
		}));
		expect(outcome).toMatchObject({ cancelled: false });
		const said = [lastAnswer("stored"), KEPT_OPTION, "Resumed session"];
		await waitForScreen(tui, ...said);
		expectOnceInOrder(tui, ...said);
		expect(rowsOf(tui).render(COLUMNS).lines.join("\n")).not.toContain("Session Info");
	});

	it("says why a move's target could not be opened when Ctrl+T was pressed while it opened", async () => {
		const harness = await create();
		const tui = await startMode(harness);
		await tui.submit("/session");
		await waitForScreen(tui, "Session Info");
		const source = harness.startup.session.sessionManager.getSessionRef();
		if (!source) throw new Error("The startup session is not stored");
		const target = await store(harness, "stored");
		const open = harness.connector.open.bind(harness.connector);
		const outcome = await resumeWithCtrlT(harness, tui, target, async (to, options) => {
			if (to.kind === "session" && to.sessionId === target.sessionId) throw new Error("the worker broke");
			// This host closed the conversation the client left; a daemon starts its worker again.
			if (!harness.host.get(source.sessionId)) await harness.host.open({ kind: "session", ref: source });
			return open(to, options);
		});
		expect(outcome).toEqual({ cancelled: true });
		const said = [
			lastAnswer("start"),
			"Could not open the conversation: the worker broke",
			"Failed to resume session",
		];
		await waitForScreen(tui, ...said);
		expectOnceInOrder(tui, ...said);
		expect(rowsOf(tui).render(COLUMNS).lines.join("\n")).not.toContain("Session Info");
	});

	it("shows only the reports of the conversation shown when the user moved on before they arrived", async () => {
		const harness = await create({ modelFromLog: true });
		const passed = await store(harness, "passed", "gone/gone-passed");
		const shown = await store(harness, "shown", "gone/gone-shown");
		const tui = await startMode(harness);
		const { client } = tui.store;
		const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
		const release = Promise.withResolvers<void>();
		const answered: Array<Promise<unknown>> = [];
		vi.spyOn(client, "query").mockImplementation(((...args: unknown[]) => {
			const answer = query(...args);
			if (args[0] !== "resources" || tui.store.conversation !== passed.sessionId) return answer;
			const held = answer.then(async (resources) => {
				await release.promise;
				return resources;
			});
			answered.push(held);
			return held;
		}) as typeof client.query);

		await tui.resume(passed);
		await waitForScreen(tui, lastAnswer("passed"));
		expect(answered).toHaveLength(1);
		await tui.resume(shown);
		await waitForScreen(tui, lastAnswer("shown"), "Could not restore model gone/gone-shown");
		release.resolve();
		await answered[0];
		expect(await renderedScreen(tui)).not.toContain("gone/gone-passed");
		expect(rowsOf(tui).render(COLUMNS).lines.join("\n")).not.toContain("gone/gone-passed");
	});

	it("leaves out how long the conversation left worked, when that was due while the next one opens", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
		cleanups.push(async () => vi.useRealTimers());
		const harness = await create({ responses: ["the reply"] });
		const tui = await startMode(harness);
		await tui.submit("a question");
		await waitForScreen(tui, "the reply");
		await tui.store.client.waitForIdle();
		const reach = Promise.withResolvers<void>();
		const open = harness.connector.open.bind(harness.connector);
		vi.spyOn(harness.connector, "open").mockImplementation(async (target, options) => {
			await reach.promise;
			return open(target, options);
		});
		const resuming = tui.resume(await store(harness, "stored"));
		await vi.waitFor(() => expect(tui.store.moving).toBeDefined());
		// The line comes once the conversation stayed idle for a minute.
		vi.advanceTimersByTime(61_000);
		reach.resolve();
		expect(await resuming).toMatchObject({ cancelled: false });
		await waitForScreen(tui, lastAnswer("stored"), "Resumed session");
		expect(rowsOf(tui).render(COLUMNS).lines.join("\n")).not.toContain("Worked for");
	});

	it("adds nothing under a log that replaced the shown one without a move", async () => {
		const harness = await create();
		const tui = await startMode(harness);
		await tui.submit("/session");
		await waitForScreen(tui, "Session Info");
		const conversation = tui.store.conversation;
		if (conversation === undefined) throw new Error("The client shows no conversation");
		// The store says so when its conversation was deleted and imported again under the same id.
		(tui.store as unknown as { emit(change: TuiStoreChange): void }).emit({
			type: "reset",
			conversation,
			sameLog: false,
		});
		await waitForScreen(tui, lastAnswer("start"));
		await resourcesAnswered(tui);
		const rows = rowsOf(tui).render(COLUMNS).lines.join("\n");
		expect(rows).not.toContain("Session Info");
		expect(rows.split(lastAnswer("start"))).toHaveLength(2);
	});

	it("shows load problems and the host's errors after /reload, but not its warnings", async () => {
		const harness = await create({
			modelFromLog: true,
			extensions: [extension("guard", () => true)],
			beforeCreate: unreadableModels,
			startup: {
				seed: async (writer) => {
					await writeHistory(writer, "start");
					await writeModel(writer, "gone/gone-1");
				},
			},
		});
		const tui = await startMode(harness);
		await waitForScreen(tui, LOAD_PROBLEM, "Could not restore model gone/gone-1", MODELS_ERROR);

		await tui.submit("/reload");
		const said = ["[Extension issues]", LOAD_PROBLEM, MODELS_ERROR, "Reloaded keybindings"];
		await waitForScreen(tui, ...said);
		// The reload drew the chat afresh: what stood there before it is gone.
		const rows = rowsOf(tui).render(COLUMNS).lines.join("\n");
		const places = [lastAnswer("start"), ...said].map((text) => rows.indexOf(text));
		expect(places).not.toContain(-1);
		expect(places).toEqual(places.toSorted((a, b) => a - b));
		expect(rows.split(LOAD_PROBLEM)).toHaveLength(2);
		expect(rows).not.toContain("Could not restore model");
	});
});

describe("regression #1806: the host's notices after a move", () => {
	async function create(options: TuiHarnessOptions = {}): Promise<TuiHarness> {
		const harness = await createTuiHarness({ globalSettings: SETTINGS, modelFromLog: true, ...options });
		cleanups.push(() => harness.cleanup());
		return harness;
	}

	it("tell of a model that could not be restored only while the conversation runs the one it opened with", async () => {
		const harness = await create({
			whenUnattached: "keep",
			models: ["faux-1", "faux-2"].map((id) => ({ id, reasoning: false })),
		});
		// A conversation the terminal leaves stays open, as in the daemon.
		const connector = new ResumingConnector(harness.connector, { keepsOpen: true });
		const tui = await harness.startMode({ columns: COLUMNS, rows: ROWS, connector });
		const stored = await store(harness, "stored", "gone/gone-1");
		const notRestored = "Could not restore model gone/gone-1";
		await tui.resume(stored);
		await waitForScreen(tui, notRestored);
		const open = harness.host.get(stored.sessionId);
		if (!open) throw new Error("The stored conversation is not open");

		await tui.submit("/clear");
		await waitForScreen(tui, "New session started");
		await tui.resume(stored);
		await waitForScreen(tui, lastAnswer("stored"), notRestored);
		expect(harness.host.get(stored.sessionId)).toBe(open);

		await tui.store.client.intent("set_model", { provider: "faux", modelId: "faux-2" });
		await tui.submit("/clear");
		await waitForScreen(tui, "New session started");
		await tui.resume(stored);
		await waitForScreen(tui, lastAnswer("stored"));
		expect(harness.host.get(stored.sessionId)).toBe(open);
		expect(await resourcesAnswered(tui)).not.toContain(notRestored);
	});

	it("tell that no model is available only until the conversation has one", async () => {
		const harness = await createHostHarness();
		cleanups.push(() => harness.cleanup());
		const sessionManager = await SessionManager.create(harness.tempDir, join(harness.tempDir, "sessions"));
		const created = await harness.factory({ cwd: harness.tempDir, agentDir: harness.tempDir, sessionManager });
		const model = vi.spyOn(created.session, "model", "get").mockReturnValue(undefined);
		const conversation = new HostedConversation(
			{ ...created, modelFallbackMessage: "No models available." },
			{ openedAs: "startup", lifetime: "clients" },
		);
		cleanups.push(() => conversation.discard());
		expect(conversation.modelFallbackMessage).toBe("No models available.");
		model.mockRestore();
		expect(conversation.session.model).toBeDefined();
		expect(conversation.modelFallbackMessage).toBeUndefined();
	});

	describe("the warning about an Anthropic subscription's extra usage", () => {
		const [claude, otherClaude] = getModels("anthropic");
		if (!claude || !otherClaude) throw new Error("Volt lists fewer than two Anthropic models");
		const anthropic = `anthropic/${claude.id}`;

		/** The terminal on a conversation of the faux provider's model, with an Anthropic subscription's token. */
		async function startSubscribed(warnings?: { anthropicExtraUsage: boolean }) {
			const harness = await create({
				globalSettings: { ...SETTINGS, ...(warnings === undefined ? {} : { warnings }) },
			});
			harness.startup.session.modelRegistry.authStorage.setRuntimeApiKey("anthropic", "sk-ant-oat01-test");
			return { harness, tui: await harness.startMode({ columns: COLUMNS, rows: ROWS }) };
		}

		/** Resume a stored conversation on the Anthropic model: the screen once what it reported shows. */
		async function resumeAnthropic(harness: TuiHarness, tui: TuiModeFixture, name: string): Promise<string> {
			await tui.resume(await store(harness, name, anthropic));
			await waitForScreen(tui, lastAnswer(name));
			const shown = await resourcesAnswered(tui);
			expect(tui.store.state.model).toMatchObject({ provider: "anthropic" });
			return shown;
		}

		it("shows after a move from a conversation whose model does not draw on it, and not again after the next", async () => {
			const { harness, tui } = await startSubscribed();
			expect(await resumeAnthropic(harness, tui, "first")).toContain(EXTRA_USAGE);
			expectOnceInOrder(tui, lastAnswer("first"), EXTRA_USAGE);
			expect(await resumeAnthropic(harness, tui, "second")).not.toContain(EXTRA_USAGE);
		});

		it("shows again when the conversation left was switched away from it", async () => {
			const { harness, tui } = await startSubscribed();
			expect(await resumeAnthropic(harness, tui, "first")).toContain(EXTRA_USAGE);
			await tui.store.client.intent("set_model", { provider: "faux", modelId: "faux-1" });
			expect(await resumeAnthropic(harness, tui, "second")).toContain(EXTRA_USAGE);
		});

		it("is not repeated when the conversation left warned of it as its model was switched", async () => {
			const { harness, tui } = await startSubscribed();
			for (const { id } of [claude, otherClaude]) {
				await tui.store.client.intent("set_model", { provider: "anthropic", modelId: id });
			}
			await waitForScreen(tui, EXTRA_USAGE);
			expect(await resumeAnthropic(harness, tui, "first")).not.toContain(EXTRA_USAGE);
		});

		it("does not show when the user turned it off", async () => {
			const { harness, tui } = await startSubscribed({ anthropicExtraUsage: false });
			expect(await resumeAnthropic(harness, tui, "first")).not.toContain(EXTRA_USAGE);
		});
	});
});
