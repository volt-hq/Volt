import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";

/** Create these explicitly only when a test needs to seed files or sessions before running the CLI. */
export function createCliDirs() {
	const root = mkdtempSync(join(tmpdir(), "volt-cli-"));
	// Run after afterEach hooks drain any session managers holding the store open.
	onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	const agentDir = join(root, "agent");
	const projectDir = join(root, "project");
	mkdirSync(agentDir);
	mkdirSync(projectDir);
	return { root, agentDir, projectDir: realpathSync(projectDir), sessionDir: join(root, "sessions") };
}

export function testPackageDir(): string {
	const dir = process.env.VOLT_TEST_PACKAGE_DIR;
	if (!dir) throw new Error("CLI tests require the coding-agent Vitest global setup");
	return dir;
}

export function testBundlePath(entry: "cli.js" | "lsp-cli-preload.js"): string {
	return join(testPackageDir(), "dist", entry);
}

/**
 * Run the CLI built once by Vitest global setup, with a fresh process and isolated state by default.
 * `input` is piped to its stdin, which is empty without it.
 */
export async function runCli(
	args: string[],
	{
		dirs = createCliDirs(),
		offline = true,
		timeoutMs = 50_000,
		captureStdout = false,
		input = undefined as string | undefined,
	} = {},
) {
	const child = spawn(process.execPath, [testBundlePath("cli.js"), ...args], {
		cwd: dirs.projectDir,
		env: { ...process.env, [ENV_AGENT_DIR]: dirs.agentDir, ...(offline ? { VOLT_OFFLINE: "1" } : {}) },
		// Session tests discard even large outputs like --list-models. Only pipe what a caller reads.
		stdio: [input === undefined ? "ignore" : "pipe", captureStdout ? "pipe" : "ignore", "pipe"],
		timeout: timeoutMs,
		killSignal: "SIGKILL",
	});
	// The CLI may exit before it reads its input, which fails the write.
	child.stdin?.on("error", () => {}).end(input);
	let stdout = "";
	let stderr = "";
	child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
		stdout += chunk;
	});
	child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk;
	});
	const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (code, signal) => resolve({ code, signal }));
	});
	if (child.killed) throw new Error(`CLI timed out after ${timeoutMs}ms: ${args.join(" ")}`);
	return { ...dirs, ...exit, stdout, stderr };
}
