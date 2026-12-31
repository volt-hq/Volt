import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLoopbackClient } from "../../src/client/protocol-client.ts";
import { FileSettingsStorage, type Settings } from "../../src/core/settings-manager.ts";
import { TuiInput } from "../../src/modes/interactive/client/input.ts";
import { createTuiHarness, type TuiHarness, type TuiHarnessOptions, waitForScreen } from "./tui-harness.ts";

const harnesses: TuiHarness[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const harness of harnesses.splice(0)) await harness.cleanup();
});

async function start(options: TuiHarnessOptions = {}) {
	const harness = await createTuiHarness({
		modelFromLog: true,
		whenUnattached: "keep",
		models: [
			{ id: "faux-1", reasoning: true },
			{ id: "faux-2", reasoning: true },
		],
		globalSettings: { defaultProvider: "faux", defaultModel: "faux-1", defaultThinkingLevel: "low" },
		...options,
	});
	harnesses.push(harness);
	const tui = await harness.startMode();
	const saved = () => JSON.parse(readFileSync(join(harness.tempDir, "settings.json"), "utf8")) as Settings;
	return { harness, tui, saved };
}

async function startWithHeldSelection() {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const fixture = await start({
		extension: (volt) => {
			volt.on("model_select", async (event) => {
				if (event.model.id !== "faux-2" || event.source === "restore") return;
				entered.resolve();
				await release.promise;
			});
		},
	});
	return { ...fixture, entered, release };
}

describe("terminal model defaults", () => {
	it("keeps a pick when the terminal disconnects during model_select", async () => {
		const { harness, tui, saved, entered, release } = await startWithHeldSelection();
		expect(tui.store.state.model?.modelId).toBe("faux-1");
		const selection = tui.submit("/model faux-2");
		try {
			await entered.promise;
			await vi.waitFor(() => expect(tui.store.state.model?.modelId).toBe("faux-2"));
			expect.soft(saved()).toMatchObject({ defaultProvider: "faux", defaultModel: "faux-2" });
			await tui.store.client.stop();
		} finally {
			release.resolve();
			await selection;
		}
		const fresh = await harness.openStartup();
		expect(fresh.session.model?.id).toBe("faux-2");
	});

	it("saves the clamped cycle level in the active profile before model_select", async () => {
		const selected = vi.fn();
		const { tui, saved } = await start({
			globalSettings: {
				defaultProfile: "work",
				defaultProvider: "faux",
				defaultModel: "faux-1",
				defaultThinkingLevel: "low",
				profiles: { work: {} },
			},
			extension: (volt) => {
				volt.on("model_select", (event) => {
					if (event.source === "cycle") selected(saved());
				});
			},
		});
		await tui.store.client.intent("set_model_scope", {
			models: [
				{ provider: "faux", modelId: "faux-1" },
				{ provider: "faux", modelId: "faux-2", thinkingLevel: "xhigh" },
			],
		});
		const cycle = await new TuiInput(tui.store).cycleModel("forward");
		expect(cycle).toMatchObject({ kind: "switched", model: { id: "faux-2" }, thinkingLevel: "high" });
		expect(selected).toHaveBeenCalledWith(
			expect.objectContaining({
				defaultModel: "faux-1",
				defaultThinkingLevel: "low",
				profiles: { work: { defaultProvider: "faux", defaultModel: "faux-2", defaultThinkingLevel: "high" } },
			}),
		);
		expect(tui.store.state.thinkingLevel).toBe("high");
	});

	it("does not overwrite a newer session's pick when a cycle callback returns", async () => {
		const { harness, tui, saved, entered, release } = await startWithHeldSelection();
		const other = await harness.openStartup();
		const original = other.session.model!;
		const cycle = new TuiInput(tui.store).cycleModel("forward");
		try {
			await entered.promise;
			expect(saved().defaultModel).toBe("faux-2");
			await other.session.setModel(original);
		} finally {
			release.resolve();
			await cycle;
		}
		expect(tui.store.state.model?.modelId).toBe("faux-2");
		expect(saved().defaultModel).toBe("faux-1");
	});

	it("reports a failed default write after model_select, and a retry saves without repeating the event", async () => {
		const selected = vi.fn();
		const { tui, saved } = await start({
			extension: (volt) => {
				volt.on("model_select", (event) => {
					if (event.source !== "restore") selected(event.previousModel?.id, event.model.id);
				});
			},
		});
		vi.spyOn(FileSettingsStorage.prototype, "withLock").mockImplementationOnce(() => {
			throw new Error("model write failed");
		});
		await tui.submit("/model faux-2");
		const screen = await waitForScreen(tui, "model write failed");
		expect(screen).not.toContain("Model: faux-2");
		expect(saved().defaultModel).toBe("faux-1");
		expect(selected.mock.calls).toEqual([["faux-1", "faux-2"]]);

		await tui.submit("/model faux-2");
		await waitForScreen(tui, "Model: faux-2");
		expect(saved().defaultModel).toBe("faux-2");
		expect(selected).toHaveBeenCalledOnce();
	});

	it("keeps a non-interactive local cycle session-only", async () => {
		const { harness, saved } = await start();
		const rpc = await createLoopbackClient(harness.host, harness.startup);
		try {
			await rpc.intent("set_model", { provider: "faux", modelId: "faux-2", source: "cycle" });
			expect(harness.startup.session.model?.id).toBe("faux-2");
			expect(saved().defaultModel).toBe("faux-1");
		} finally {
			await rpc.stop();
		}
	});
});
