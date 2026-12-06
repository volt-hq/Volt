import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { main } from "../../../src/main.ts";
import { testExtension } from "../../utilities.ts";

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

const interactive = vi.hoisted(() => ({
	connectorOptions: [] as Array<Record<string, unknown>>,
	startups: [] as Array<{ target: { kind: string; sessionDir?: string } }>,
}));

vi.mock("../../../src/modes/interactive/daemon-connector.ts", () => ({
	DaemonConnector: class {
		constructor(options: Record<string, unknown>) {
			interactive.connectorOptions.push(options);
		}
		start(startup: { target: { kind: string; sessionDir?: string } }) {
			interactive.startups.push(startup);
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
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	picker.calls = [];
	picker.selected = undefined;
	interactive.connectorOptions = [];
	interactive.startups = [];
});

function makeFixture(options?: {
	globalSettings?: Record<string, unknown>;
	projectSettings?: Record<string, unknown>;
	trust?: boolean;
}): Fixture {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "volt-1080-")));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const projectDir = join(root, "project");
	const userStore = join(root, "user-sessions");
	const projectStore = join(root, "project-sessions");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(projectDir, ".volt"), { recursive: true });
	writeFileSync(
		join(agentDir, "settings.json"),
		`${JSON.stringify({ sessionDir: userStore, ...options?.globalSettings })}\n`,
	);
	writeFileSync(
		join(projectDir, ".volt", "settings.json"),
		`${JSON.stringify({ sessionDir: projectStore, ...options?.projectSettings })}\n`,
	);
	if (options?.trust !== undefined) new ProjectTrustStore(agentDir).set(projectDir, options.trust);
	return { root, agentDir, projectDir, userStore, projectStore };
}

function storeFile(directory: string): string {
	return join(directory, "sessions.sqlite");
}

async function createStoredSession(cwd: string, store: string, id: string): Promise<SessionReference> {
	const manager = await SessionManager.create(cwd, store, { id });
	await manager.logWriter.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
	const ref = manager.getSessionRef();
	if (!ref) throw new Error("The stored session has no reference");
	await manager.closePersistence();
	return ref;
}

async function listedIds(
	cwd: string,
	store: string,
	options?: { includeMessageFreeDurable?: boolean },
): Promise<string[]> {
	return (await SessionManager.list(cwd, store, undefined, options)).map((session) => session.id);
}

async function runCli(f: Fixture, args: string[], options?: Parameters<typeof main>[1]): Promise<void> {
	vi.stubEnv("HOME", f.root);
	vi.stubEnv(ENV_AGENT_DIR, f.agentDir);
	vi.stubEnv(ENV_SESSION_DIR, undefined);
	vi.stubEnv("VOLT_PROFILE", "");
	vi.stubEnv("VOLT_OFFLINE", "1");
	vi.stubEnv("VOLT_SKIP_VERSION_CHECK", "1");
	const previousCwd = process.cwd();
	const previousExitCode = process.exitCode;
	const stdinDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
	try {
		process.chdir(f.projectDir);
		Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
		await main(["--print", ...args, "hi"], options);
	} finally {
		restoreStdout();
		stopThemeWatcher();
		process.chdir(previousCwd);
		process.exitCode = previousExitCode;
		if (stdinDescriptor) Object.defineProperty(process.stdin, "isTTY", stdinDescriptor);
		else Reflect.deleteProperty(process.stdin, "isTTY");
	}
}

describe("#1080 startup sessionDir is trust-gated", () => {
	it("ignores an untrusted project's sessionDir for a new session", async () => {
		const f = makeFixture();
		await runCli(f, []);
		expect(existsSync(storeFile(f.userStore))).toBe(true);
		expect(existsSync(storeFile(f.projectStore))).toBe(false);
		expect(new ProjectTrustStore(f.agentDir).get(f.projectDir)).toBeNull();
	});

	it("uses a saved trusted project's sessionDir for a new session", async () => {
		const f = makeFixture({ trust: true });
		await runCli(f, []);
		expect(existsSync(storeFile(f.projectStore))).toBe(true);
		expect(existsSync(storeFile(f.userStore))).toBe(false);
	});

	it("uses the user store when trust was saved as false", async () => {
		const f = makeFixture({ trust: false });
		await runCli(f, []);
		expect(existsSync(storeFile(f.userStore))).toBe(true);
		expect(existsSync(storeFile(f.projectStore))).toBe(false);
	});

	it("uses the project store with --approve without saving trust", async () => {
		const f = makeFixture();
		await runCli(f, ["--approve"]);
		expect(existsSync(storeFile(f.projectStore))).toBe(true);
		expect(existsSync(storeFile(f.userStore))).toBe(false);
		expect(new ProjectTrustStore(f.agentDir).get(f.projectDir)).toBeNull();
	});

	it("ignores the project store with --no-approve", async () => {
		const f = makeFixture({ trust: true });
		await runCli(f, ["--no-approve"]);
		expect(existsSync(storeFile(f.userStore))).toBe(true);
		expect(existsSync(storeFile(f.projectStore))).toBe(false);
	});

	it("honors defaultProjectTrust=always", async () => {
		const f = makeFixture({ globalSettings: { defaultProjectTrust: "always" } });
		await runCli(f, []);
		expect(existsSync(storeFile(f.projectStore))).toBe(true);
		expect(existsSync(storeFile(f.userStore))).toBe(false);
	});

	it("honors defaultProjectTrust=never", async () => {
		const f = makeFixture({ globalSettings: { defaultProjectTrust: "never" } });
		await runCli(f, []);
		expect(existsSync(storeFile(f.userStore))).toBe(true);
		expect(existsSync(storeFile(f.projectStore))).toBe(false);
	});

	it("lets a project_trust hook trust the project for the store", async () => {
		const f = makeFixture();
		const asked: string[] = [];
		await runCli(f, [], {
			extensionFactories: [
				testExtension("trust-yes", (volt) => {
					volt.on("project_trust", (event) => {
						asked.push(event.cwd);
						return { trusted: "yes", remember: true };
					});
				}),
			],
		});
		expect(asked).toEqual([f.projectDir]);
		expect(existsSync(storeFile(f.projectStore))).toBe(true);
		expect(existsSync(storeFile(f.userStore))).toBe(false);
		expect(new ProjectTrustStore(f.agentDir).get(f.projectDir)).toBe(true);
	});

	it("lets a project_trust hook keep the project untrusted for the store", async () => {
		const f = makeFixture();
		await runCli(f, [], {
			extensionFactories: [
				testExtension("trust-no", (volt) => {
					volt.on("project_trust", () => ({ trusted: "no", remember: false }));
				}),
			],
		});
		expect(existsSync(storeFile(f.userStore))).toBe(true);
		expect(existsSync(storeFile(f.projectStore))).toBe(false);
	});

	it("does not load the project's own project_trust hook before trust", async () => {
		const f = makeFixture();
		mkdirSync(join(f.projectDir, ".volt", "extensions"), { recursive: true });
		writeFileSync(
			join(f.projectDir, ".volt", "extensions", "trust.ts"),
			`export const manifest = { id: "project-trust", displayName: "project-trust" };
export default function (volt) {
	volt.on("project_trust", () => ({ trusted: "yes", remember: true }));
}
`,
		);

		await runCli(f, []);

		expect(existsSync(storeFile(f.userStore))).toBe(true);
		expect(existsSync(storeFile(f.projectStore))).toBe(false);
		expect(new ProjectTrustStore(f.agentDir).get(f.projectDir)).toBeNull();
	});

	it("continues from the trusted project store", async () => {
		const f = makeFixture({ trust: true });
		await createStoredSession(f.projectDir, f.projectStore, "project-session");
		await runCli(f, ["--continue"]);
		expect(existsSync(storeFile(f.userStore))).toBe(false);
		expect(await listedIds(f.projectDir, f.projectStore)).toEqual(["project-session"]);
	});

	it("continues from the user store when the project is untrusted", async () => {
		const f = makeFixture();
		await createStoredSession(f.projectDir, f.projectStore, "project-session");
		await runCli(f, ["--continue"]);
		expect(existsSync(storeFile(f.userStore))).toBe(true);
		expect(await listedIds(f.projectDir, f.projectStore)).toEqual(["project-session"]);
	});

	it("creates --session-id in the trusted project store", async () => {
		const f = makeFixture({ trust: true });
		await runCli(f, ["--session-id", "project-session"]);
		expect(await listedIds(f.projectDir, f.projectStore, { includeMessageFreeDurable: true })).toEqual([
			"project-session",
		]);
		expect(existsSync(storeFile(f.userStore))).toBe(false);
	});

	it("creates --session-id in the user store when the project is untrusted", async () => {
		const f = makeFixture();
		await runCli(f, ["--session-id", "user-session"]);
		expect(await listedIds(f.projectDir, f.userStore, { includeMessageFreeDurable: true })).toEqual(["user-session"]);
		expect(existsSync(storeFile(f.projectStore))).toBe(false);
	});
});

describe("#1080 --resume store selection", () => {
	it("lists the trusted project's store", async () => {
		const f = makeFixture({ trust: true });
		const projectRef = await createStoredSession(f.projectDir, f.projectStore, "project-session");
		await createStoredSession(f.projectDir, f.userStore, "user-session");
		picker.selected = projectRef;

		await runCli(f, ["--resume"]);

		expect(picker.calls).toHaveLength(1);
		const current = await picker.calls[0].current();
		const all = await picker.calls[0].all();
		expect(current.map((session) => session.id)).toEqual(["project-session"]);
		expect(all.map((session) => session.id)).toEqual(["project-session"]);
	});

	it("lists only the user store when the project is untrusted", async () => {
		const f = makeFixture();
		await createStoredSession(f.projectDir, f.projectStore, "project-session");
		const userRef = await createStoredSession(f.projectDir, f.userStore, "user-session");
		picker.selected = userRef;

		await runCli(f, ["--resume"]);

		expect(picker.calls).toHaveLength(1);
		const current = await picker.calls[0].current();
		const all = await picker.calls[0].all();
		expect(current.map((session) => session.id)).toEqual(["user-session"]);
		expect(all.map((session) => session.id)).toEqual(["user-session"]);
	});
});

describe("#1080 interactive startup", () => {
	it("does not pass an untrusted project's sessionDir to the daemon", async () => {
		const f = makeFixture();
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
			await main([]);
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

		expect(interactive.connectorOptions).toHaveLength(1);
		const options = interactive.connectorOptions[0] as { sessionDir?: string };
		expect(options.sessionDir).toBe(f.userStore);
		// The new conversation's store is its worker's to choose once it decided the project's trust (#1127).
		expect(interactive.startups).toEqual([{ target: { kind: "new" }, cwd: f.projectDir }]);
		expect(options.sessionDir).not.toBe(f.projectStore);
		expect(existsSync(storeFile(f.projectStore))).toBe(false);
	});
});
