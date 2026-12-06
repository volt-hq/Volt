#!/usr/bin/env node
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// EXPERIMENT (PR #1174 CI diagnostics, not for merge): startup trace and an entry override for A/B runs.
const trace = (phase) => {
	if (process.env.VOLT_STARTUP_TRACE)
		process.stderr.write(`[startup-trace +${performance.now().toFixed(0)}ms pid=${process.pid}] ${phase}\n`);
};
trace("source runner start");

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const cliPath = join(
	repoRoot,
	"packages",
	"coding-agent",
	"src",
	process.env.VOLT_EXPERIMENT_SOURCE_ENTRY || "cli.ts",
);
const tsconfigPath = join(repoRoot, "tsconfig.json");

process.argv[1] = cliPath;

const jiti = createJiti(cliPath, {
	tsconfigPaths: tsconfigPath,
});

trace(`source runner importing ${cliPath}`);
await jiti.import(cliPath);
trace("source runner import settled");
