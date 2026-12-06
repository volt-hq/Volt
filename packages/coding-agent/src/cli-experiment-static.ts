#!/usr/bin/env node
/**
 * EXPERIMENT (PR #1174 CI diagnostics, not for merge): the base commit's cli.ts (static imports;
 * process.title set after the app evaluates), selected with VOLT_EXPERIMENT_SOURCE_ENTRY.
 */
import { handleLspAuditCommand } from "./cli/lsp-audit.ts";
import { APP_NAME } from "./config.ts";
import { configureHttpDispatcher } from "./core/http-dispatcher.ts";
import { main } from "./main.ts";
import { startupTrace } from "./startup-trace.ts";

startupTrace("cli-experiment-static.ts evaluating (app already evaluated)");
process.title = APP_NAME;
process.env.VOLT_CODING_AGENT = "true";
process.emitWarning = (() => {}) as typeof process.emitWarning;

const args = process.argv.slice(2);
void handleLspAuditCommand(args).then((handled) => {
	if (!handled) {
		configureHttpDispatcher();
		startupTrace("static entry calling main");
		return main(args);
	}
	startupTrace("static entry lsp audit handled");
});
