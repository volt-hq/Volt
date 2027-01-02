import "./fixtures/development-runtime.ts";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parseArgs } from "../src/cli/args.ts";
import { hasExplicitSessionDir, resolveSessionDir } from "../src/cli/startup.ts";
import { resolveTuiStartupTarget } from "../src/cli/tui-startup.ts";
import { ENV_AGENT_DIR, ENV_SESSION_DIR, getResumeLauncher } from "../src/config.ts";
import { restoreStdout, writeRawStdout } from "../src/core/output-guard.ts";
import { getDefaultSessionDirPath, SessionManager } from "../src/core/session-manager.ts";
import { auditLsp } from "../src/core/session-store/lsp-audit.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { stopThemeWatcher } from "../src/core/theme/runtime.ts";
import { decideTuiSessionStore } from "../src/daemon/worker/conversation-factory.ts";
import { main } from "../src/main.ts";
import { programResumeOf } from "../src/modes/interactive/program-resume.ts";
import { createCliDirs } from "./cli-process.ts";
import { developmentCliEnv } from "./fixtures/development-cli.ts";

vi.mock("../src/core/output-guard.ts", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	writeRawStdout: vi.fn(),
	flushRawStdout: vi.fn(async () => {}),
}));

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	vi.mocked(writeRawStdout).mockClear();
});

function fixture() {
	const { agentDir, projectDir, root } = createCliDirs();
	const cwd = realpathSync.native(projectDir);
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

function capturedStdout(): string {
	return vi
		.mocked(writeRawStdout)
		.mock.calls.map(([chunk]) => String(chunk))
		.join("");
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
	for (const [key, value] of Object.entries(env)) {
		if (value !== undefined) vi.stubEnv(key, value);
	}
	vi.stubEnv("VOLT_PROFILE", "");

	const run = async (args: string[], prompt = "hello", runCwd = cwd) => {
		vi.mocked(writeRawStdout).mockClear();
		const previousCwd = process.cwd();
		const previousExitCode = process.exitCode;
		const stdinDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
		process.exitCode = undefined;
		try {
			process.chdir(runCwd);
			Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
			await main(["--approve", ...args, "-p", prompt]);
			expect(process.exitCode ?? 0).toBe(0);
			expect(capturedStdout()).toContain(`Faux reply to: ${prompt}`);
		} finally {
			restoreStdout();
			stopThemeWatcher();
			process.chdir(previousCwd);
			process.exitCode = previousExitCode;
			if (stdinDescriptor) Object.defineProperty(process.stdin, "isTTY", stdinDescriptor);
			else Reflect.deleteProperty(process.stdin, "isTTY");
		}
	};

	await run(["--no-session"]);
	expect(existsSync(store)).toBe(false);

	await run(["--session-id", "development"]);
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

	const launcher = getResumeLauncher();
	expect(existsSync(launcher.at(-1)!)).toBe(true);
	expect(update.resume.cwd).toBe(cwd);
	expect(update.resume.argv.slice(0, launcher.length)).toEqual(launcher);

	const resumeArgs = update.resume.argv.slice(launcher.length);
	expect(resumeArgs).toEqual(["--session", ref.sessionId]);
	await run(resumeArgs, "again", update.resume.cwd);

	const log = await SessionManager.openReadOnly(ref);
	try {
		expect(log.getBranch().filter((entry) => entry.type === "message" && entry.message.role === "user")).toHaveLength(
			2,
		);
	} finally {
		await log.closePersistence();
	}

	for (const path of ignored) expect(existsSync(path)).toBe(false);
	await run(["--session-dir", join(agentDir, "sessions"), "--session-id", "explicit"]);
	expect(await SessionManager.findForResume(join(agentDir, "sessions"), "explicit")).toBeDefined();
	expect(await SessionManager.findForResume(store, "explicit")).toBeUndefined();
});
