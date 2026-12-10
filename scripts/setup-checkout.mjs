#!/usr/bin/env node
/**
 * Prepares a fresh clone or Git worktree for development, so `npm run check`,
 * the pre-commit hook, tests, and the TypeScript language server work in it:
 *
 *   1. installs dependencies (`npm ci --ignore-scripts`) when `node_modules`
 *      is missing or older than `package-lock.json`;
 *   2. builds the workspace packages another package type-checks against
 *      through their `dist` (BUILT_PACKAGES), every time, so a `dist` never
 *      lags its source;
 *   3. installs the Git hooks, which `--ignore-scripts` leaves out.
 *
 *   npm run setup
 *
 * Safe to run again at any time, for example after pulling.
 */

import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Packages whose `dist` a type check reads, in dependency order:
 * `tsc -p packages/agent/tsconfig.json` (part of `npm run check`) resolves
 * `@hansjm10/volt-ai` and `@hansjm10/volt-protocol` to their built declarations.
 */
const BUILT_PACKAGES = ["packages/ai", "packages/protocol"];

function run(label, command, args, cwd = root) {
	console.log(`setup: ${label}`);
	const result = spawnSync(command, args, { cwd, stdio: "inherit", windowsHide: true });
	if (result.status !== 0) {
		console.error(`setup: ${label} failed${result.error ? `: ${result.error.message}` : ""}`);
		process.exit(result.status ?? 1);
	}
}

function npm(label, args, cwd) {
	// Windows cannot execute npm.cmd without a shell, so run npm's JS entrypoint with this Node instead.
	const cli =
		process.env.npm_execpath ??
		(process.platform === "win32" ? join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js") : undefined);
	if (cli) run(label, process.execPath, [cli, ...args], cwd);
	else run(label, "npm", args, cwd);
}

/** npm rewrites `node_modules/.package-lock.json` on every install, so it dates the installed tree. */
function dependenciesCurrent() {
	const installed = join(root, "node_modules", ".package-lock.json");
	return existsSync(installed) && statSync(installed).mtimeMs >= statSync(join(root, "package-lock.json")).mtimeMs;
}

if (dependenciesCurrent()) console.log("setup: dependencies are current");
else npm("installing dependencies (npm ci --ignore-scripts)", ["ci", "--ignore-scripts"]);

for (const directory of BUILT_PACKAGES) npm(`building ${directory}`, ["run", "build"], join(root, directory));

run("installing Git hooks", process.execPath, [join(root, "node_modules", "husky", "bin.js")]);

console.log("setup: done");
