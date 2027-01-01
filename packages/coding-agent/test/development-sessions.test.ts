import "./fixtures/development-runtime.ts";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { parseArgs } from "../src/cli/args.ts";
import { hasExplicitSessionDir, resolveSessionDir } from "../src/cli/startup.ts";
import { resolveTuiStartupTarget } from "../src/cli/tui-startup.ts";
import { ENV_AGENT_DIR, ENV_SESSION_DIR } from "../src/config.ts";
import { getDefaultSessionDirPath, SessionManager } from "../src/core/session-manager.ts";
import { auditLsp } from "../src/core/session-store/lsp-audit.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { decideTuiSessionStore } from "../src/daemon/worker/conversation-factory.ts";
import { programResumeOf } from "../src/modes/interactive/program-resume.ts";
import { createCliDirs } from "./cli-process.ts";
import { developmentCliEnv } from "./fixtures/development-cli.ts";

afterEach(() => vi.unstubAllEnvs());

function fixture() {
	const { agentDir, projectDir: cwd, root } = createCliDirs();
	const globalStore = join(root, "global");
	const projectStore = join(root, "project-store");
	const inherited = join(root, "inherited");
	const env = developmentCliEnv(root, agentDir, globalStore);
	mkdirSync(join(cwd, ".volt"));
	writeFileSync(join(cwd, ".volt", "settings.json"), JSON.stringify({ sessionDir: projectStore }));
	vi.stubEnv(ENV_AGENT_DIR, agentDir);
	vi.stubEnv(ENV_SESSION_DIR, inherited);
	return {
		cwd,
		agentDir,
		env: { ...env, [ENV_SESSION_DIR]: inherited },
		store: join(agentDir, "dev", "sessions"),
		ignored: [globalStore, projectStore, inherited, join(agentDir, "sessions")],
	};
}

it("keeps trust decisions but selects the development store for new sessions, lookups, forks and audits", async () => {
	const { cwd, agentDir, store, ignored } = fixture();
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
	expect(settingsManager.getSessionDir()).toBe(ignored[1]);
	expect(getDefaultSessionDirPath()).toBe(store);
	const workerStore = (sessionDir?: string) =>
		decideTuiSessionStore({
			cwd,
			agentDir,
			cli: {
				config: {},
				sessionOptions: {},
				trust: {
					session: new Map([[cwd, true]]),
					opener: () => {
						throw new Error("already decided");
					},
				},
			},
			decisions: new Map(),
			profile: undefined,
			sessionDir,
			onExtensionError: (error) => {
				throw new Error(error);
			},
		});
	expect(await workerStore()).toEqual({ sessionDir: store, projectTrust: { path: cwd, trusted: true } });
	expect((await workerStore("chosen")).sessionDir).toBe(join(cwd, "chosen"));
	const target = (args: string[]) => {
		const parsed = parseArgs(args);
		const sessionDir = resolveSessionDir(parsed, settingsManager);
		expect(hasExplicitSessionDir(parsed)).toBe(args.includes("--session-dir"));
		return resolveTuiStartupTarget(parsed, {
			cwd,
			agentDir,
			sessionDir,
			newSessionDir: sessionDir,
			settingsManager,
			confirm: async () => false,
		});
	};
	expect(await target([])).toEqual({ cwd, target: { kind: "new" } });
	const manager = await SessionManager.create(cwd);
	const id = manager.getSessionId();
	try {
		await manager.logWriter.appendMessage({ role: "user", content: "dev", timestamp: Date.now() });
	} finally {
		await manager.closePersistence();
	}
	const session = { sessionId: id, sessionDir: store };
	for (const args of [["--continue"], ["--session", id], ["--session-id", id]]) {
		expect(await target(args)).toEqual({ cwd, target: { kind: "session", ...session } });
	}
	expect(await target(["--fork", id])).toEqual({ cwd, target: { kind: "fork", source: session } });
	expect(await target(["--session-dir", ignored[0]])).toEqual({
		cwd,
		target: { kind: "new", sessionDir: ignored[0] },
	});
	expect((await auditLsp({ cwd })).coverage.storesRead).toBe(1);
	expect((await auditLsp({ cwd, sessionDir: ignored[0] })).coverage.storesRead).toBe(0);
	for (const path of ignored) expect(existsSync(path)).toBe(false);
});

it("uses only the requested store or dev history in print mode, and respects --no-session", async () => {
	const { agentDir, env, cwd, store, ignored } = fixture();
	const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
	const run = (args: string[]) => {
		const result = spawnSync(
			process.execPath,
			["--conditions=volt-source", cli, "--volt-test", "--approve", ...args, "-p", "hello"],
			{
				env,
				cwd,
				encoding: "utf8",
				timeout: 25_000,
			},
		);
		expect(result.status, result.error?.message ?? result.stderr).toBe(0);
		expect(result.stdout).toContain("Faux reply to: hello");
	};
	run(["--no-session"]);
	expect(existsSync(store)).toBe(false);
	run(["--session-id", "development"]);
	const ref = await SessionManager.findForResume(store, "development");
	if (!ref) throw new Error("Missing development session");
	const update = programResumeOf({
		info: {
			id: ref.sessionId,
			cwd,
			sessionDir: store,
			defaultSessionDir: true,
			projectTrusted: true,
			persisted: true,
		},
		settings: { profile: "" },
		token: "test",
	});
	if (update.type !== "report") throw new Error("Missing resume command");
	// Run the terminal's argv from the project without a shell. Print mode avoids needing a terminal.
	const [program, ...args] = update.resume.argv;
	const resumed = spawnSync(program, [...args, "--approve", "-p", "again"], {
		env,
		cwd: update.resume.cwd,
		encoding: "utf8",
		timeout: 25_000,
	});
	expect(resumed.status, resumed.error?.message ?? resumed.stderr).toBe(0);
	expect(resumed.stdout).toContain("Faux reply to: again");
	const log = await SessionManager.openReadOnly(ref);
	try {
		expect(log.getBranch().filter((entry) => entry.type === "message" && entry.message.role === "user")).toHaveLength(
			2,
		);
	} finally {
		await log.closePersistence();
	}
	for (const path of ignored) expect(existsSync(path)).toBe(false);
	run(["--session-dir", join(agentDir, "sessions"), "--session-id", "explicit"]);
	expect(await SessionManager.findForResume(join(agentDir, "sessions"), "explicit")).toBeDefined();
	expect(await SessionManager.findForResume(store, "explicit")).toBeUndefined();
}, 90_000);
