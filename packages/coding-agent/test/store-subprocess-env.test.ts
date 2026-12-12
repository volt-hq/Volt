import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StoreCatalog } from "../src/store/catalog.ts";
import { inspectStorePackage } from "../src/store/inspector.ts";
import { resolveStoreSource } from "../src/store/resolver.ts";

interface CapturedSpawnOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	stdio?: unknown;
}

interface CapturedSpawnCall {
	command: string;
	args: string[];
	cwd?: string;
	env?: NodeJS.ProcessEnv;
}

const subprocessState = vi.hoisted(() => ({
	calls: [] as CapturedSpawnCall[],
}));

// Set before the store modules load: a copy of the environment taken at import would still hold it.
vi.hoisted(() => {
	process.env.OSC7577_TOKEN = "terminal-resume-token";
});

const osState = vi.hoisted(() => ({
	tempDir:
		process.env.TMPDIR ??
		process.env.TEMP ??
		process.env.TMP ??
		(process.platform === "win32" ? "C:\\Windows\\Temp" : "/tmp"),
}));

vi.mock("node:os", () => ({
	tmpdir: () => osState.tempDir,
}));

vi.mock("../src/utils/child-process.ts", () => {
	class FakeReadable {
		private dataListeners: Array<(chunk: Buffer) => void> = [];

		on(event: string, listener: (chunk: Buffer) => void): this {
			if (event === "data") {
				this.dataListeners.push(listener);
			}
			return this;
		}

		emitData(data: string): void {
			if (!data) return;
			const chunk = Buffer.from(data);
			for (const listener of this.dataListeners) {
				listener(chunk);
			}
		}
	}

	class FakeChildProcess {
		stdout = new FakeReadable();
		stderr = new FakeReadable();
		signalCode: NodeJS.Signals | null = null;
		private stdoutText: string;

		constructor(stdoutText: string) {
			this.stdoutText = stdoutText;
		}

		once(event: string, listener: (...args: unknown[]) => void): this {
			if (event === "close") {
				queueMicrotask(() => {
					this.stdout.emitData(this.stdoutText);
					listener(0, null);
				});
			}
			return this;
		}

		kill(): boolean {
			return true;
		}
	}

	function getStdout(args: string[]): string {
		if (args[0] === "ls-remote") {
			return "0123456789abcdef0123456789abcdef01234567\tHEAD";
		}
		if (args.includes("view")) {
			return JSON.stringify({ name: "env-probe", version: "1.0.0", volt: { prompts: ["prompts"] } });
		}
		return "";
	}

	return {
		spawnProcess: vi.fn((command: string, args: string[], options: CapturedSpawnOptions) => {
			subprocessState.calls.push({ command, args, cwd: options.cwd, env: options.env });
			if (command === "git" && args[0] === "clone") {
				const dir = join(args[2], "prompts");
				mkdirSync(dir, { recursive: true });
				writeFileSync(join(dir, "review.md"), "Review");
			}
			return new FakeChildProcess(getStdout(args));
		}),
	};
});

const originalEnv = { ...process.env };
const catalog: StoreCatalog = { schemaVersion: 2, packages: [] };

afterEach(() => {
	process.env = { ...originalEnv };
	subprocessState.calls.length = 0;
});

/** The environment as `main()` leaves it: without the terminal's resume token, with a change made at run time. */
function prepareRuntimeEnv(): void {
	delete process.env.OSC7577_TOKEN;
	process.env.VOLT_STORE_ENV_PROBE = "runtime";
}

function expectRuntimeEnv(env: NodeJS.ProcessEnv | undefined): void {
	expect(env?.VOLT_STORE_ENV_PROBE).toBe("runtime");
	expect(env).not.toHaveProperty("OSC7577_TOKEN");
}

describe("store subprocess environment", () => {
	it("uses the current environment but not local files for npm inspection", async ({ onTestFinished }) => {
		prepareRuntimeEnv();
		const cwd = mkdtempSync(join(osState.tempDir, "volt-store-npm-"));
		onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
		mkdirSync(join(cwd, "prompts"));
		writeFileSync(join(cwd, "prompts", "review.md"), "Local prompt");

		const preview = await inspectStorePackage({ source: "npm:env-probe@1.0.0", cwd, npmCommand: ["npm"] });
		expect(preview.volt?.prompts).toEqual(["prompts"]);
		expect(preview.discoveredResources.prompts).toEqual([]);
		expect(subprocessState.calls.map((call) => call.args[0])).toEqual(["view"]);

		const npmCall = subprocessState.calls.find((call) => call.command === "npm" && call.args[0] === "view");
		expect(npmCall).toBeDefined();
		expectRuntimeEnv(npmCall?.env);
	});

	it("runs git package inspection with the process's current environment", async () => {
		prepareRuntimeEnv();

		const preview = await inspectStorePackage({ source: "git:https://github.com/user/repo@main", cwd: "." });
		expect(preview.discoveredResources.prompts).toEqual(["prompts/review.md"]);
		expect(subprocessState.calls.map((call) => call.args[0])).toEqual(["clone", "checkout"]);

		const cloneCall = subprocessState.calls.find((call) => call.command === "git" && call.args[0] === "clone");
		expect(cloneCall).toBeDefined();
		expect(cloneCall?.env?.GIT_TERMINAL_PROMPT).toBe("0");
		expectRuntimeEnv(cloneCall?.env);
	});

	it("resolves git HEAD with the process's current environment", async () => {
		prepareRuntimeEnv();

		await resolveStoreSource({ input: "https://github.com/user/repo", catalog });

		const lsRemoteCall = subprocessState.calls.find((call) => call.command === "git" && call.args[0] === "ls-remote");
		expect(lsRemoteCall).toBeDefined();
		expect(lsRemoteCall?.env?.GIT_TERMINAL_PROMPT).toBe("0");
		expectRuntimeEnv(lsRemoteCall?.env);
	});
});
