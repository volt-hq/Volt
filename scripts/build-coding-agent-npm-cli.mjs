#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";
import { buildLocalNpmAdapter } from "./terminal-adapter.mjs";
import { cliModelCatalog } from "./cli-model-catalog.mjs";
import { smokeCodeMode } from "./code-mode-smoke.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const codingAgentRoot = join(repoRoot, "packages", "coding-agent");
const outputDirectory = join(codingAgentRoot, "dist", "core", "npm");
const cliOutputPath = join(outputDirectory, "cli.js");
const allowedExternalPackages = [
	"@hansjm10/volt-tui",
	"@hansjm10/volt-tui/*",
	"@hansjm10/volt-iroh",
	"@hansjm10/volt-iroh/*",
	"@hansjm10/volt-image",
	"@hansjm10/volt-image/*",
	"bufferutil",
	"supports-color",
	"utf-8-validate",
];

function assertRequiredFile(path) {
	if (!existsSync(path) || !statSync(path).isFile()) {
		throw new Error(`Required npm CLI bundle input is missing: ${path}`);
	}
}

function externalPackageAllowed(path) {
	return allowedExternalPackages.some((allowed) =>
		allowed.endsWith("/*") ? path.startsWith(allowed.slice(0, -1)) : path === allowed,
	);
}

function assertBundleMetafile(metafile) {
	const nativeInputs = Object.keys(metafile.inputs ?? {}).filter((path) => /\.(?:node|wasm)(?:$|\?)/.test(path));
	if (nativeInputs.length > 0) {
		throw new Error(`npm CLI JavaScript bundles contain native/WASM inputs:\n${nativeInputs.sort().join("\n")}`);
	}

	const unexpected = new Set();
	for (const output of Object.values(metafile.outputs ?? {})) {
		for (const externalImport of output.imports ?? []) {
			if (!externalImport.external || isBuiltin(externalImport.path) || externalPackageAllowed(externalImport.path)) {
				continue;
			}
			unexpected.add(externalImport.path);
		}
	}
	if (unexpected.size > 0) {
		throw new Error(`Unexpected external imports in npm CLI bundle:\n${[...unexpected].sort().join("\n")}`);
	}

	const bundledIroh = Object.keys(metafile.inputs ?? {}).filter((path) =>
		path.replaceAll("\\", "/").includes("node_modules/@hansjm10/volt-iroh/"),
	);
	if (bundledIroh.length > 0) {
		throw new Error(`The npm CLI bundle embedded @hansjm10/volt-iroh:\n${bundledIroh.join("\n")}`);
	}

	const bundledImage = Object.keys(metafile.inputs ?? {}).filter((path) =>
		path.replaceAll("\\", "/").includes("node_modules/@hansjm10/volt-image/"),
	);
	if (bundledImage.length > 0) {
		throw new Error(`The npm CLI bundle embedded @hansjm10/volt-image:\n${bundledImage.join("\n")}`);
	}
}

// Check the emitted chunks, since splitting can put code from another role in a shared chunk.
function assertProcessIsolation({ outputs }) {
	const entries = new Map(Object.entries(outputs).map(([path, output]) => [output.entryPoint, path]));
	function check(role, selected, excluded, excludeTui = false) {
		const chunks = new Set();
		for (const entry of ["cli", "cli-main", ...selected]) {
			const path = entries.get(`packages/coding-agent/dist/${entry}.js`);
			if (!path) throw new Error(`Missing lazy CLI entry: ${entry}`);
			chunks.add(path);
		}
		for (const chunk of chunks) {
			for (const dependency of outputs[chunk].imports) {
				if (dependency.kind === "dynamic-import") continue;
				if (!dependency.external) chunks.add(dependency.path);
				else if (excludeTui && /^@hansjm10\/volt-tui(?:\/|$)/.test(dependency.path)) {
					throw new Error(`${role} unexpectedly loads ${dependency.path} through ${chunk}`);
				}
			}
			if (role === "Terminal") {
				for (const [input, size] of Object.entries(outputs[chunk].inputs)) {
					if (size.bytesInOutput && /^(?:packages\/ai\/dist\/models\.generated\.js|node_modules\/(?:undici|@jimp|highlight\.js)\/)/.test(input)) {
						throw new Error(`Terminal unexpectedly loads ${input} through ${chunk}`);
					}
				}
			}
			for (const name of excluded) {
				if (outputs[chunk].inputs[`packages/coding-agent/dist/${name}.js`]?.bytesInOutput) {
					throw new Error(`${role} unexpectedly loads ${name} through ${chunk}`);
				}
			}
		}
	}
	const server = ["daemon/main", "daemon/iroh-service"];
	const worker = "daemon/worker/process";
	const inventory = "daemon/worker/extension-inventory-process";
	const extensions = "core/extensions/virtual-modules";
	check("Terminal", ["main-interactive", "modes/interactive/terminal-host"], [
		...server, worker, inventory, extensions, "cli/agent-options", "core/model-registry", "utils/image-codec",
	]);
	check("Worker", [worker], [...server, inventory, extensions, "sdk-exports"]);
	check("Worker with extensions", [worker, extensions], ["index", "modes/interactive/interactive-mode", "utils/syntax-highlight"]);
	check("Daemon control", ["daemon/cli"], [...server, worker, inventory], true);
	check("Extension inventory", ["daemon/cli", inventory], [...server, worker]);
	const foreground = ["daemon/cli", "daemon/foreground"];
	const conversationRuntime = [
		worker, inventory, extensions, "sdk-exports", "core/sdk", "core/agent-session", "core/review-replay",
		"core/tools/run-code", "core/mcp/manager", "core/lsp/manager", "core/subagents/manager", "core/tools/web-search",
		"utils/image-codec", "utils/syntax-highlight",
	];
	check("Daemon", foreground, [
		...conversationRuntime, "core/extensions/loader", "core/host/conversation-host", "core/protocol/server/connection",
		"core/review", "core/review-discussions", "core/model-registry",
	], true);
	// The union covers either phone path opening first and both staying loaded together.
	const phone = [...foreground, "core/remote/iroh/connection", "daemon/relay-frame"];
	check("Daemon phone streams", phone, [...conversationRuntime, "core/model-registry"], true);
	check("Daemon agent options", [...phone, "core/model-registry", "core/remote/iroh/agent-options"], conversationRuntime, true);
}

function smokeTestCli() {
	const packageJson = JSON.parse(readFileSync(join(codingAgentRoot, "package.json"), "utf8"));
	const result = spawnSync(process.execPath, [cliOutputPath, "--version"], {
		cwd: codingAgentRoot,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (result.error) throw result.error;
	if (result.status !== 0) {
		throw new Error(`Bundled npm CLI smoke test failed with exit code ${result.status}: ${result.stderr || result.stdout}`);
	}
	if (result.stdout.trim() !== packageJson.version) {
		throw new Error(`Bundled npm CLI reported version ${result.stdout.trim()}, expected ${packageJson.version}`);
	}
}

async function build() {
	const entryPoints = [
		{ in: join(codingAgentRoot, "dist", "cli.js"), out: "cli" },
		{ in: join(codingAgentRoot, "dist", "cli", "windows-terminal.js"), out: "windows-terminal" },
		// Jiti's synchronous InteractiveMode getter needs a stable path to the terminal's shared chunks.
		{ in: join(codingAgentRoot, "dist", "modes", "interactive", "interactive-mode.js"), out: "interactive-mode" },
		{ in: join(codingAgentRoot, "dist", "utils", "image-resize-worker.js"), out: "image-resize-worker" },
		{ in: join(codingAgentRoot, "dist", "core", "session-store", "worker.js"), out: "session-store-worker" },
		{ in: join(codingAgentRoot, "dist", "core", "extensions", "thread-worker.js"), out: "extension-worker" },
		{ in: join(codingAgentRoot, "dist", "core", "extensions", "thread-compiler.js"), out: "extension-compiler" },
		{ in: join(codingAgentRoot, "dist", "core", "code-mode", "worker.js"), out: "code-mode-worker" },
		{ in: join(repoRoot, "packages", "ai", "dist", "models.generated.js"), out: "models.generated" },
		{ in: join(repoRoot, "packages", "ai", "dist", "providers", "amazon-bedrock.js"), out: "amazon-bedrock" },
	];
	for (const entryPoint of entryPoints) assertRequiredFile(entryPoint.in);

	rmSync(outputDirectory, { recursive: true, force: true });
	mkdirSync(outputDirectory, { recursive: true });
	const result = await esbuild.build({
		plugins: [cliModelCatalog(false)],
		absWorkingDir: repoRoot,
		entryPoints,
		outdir: outputDirectory,
		entryNames: "[name]",
		chunkNames: "chunk-[name]-[hash]",
		bundle: true,
		splitting: true,
		platform: "node",
		format: "esm",
		target: "node22",
		tsconfigRaw: { compilerOptions: {} },
		metafile: true,
		logLevel: "info",
		legalComments: "none",
		banner: {
			js: 'import { createRequire as __voltCreateRequire } from "node:module"; const require = __voltCreateRequire(import.meta.url);',
		},
		define: {
			__VOLT_BUNDLED_CLI__: "true",
			__VOLT_STANDALONE__: "false",
		},
		external: allowedExternalPackages,
	});
	assertBundleMetafile(result.metafile);
	assertProcessIsolation(result.metafile);
	assertRequiredFile(cliOutputPath);
	chmodSync(cliOutputPath, 0o755);
	buildLocalNpmAdapter(outputDirectory);
	smokeTestCli();
	await smokeCodeMode(process.execPath, [cliOutputPath]);
	console.log("Bundled npm CLI code mode smoke passed");
}

build().catch((error) => {
	console.error(error instanceof Error ? error.stack || error.message : String(error));
	process.exitCode = 1;
});
