/**
 * #1851: where standard input is no terminal, Volt asks nothing at startup. A
 * conversation of another folder and `-r` end with one line that says how to go
 * on and exit code 1, and what is piped in is not taken as an answer.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_SESSION_DIR } from "../../../src/config.ts";
import { getDefaultSessionDirPath, type SessionInfo, SessionManager } from "../../../src/core/session-manager.ts";
import { createCliDirs, runCli } from "../../cli-process.ts";

const CLI_TIMEOUT_MS = 60_000;
const SESSION_ID = "019b5a00-0000-7000-8000-000000001851";

type CliDirs = ReturnType<typeof createCliDirs>;

beforeEach(() => {
	vi.stubEnv(ENV_SESSION_DIR, undefined);
});

afterEach(() => {
	vi.unstubAllEnvs();
});

function listStored(dirs: CliDirs): Promise<SessionInfo[]> {
	return SessionManager.listAll(getDefaultSessionDirPath(dirs.agentDir), undefined, {
		includeMessageFreeDurable: true,
	});
}

/** Store one conversation of a folder other than the one Volt runs in. */
async function storeElsewhere(dirs: CliDirs): Promise<{ stored: SessionInfo[]; line: string }> {
	const elsewhere = join(dirs.root, "elsewhere");
	mkdirSync(elsewhere);
	const manager = await SessionManager.create(elsewhere, getDefaultSessionDirPath(dirs.agentDir), { id: SESSION_ID });
	await manager.logWriter.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
	await manager.closePersistence();
	const stored = await listStored(dirs);
	expect(stored.map(({ id, messageCount }) => ({ id, messageCount }))).toEqual([{ id: SESSION_ID, messageCount: 1 }]);
	return {
		stored,
		line: `Error: Session '${SESSION_ID}' is stored for another directory (${stored[0]!.cwd}); run Volt there to continue it, or use --fork ${SESSION_ID} to copy it here\n`,
	};
}

/** Run Volt without a terminal, for all it prints and its exit code. */
async function runWithoutTerminal(dirs: CliDirs, args: string[], input?: string) {
	const { code, stdout, stderr } = await runCli(args, { dirs, captureStdout: true, input });
	return { code, stdout, stderr: stripVTControlCharacters(stderr) };
}

describe.each([
	{ mode: "-p", args: ["-p", "--session", SESSION_ID, "go on"] },
	{ mode: "--mode json", args: ["--mode", "json", "--session", SESSION_ID, "go on"] },
	{ mode: "--mode rpc", args: ["--mode", "rpc", "--session", SESSION_ID] },
])("#1851 $mode with a conversation of another folder", ({ args }) => {
	it.each([
		{ name: "no input", input: undefined },
		{ name: "y piped in", input: "y\n" },
	])("says where it is stored and stores nothing, with $name", { timeout: CLI_TIMEOUT_MS }, async ({ input }) => {
		const dirs = createCliDirs();
		const { stored, line } = await storeElsewhere(dirs);

		expect(await runWithoutTerminal(dirs, args, input)).toEqual({ code: 1, stdout: "", stderr: line });
		expect(await listStored(dirs)).toEqual(stored);
	});
});

it("#1851 names the whole ID for a partial one", { timeout: CLI_TIMEOUT_MS }, async () => {
	const dirs = createCliDirs();
	const { line } = await storeElsewhere(dirs);

	expect(await runWithoutTerminal(dirs, ["-p", "--session", SESSION_ID.slice(0, 13), "go on"])).toEqual({
		code: 1,
		stdout: "",
		stderr: line,
	});
});

it("#1851 -r says that it needs a terminal and draws no picker", { timeout: CLI_TIMEOUT_MS }, async () => {
	expect(await runWithoutTerminal(createCliDirs(), ["-r", "-p", "go on"])).toEqual({
		code: 1,
		stdout: "",
		stderr:
			"Error: Picking a session needs a terminal; use --session <id> to continue one, or -c for the latest one of this directory\n",
	});
});
