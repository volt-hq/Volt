import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
	ENV_AGENT_DIR,
	enableDevelopmentRuntime,
	getAgentDir,
	getAuthPath,
	getRuntimeDir,
	getSettingsPath,
} from "../src/config.ts";
import { getDaemonPaths, getDaemonSocketPath } from "../src/daemon/paths.ts";
import { isPathUnderWorktreesRoot } from "../src/daemon/worktree-path.ts";
import { createCliDirs } from "./cli-process.ts";

const sourceCli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

describe("source launcher runtime", () => {
	it("consumes only a leading marker and pins the shared directory before changing cwd", () => {
		const { projectDir } = createCliDirs();
		const relative = "agent with spaces";
		for (const marked of [false, true]) {
			const marker = "__VOLT_TEST_ENV__";
			const result = spawnSync(
				process.execPath,
				["--conditions=volt-source", sourceCli, ...(marked ? ["--volt-test"] : []), "daemon", "print-env"],
				{
					cwd: projectDir,
					encoding: "utf8",
					env: { VOLT_ENV_MARKER: marker, [ENV_AGENT_DIR]: relative },
				},
			);
			expect(result.status, result.stderr).toBe(0);
			const env = JSON.parse(result.stdout.slice(marker.length, -marker.length));
			expect(env[ENV_AGENT_DIR]).toBe(marked ? join(projectDir, relative) : relative);
		}
	});

	it("leaves the SDK default alone and shares only the configuration root when selected", () => {
		const { agentDir } = createCliDirs();
		vi.stubEnv(ENV_AGENT_DIR, agentDir);
		try {
			expect(getRuntimeDir()).toBe(agentDir);
			const installed = getDaemonPaths();
			const longBase = join(agentDir, "x".repeat(105));
			const socket = getDaemonSocketPath(longBase);
			expect(installed.daemonDir).toBe(join(agentDir, "daemon"));
			expect(isPathUnderWorktreesRoot(agentDir, join(agentDir, "dev", "worktrees", "repo", "a"))).toBe(true);
			enableDevelopmentRuntime();
			expect(getDaemonPaths().socketPath).not.toBe(installed.socketPath);
			expect(getDaemonSocketPath(longBase)).not.toBe(socket);
			expect(getAgentDir()).toBe(agentDir);
			expect(getAuthPath()).toBe(join(agentDir, "auth.json"));
			expect(getSettingsPath()).toBe(join(agentDir, "settings.json"));
			expect(getRuntimeDir()).toBe(join(agentDir, "dev"));
			vi.stubEnv(ENV_AGENT_DIR, undefined);
			expect(getRuntimeDir()).toBe(join(getAgentDir(), "dev"));
		} finally {
			vi.unstubAllEnvs();
		}
	});
});
