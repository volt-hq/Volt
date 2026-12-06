#!/usr/bin/env node
/**
 * EXPERIMENT (PR #1174 CI diagnostics, not for merge): the PR's dynamic-import cli.ts, but with
 * process.title, VOLT_CODING_AGENT, and the emitWarning override applied after the app evaluates,
 * as the base commit did. Selected with VOLT_EXPERIMENT_SOURCE_ENTRY.
 */
import { APP_NAME } from "./config.ts";
import { startupTrace } from "./startup-trace.ts";

startupTrace("cli-experiment-late-title.ts evaluating (dynamic entry, late title)");
const args = process.argv.slice(2);
startupTrace("late-title entry importing cli-main.ts");
void import("./cli-main.ts").then(({ runCli }) => {
	startupTrace("late-title entry cli-main.ts loaded");
	process.title = APP_NAME;
	process.env.VOLT_CODING_AGENT = "true";
	process.emitWarning = (() => {}) as typeof process.emitWarning;
	return runCli(args);
});
