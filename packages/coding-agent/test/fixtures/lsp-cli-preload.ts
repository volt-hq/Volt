import { isMainThread } from "node:worker_threads";
import { type LspCliScenario, prepareLspCliChild } from "./lsp-cli-scenario.ts";

// Node also preloads --import modules in the CLI's session-store worker.
if (isMainThread) {
	const [, cliPath, scenario, root] = process.argv;
	prepareLspCliChild(scenario as LspCliScenario, root, cliPath);
}
