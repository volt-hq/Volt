/**
 * PowerShell 7 puts its own module folders first in `PSModulePath`, and every program started from it inherits that.
 * Windows PowerShell 5.1 then finds those modules before its own, so Volt starts it without the variable (#1766).
 *
 * The first cases run everywhere, with every process faked. Those of the script that keeps the computer awake need a
 * real PowerShell, of either kind. The last ones run on Windows, from an environment as PowerShell 7 hands it on.
 */

import type * as NodeChildProcess from "node:child_process";
import { type ChildProcess, execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type * as NodeOs from "node:os";
import { platform, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import crossSpawn from "cross-spawn";
import { afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type * as Config from "../../../src/config.ts";
import { getBinDir } from "../../../src/config.ts";
import type { WorkerSpawnSpec } from "../../../src/daemon/control-protocol.ts";
import { KeepAwakeController, type KeepAwakeStatus } from "../../../src/daemon/keep-awake.ts";
import { verifyPidfileProcess } from "../../../src/daemon/process-identity.ts";
import {
	runWindowsPowerShell,
	windowsPowerShellEnvironment,
	windowsPowerShellPath,
} from "../../../src/daemon/windows-powershell.ts";
import { copyToClipboard, readClipboardText } from "../../../src/utils/clipboard.ts";
import { readClipboardImage } from "../../../src/utils/clipboard-image.ts";
import { conversationEnvironment, withConversationEnvironment } from "../../../src/utils/conversation-environment.ts";
import { getShellEnv } from "../../../src/utils/shell.ts";
import { ensureTool } from "../../../src/utils/tools-manager.ts";
import { killStarted, processIsAlive } from "../../utilities/process-tree.ts";

vi.mock("node:child_process", async (importOriginal) => {
	const original = await importOriginal<typeof NodeChildProcess>();
	return {
		...original,
		execFile: vi.fn(original.execFile),
		spawn: vi.fn(original.spawn),
		spawnSync: vi.fn(original.spawnSync),
	};
});
vi.mock("cross-spawn", async (importOriginal) => {
	const { default: original } = await importOriginal<{ default: typeof crossSpawn }>();
	return { default: Object.assign(vi.fn(original), { sync: vi.fn(original.sync) }) };
});
vi.mock("node:os", async (importOriginal) => {
	const original = await importOriginal<typeof NodeOs>();
	return { ...original, platform: vi.fn(original.platform) };
});
// The other test files share the folder of managed tools, and must not find an `rg` in it.
vi.mock("../../../src/config.ts", async (importOriginal) => {
	const original = await importOriginal<typeof Config>();
	return { ...original, getBinDir: () => join(original.getAgentDir(), "bin-1766") };
});

const onWindows = process.platform === "win32";
/** A cold start of PowerShell has taken over 10 s on CI. */
const POWERSHELL_LIMIT_MS = 120_000;
const TEST_LIMIT_MS = 4 * POWERSHELL_LIMIT_MS;

const cleanups: Array<() => Promise<unknown> | unknown> = [];
/** Processes to end after the test. */
const startedPids: number[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	killStarted(startedPids);
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.resetAllMocks();
	rmSync(getBinDir(), { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** Have `ensureTool` download `archive`. */
function stubDownload(archive: ConstructorParameters<typeof Response>[0]): void {
	vi.stubEnv("VOLT_OFFLINE", undefined);
	vi.stubGlobal("fetch", async (url: string) =>
		url.startsWith("https://api.github.com/") ? Response.json({ tag_name: "15.0.0" }) : new Response(archive),
	);
}

const isModulePath = (name: string) => name.toLowerCase() === "psmodulepath";

describe("#1766 a start of Windows PowerShell", () => {
	const MODULES = join(resolve("PowerShell"), "7", "Modules");
	// On Windows these are one variable, and stubbing it twice would leave the first stub behind.
	const NAMES = onWindows ? ["PSModulePath"] : ["PSModulePath", "PSMODULEPATH"];
	const TERMINAL = { WT_SESSION: "terminal-1766" };

	beforeEach(() => {
		vi.mocked(platform).mockReturnValue("win32");
		if (!onWindows) vi.stubEnv("SystemRoot", resolve("Windows"));
		for (const name of NAMES) vi.stubEnv(name, MODULES);
	});

	const isPowerShell = (program: string) => /(?:^|[\\/])powershell\.exe$/i.test(program);

	/** Stand in for every process: a PowerShell writes what `powerShell` returns and ends, any other program is missing. */
	function fakeProcesses(powerShell: (args: readonly string[]) => string): void {
		const answer = (program: string, args: readonly string[]) =>
			isPowerShell(program)
				? { error: undefined, status: 0, stdout: powerShell(args) }
				: {
						error: Object.assign(new Error(`${program} is missing`), { code: "ENOENT" }),
						status: null,
						stdout: "",
					};
		for (const start of [spawnSync, crossSpawn.sync]) (start as unknown as Mock).mockImplementation(answer);
		for (const start of [spawn, crossSpawn]) {
			(start as unknown as Mock).mockImplementation((program: string, args: readonly string[]) => {
				const { status, stdout } = answer(program, args);
				const child = Object.assign(new EventEmitter(), { pid: 1, stdout: new EventEmitter(), unref: () => {} });
				queueMicrotask(() => {
					child.stdout.emit("data", Buffer.from(stdout));
					child.emit("close", status);
				});
				return child as unknown as ChildProcess;
			});
		}
		(execFile as unknown as Mock).mockImplementation(
			(program: string, args: readonly string[], _options: unknown, callback: (...result: unknown[]) => void) => {
				const { error, stdout } = answer(program, args);
				queueMicrotask(() => callback(error ?? null, stdout, ""));
				return {};
			},
		);
	}

	/** The environment of each PowerShell that was started. */
	function powerShellEnvironments(): NodeJS.ProcessEnv[] {
		return [execFile, spawn, spawnSync, crossSpawn, crossSpawn.sync]
			.flatMap((start) => (start as unknown as Mock).mock.calls)
			.filter(([program]) => isPowerShell(program))
			.map(([, , options]) => ({ ...(options.env ?? process.env) }));
	}

	interface Start {
		purpose: string;
		run: () => unknown;
		/** What the faked PowerShell does, and what it writes. */
		powerShell: (args: readonly string[]) => string;
		result: unknown;
		/** What this PowerShell gets on top of Volt's own environment. */
		added: Record<string, string>;
	}

	const starts: Start[] = [
		{
			purpose: "to run one of the daemon's scripts",
			run: () => runWindowsPowerShell("a script", { env: { VOLT_TEST_VALUE: "given" }, timeoutMs: 1_000 }),
			powerShell: () => "written",
			result: "written",
			added: { VOLT_TEST_VALUE: "given" },
		},
		{
			purpose: "to keep the computer awake",
			run: () => new KeepAwakeController({ platform: "win32" }).setEnabled(true).state,
			powerShell: () => "",
			result: "active",
			added: {},
		},
		{
			purpose: "to read an image from the clipboard",
			run: () => readClipboardImage({ platform: "win32", env: {}, nativeWindowsReader: null }),
			powerShell: () => "empty",
			result: null,
			added: {},
		},
		{
			purpose: "to read text from the clipboard",
			run: () => readClipboardText(),
			powerShell: () => "copied",
			result: "copied",
			added: {},
		},
		{
			purpose: "to check a running process",
			run: () => verifyPidfileProcess({ pid: process.pid, startedAtMs: 1_000 }, { platform: "win32" }),
			powerShell: () => JSON.stringify({ startMs: 1_000, commandLine: "node cli.js daemon run --foreground" }),
			result: "match",
			added: TERMINAL,
		},
		{
			purpose: "to unpack a tool that tar cannot",
			run: () => {
				stubDownload("an archive");
				return ensureTool("rg", true);
			},
			powerShell: (args) => {
				writeFileSync(join(args.at(-1)!, "rg.exe"), "");
				return "";
			},
			result: join(getBinDir(), "rg.exe"),
			added: TERMINAL,
		},
	];

	it.each(starts)("$purpose leaves out PSModulePath and nothing else", async ({ run, powerShell, result, added }) => {
		fakeProcesses(powerShell);
		const spec = { origin: "tui", terminalEnv: TERMINAL } as WorkerSpawnSpec;
		await withConversationEnvironment(spec, async () => {
			expect(await run()).toEqual(result);
			const inherited = Object.entries(process.env).filter(([name]) => !isModulePath(name));
			expect(powerShellEnvironments()).toEqual([{ ...Object.fromEntries(inherited), ...added }]);
			// Volt itself keeps it, and so do the commands it runs for the user.
			for (const environment of [process.env, conversationEnvironment(), getShellEnv()]) {
				const kept = Object.entries(environment).filter(([name]) => isModulePath(name));
				expect(kept.map(([, value]) => value)).toEqual(NAMES.map(() => MODULES));
			}
		});
	});
});

const hasPowerShell =
	onWindows || (process.env.PATH ?? "").split(delimiter).some((folder) => existsSync(join(folder, "pwsh")));

describe.runIf(hasPowerShell)("#1766 the script that keeps the computer awake", () => {
	/** Have the script call `body` in place of Windows. */
	const inPlaceOfWindows = (body: string) =>
		`Add-Type -TypeDefinition 'namespace Volt { public static class KeepAwake { public static uint SetThreadExecutionState(uint flags) { ${body} } } }'; function Add-Type {};`;

	// None of these may `throw` in PowerShell: that ends a script whatever its $ErrorActionPreference is.
	it.each([
		{ step: "Add-Type", prelude: "function Add-Type { Write-Error 'refused' };" },
		{
			step: "the call to SetThreadExecutionState",
			prelude: inPlaceOfWindows("throw new System.InvalidOperationException();"),
		},
		{
			step: "Start-Sleep",
			prelude: `${inPlaceOfWindows("return 1;")} function Start-Sleep { Write-Error 'refused' };`,
		},
	])(
		"ends when $step fails, which is reported and tried again",
		async ({ prelude }) => {
			if (!onWindows) vi.stubEnv("SystemRoot", resolve("Windows"));
			const log: string[] = [];
			const statuses: KeepAwakeStatus[] = [];
			const startWithPrelude = (program: string, args: string[], options: NodeChildProcess.SpawnOptions) => {
				const child = spawn(
					onWindows ? program : "pwsh",
					[...args.slice(0, -1), `${prelude} ${args.at(-1)}`],
					options,
				);
				if (child.pid !== undefined) startedPids.push(child.pid);
				return child;
			};
			const controller = new KeepAwakeController({
				platform: "win32",
				spawn: startWithPrelude as typeof spawn,
				retryBackoffMs: [10],
				log: (_level, message) => log.push(message),
				onStatusChanged: (status) => statuses.push(status),
			});
			cleanups.push(() => controller.shutdown());
			controller.setEnabled(true);

			await vi.waitFor(() => expect(statuses.length).toBeGreaterThanOrEqual(3), { timeout: POWERSHELL_LIMIT_MS });
			const active = { enabled: true, state: "active", method: "powershell" };
			expect(statuses.slice(0, 3)).toEqual([
				active,
				{ ...active, state: "degraded", reason: "powershell exited" },
				active,
			]);
			const started = expect.stringMatching(/^spawned powershell \(pid \d+\)$/);
			expect(log.slice(0, 3)).toEqual([started, "powershell exited (code 1, signal null)", started]);
		},
		TEST_LIMIT_MS,
	);
});

describe.runIf(onWindows)("#1766 Volt that was started from PowerShell 7", () => {
	let modulePath: string;

	beforeAll(() => {
		modulePath = execFileSync(
			"pwsh.exe",
			["-NoProfile", "-NonInteractive", "-Command", "[Console]::Out.Write($env:PSModulePath)"],
			{ encoding: "utf8" },
		);
	}, POWERSHELL_LIMIT_MS);

	beforeEach(() => {
		vi.stubEnv("PSModulePath", modulePath);
	});

	/** Run a script of this test, which works with or without the change. */
	const runScript = (script: string, env: Record<string, string> = {}) =>
		runWindowsPowerShell(`$ErrorActionPreference = 'Stop'; ${script}`, { env, timeoutMs: POWERSHELL_LIMIT_MS });

	// Most commands of these modules, `Add-Type` among them, are in a DLL that Windows PowerShell has too, and work even
	// here. It has `Get-FileHash` only in the script of its own module: with the inherited value it finds the module of
	// PowerShell 7 instead and misses the command, and without the variable it has it.
	it(
		"has an environment in which Windows PowerShell misses a command of its own, unless PSModulePath is left out",
		() => {
			const script = "$ErrorActionPreference = 'Stop'; Get-FileHash -LiteralPath $PSHOME\\powershell.exe";
			const hashFile = (env: NodeJS.ProcessEnv) =>
				spawnSync(windowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-Command", script], {
					env,
					encoding: "utf8",
					timeout: POWERSHELL_LIMIT_MS,
				});
			expect(hashFile(process.env)).toMatchObject({
				status: 1,
				stderr: expect.stringContaining("Get-FileHash"),
			});
			const without = hashFile(windowsPowerShellEnvironment());
			expect(without.status, without.stderr).toBe(0);
		},
		TEST_LIMIT_MS,
	);

	it(
		"keeps the computer awake",
		async () => {
			const log: string[] = [];
			const controller = new KeepAwakeController({ log: (_level, message) => log.push(message) });
			cleanups.push(() => controller.shutdown());
			controller.setEnabled(true);
			const powercfg = join(process.env.SystemRoot!, "System32", "powercfg.exe");
			await vi.waitFor(
				() =>
					expect(execFileSync(powercfg, ["/requests"], { encoding: "utf8" })).toMatch(
						/\[PROCESS\] .*\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe/i,
					),
				{ timeout: POWERSHELL_LIMIT_MS, interval: 500 },
			);
			// Another test file may hold a request at the same moment, so this PowerShell has to be running still.
			expect(log).toEqual([expect.stringMatching(/^spawned powershell \(pid \d+\)$/)]);
			expect(processIsAlive(Number(/\d+/.exec(log[0]!)![0]))).toBe(true);
		},
		TEST_LIMIT_MS,
	);

	it(
		"learns when a running process started and its command line",
		async () => {
			const startedAtMs = Date.now();
			const args = ["-e", "setInterval(() => {}, 1000)", "daemon", "run", "--foreground"];
			const { pid } = spawn(process.execPath, args, { stdio: "ignore" });
			startedPids.push(pid!);
			expect(await verifyPidfileProcess({ pid: pid!, startedAtMs })).toBe("match");
		},
		TEST_LIMIT_MS,
	);

	it(
		"unpacks a tool that tar cannot",
		async () => {
			const folder = mkdtempSync(join(tmpdir(), "volt-1766-"));
			cleanups.push(() => rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
			const program = join(folder, "rg.exe");
			const archive = join(folder, "rg.zip");
			writeFileSync(program, "the program");
			await runScript(
				"Compress-Archive -LiteralPath $env:VOLT_TEST_PROGRAM -DestinationPath $env:VOLT_TEST_ARCHIVE",
				{
					VOLT_TEST_PROGRAM: program,
					VOLT_TEST_ARCHIVE: archive,
				},
			);
			stubDownload(readFileSync(archive));
			const start = vi.mocked(crossSpawn.sync).getMockImplementation()!;
			vi.mocked(crossSpawn.sync).mockImplementation((command, args, options) =>
				// An `rg` that is on PATH would not be downloaded.
				/[\\/](?:rg|tar)\.\w+$/i.test(command)
					? start(join(folder, "missing.exe"), args, options)
					: start(command, args, options),
			);
			const unpacked = await ensureTool("rg");
			expect(unpacked).toBe(join(getBinDir(), "rg.exe"));
			expect(readFileSync(unpacked!, "utf8")).toBe("the program");
		},
		TEST_LIMIT_MS,
	);

	it(
		"pastes text and an image from the clipboard",
		async (context) => {
			try {
				await runScript(
					"Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Clipboard]::SetText('1766')",
				);
			} catch (error) {
				const reason = `this machine has no clipboard: ${(error as Error).message}`;
				console.warn(reason);
				context.skip(reason);
			}
			// Another test file uses the same clipboard, and a cold PowerShell can take longer than a paste may: each
			// attempt copies again.
			const limits = { timeout: POWERSHELL_LIMIT_MS, interval: 500 };
			await vi.waitFor(async () => {
				await copyToClipboard("text of 1766");
				expect(await readClipboardText()).toBe("text of 1766");
			}, limits);
			await vi.waitFor(async () => {
				await runScript(
					"Add-Type -AssemblyName System.Windows.Forms, System.Drawing; [System.Windows.Forms.Clipboard]::SetImage([System.Drawing.Bitmap]::new(3, 2))",
				);
				const image = await readClipboardImage();
				expect(image?.mimeType).toBe("image/png");
				const png = Buffer.from(image!.bytes);
				expect(png.subarray(1, 4).toString("ascii")).toBe("PNG");
				expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([3, 2]);
			}, limits);
		},
		TEST_LIMIT_MS,
	);
});
