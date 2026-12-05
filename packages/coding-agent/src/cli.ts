#!/usr/bin/env node
/**
 * CLI entry point. It loads only what `--version` needs, so that command does
 * not evaluate the app; every other command loads the app from `cli-main.ts`.
 * The dynamic import below is the one exception to the no-inline-imports rule:
 * static imports would evaluate the whole app before this module runs.
 */
import * as nodeModule from "node:module";
import { APP_NAME, isStandaloneBinary, VERSION } from "./config.ts";

// Cache compiled code for the modules loaded from here on. A standalone binary is one script, compiled before
// this runs; Bun has no compile cache.
if (!isStandaloneBinary && typeof nodeModule.enableCompileCache === "function") nodeModule.enableCompileCache();

process.title = APP_NAME;
process.env.VOLT_CODING_AGENT = "true";
process.emitWarning = (() => {}) as typeof process.emitWarning;

const args = process.argv.slice(2);
if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
	console.log(VERSION);
} else {
	void import("./cli-main.ts").then(({ runCli }) => runCli(args));
}
