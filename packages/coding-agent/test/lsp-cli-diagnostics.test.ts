import { pathToFileURL } from "node:url";
import { describe, it } from "vitest";
import { testBundlePath } from "./cli-process.ts";
import { assertLspCliScenario, LSP_CLI_SCENARIOS, runLspCliScenario } from "./fixtures/lsp-cli-scenario.ts";

// Preload only the faux provider before Node starts the real CLI built from this checkout.
// Each case owns its workspace, settings, model registry, session store and LSP process.
describe("synthetic JSON CLI LSP diagnostics", () => {
	it.each(LSP_CLI_SCENARIOS)(
		"%s preserves mutation, model, event and persisted evidence",
		async (scenario) => {
			const preload = pathToFileURL(testBundlePath("lsp-cli-preload.js")).href;
			const report = await runLspCliScenario(scenario, ["--import", preload, testBundlePath("cli.js")]);
			assertLspCliScenario(report);
		},
		55_000,
	);
});
