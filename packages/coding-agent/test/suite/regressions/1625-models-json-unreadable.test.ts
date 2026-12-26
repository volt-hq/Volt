import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, getModels } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { ModelRegistry } from "../../../src/core/model-registry.ts";
import {
	connectRelayedPhone,
	createTuiHarness,
	relayPhone,
	relayPreamble,
	renderedScreen,
	type TuiHarness,
	type TuiModeFixture,
	waitForScreen,
} from "../tui-harness.ts";

const ESCAPE = "\x1b";
const SELECTOR_HINT = "Only showing models from configured providers";
const SETTINGS = {
	theme: "dark",
	quietStartup: true,
	lsp: { enabled: false },
	compaction: { enabled: false },
	retry: { enabled: false },
};

/** What models.json gives the custom provider, whose models the harness's faux provider answers. */
interface LocalProvider {
	baseUrl?: string;
	api: string;
	apiKey: string;
	headers: Record<string, string>;
	models: Array<{ id: string; cost: Record<string, unknown> }>;
}

function localProvider(harness: TuiHarness, modelId = "local-one"): LocalProvider {
	const tiers = [{ inputTokensAbove: 1000, input: 2 }];
	return {
		baseUrl: "http://local.test/v1",
		api: harness.faux.api,
		apiKey: "local-key",
		headers: { "X-Local": "yes" },
		models: [{ id: modelId, cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, tiers } }],
	};
}

function modelsJson(local: LocalProvider): string {
	return JSON.stringify({ providers: { local } });
}

/** The file without its last brace. */
function syntaxError(harness: TuiHarness): string {
	return modelsJson(localProvider(harness)).slice(0, -1);
}

const UNREADABLE = [
	{ mistake: "a JSON syntax error", content: syntaxError, reason: "Failed to parse models.json" },
	{
		mistake: "a schema error",
		content: (harness: TuiHarness) => {
			const local = localProvider(harness);
			local.models[0].cost.tiers = [{ input: 2 }];
			return modelsJson(local);
		},
		reason: "inputTokensAbove",
	},
	{
		mistake: "a refused definition",
		content: (harness: TuiHarness) => {
			const { baseUrl: _baseUrl, ...local } = localProvider(harness);
			return modelsJson(local);
		},
		reason: '"baseUrl" is required when defining custom models',
	},
];

describe("regression #1625: a models.json that cannot be read", () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	/** The TUI on a conversation that read a valid models.json, wide enough that its path does not wrap. */
	async function start(): Promise<{ harness: TuiHarness; tui: TuiModeFixture; modelsPath: string }> {
		const harness = await createTuiHarness({ globalSettings: SETTINGS });
		cleanups.push(() => harness.cleanup());
		const modelsPath = join(harness.tempDir, "models.json");
		const tui = await harness.startMode({ columns: 200, rows: 40 });
		writeFileSync(modelsPath, modelsJson(localProvider(harness)));
		expect(await localModels(tui)).toEqual(["local-one"]);
		return { harness, tui, modelsPath };
	}

	/** The custom provider's models in the `models` catalog of the conversation the TUI shows. */
	async function localModels(tui: TuiModeFixture): Promise<string[]> {
		const { models } = await tui.store.client.query("models");
		return models.filter((model) => model.provider === "local").map((model) => model.id);
	}

	async function closeSelector(tui: TuiModeFixture): Promise<void> {
		tui.terminal.sendInput(ESCAPE);
		await vi.waitFor(async () => expect(await renderedScreen(tui)).not.toContain(SELECTOR_HINT));
	}

	it.each(UNREADABLE)(
		"shows the reason in /model and keeps the conversation's custom model working after $mistake",
		async ({ content, reason }) => {
			const { harness, tui, modelsPath } = await start();
			await tui.submit("/model local/local-one");
			await waitForScreen(tui, "Model: local-one");

			writeFileSync(modelsPath, content(harness));
			void tui.submit("/model");
			await waitForScreen(tui, SELECTOR_HINT, reason, `File: ${modelsPath}`, "→ local-one [local]");
			await closeSelector(tui);

			const requests: unknown[] = [];
			harness.faux.setResponses([
				(_context, options, _state, model) => {
					requests.push({ baseUrl: model.baseUrl, apiKey: options?.apiKey, headers: options?.headers });
					return fauxAssistantMessage("local answer");
				},
			]);
			await tui.submit("are you still there?");
			expect(await waitForScreen(tui, "local answer")).not.toContain("No API key found");
			expect(requests).toEqual([
				{
					baseUrl: "http://local.test/v1",
					apiKey: "local-key",
					headers: expect.objectContaining({ "X-Local": "yes" }),
				},
			]);
		},
	);

	it("opens the selector with the reason for /model with text that matches no model exactly", async () => {
		const { harness, tui, modelsPath } = await start();
		writeFileSync(modelsPath, syntaxError(harness));

		void tui.submit("/model loc");
		const screen = await waitForScreen(
			tui,
			"Failed to parse models.json",
			`File: ${modelsPath}`,
			"→ local-one [local]",
		);
		expect(screen).not.toContain("faux-1 [faux]");
	});

	it.each(["local/local-one", "local-one"])(
		"switches with /model %s and then shows the reason (#1710)",
		async (reference) => {
			const { harness, tui, modelsPath } = await start();
			writeFileSync(modelsPath, syntaxError(harness));

			await tui.submit(`/model ${reference}`);
			const warning = "Warning: Failed to parse models.json";
			const screen = await waitForScreen(tui, "Model: local-one", warning, `File: ${modelsPath}`);
			expect(screen.indexOf("Model: local-one")).toBeLessThan(screen.indexOf(warning));
			expect(tui.store.state.model).toEqual({ provider: "local", modelId: "local-one" });
		},
	);

	it("shows only the model for /model with a model's name while the file is readable or missing (#1710)", async () => {
		const { tui, modelsPath } = await start();
		await tui.submit("/model local/local-one");
		expect(await waitForScreen(tui, "Model: local-one")).not.toContain("Warning:");

		rmSync(modelsPath);
		await tui.submit("/model faux-1");
		expect(await waitForScreen(tui, "Model: faux-1")).not.toContain("Warning:");
	});

	it("uses the repaired file's contents alone, and drops the custom models with the file", async () => {
		const { harness, tui, modelsPath } = await start();
		writeFileSync(modelsPath, syntaxError(harness));
		void tui.submit("/model");
		await waitForScreen(tui, "Failed to parse models.json", "local-one [local]");
		await closeSelector(tui);

		writeFileSync(modelsPath, modelsJson(localProvider(harness, "local-two")));
		void tui.submit("/model");
		const repaired = await waitForScreen(tui, SELECTOR_HINT, "local-two [local]");
		expect(repaired).not.toContain("local-one");
		expect(repaired).not.toContain("models.json");
		await closeSelector(tui);

		rmSync(modelsPath);
		expect(await tui.store.client.query("models")).not.toHaveProperty("error");
		expect(await localModels(tui)).toEqual([]);

		// The deleted file was the last readable state: a broken one does not bring back what came before it.
		writeFileSync(modelsPath, syntaxError(harness));
		expect(await tui.store.client.query("models")).toHaveProperty("error");
		expect(await localModels(tui)).toEqual([]);
	});

	it("gives a conversation opened meanwhile the built-in models only, with the error among its notices", async () => {
		const { harness, tui, modelsPath } = await start();
		writeFileSync(modelsPath, syntaxError(harness));

		await tui.submit("/clear");
		await waitForScreen(tui, "New session started");
		expect(tui.store.conversation).not.toBe(harness.startup.id);
		expect((await tui.store.client.query("resources")).notices).toEqual([
			{ level: "error", message: expect.stringMatching(/^models\.json error:/) },
		]);
		expect(await localModels(tui)).toEqual([]);

		void tui.submit("/model");
		const screen = await waitForScreen(tui, SELECTOR_HINT, "Failed to parse models.json", `File: ${modelsPath}`);
		expect(screen).not.toContain("local-one");
	});

	it("tells the TUI's client the reason, and a paired phone nothing of it", async () => {
		const { harness, tui, modelsPath } = await start();
		writeFileSync(modelsPath, syntaxError(harness));
		const local = await tui.store.client.query("models");
		expect(local.error).toContain(modelsPath);

		const sessionId = harness.startup.id;
		const phone = await connectRelayedPhone(
			relayPhone(harness, relayPreamble(sessionId, harness.tempDir)),
			sessionId,
		);
		cleanups.push(() => phone.close());
		const answer = await phone.query("models", undefined, sessionId);
		if (answer.type !== "result") throw new Error(`The models query failed: ${JSON.stringify(answer)}`);
		expect(answer.data).toMatchObject({
			models: expect.arrayContaining([expect.objectContaining({ provider: "local", id: "local-one" })]),
		});
		expect(answer.data).not.toHaveProperty("error");
		expect(JSON.stringify(answer)).not.toContain("models.json");
	});

	it("keeps the overrides of built-in providers and models", async () => {
		const directory = mkdtempSync(join(tmpdir(), "volt-models-json-"));
		cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
		const modelsPath = join(directory, "models.json");
		const overridden = getModels("openrouter")[0].id;
		const valid = JSON.stringify({
			providers: {
				anthropic: { baseUrl: "https://proxy.test", headers: { "X-Proxy": "yes" } },
				openrouter: { modelOverrides: { [overridden]: { name: "Renamed", headers: { "X-Model": "yes" } } } },
			},
		});
		writeFileSync(modelsPath, valid);
		const registry = ModelRegistry.create(AuthStorage.inMemory(), modelsPath);

		writeFileSync(modelsPath, valid.slice(0, -1));
		registry.refresh();

		expect(registry.getError()).toContain(modelsPath);
		const anthropic = registry.getAll().filter((model) => model.provider === "anthropic");
		expect(new Set(anthropic.map((model) => model.baseUrl))).toEqual(new Set(["https://proxy.test"]));
		expect(await registry.getApiKeyAndHeaders(anthropic[0])).toMatchObject({ headers: { "X-Proxy": "yes" } });
		const renamed = registry.find("openrouter", overridden);
		expect(renamed?.name).toBe("Renamed");
		expect(await registry.getApiKeyAndHeaders(renamed!)).toMatchObject({ headers: { "X-Model": "yes" } });
	});
});
