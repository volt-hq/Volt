#!/usr/bin/env node
/**
 * CLI entry point. It loads only what `--version` and `daemon print-env` need, so
 * those commands do not evaluate the app. The native launcher and the normal CLI
 * load separate entry points after the compile cache is enabled.
 */
import * as nodeModule from "node:module";
import { isatty } from "node:tty";
import { APP_NAME, isStandaloneBinary, VERSION } from "./config.ts";
import { runDaemonPrintEnv } from "./daemon/print-env.ts";

// Cache compiled code for the modules loaded from here on. A standalone binary is one script, compiled before
// this runs; Bun has no compile cache.
if (!isStandaloneBinary && typeof nodeModule.enableCompileCache === "function") nodeModule.enableCompileCache();

process.title = APP_NAME;
process.env.VOLT_CODING_AGENT = "true";
process.emitWarning = (() => {}) as typeof process.emitWarning;

declare const __VOLT_BUNDLED_CLI__: boolean | undefined;
const args = process.argv.slice(2);
const direct = args[0] === "--terminal-direct";
if (direct) args.shift();
if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
	console.log(VERSION);
} else if (args.length === 2 && args[0] === "daemon" && args[1] === "print-env") {
	// voltd's login shell runs this from a standalone binary on every daemon start, before voltd listens.
	runDaemonPrintEnv();
} else if (args.length === 1 && (args[0] === "--terminal-adapter" || args[0] === "--terminal-host")) {
	// Only the native launcher and its detached UI host need the rendezvous code.
	void import("./cli/terminal-launcher.ts").then(({ launchTerminal }) =>
		launchTerminal(args[0] === "--terminal-host"),
	);
} else if (
	!direct &&
	typeof __VOLT_BUNDLED_CLI__ !== "undefined" &&
	__VOLT_BUNDLED_CLI__ &&
	process.env.VOLT_SHARED_UI !== "0" &&
	!process.env.VOLT_STARTUP_BENCHMARK &&
	!process.env.NODE_OPTIONS &&
	process.execArgv.length === 0 &&
	isatty(0) &&
	isatty(1)
) {
	// Only installed interactive npm clients need the native adapter. Internal launches bypass it.
	void import("./cli/npm-terminal.ts").then(async ({ startNpmTerminal }) => {
		if (!startNpmTerminal(args)) {
			// A missing native target is detected before any session can open.
			const { runCli } = await import("./cli-main.ts");
			await runCli(args);
		}
	});
} else {
	void import("./cli-main.ts").then(({ runCli }) => runCli(args));
}
