/**
 * Model, thinking and mode selections asked before the previous one applied
 * run in key order (#2061), each calculating from the applied state before it.
 */

import { type AssistantMessage, fauxAssistantMessage } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createTuiHarness,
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

const ESC = "\x1b";
const CTRL_P = "\x10";
const CTRL_SHIFT_P = "\x1b[112;6u";
const CTRL_SHIFT_T = "\x1b[116;6u";
const SHIFT_TAB = "\x1b[Z";

const harnesses: TuiHarness[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const harness of harnesses.splice(0)) await harness.cleanup();
});

async function start(
	tuiMode: "regular" | "fullscreen",
	options: TuiHarnessOptions = {},
): Promise<{ harness: TuiHarness; tui: TuiModeFixture }> {
	const harness = await createTuiHarness({
		whenUnattached: "keep",
		...options,
		globalSettings: { ...SETTINGS, defaultThinkingLevel: "low", ...options.globalSettings },
		models: options.models ?? [
			{ id: "faux-1", reasoning: false },
			{ id: "faux-2", reasoning: false },
			{ id: "faux-3", reasoning: false },
		],
	});
	harnesses.push(harness);
	const tui = await harness.startMode({ tuiMode, columns: 100, rows: 40 });
	return { harness, tui };
}

/** Hold the client's `name` intents until released, recording the calls. */
function holdIntents(tui: TuiModeFixture, name: string) {
	const client = tui.store.client;
	const send = client.intent.bind(client) as (...args: unknown[]) => Promise<unknown>;
	const entered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const originalSettled = Promise.withResolvers<void>();
	const held: unknown[][] = [];
	const spy = vi.spyOn(client, "intent").mockImplementation((async (...args: unknown[]) => {
		if (args[0] !== name) return await send(...args);
		held.push(args);
		entered.resolve();
		await released.promise;
		try {
			return await send(...args);
		} finally {
			originalSettled.resolve();
		}
	}) as never);
	return {
		spy,
		held,
		entered: entered.promise,
		originalSettled: originalSettled.promise,
		release: () => released.resolve(),
	};
}

function inputOf(call: unknown[]): Record<string, unknown> {
	return call[1] as Record<string, unknown>;
}

/** A turn the faux provider holds open until it is released or aborted. */
function heldTurn(text: string) {
	const started = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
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

describe.each(["regular", "fullscreen"] as const)("regression #2061: selections apply in key order (%s)", (tuiMode) => {
	it.each([
		{
			sequence: "two forward shortcuts advance twice",
			keys: [CTRL_P, CTRL_P],
			models: ["faux-2", "faux-3"],
			final: "faux-3",
		},
		{
			sequence: "forward then backward returns to the original",
			keys: [CTRL_P, CTRL_SHIFT_P],
			models: ["faux-2", "faux-1"],
			final: "faux-1",
		},
	])("with the first model selection outstanding, $sequence", async ({ keys, models, final }) => {
		const { harness, tui } = await start(tuiMode);
		const held = holdIntents(tui, "set_model");
		for (const key of keys) tui.terminal.sendInput(key);
		await held.entered;
		expect(held.held).toHaveLength(1);
		held.release();
		await waitForScreen(tui, `Switched to ${final}`);
		expect(held.held.map((call) => inputOf(call).modelId)).toEqual(models);
		await vi.waitFor(() => expect(tui.store.state.model?.modelId).toBe(final));
		expect(harness.startup.session.settingsManager.getDefaultModel()).toBe(final);
	});

	it("advances twice through thinking levels with the first selection outstanding", async () => {
		const { harness, tui } = await start(tuiMode, {
			models: [{ id: "faux-1", reasoning: true }],
		});
		expect(tui.store.state.thinkingLevel).toBe("low");
		const held = holdIntents(tui, "set_thinking_level");
		tui.terminal.sendInput(CTRL_SHIFT_T);
		tui.terminal.sendInput(CTRL_SHIFT_T);
		await held.entered;
		expect(held.held).toHaveLength(1);
		held.release();
		await vi.waitFor(() => expect(tui.store.state.thinkingLevel).toBe("high"));
		expect(held.held.map((call) => inputOf(call).level)).toEqual(["medium", "high"]);
		await waitForScreen(tui, "Thinking level: high");
		expect(harness.startup.session.settingsManager.getDefaultThinkingLevel()).toBe("high");
	});

	it("returns to the starting mode with two mode toggles overlapping", async () => {
		const { tui } = await start(tuiMode);
		expect(tui.store.state.planning?.mode ?? "build").toBe("build");
		const held = holdIntents(tui, "set_agent_mode");
		tui.terminal.sendInput(SHIFT_TAB);
		tui.terminal.sendInput(SHIFT_TAB);
		await held.entered;
		expect(held.held).toHaveLength(1);
		held.release();
		await vi.waitFor(() => {
			expect(held.held).toHaveLength(2);
			expect(tui.store.state.planning?.mode).toBe("build");
		});
		expect(held.held.map((call) => inputOf(call).mode)).toEqual(["plan", "build"]);
	});

	it("leaves the selection and saved defaults as applying a model then thinking change in order", async () => {
		const models = [
			{ id: "faux-1", reasoning: true },
			{ id: "faux-2", reasoning: true },
		];
		const snapshot = (harness: TuiHarness, tui: TuiModeFixture) => ({
			model: tui.store.state.model?.modelId,
			thinking: tui.store.state.thinkingLevel,
			defaultModel: harness.startup.session.settingsManager.getDefaultModel(),
			defaultThinking: harness.startup.session.settingsManager.getDefaultThinkingLevel(),
		});

		const sequential = await start(tuiMode, { models });
		sequential.tui.terminal.sendInput(CTRL_P);
		await vi.waitFor(() => expect(sequential.tui.store.state.model?.modelId).toBe("faux-2"));
		await waitForScreen(sequential.tui, "Switched to faux-2");
		sequential.tui.terminal.sendInput(CTRL_SHIFT_T);
		await vi.waitFor(() => expect(sequential.tui.store.state.thinkingLevel).toBe("medium"));
		await waitForScreen(sequential.tui, "Thinking level: medium");
		const expected = snapshot(sequential.harness, sequential.tui);
		expect(expected).toEqual({
			model: "faux-2",
			thinking: "medium",
			defaultModel: "faux-2",
			defaultThinking: "medium",
		});

		const overlapping = await start(tuiMode, { models });
		const held = holdIntents(overlapping.tui, "set_model");
		overlapping.tui.terminal.sendInput(CTRL_P);
		overlapping.tui.terminal.sendInput(CTRL_SHIFT_T);
		await held.entered;
		expect(held.held).toHaveLength(1);
		held.release();
		await vi.waitFor(() => expect(overlapping.tui.store.state.model?.modelId).toBe("faux-2"));
		await waitForScreen(overlapping.tui, "Thinking level: medium");
		await vi.waitFor(() => expect(snapshot(overlapping.harness, overlapping.tui)).toEqual(expected));
	});

	it("runs later selections after a rejected selection", async () => {
		const { harness, tui } = await start(tuiMode);
		const original = harness.startup.session.setModel.bind(harness.startup.session);
		const entered = Promise.withResolvers<void>();
		const refused = Promise.withResolvers<void>();
		const setModel = vi.spyOn(harness.startup.session, "setModel");
		setModel.mockImplementationOnce(async (model, _options) => {
			entered.resolve();
			await refused.promise;
			throw new Error(`Selection refused: ${model.id}`);
		});
		setModel.mockImplementation((model, options) => original(model, options));

		tui.terminal.sendInput(CTRL_P);
		tui.terminal.sendInput(CTRL_P);
		await entered.promise;
		expect(setModel).toHaveBeenCalledTimes(1);
		refused.resolve();
		await waitForScreen(tui, "Selection refused: faux-2", "Switched to faux-2");
		await vi.waitFor(() => expect(tui.store.state.model?.modelId).toBe("faux-2"));
		expect(setModel).toHaveBeenCalledTimes(2);
	});

	it.each([
		{ name: "model", intent: "set_model", keys: [CTRL_P, CTRL_P], reasoning: false },
		{ name: "thinking", intent: "set_thinking_level", keys: [CTRL_SHIFT_T, CTRL_SHIFT_T], reasoning: true },
		{ name: "mode", intent: "set_agent_mode", keys: [SHIFT_TAB, SHIFT_TAB], reasoning: false },
	])("pending $name selections do not change another conversation", async ({ intent, keys, reasoning }) => {
		const { harness, tui } = await start(tuiMode, {
			models: reasoning
				? [
						{ id: "faux-1", reasoning: true },
						{ id: "faux-2", reasoning: true },
					]
				: undefined,
		});
		const other = await harness.storeSession("other");
		const held = holdIntents(tui, intent);
		for (const key of keys) tui.terminal.sendInput(key);
		await held.entered;
		expect(held.held).toHaveLength(1);
		expect(await tui.resume(other)).toMatchObject({ cancelled: false });
		await vi.waitFor(() => expect(tui.store.conversation).toBe(other.sessionId));
		const defaults = {
			model: harness.startup.session.settingsManager.getDefaultModel(),
			thinking: harness.startup.session.settingsManager.getDefaultThinkingLevel(),
		};
		const selected = () => ({
			model: tui.store.state.model?.modelId,
			thinking: tui.store.state.thinkingLevel,
			mode: tui.store.state.planning?.mode ?? "build",
		});
		const initial = selected();
		held.release();
		await held.originalSettled;
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(selected()).toEqual(initial);
		expect(harness.startup.session.settingsManager.getDefaultModel()).toBe(defaults.model);
		expect(harness.startup.session.settingsManager.getDefaultThinkingLevel()).toBe(defaults.thinking);
		expect(held.held).toHaveLength(1);
	});

	it("keeps interruption available while selections wait", async () => {
		const { harness, tui } = await start(tuiMode);
		const turn = heldTurn("never");
		harness.faux.setResponses([turn.response]);
		await tui.submit("work");
		await turn.started;
		await vi.waitFor(() => expect(tui.store.phase?.operation).toBe("turn"));
		const held = holdIntents(tui, "set_model");
		tui.terminal.sendInput(CTRL_P);
		tui.terminal.sendInput(CTRL_P);
		await held.entered;
		expect(held.held).toHaveLength(1);

		tui.terminal.sendInput(ESC);
		await vi.waitFor(() =>
			expect(harness.startup.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" }),
		);
		expect(tui.store.phase?.operation ?? null).toBeNull();
		held.release();
		await vi.waitFor(() => expect(tui.store.state.model?.modelId).toBe("faux-3"));
	});

	it("applies completed selections in key order", async () => {
		const { harness, tui } = await start(tuiMode, {
			models: [
				{ id: "faux-1", reasoning: true },
				{ id: "faux-2", reasoning: true },
			],
		});
		tui.terminal.sendInput(CTRL_P);
		await waitForScreen(tui, "Switched to faux-2");
		tui.terminal.sendInput(CTRL_SHIFT_P);
		await waitForScreen(tui, "Switched to faux-1");
		tui.terminal.sendInput(CTRL_SHIFT_T);
		await waitForScreen(tui, "Thinking level: medium");
		tui.terminal.sendInput(CTRL_SHIFT_T);
		await waitForScreen(tui, "Thinking level: high");
		tui.terminal.sendInput(SHIFT_TAB);
		await vi.waitFor(() => expect(tui.store.state.planning?.mode).toBe("plan"));
		tui.terminal.sendInput(SHIFT_TAB);
		await vi.waitFor(() => expect(tui.store.state.planning?.mode).toBe("build"));
		expect(harness.startup.session.settingsManager.getDefaultModel()).toBe("faux-1");
		expect(harness.startup.session.settingsManager.getDefaultThinkingLevel()).toBe("high");
	});

	it("keeps model scope while cycling overlapping selections", async () => {
		const { tui } = await start(tuiMode);
		await tui.store.client.intent("set_model_scope", {
			models: [
				{ provider: "faux", modelId: "faux-1" },
				{ provider: "faux", modelId: "faux-2" },
			],
		});
		const held = holdIntents(tui, "set_model");
		tui.terminal.sendInput(CTRL_P);
		tui.terminal.sendInput(CTRL_P);
		await held.entered;
		held.release();
		await vi.waitFor(() => expect(held.held).toHaveLength(2));
		expect(held.held.map((call) => inputOf(call).modelId)).toEqual(["faux-2", "faux-1"]);
		await vi.waitFor(() => expect(tui.store.state.model?.modelId).toBe("faux-1"));
	});

	it("reports a model without thinking for overlapping thinking selections", async () => {
		const { tui } = await start(tuiMode);
		const intent = vi.spyOn(tui.store.client, "intent");
		tui.terminal.sendInput(CTRL_SHIFT_T);
		tui.terminal.sendInput(CTRL_SHIFT_T);
		await waitForScreen(tui, "Current model does not support thinking");
		expect(intent.mock.calls.filter(([name]) => name === "set_thinking_level")).toEqual([]);
		const rows = (await waitForScreen(tui, "Current model does not support thinking"))
			.split("\n")
			.map((row) => row.trim());
		expect(rows.filter((row) => row.includes("Current model does not support thinking"))).toHaveLength(1);
	});

	it("keeps #1802 status lines for overlapping selections", async () => {
		const { tui } = await start(tuiMode, {
			extension: (volt) => {
				volt.registerCommand("twice", {
					handler: async (_args, ctx) => {
						ctx.ui.notify("First of two");
						ctx.ui.notify("Second of two");
					},
				});
			},
		});
		await tui.submit("/twice");
		await waitForScreen(tui, "First of two", "Second of two");
		const held = holdIntents(tui, "set_model");
		tui.terminal.sendInput(CTRL_P);
		tui.terminal.sendInput(CTRL_P);
		await held.entered;
		held.release();
		const screen = await waitForScreen(tui, "Switched to faux-3");
		const rows = screen
			.split("\n")
			.map((row) => row.trim())
			.filter((row) => ["First of two", "Second of two", "Switched to faux-3"].some((line) => row.includes(line)));
		expect(rows).toEqual(["First of two", "Second of two", "Switched to faux-3"]);
	});
});
