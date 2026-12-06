/**
 * #1127: an interactive TUI looks up a stored session (`--resume`,
 * `--continue`, `--session-id`) in the store a worker's trust decision leads
 * to, when the project may name its own; a new session's store is its
 * worker's to choose. A `--session-dir` the user named needs no decision.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR, ENV_SESSION_DIR } from "../../../src/config.ts";
import { restoreStdout } from "../../../src/core/output-guard.ts";
import {
	type SessionInfo,
	type SessionListProgress,
	SessionManager,
	type SessionReference,
} from "../../../src/core/session-manager.ts";
import { stopThemeWatcher } from "../../../src/core/theme/runtime.ts";
import { main } from "../../../src/main.ts";

type SessionsLoader = (onProgress?: SessionListProgress, query?: string) => Promise<SessionInfo[]>;

const picker = vi.hoisted(() => ({
	calls: [] as Array<{ current: SessionsLoader; all: SessionsLoader }>,
	selected: undefined as SessionReference | null | undefined,
}));

vi.mock("../../../src/cli/session-picker.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../src/cli/session-picker.ts")>();
	return {
		...actual,
		selectSession: async (current: SessionsLoader, all: SessionsLoader) => {
			picker.calls.push({ current, all });
			return picker.selected ?? null;
		},
	};
});

/** What the TUI asked of its connector: the trust preflights (by cwd), and the startup conversation. */
const tui = vi.hoisted(() => ({
	preflightStore: "",
	preflights: [] as string[],
	startups: [] as Array<{ target: Record<string, unknown>; cwd: string }>,
}));

vi.mock("../../../src/modes/interactive/daemon-connector.ts", () => ({
	DaemonConnector: class {
		async preflightProjectTrust(cwd: string) {
			tui.preflights.push(cwd);
			return tui.preflightStore;
		}
		start(startup: { target: Record<string, unknown>; cwd: string }) {
			tui.startups.push(startup);
		}
		async dispose() {}
	},
}));

vi.mock("../../../src/modes/interactive/interactive-mode.ts", () => ({
	InteractiveMode: class {
		async init() {}
		async run() {}
		stop() {}
	},
}));

interface Fixture {
	readonly root: string;
	readonly agentDir: string;
	readonly projectDir: string;
	readonly userStore: string;
	readonly projectStore: string;
}

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	vi.unstubAllEnvs();
	picker.calls = [];
	picker.selected = undefined;
	tui.preflights = [];
	tui.startups = [];
});

/** A project whose settings name a store of its own; the user's settings name another. */
function makeFixture(): Fixture {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "volt-1127-")));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const projectDir = join(root, "project");
	const userStore = join(root, "user-sessions");
	const projectStore = join(root, "project-sessions");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(projectDir, ".volt"), { recursive: true });
	writeFileSync(join(agentDir, "settings.json"), `${JSON.stringify({ sessionDir: userStore })}\n`);
	writeFileSync(join(projectDir, ".volt", "settings.json"), `${JSON.stringify({ sessionDir: projectStore })}\n`);
	return { root, agentDir, projectDir, userStore, projectStore };
}

async function createStoredSession(cwd: string, store: string, id: string): Promise<SessionReference> {
	const manager = await SessionManager.create(cwd, store, { id });
	await manager.logWriter.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
	const ref = manager.getSessionRef();
	if (!ref) throw new Error("The stored session has no reference");
	await manager.closePersistence();
	return ref;
}

/** Run the interactive TUI in the project with `args`; the worker's preflight leads to `preflightStore`. */
async function runTui(f: Fixture, args: string[], preflightStore: string): Promise<void> {
	tui.preflightStore = preflightStore;
	vi.stubEnv("HOME", f.root);
	vi.stubEnv(ENV_AGENT_DIR, f.agentDir);
	vi.stubEnv(ENV_SESSION_DIR, undefined);
	vi.stubEnv("VOLT_PROFILE", "");
	vi.stubEnv("VOLT_OFFLINE", "1");
	vi.stubEnv("VOLT_SKIP_VERSION_CHECK", "1");
	const previousCwd = process.cwd();
	const previousExitCode = process.exitCode;
	const stdinDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
	const stdoutDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
	try {
		process.chdir(f.projectDir);
		Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
		Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
		await main(args);
	} finally {
		restoreStdout();
		stopThemeWatcher();
		process.chdir(previousCwd);
		process.exitCode = previousExitCode;
		if (stdinDescriptor) Object.defineProperty(process.stdin, "isTTY", stdinDescriptor);
		else Reflect.deleteProperty(process.stdin, "isTTY");
		if (stdoutDescriptor) Object.defineProperty(process.stdout, "isTTY", stdoutDescriptor);
		else Reflect.deleteProperty(process.stdout, "isTTY");
	}
}

describe("#1127 interactive startup lookups", () => {
	it("continues the latest session of the store a trusted project's decision leads to", async () => {
		const f = makeFixture();
		await createStoredSession(f.projectDir, f.userStore, "user-session");
		const projectRef = await createStoredSession(f.projectDir, f.projectStore, "project-session");
		await runTui(f, ["--continue"], f.projectStore);
		expect(tui.preflights).toEqual([f.projectDir]);
		expect(tui.startups).toEqual([
			{
				target: { kind: "session", sessionId: "project-session", sessionDir: projectRef.sessionDirectory },
				cwd: f.projectDir,
			},
		]);
	});

	it("resumes --session-id from that store, and creates it there through its worker when missing", async () => {
		const f = makeFixture();
		const projectRef = await createStoredSession(
			f.projectDir,
			f.projectStore,
			"0190f000-0000-7000-8000-000000000001",
		);
		await runTui(f, ["--session-id", projectRef.sessionId], f.projectStore);
		expect(tui.startups[0]?.target).toEqual({
			kind: "session",
			sessionId: projectRef.sessionId,
			sessionDir: projectRef.sessionDirectory,
		});

		await createStoredSession(f.projectDir, f.userStore, "0190f000-0000-7000-8000-000000000002");
		await runTui(f, ["--session-id", "0190f000-0000-7000-8000-000000000002"], f.projectStore);
		// Not in the trusted store: a new session of that id, which the worker stores once it decided the trust.
		expect(tui.startups[1]?.target).toEqual({ kind: "new", sessionId: "0190f000-0000-7000-8000-000000000002" });
	});

	it("lists the store the decision leads to in the --resume picker, and only that one", async () => {
		const f = makeFixture();
		await createStoredSession(f.projectDir, f.userStore, "user-session");
		await createStoredSession(f.projectDir, f.projectStore, "project-session");
		await runTui(f, ["--resume"], f.projectStore);
		expect(picker.calls).toHaveLength(1);
		expect((await picker.calls[0].current()).map((session) => session.id)).toEqual(["project-session"]);

		// An untrusted project's decision leads to the user's store: the project's is not listed.
		await runTui(f, ["--resume"], f.userStore);
		expect((await picker.calls[1].current()).map((session) => session.id)).toEqual(["user-session"]);
		expect((await picker.calls[1].all()).map((session) => session.id)).toEqual(["user-session"]);
	});

	it("waits for no decision for a new session, or for a --session-dir the user named", async () => {
		const f = makeFixture();
		await runTui(f, [], f.projectStore);
		const explicit = join(f.root, "explicit-sessions");
		await runTui(f, ["--continue", "--session-dir", explicit], f.projectStore);
		expect(tui.preflights).toEqual([]);
		expect(tui.startups).toEqual([
			{ target: { kind: "new" }, cwd: f.projectDir },
			{ target: { kind: "new", sessionDir: explicit }, cwd: f.projectDir },
		]);
	});
});
