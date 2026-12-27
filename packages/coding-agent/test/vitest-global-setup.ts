import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import type { TestProject } from "vitest/node";

const TEST_AGENT_DIR_PREFIX = "volt-coding-agent-vitest-";

function requireTestAgentDir(project: TestProject): string {
	const configured = project.config.env.VOLT_CODING_AGENT_DIR;
	if (!configured) throw new Error("Coding-agent tests require an isolated VOLT_CODING_AGENT_DIR");
	if (project.config.env.VOLT_CODING_AGENT_SESSION_DIR !== "") {
		throw new Error("Coding-agent tests must neutralize VOLT_CODING_AGENT_SESSION_DIR");
	}

	const tempRoot = resolve(tmpdir());
	const agentDir = resolve(configured);
	const relativePath = relative(tempRoot, agentDir);
	if (
		!relativePath ||
		relativePath.startsWith("..") ||
		isAbsolute(relativePath) ||
		!basename(agentDir).startsWith(TEST_AGENT_DIR_PREFIX)
	) {
		throw new Error(`Refusing to manage unsafe Vitest agent directory: ${agentDir}`);
	}
	return agentDir;
}

function requireTestPackageDir(project: TestProject, agentDir: string): string {
	const configured = project.config.env.VOLT_TEST_PACKAGE_DIR;
	// Derive the cleanup target independently of the environment path.
	const expected = resolve(fileURLToPath(new URL("../.vitest/", import.meta.url)), basename(agentDir));
	if (!configured || resolve(configured) !== expected) {
		throw new Error(`Coding-agent tests require VOLT_TEST_PACKAGE_DIR=${expected}`);
	}
	return expected;
}

// Share one build across CLI subprocesses and source-mode store workers (session-store-worker-redirect.mjs).
// Use the workspace source aliases, not dist: CI test shards don't build the packages first.
async function bundleTestCli(outdir: string): Promise<void> {
	await build({
		entryPoints: {
			cli: fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
			"interactive-mode": fileURLToPath(new URL("../src/modes/interactive/interactive-mode.ts", import.meta.url)),
			// Splitting shares the CLI's ModelRegistry with the faux provider installed by this preload.
			"lsp-cli-preload": fileURLToPath(new URL("./fixtures/lsp-cli-preload.ts", import.meta.url)),
			"extension-worker": fileURLToPath(new URL("../src/core/extensions/thread-worker.ts", import.meta.url)),
			"extension-compiler": fileURLToPath(new URL("../src/core/extensions/thread-compiler.ts", import.meta.url)),
			"session-store-worker": fileURLToPath(new URL("../src/core/session-store/worker.ts", import.meta.url)),
		},
		outdir,
		bundle: true,
		splitting: true,
		platform: "node",
		format: "esm",
		target: "node22",
		conditions: ["volt-source"],
		// As in the npm bundle, let Node resolve platform-native bindings.
		external: ["@hansjm10/volt-iroh", "@hansjm10/volt-image"],
		define: { __VOLT_BUNDLED_CLI__: "true", __VOLT_STANDALONE__: "false" },
		logLevel: "warning",
		banner: {
			js: 'import { createRequire as __voltCreateRequire } from "node:module"; const require = __voltCreateRequire(import.meta.url);',
		},
	});
}

// Deleting a stored session starts the first `trash` on PATH. Give the tests one that refuses, so that none reaches
// the user's Trash and all see the same outcome on every machine.
async function installRefusingTrash(packageDir: string): Promise<void> {
	const binDir = resolve(packageDir, "bin");
	await mkdir(binDir);
	await writeFile(resolve(binDir, "trash"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
	process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ""}`;
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
	const agentDir = requireTestAgentDir(project);
	const packageDir = requireTestPackageDir(project, agentDir);
	const bundleDir = resolve(packageDir, "dist");
	await mkdir(agentDir, { mode: 0o700 });
	const ownedDirs = [agentDir];
	const cleanup = async () => {
		const options = { recursive: true, force: true, maxRetries: 10, retryDelay: 50 };
		await Promise.all(ownedDirs.map((dir) => rm(dir, options)));
	};

	try {
		await chmod(agentDir, 0o700);
		await mkdir(dirname(packageDir), { recursive: true });
		await mkdir(packageDir, { mode: 0o700 });
		ownedDirs.push(packageDir);
		await installRefusingTrash(packageDir);
		await bundleTestCli(bundleDir);
		project.onTestsRerun(() => bundleTestCli(bundleDir));
	} catch (error) {
		await cleanup();
		throw error;
	}

	return cleanup;
}
