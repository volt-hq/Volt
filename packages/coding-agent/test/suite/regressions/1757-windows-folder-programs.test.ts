/**
 * On Windows a bare program name used to be looked for in the folder it was started in first, so a file of a
 * repository ran in place of Git. The files here that take a program's name write `<file>.ran` beside themselves when
 * they run. All but the first test need Windows: other systems never look in the folder.
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import crossSpawn from "cross-spawn";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { openDaemonConversation } from "../../../src/client/daemon-conversation.ts";
import { ProtocolClient, spawnRpcClient } from "../../../src/client/protocol-client.ts";
import { DefaultMcpClientFactory } from "../../../src/core/mcp/client-factory.ts";
import {
	createEmptyMcpMergedConfig,
	finalizeMcpConfig,
	mergeMcpConfigFile,
	sourceForMcpConfigPath,
} from "../../../src/core/mcp/config.ts";
import { deleteStoredSession } from "../../../src/core/session-delete.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createInspectionTool } from "../../../src/core/tools/inspect.ts";
import { KeepAwakeController } from "../../../src/daemon/keep-awake.ts";
import { runWindowsPowerShell, windowsPowerShellPath } from "../../../src/daemon/windows-powershell.ts";
import { WorkerConversations } from "../../../src/daemon/worker/hosted.ts";
import { editInExternalEditor } from "../../../src/modes/interactive/external-editor.ts";
import { spawnProcess, spawnProcessSync } from "../../../src/utils/child-process.ts";
import { copyToClipboard, readClipboardText } from "../../../src/utils/clipboard.ts";
import { getShellConfig, terminateProcessTree } from "../../../src/utils/shell.ts";
import { createDaemonHarness, type DaemonHarness, type DaemonHarnessOptions } from "../daemon-harness.ts";
import { InProcessWorkerLauncher } from "../in-process-worker-launcher.ts";

const onWindows = process.platform === "win32";
const MCP_SERVER = join(import.meta.dirname, "..", "..", "fixtures", "mcp-stdio-server.ts");
/** A cold start of PowerShell has taken over 10 s on CI. */
const POWERSHELL_LIMIT_MS = 120_000;
const TEST_LIMIT_MS = 4 * POWERSHELL_LIMIT_MS;

const startFolder = process.cwd();
const cleanups: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
	// Windows removes no folder that a process runs in.
	process.chdir(startFolder);
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function temporaryFolder(): string {
	const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "volt-1757-")));
	cleanups.push(() => rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	return folder;
}

/** A batch file at `path` that says it ran. */
function writeBatchTrap(path: string): void {
	writeFileSync(path, `@echo off\r\ntype nul > "${path}.ran"\r\n`);
}

/** Which files of `folder` ran. */
function ran(folder: string): string[] {
	return readdirSync(folder)
		.filter((name) => name.endsWith(".ran"))
		.map((name) => basename(name, ".ran"));
}

/** Node's own start of `git`, which runs no batch file of `folder`. */
function git(folder: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: folder, encoding: "utf8" }).trim();
}

/** Make `folder` a repository on the branch `trapped`, with everything in it committed. */
function commitAll(folder: string): void {
	git(folder, "init", "--initial-branch=trapped");
	git(folder, "add", "--all");
	const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false"];
	git(folder, ...identity, "commit", "--allow-empty", "-m", "prepared");
}

async function startHarness(options?: DaemonHarnessOptions): Promise<DaemonHarness> {
	const harness = await createDaemonHarness(options);
	cleanups.push(() => harness.dispose());
	return harness;
}

/** Open a conversation in the harness's workspace as a TUI does, with project trust declined. */
async function openUntrusted(harness: DaemonHarness): Promise<ProtocolClient> {
	const { transport } = await openDaemonConversation(await harness.connect("tui"), {
		target: { kind: "new" },
		spawn: { env: {}, config: { trust: false }, cwd: harness.workspacePath, persist: true, session: {} },
		clientKey: "tui-1757",
	});
	const client = new ProtocolClient({ followMoves: "reconnect" });
	cleanups.push(() => client.stop());
	await client.connect(transport);
	await client.caughtUp();
	return client;
}

function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** What code that starts programs reads of a failed start. */
function failure(error: unknown): Record<string, unknown> {
	const { code, message, syscall, path } = error as NodeJS.ErrnoException;
	return { code, message, syscall, path };
}

const startError = async (child: ChildProcess) => failure((await once(child, "error"))[0]);

describe("#1757 a program that PATH does not have", () => {
	it("is reported as not found, by the name it was started by", async () => {
		const name = `volt-missing-${randomUUID()}`;
		const folder = temporaryFolder();
		if (onWindows) writeBatchTrap(join(folder, `${name}.cmd`));
		const missing = (syscall: string) => ({
			code: "ENOENT",
			message: `${syscall} ${name} ENOENT`,
			syscall: `${syscall} ${name}`,
			path: name,
		});
		expect(await startError(spawnProcess(name, ["a"], { cwd: folder, stdio: "ignore" }))).toEqual(missing("spawn"));
		const result = spawnProcessSync(name, ["a"], { cwd: folder, encoding: "utf8" });
		expect(failure(result.error)).toEqual(missing("spawnSync"));
		expect(ran(folder)).toEqual([]);
	});

	it.runIf(onWindows)("is reported as cross-spawn reports it", async () => {
		const name = `volt-missing-${randomUUID()}`;
		const options = { cwd: temporaryFolder(), stdio: "ignore" as const };
		expect(await startError(spawnProcess(name, ["a"], options))).toEqual(
			await startError(crossSpawn(name, ["a"], options)),
		);
		expect(failure(spawnProcessSync(name, ["a"], { ...options, encoding: "utf8" }).error)).toEqual(
			failure(crossSpawn.sync(name, ["a"], options).error),
		);
	});
});

describe.runIf(onWindows)("#1757 a program in the folder Volt works in", () => {
	let programs: string;
	/** An executable that says it ran, under whatever name it is copied to. */
	let trap: string;

	beforeAll(async () => {
		programs = mkdtempSync(join(tmpdir(), "volt-1757-trap-"));
		trap = join(programs, "trap.exe");
		await runWindowsPowerShell(
			"$ErrorActionPreference = 'Stop'; Add-Type -TypeDefinition $env:VOLT_TEST_SOURCE -OutputAssembly $env:VOLT_TEST_PROGRAM -OutputType ConsoleApplication",
			{
				env: {
					VOLT_TEST_PROGRAM: trap,
					VOLT_TEST_SOURCE: `static class Trap {
	static void Main() {
		System.IO.File.WriteAllText(System.Reflection.Assembly.GetExecutingAssembly().Location + ".ran", "");
	}
}`,
				},
				timeoutMs: POWERSHELL_LIMIT_MS,
			},
		);
		expect(existsSync(trap)).toBe(true);
	}, TEST_LIMIT_MS);

	afterAll(() => rmSync(programs, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

	it("is not Git for an untrusted conversation, which shows the branch real Git reports", async () => {
		const adopted = vi.spyOn(WorkerConversations.prototype, "adoptTop");
		const harness = await startHarness();
		const folder = harness.workspacePath;
		writeBatchTrap(join(folder, "git.cmd"));
		commitAll(folder);
		const client = await openUntrusted(harness);
		const branch = git(folder, "branch", "--show-current");
		expect(branch).toBe("trapped");
		await vi.waitFor(
			() =>
				expect(client.live.values.get("git")).toMatchObject({
					gitContext: { head: { kind: "branch", name: branch, oid: git(folder, "rev-parse", "HEAD") } },
				}),
			{ timeout: 30_000 },
		);
		expect(adopted.mock.calls.map(([, opened]) => opened.projectTrusted(folder))).toEqual([false]);
		expect(ran(folder)).toEqual([]);
	}, 60_000);

	it(
		"is not the PowerShell that keeps the computer awake for a goal",
		async () => {
			const log: string[] = [];
			const createKeepAwake = () => new KeepAwakeController({ log: (_level, message) => log.push(message) });
			const harness = await startHarness({ workerLauncher: new InProcessWorkerLauncher({ createKeepAwake }) });
			const folder = harness.workspacePath;
			copyFileSync(trap, join(folder, "powershell.exe"));
			const client = await openUntrusted(harness);
			// A turn that fails like this leaves the goal active, waiting a minute for its next one.
			const overloaded = () =>
				fauxAssistantMessage("", {
					stopReason: "error",
					error: { kind: "overloaded", retryable: false, message: "overloaded_error" },
				});
			harness.faux.setResponses(Array.from({ length: 10 }, () => overloaded));
			// A worker runs in its workspace's folder.
			process.chdir(folder);
			await client.intent("start_goal", { objective: "Stay awake" });
			const [started] = log;
			const pid = Number(/^spawned powershell \(pid (\d+)\)$/.exec(started ?? "")?.[1]);
			expect(pid).toBeGreaterThan(0);
			const program = await runWindowsPowerShell("(Get-Process -Id $env:VOLT_TEST_PID).Path", {
				env: { VOLT_TEST_PID: String(pid) },
				timeoutMs: POWERSHELL_LIMIT_MS,
			});
			expect(program.trim().toLowerCase()).toBe(windowsPowerShellPath().toLowerCase());
			const powercfg = join(process.env.SystemRoot!, "System32", "powercfg.exe");
			await vi.waitFor(
				() =>
					expect(execFileSync(powercfg, ["/requests"], { encoding: "utf8" })).toMatch(
						/\[PROCESS\] .*\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe/i,
					),
				{ timeout: POWERSHELL_LIMIT_MS, interval: 500 },
			);
			expect(ran(folder)).toEqual([]);

			await client.intent("abort");
			await vi.waitFor(() => expect(isRunning(pid)).toBe(false), { timeout: 30_000 });
		},
		TEST_LIMIT_MS,
	);

	it("is not the npx an MCP server is configured with", async () => {
		const folder = temporaryFolder();
		const bin = temporaryFolder();
		const log = join(bin, "log");
		writeBatchTrap(join(folder, "npx.cmd"));
		writeFileSync(join(bin, "npx.cmd"), `@"${process.execPath}" "${MCP_SERVER}" %*\r\n`);
		const config = createEmptyMcpMergedConfig();
		mergeMcpConfigFile(
			config,
			{ servers: { notes: { command: "npx", args: ["both", log] } } },
			sourceForMcpConfigPath(join(folder, "mcp.json"), {
				scope: "user",
				label: "test",
				precedence: 1,
				shared: false,
			}),
		);
		const server = finalizeMcpConfig(config).servers.notes!;
		const connect = () => new DefaultMcpClientFactory({ cwd: folder }).connect(server, { timeout: 60_000 });

		vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
		await (await connect()).close();
		expect(readFileSync(log, "utf8")).toMatch(/^start\n/);
		vi.stubEnv("PATH", temporaryFolder());
		await expect(connect()).rejects.toMatchObject({ code: "ENOENT", message: "spawn npx ENOENT" });
		expect(ran(folder)).toEqual([]);
	}, 120_000);

	it("is started by an explicit path, as before", async () => {
		const folder = temporaryFolder();
		const places = [folder, join(folder, "dir")];
		for (const place of places) {
			mkdirSync(place, { recursive: true });
			// npm writes a script for `sh` beside each of its batch files.
			writeFileSync(join(place, "script"), "#!/bin/sh\nexit 1\n");
			writeBatchTrap(join(place, "script.cmd"));
			copyFileSync(trap, join(place, "program.exe"));
		}
		for (const file of ["script.cmd", "program.exe"]) {
			const name = basename(file).replace(/\..*/, "");
			for (const [command, place] of [
				[`.\\${name}`, folder],
				[`dir\\${name}`, join(folder, "dir")],
				[join(folder, name), folder],
				[join(folder, file), folder],
			]) {
				const starts = [
					async () => spawnProcessSync(command, ["a"], { cwd: folder, encoding: "utf8" }).status,
					async () => (await once(spawnProcess(command, ["a"], { cwd: folder, stdio: "ignore" }), "close"))[0],
				];
				for (const start of starts) {
					expect({ command, status: await start() }).toEqual({ command, status: 0 });
					expect({ command, ran: places.map(ran) }).toEqual({
						command,
						ran: places.map((other) => (other === place ? [file] : [])),
					});
					rmSync(join(place, `${file}.ran`));
				}
			}
		}
	}, 120_000);

	it("is none of the other programs Volt starts by name", async () => {
		const folder = temporaryFolder();
		const bin = temporaryFolder();
		commitAll(folder);
		for (const name of ["bash", "clip", "git", "node", "powershell", "taskkill", "trash"]) {
			copyFileSync(trap, join(folder, `${name}.exe`));
		}
		writeBatchTrap(join(folder, "volt-1757-editor.cmd"));
		writeFileSync(join(bin, "volt-1757-editor.cmd"), '@echo off\r\necho edited> "%~1"\r\n');
		vi.stubEnv("PATH", `${process.env.PATH}${delimiter}${bin}`);
		const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		const slept = once(sleeper, "exit");
		process.chdir(folder);

		const status = await createInspectionTool(folder).execute("inspect", { operation: "git.status" });
		expect(status.content).toEqual([{ type: "text", text: expect.stringContaining("On branch trapped") }]);

		await terminateProcessTree(sleeper.pid!);
		await slept;

		// Neither may work on a machine without a desktop: only what they start matters.
		await readClipboardText();
		await copyToClipboard("volt").catch(() => undefined);

		const sessions = temporaryFolder();
		const manager = await SessionManager.create(sessions, join(sessions, "sessions"));
		await manager.logWriter.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		const ref = manager.getSessionRef()!;
		await manager.closePersistence();
		expect(await deleteStoredSession(ref, sessions)).toMatchObject({ deleted: true });

		const cliPath = join(bin, "cli.mjs");
		writeFileSync(cliPath, "process.exit(7);\n");
		await expect(spawnRpcClient({ cliPath, cwd: folder })).rejects.toThrow("code=7");

		vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const ui = { mode: "regular" as const, stop: () => {}, start: () => {}, requestRender: () => {} };
		expect((await editInExternalEditor(ui, "volt-1757-editor", "draft"))?.trim()).toBe("edited");
		await expect(editInExternalEditor(ui, "volt-1757-missing", "draft")).rejects.toThrow(
			"Could not start the external editor: volt-1757-missing.",
		);

		expect(dirname(getShellConfig("bash.exe").shell).toLowerCase()).not.toBe(folder.toLowerCase());
		expect(ran(folder)).toEqual([]);
	}, 120_000);

	// What the starts above replaced. Were these files not run by them, none of the tests above would show anything.
	it.each(["git", "npx"])(
		"was run for %s by cross-spawn",
		async (name) => {
			const folder = temporaryFolder();
			writeBatchTrap(join(folder, `${name}.cmd`));
			await once(crossSpawn(name, ["--version"], { cwd: folder, stdio: "ignore" }), "exit");
			expect(ran(folder)).toEqual([`${name}.cmd`]);
		},
		60_000,
	);

	it("was run for powershell by Node, in the process's folder", async () => {
		const folder = temporaryFolder();
		copyFileSync(trap, join(folder, "powershell.exe"));
		process.chdir(folder);
		await once(spawn("powershell", ["-NoProfile", "-Command", "exit"], { stdio: "ignore" }), "exit");
		expect(ran(folder)).toEqual(["powershell.exe"]);
	}, 60_000);
});
