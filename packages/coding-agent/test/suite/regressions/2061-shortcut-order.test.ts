/**
 * Model, thinking-level, and agent-mode shortcuts apply in key order (#2061):
 * each selection waits for the previous one to reach the client fold before
 * it calculates its next value, and a selection queued for a conversation the
 * client left is dropped.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type AssistantMessage, fauxAssistantMessage } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "../../../src/core/settings-manager.ts";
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
};

const CTRL_P = "\x10";
const CTRL_SHIFT_P = "\x1b[112;6u";
const CTRL_SHIFT_T = "\x1b[116;6u";
const SHIFT_TAB = "\x1b[Z";
const ESC = "\x1b";

const MODELS = [
	{ id: "faux-1", reasoning: true },
	{ id: "faux-2", reasoning: true },
	{ id: "faux-3", reasoning: true },
];

const harnesses: TuiHarness[] = [];
const releases: Array<() => void> = [];

afterEach(async () => {
	for (const release of releases.splice(0)) release();
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	vi.restoreAllMocks();
});

function heldTurn(text: string) {
	const started = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	releases.push(() => released.resolve());
	return {
		started: started.promise,
		release: () => released.resolve(),
		response: (_context: unknown, options: { signal?: AbortSignal } | undefined) =>
			new Promise<AssistantMessage>((resolve, reject) => {
				started.resolve();
				options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				void released.promise.then(() => resolve(fauxAssistantMessage(text)));
			}),
	};
}

function gate() {
	const entered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	releases.push(() => released.resolve());
	return {
		entered: entered.promise,
		markEntered: () => entered.resolve(),
		wait: () => released.promise,
		release: () => released.resolve(),
	};
}

async function start(tuiMode: "regular" | "fullscreen", options: TuiHarnessOptions = {}) {
	const harness = await createTuiHarness({
		modelFromLog: true,
		models: MODELS,
		...options,
		globalSettings: {
			...SETTINGS,
			defaultProvider: "faux",
			defaultModel: "faux-1",
			defaultThinkingLevel: "off",
			...options.globalSettings,
		},
	});
	harnesses.push(harness);
	const tui = await harness.startMode({ tuiMode, columns: 100, rows: 40 });
	const saved = () => JSON.parse(readFileSync(join(harness.tempDir, "settings.json"), "utf8")) as Settings;
	return { harness, tui, session: harness.startup.session, saved };
}

async function waitForModel(tui: TuiModeFixture, modelId: string): Promise<void> {
	await vi.waitFor(() => expect(tui.store.state.model?.modelId).toBe(modelId));
}

async function waitForThinking(tui: TuiModeFixture, level: string): Promise<void> {
	await vi.waitFor(() => expect(tui.store.state.thinkingLevel).toBe(level));
}

async function waitForMode(tui: TuiModeFixture, mode: "build" | "plan"): Promise<void> {
	await vi.waitFor(() => expect(tui.store.state.planning?.mode).toBe(mode));
}

describe.each(["regular", "fullscreen"] as const)("regression #2061: shortcut order (%s)", (tuiMode) => {
	it("applies two forward model shortcuts in key order, with one status line", async () => {
		const { tui } = await start(tuiMode);
		expect(tui.store.state.model?.modelId).toBe("faux-1");

		tui.terminal.sendInput(CTRL_P);
		tui.terminal.sendInput(CTRL_P);
		await waitForModel(tui, "faux-3");
		const screen = await waitForScreen(tui, "Switched to faux-3");
		expect(screen.match(/Switched to /g) ?? []).toHaveLength(1);
	});

	it("applies forward then backward model shortcuts back to the starting model", async () => {
		const { tui } = await start(tuiMode);
		tui.terminal.sendInput(CTRL_P);
		tui.terminal.sendInput(CTRL_SHIFT_P);
		await waitForModel(tui, "faux-1");
		await waitForScreen(tui, "Switched to faux-1");
	});

	it("keeps rapid model shortcuts inside the model scope, and reports a single-model scope", async () => {
		const { tui } = await start(tuiMode, {
			models: [...MODELS, { id: "faux-4", reasoning: true }],
		});
		await tui.store.client.intent("set_model_scope", {
			models: [
				{ provider: "faux", modelId: "faux-1" },
				{ provider: "faux", modelId: "faux-2" },
				{ provider: "faux", modelId: "faux-3" },
			],
		});
		tui.terminal.sendInput(CTRL_P);
		tui.terminal.sendInput(CTRL_P);
		await waitForModel(tui, "faux-3");

		await tui.store.client.intent("set_model_scope", { models: [{ provider: "faux", modelId: "faux-3" }] });
		tui.terminal.sendInput(CTRL_P);
		await waitForScreen(tui, "Only one model in scope");
		expect(tui.store.state.model?.modelId).toBe("faux-3");
	});

	it("advances thinking twice through the available levels and saves the resulting default", async () => {
		const { tui, session, saved } = await start(tuiMode, {
			models: [{ id: "faux-1", reasoning: true }],
		});
		await session.setThinkingLevel("high");
		await waitForThinking(tui, "high");
		const levels = (await tui.store.client.query("models")).models[0]?.availableThinkingLevels ?? [];
		const expected = levels[(levels.indexOf("high") + 2) % levels.length];
		expect(expected).toBe("minimal");

		tui.terminal.sendInput(CTRL_SHIFT_T);
		tui.terminal.sendInput(CTRL_SHIFT_T);
		await waitForThinking(tui, expected!);
		await waitForScreen(tui, `Thinking level: ${expected}`);
		await vi.waitFor(() => expect(saved().defaultThinkingLevel).toBe(expected));
	});

	it("toggles mode twice back to the starting mode", async () => {
		const { tui, session } = await start(tuiMode);
		expect(session.planningState.mode).toBe("build");
		tui.terminal.sendInput(SHIFT_TAB);
		tui.terminal.sendInput(SHIFT_TAB);
		await waitForMode(tui, "build");
		expect(session.planningState.mode).toBe("build");
	});

	it("keeps thinking off when the model does not support it", async () => {
		const { tui, saved } = await start(tuiMode, {
			models: [{ id: "faux-1", reasoning: false }],
		});
		tui.terminal.sendInput(CTRL_SHIFT_T);
		tui.terminal.sendInput(CTRL_SHIFT_T);
		const screen = await waitForScreen(tui, "Current model does not support thinking");
		expect(screen.match(/Current model does not support thinking/g) ?? []).toHaveLength(1);
		expect(tui.store.state.thinkingLevel).toBe("off");
		expect(saved().defaultThinkingLevel).toBe("off");
	});

	it("applies a model change before the following thinking change, with matching defaults", async () => {
		const { tui, saved } = await start(tuiMode, {
			models: [
				{ id: "faux-1", reasoning: true },
				{ id: "faux-2", reasoning: true },
			],
		});
		await tui.store.client.intent("set_model_scope", {
			models: [
				{ provider: "faux", modelId: "faux-1" },
				{ provider: "faux", modelId: "faux-2", thinkingLevel: "low" },
			],
		});
		const levels = (await tui.store.client.query("models")).models.find(
			(model) => model.id === "faux-2",
		)?.availableThinkingLevels;
		const expected = levels?.[(levels.indexOf("low") + 1) % levels.length];
		expect(expected).toBe("medium");

		tui.terminal.sendInput(CTRL_P);
		tui.terminal.sendInput(CTRL_SHIFT_T);
		await waitForModel(tui, "faux-2");
		await waitForThinking(tui, expected!);
		await vi.waitFor(() => {
			expect(saved()).toMatchObject({ defaultModel: "faux-2", defaultThinkingLevel: expected });
		});
	});

	it("continues with later selections after a rejected one", async () => {
		const { harness, tui } = await start(tuiMode);
		vi.spyOn(harness.startup.session, "setModel").mockRejectedValueOnce(new Error("selection refused"));
		tui.terminal.sendInput(CTRL_P);
		tui.terminal.sendInput(CTRL_P);
		tui.terminal.sendInput(CTRL_P);
		await waitForScreen(tui, "selection refused");
		await waitForModel(tui, "faux-3");
		await waitForScreen(tui, "Switched to faux-3");
	});

	it("drops a selection queued before moving to another conversation", async () => {
		const { tui, saved } = await start(tuiMode);
		const { client } = tui.store;
		const conversation = tui.store.conversation;
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		releases.push(() => release.resolve());
		const intent = client.intent.bind(client);
		vi.spyOn(client, "intent").mockImplementationOnce(async (...args) => {
			const result = await intent(...args);
			entered.resolve();
			await release.promise;
			return result;
		});

		tui.terminal.sendInput(CTRL_P);
		await entered.promise;
		// The first selection moved the old conversation to faux-2; the second queued behind it.
		tui.terminal.sendInput(CTRL_P);
		await tui.submit("/clear");
		await vi.waitFor(() => expect(tui.store.conversation).toBeDefined());
		expect(tui.store.conversation).not.toBe(conversation);
		await waitForModel(tui, "faux-2");
		release.resolve();
		await new Promise((resolve) => setTimeout(resolve, 100));

		expect(tui.store.state.model?.modelId).toBe("faux-2");
		expect(saved().defaultModel).toBe("faux-2");
		expect(await renderedScreen(tui)).not.toContain("Switched to faux-3");
	});

	it("stops a running turn while a selection waits and still completes the next selection", async () => {
		const entered = gate();
		const { harness, tui } = await start(tuiMode);
		const turn = heldTurn("never");
		harness.faux.setResponses([turn.response]);
		await tui.submit("work on it");
		await turn.started;
		await vi.waitFor(() => expect(tui.store.phase?.operation).toBe("turn"));

		const query = tui.store.client.query.bind(tui.store.client);
		vi.spyOn(tui.store.client, "query").mockImplementationOnce(async (...args) => {
			const result = await query(...args);
			entered.markEntered();
			await entered.wait();
			return result;
		});
		tui.terminal.sendInput(CTRL_P);
		await entered.entered;
		tui.terminal.sendInput(CTRL_P);
		tui.terminal.sendInput(ESC);
		await vi.waitFor(
			() =>
				expect(harness.startup.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" }),
			{ timeout: 5_000 },
		);
		entered.release();
		await waitForModel(tui, "faux-3");
	});

	it("applies completed selections in order", async () => {
		const { tui } = await start(tuiMode, {
			extension: (volt) => {
				volt.on("model_select", (event, ctx) => {
					if (event.source === "cycle") ctx.ui.notify(`saw ${event.model.id}`);
				});
			},
		});
		tui.terminal.sendInput(CTRL_P);
		await waitForModel(tui, "faux-2");
		await waitForScreen(tui, "Switched to faux-2", "saw faux-2");
		tui.terminal.sendInput(CTRL_SHIFT_T);
		await waitForScreen(tui, "Thinking level:");
		tui.terminal.sendInput(SHIFT_TAB);
		await waitForMode(tui, "plan");
		tui.terminal.sendInput(SHIFT_TAB);
		await waitForMode(tui, "build");

		tui.terminal.sendInput(CTRL_P);
		await waitForModel(tui, "faux-3");
		await waitForScreen(tui, "Switched to faux-3", "saw faux-3");
	});
});
