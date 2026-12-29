/**
 * #1843: Volt started with a conversation it cannot open says why in one line
 * and exits with 1, in a terminal and with `-p`, `--mode json` and
 * `--mode rpc`. It stores no conversation and starts no daemon for it.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { ProcessTerminal } from "@hansjm10/volt-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../../../src/cli/args.ts";
import { ENV_AGENT_DIR, ENV_SESSION_DIR } from "../../../src/config.ts";
import {
	CURRENT_SESSION_SNAPSHOT_VERSION,
	CURRENT_SESSION_VERSION,
	getDefaultSessionDirPath,
	SessionManager,
} from "../../../src/core/session-manager.ts";
import { SESSION_STORE_DATABASE_FILENAME } from "../../../src/core/session-store/index.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { runInteractive } from "../../../src/main-interactive.ts";
import { DaemonConnector } from "../../../src/modes/interactive/daemon-connector.ts";
import { runInTerminalView } from "../../../src/modes/interactive/terminal-host.ts";
import { createCliDirs, runCli } from "../../cli-process.ts";

const CLI_TIMEOUT_MS = 60_000;

type CliDirs = ReturnType<typeof createCliDirs>;

const missingFile = {
	name: "a missing file",
	create: (_path: string) => {},
	reason: (path: string) => `File not found: ${path}`,
};

const inputs = [
	missingFile,
	{
		name: "an empty file",
		create: (path: string) => writeFileSync(path, ""),
		reason: (path: string) => `Cannot import ${path}: the file is empty`,
	},
	{
		name: "a file with other text",
		create: (path: string) => writeFileSync(path, "not json\n"),
		reason: (path: string) => `Cannot import ${path}: Session snapshot JSONL is malformed at committed line 1`,
	},
	{
		name: "JSON that is no session",
		create: (path: string) => writeFileSync(path, '{"hello":"world"}\n'),
		reason: (path: string) => `Cannot import ${path}: it is not a session exported by Volt`,
	},
	{
		name: "a folder",
		create: (path: string) => mkdirSync(path),
		reason: (path: string) => `Cannot import ${path}: Refusing to use non-regular private file: ${path}`,
	},
	{
		name: "a session file of another version",
		create: (path: string) =>
			writeFileSync(
				path,
				`${JSON.stringify({
					type: "session",
					version: CURRENT_SESSION_VERSION + 1,
					snapshotVersion: CURRENT_SESSION_SNAPSHOT_VERSION,
					id: "another-version",
					timestamp: "2026-12-26T00:00:00.000Z",
					cwd: "/tmp",
				})}\n`,
			),
		reason: (path: string) =>
			`Cannot import ${path}: Session snapshot entry version must be ${CURRENT_SESSION_VERSION}`,
	},
];

/** What `--session-dir` names, by what is wrong with it. */
const stores = [
	{ name: "is a file", create: (path: string) => writeFileSync(path, "hello\n") },
	{
		name: "holds a damaged database",
		create: (path: string) => {
			mkdirSync(path);
			writeFileSync(join(path, SESSION_STORE_DATABASE_FILENAME), "hello\n");
		},
	},
];

let previousExitCode: typeof process.exitCode;

beforeEach(() => {
	previousExitCode = process.exitCode;
	process.exitCode = undefined;
	vi.stubEnv(ENV_SESSION_DIR, undefined);
	// Should a start get as far as its worker after all, it fails instead of starting a daemon.
	vi.spyOn(DaemonConnector.prototype, "start").mockImplementation(() => {
		throw new Error("The conversation was opened in a daemon worker");
	});
});

afterEach(() => {
	process.exitCode = previousExitCode;
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

/** Start Volt in the project as a terminal does. */
function runTerminal(dirs: CliDirs, args: string[]): Promise<void> {
	vi.stubEnv(ENV_AGENT_DIR, dirs.agentDir);
	return runInteractive(
		parseArgs(args),
		{
			cwd: dirs.projectDir,
			agentDir: dirs.agentDir,
			startupSettingsManager: SettingsManager.inMemory(),
			requestedProfile: undefined,
			requestedSessionName: undefined,
			extensionFactories: undefined,
		},
		undefined,
	);
}

/** Start Volt as a terminal does, for the one line it prints before it exits with 1. */
async function terminalError(dirs: CliDirs, args: string[]): Promise<string> {
	const print = vi.spyOn(console, "error").mockImplementation(() => {});
	await runTerminal(dirs, args);
	expect(process.exitCode).toBe(1);
	expect(DaemonConnector.prototype.start).not.toHaveBeenCalled();
	expect(print).toHaveBeenCalledOnce();
	return stripVTControlCharacters(String(print.mock.calls[0]![0]));
}

/** Run Volt without a terminal, for what it prints on stderr before it exits with 1. */
async function cliError(dirs: CliDirs, args: string[]): Promise<string> {
	const result = await runCli(args, { dirs, captureStdout: true });
	expect(result.stdout).toBe("");
	expect(result.code).toBe(1);
	return stripVTControlCharacters(result.stderr);
}

function expectNothingStored(dirs: CliDirs): void {
	expect(existsSync(join(getDefaultSessionDirPath(dirs.agentDir), SESSION_STORE_DATABASE_FILENAME))).toBe(false);
}

describe.each(["--session", "--fork"])("#1843 %s with a file that cannot be imported", (option) => {
	it.each(inputs)("says in a terminal what is wrong with $name", async ({ create, reason }) => {
		const dirs = createCliDirs();
		const path = join(dirs.projectDir, "nowhere.jsonl");
		create(path);

		expect(await terminalError(dirs, [option, "nowhere.jsonl"])).toBe(`Error: ${reason(path)}`);
		expectNothingStored(dirs);
	});

	it("says with -p what is wrong with each", { timeout: CLI_TIMEOUT_MS }, async () => {
		const runs = inputs.map(({ create, reason }) => {
			const dirs = createCliDirs();
			const path = join(dirs.projectDir, "nowhere.jsonl");
			create(path);
			return { dirs, path, line: `Error: ${reason(path)}\n` };
		});

		const printed = await Promise.all(runs.map(({ dirs, path }) => cliError(dirs, ["-p", option, path, "hi"])));

		expect(printed).toEqual(runs.map(({ line }) => line));
		for (const { dirs } of runs) expectNothingStored(dirs);
	});
});

it.each(["json", "rpc"])(
	"#1843 --mode %s says on stderr that the file is missing",
	{ timeout: CLI_TIMEOUT_MS },
	async (mode) => {
		const dirs = createCliDirs();
		const path = join(dirs.projectDir, "nowhere.jsonl");

		expect(await cliError(dirs, ["--mode", mode, "--session", path])).toBe(`Error: ${missingFile.reason(path)}\n`);
		expectNothingStored(dirs);
	},
);

it("#1843 says so in a terminal opened by the native launcher", async () => {
	const dirs = createCliDirs();
	const output = Object.assign(new PassThrough(), { columns: 80, rows: 24 });
	const finish = vi.fn();
	const view = {
		terminal: new ProcessTerminal({ input: new PassThrough(), output }),
		env: {},
		disconnected: new AbortController().signal,
		finish,
		finished: Promise.resolve(),
		foreground: async () => "failed" as const,
	};

	await runInTerminalView(view, () => runTerminal(dirs, ["--session", "nowhere.jsonl"]));

	expect(stripVTControlCharacters(String(output.read()))).toBe(
		`Error: ${missingFile.reason(join(dirs.projectDir, "nowhere.jsonl"))}\r\n`,
	);
	expect(finish.mock.calls).toEqual([[1]]);
	expect(DaemonConnector.prototype.start).not.toHaveBeenCalled();
});

describe.each(stores)("#1843 -c with a --session-dir that $name", ({ create }) => {
	it("says so in one line in a terminal", async () => {
		const dirs = createCliDirs();
		create(dirs.sessionDir);

		expect(await terminalError(dirs, ["-c", "--session-dir", dirs.sessionDir])).toMatch(/^Error: [^\r\n]+$/);
	});

	it("says so in one line with -p", { timeout: CLI_TIMEOUT_MS }, async () => {
		const dirs = createCliDirs();
		create(dirs.sessionDir);

		expect(await cliError(dirs, ["-p", "-c", "--session-dir", dirs.sessionDir, "hi"])).toMatch(/^Error: [^\r\n]+\n$/);
	});
});

it("#1843 says why the default store cannot be read for a full ID", { timeout: CLI_TIMEOUT_MS }, async () => {
	const dirs = createCliDirs();
	const storeDir = getDefaultSessionDirPath(dirs.agentDir);
	mkdirSync(storeDir, { recursive: true });
	const database = new DatabaseSync(join(storeDir, SESSION_STORE_DATABASE_FILENAME));
	database.exec("PRAGMA user_version = 99");
	database.close();

	expect(await cliError(dirs, ["-p", "--session", "019b5a00-0000-7000-8000-000000000000", "hi"])).toBe(
		"Error: Session store schema version 99 is unsupported\n",
	);
});

it(
	"#1843 explains an open conversation in print, JSON and RPC and keeps the unknown ID error",
	{ timeout: CLI_TIMEOUT_MS },
	async () => {
		const dirs = createCliDirs();
		const manager = await SessionManager.create(dirs.projectDir, getDefaultSessionDirPath(dirs.agentDir));
		try {
			await manager.logWriter.appendMessage({ role: "user", content: "continue me", timestamp: Date.now() });
			const id = manager.getSessionId();
			const expected =
				`Error: Session ${id} is open in another Volt process. Retry once that process closes the session. ` +
				`If this is an interactive conversation, run volt --session ${id} to continue now, or select it in volt -r if listed. ` +
				"Use the session's original working directory and the same --session-dir if you set one. " +
				"Quitting or switching sessions only detaches your terminal. " +
				"By default, the worker keeps the session open for 30 minutes after everyone leaves and all work ends. " +
				"The lock does not prevent listing, searching, or exporting sessions.\n";
			for (const args of [
				["-c", "-p", "hi"],
				["-p", "--session", id, "hi"],
				["--mode", "json", "--session", id, "hi"],
				["--mode", "rpc", "--session", id],
			]) {
				expect(await cliError(dirs, args), args.join(" ")).toBe(expected);
			}
			expect(await cliError(dirs, ["-p", "--session", "missing-id", "hi"])).toBe(
				"No session found matching 'missing-id'\n",
			);
		} finally {
			await manager.closePersistence();
		}
	},
);

it.each([
	["draft", "--session"],
	["task.jsonl", "--session-id"],
])("#2034 suggests an exact ID for the unlisted session %s", { timeout: CLI_TIMEOUT_MS }, async (id, option) => {
	const dirs = createCliDirs();
	const manager = await SessionManager.create(dirs.projectDir, dirs.sessionDir, { id });
	try {
		expect(await SessionManager.list(dirs.projectDir, dirs.sessionDir)).toEqual([]);
		const error = await cliError(dirs, ["-p", "--session-dir", dirs.sessionDir, option, id, "hi"]);
		expect(error).toContain(
			`run volt ${option} ${id} to continue now, or select it in volt -r if listed. ` +
				"Use the session's original working directory and the same --session-dir if you set one.",
		);
		expect(error).toContain("The lock does not prevent listing, searching, or exporting sessions.");
	} finally {
		await manager.closePersistence();
	}
});
