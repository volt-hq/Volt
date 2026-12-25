/**
 * On Windows a terminal starts the daemon through WMI, so that it is in none of the terminal's job objects (#1237).
 *
 * The handover cases run everywhere, with the CLI as the launcher and a small script as the daemon. Only on Windows is
 * WMI itself in between; elsewhere a script in the place of Windows PowerShell starts what its input names. The cases
 * at the end run `volt daemon` commands of an installation on Windows, one of them from inside such a job.
 */

import { execFile } from "node:child_process";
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
import { cp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../../../src/config.ts";
import { withoutSessionScratchEnv } from "../../../src/core/session-scratch.ts";
import { handleDaemonCommand } from "../../../src/daemon/cli.ts";
import { getDaemonPaths } from "../../../src/daemon/paths.ts";
import { readPidfile } from "../../../src/daemon/pidfile.ts";
import { verifyPidfileProcess } from "../../../src/daemon/process-identity.ts";
import { probeDaemon } from "../../../src/daemon/spawn.ts";
import { startWindowsDaemon } from "../../../src/daemon/windows-daemon-start.ts";
import { runWindowsPowerShell } from "../../../src/daemon/windows-powershell.ts";
import { removeUncarriedEnvironment } from "../../../src/utils/uncarried-environment.ts";
import { testBundlePath, testPackageDir } from "../../cli-process.ts";
import { installFakePowerShell } from "../../utilities/fake-powershell.ts";
import { killStarted, processIsAlive, waitForPid } from "../../utilities/process-tree.ts";

vi.mock("../../../src/daemon/windows-powershell.ts", async (importOriginal) => {
	const original = await importOriginal<{ runWindowsPowerShell: typeof runWindowsPowerShell }>();
	return { ...original, runWindowsPowerShell: vi.fn(original.runWindowsPowerShell) };
});

const onWindows = process.platform === "win32";
/** A cold start of PowerShell has taken over 10 s on CI, where the product's own limit must not decide a test. */
const PROCESS_LIMIT_MS = 120_000;
const TEST_LIMIT_MS = 4 * PROCESS_LIMIT_MS;

let root: string;
let agentDir: string;
/** Processes to end after the test: nothing the test started is their parent. */
let startedPids: number[];

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "voltd-1237-"));
	agentDir = join(root, "agent für alle");
	mkdirSync(getDaemonPaths(agentDir).daemonDir, { recursive: true });
	startedPids = [];
	vi.mocked(runWindowsPowerShell).mockClear();
	writeFileSync(
		join(root, "record-launch.cjs"),
		`require("node:fs").appendFileSync(${JSON.stringify(join(root, "launches.jsonl"))}, JSON.stringify({ pid: process.pid, args: [...process.execArgv, ...process.argv.slice(1)] }) + "\\n");`,
	);
});

afterEach(async () => {
	vi.unstubAllEnvs();
	killStarted(startedPids);
	// On Windows the agent folder is busy until each process that runs in it, a launcher or a daemon, has ended. Only
	// the async rm retries EBUSY on a directory; rmSync throws it immediately.
	await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}, PROCESS_LIMIT_MS);

/** Have every Node program started from now on load a script of this test's folder first. */
function preload(script: string): void {
	vi.stubEnv("NODE_OPTIONS", `--require ${JSON.stringify(join(root, script))}`);
}

interface Launch {
	readonly pid: number;
	readonly args: string[];
}

/** The Node programs that were started with `record-launch.cjs` as their preload. */
function launches(): Launch[] {
	return readFileSync(join(root, "launches.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Launch);
}

function daemonLog(): string {
	return readFileSync(getDaemonPaths(agentDir).logPath, "utf8");
}

async function expectGone(pid: number): Promise<void> {
	await vi.waitUntil(() => !processIsAlive(pid), { timeout: PROCESS_LIMIT_MS });
}

describe("#1237 the handover of a daemon's start", () => {
	/** What `daemon.cjs`, the daemon of these cases, was started with; it writes this and keeps running. */
	interface DaemonRecord {
		readonly cwd: string;
		readonly env: Record<string, string>;
	}

	let env: NodeJS.ProcessEnv;

	beforeEach(() => {
		writeFileSync(
			join(root, "daemon.cjs"),
			`const { renameSync, writeFileSync } = require("node:fs");
const record = ${JSON.stringify(join(root, "daemon.json"))};
writeFileSync(record + ".part", JSON.stringify({ cwd: process.cwd(), env: process.env }));
renameSync(record + ".part", record);
setInterval(() => {}, 1_000);
// One that a failed test left behind does not run for long.
setTimeout(() => process.exit(0), 600_000);`,
		);
		if (!onWindows) {
			writeFileSync(
				join(root, "powershell.cjs"),
				`const { spawn } = require("node:child_process");
const input = Buffer.from(require("node:fs").readFileSync(0, "ascii"), "base64").toString("utf16le");
const [commandLine, cwd, ...environment] = input.split("\\0");
const [program, ...args] = commandLine.slice(1, -1).split('" "');
const env = Object.fromEntries(environment.map((pair) => [pair.split("=", 1)[0], pair.slice(pair.indexOf("=") + 1)]));
const started = spawn(program, args, { cwd, env, detached: true, stdio: "ignore" });
started.unref();
console.log(started.pid);`,
			);
			installFakePowerShell(root, `exec '${process.execPath}' '${join(root, "powershell.cjs")}' "$@"`);
			vi.stubEnv("SystemRoot", root);
		}
		preload("record-launch.cjs");
		// The CLI sets the last one itself.
		env = { ...withoutSessionScratchEnv(process.env), [ENV_AGENT_DIR]: agentDir, VOLT_CODING_AGENT: "true" };
		removeUncarriedEnvironment(env);
	});

	function start(options: { daemon?: string; cli?: string; timeoutMs?: number } = {}) {
		return startWindowsDaemon(
			{
				agentDir,
				daemonCommand: [process.execPath, join(root, options.daemon ?? "daemon.cjs"), "run"],
				cliCommand: [process.execPath, options.cli ?? testBundlePath("cli.js")],
				env,
			},
			options.timeoutMs ?? PROCESS_LIMIT_MS,
		);
	}

	it(
		"gives the daemon the terminal's environment and the agent folder, and shows no value on the way",
		async () => {
			const secret = "marker-of-a-secret";
			env.VOLT_TEST_SECRET = secret;
			env.VOLT_TEST_VALUE = `Grüße, 日本 "double" 'single' %PATH% $HOME; a=b\n${secret} `;
			// Windows ignores the case of a name, and Vitest hands its workers there every name in capitals.
			const modulePath = Object.keys(env).find((name) => name.toUpperCase() === "PSMODULEPATH") ?? "PSModulePath";
			env[modulePath] = join(root, "PowerShell 7", "Modules");

			const started = await start();
			await vi.waitUntil(() => existsSync(join(root, "daemon.json")), { timeout: PROCESS_LIMIT_MS });
			const pid = await vi.waitUntil(() => started.pid, { timeout: PROCESS_LIMIT_MS });
			startedPids.push(pid);
			expect(started.error).toBeUndefined();
			expect(started.exitCode).toBeNull();
			const record = JSON.parse(readFileSync(join(root, "daemon.json"), "utf8")) as DaemonRecord;
			expect(realpathSync(record.cwd)).toBe(realpathSync(agentDir));
			expect(record.env).toEqual(env);

			const recorded = launches();
			const launcher = recorded.find(({ args }) => args.includes("launch"));
			expect(launcher?.args.slice(1, 3)).toEqual(["daemon", "launch"]);
			expect(recorded.find((launch) => launch.pid === pid)?.args.at(-1)).toBe("run");
			// The script is all of PowerShell's command line that is not fixed.
			const scripts = vi.mocked(runWindowsPowerShell).mock.calls.map(([script]) => script);
			expect(JSON.stringify([recorded, scripts])).not.toContain(secret);
			for (const entry of readdirSync(agentDir, { recursive: true, withFileTypes: true })) {
				if (entry.isFile()) expect(readFileSync(join(entry.parentPath, entry.name), "utf8")).not.toContain(secret);
			}

			// The launcher ends once nobody follows the daemon, which runs on.
			expect(processIsAlive(launcher!.pid)).toBe(true);
			started.release();
			await expectGone(launcher!.pid);
			expect(processIsAlive(pid)).toBe(true);
		},
		TEST_LIMIT_MS,
	);

	it(
		"passes on that the daemon ended while it was starting, and what it printed is in voltd.log",
		async () => {
			writeFileSync(join(root, "broken.cjs"), 'throw new Error("no daemon today");');
			const started = await start({ daemon: "broken.cjs" });
			try {
				await vi.waitUntil(() => started.exitCode !== null, { timeout: PROCESS_LIMIT_MS });
				expect(started).toMatchObject({ pid: expect.any(Number), exitCode: 1, signalCode: null });
				expect(daemonLog()).toMatch(/Error: no daemon today\r?\n\s+at .*broken\.cjs/);
			} finally {
				started.release();
			}
		},
		TEST_LIMIT_MS,
	);

	it(
		"passes on that the daemon's program could not be started",
		async () => {
			const missing = join(root, "missing program");
			const started = await startWindowsDaemon(
				{ agentDir, daemonCommand: [missing], cliCommand: [process.execPath, testBundlePath("cli.js")], env },
				PROCESS_LIMIT_MS,
			);
			try {
				await vi.waitUntil(() => started.error !== undefined, { timeout: PROCESS_LIMIT_MS });
				expect(started.error?.message).toContain("ENOENT");
				expect(started.pid).toBeUndefined();
			} finally {
				started.release();
			}
		},
		TEST_LIMIT_MS,
	);

	it("is not for a person: without a terminal's pipe and a daemon to start, `volt daemon launch` is an error", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const exitCode = process.exitCode;
		try {
			await expect(handleDaemonCommand(["daemon", "launch"], { agentDir })).resolves.toBe(true);
			expect(process.exitCode).toBe(1);
			expect(errors.mock.calls).toEqual([[expect.stringMatching(/^Error: volt daemon launch is internal /)]]);
		} finally {
			process.exitCode = exitCode;
			errors.mockRestore();
		}
	});

	it("is given up when there is no PowerShell", async () => {
		vi.stubEnv("SystemRoot", join(root, "no-windows"));
		await expect(start()).rejects.toThrow(/^.*powershell\.exe was not found$/);
	});

	it.skipIf(onWindows).each([
		{
			title: "PowerShell or WMI refuses",
			powerShell: "echo 'Win32_Process.Create returned 2' >&2\nexit 1",
			timeoutMs: undefined,
			reason: /^powershell\.exe exited with code 1: Win32_Process\.Create returned 2$/,
		},
		{
			title: "PowerShell takes too long",
			powerShell: "exec sleep 600",
			timeoutMs: 200,
			reason: /^powershell\.exe did not finish within 0\.2 s$/,
		},
	])("is given up when $title", async ({ powerShell, timeoutMs, reason }) => {
		installFakePowerShell(root, powerShell);
		await expect(start({ timeoutMs })).rejects.toThrow(reason);
	});

	it(
		"is given up as soon as the launcher is gone",
		async () => {
			writeFileSync(join(root, "ends.cjs"), "");
			await expect(start({ cli: join(root, "ends.cjs") })).rejects.toThrow(
				/^the daemon's launcher ended before it was ready$/,
			);
		},
		TEST_LIMIT_MS,
	);

	it(
		"passes on that the launcher ended after it was told to start the daemon and before it did",
		async () => {
			writeFileSync(
				join(root, "ends-late.cjs"),
				`const socket = require("node:net").createConnection(process.argv[4]);
socket.on("connect", () => socket.write(JSON.stringify({ type: "ready" }) + "\\n"));
socket.on("data", () => process.exit(0));`,
			);
			const started = await start({ cli: join(root, "ends-late.cjs") });
			try {
				await vi.waitUntil(() => started.error !== undefined, { timeout: PROCESS_LIMIT_MS });
				expect(started.error?.message).toBe("the daemon's launcher ended before it started the daemon");
				expect(started.pid).toBeUndefined();
			} finally {
				started.release();
			}
		},
		TEST_LIMIT_MS,
	);

	it("is given up when the launcher takes too long", async () => {
		// This process stands in for a launcher that runs and never says that it is ready.
		vi.mocked(runWindowsPowerShell).mockResolvedValueOnce(`${process.pid}\r\n`);
		await expect(start({ timeoutMs: 200 })).rejects.toThrow(/^the daemon's launcher was not ready within 0\.2 s$/);
	});

	it(
		"starts nothing any more once it was given up",
		async () => {
			let launchLate: (() => Promise<string>) | undefined;
			const heard: Buffer[] = [];
			let hungUp: Promise<void> | undefined;
			vi.mocked(runWindowsPowerShell).mockImplementationOnce(async (script, options) => {
				launchLate = () => runWindowsPowerShell(script, options);
				// A launcher that has connected, and has not said yet that it is ready.
				const input = Buffer.from(options.input ?? "", "base64").toString("utf16le");
				const socket = createConnection(/"launch" "([^"]+)"/.exec(input)![1]!);
				socket.on("data", (chunk) => heard.push(chunk));
				socket.on("error", () => {});
				hungUp = new Promise((resolve) => socket.on("close", () => resolve()));
				await new Promise<void>((resolve) => socket.on("connect", () => resolve()));
				throw new Error("refused");
			});
			await expect(start()).rejects.toThrow("refused");
			await hungUp;
			expect(heard).toEqual([]);

			const launcherPid = Number(await launchLate!());
			await expectGone(launcherPid);
			expect(launches().find(({ pid }) => pid === launcherPid)?.args).toContain("launch");
			expect(existsSync(join(root, "daemon.json"))).toBe(false);
		},
		TEST_LIMIT_MS,
	);
});

/** Job objects, and what Windows knows of a process. In C# 5, which is what Windows PowerShell compiles. */
const JOBS_SOURCE = `using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Principal;

public static class TestJobs {
	[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
	static extern IntPtr CreateJobObject(IntPtr attributes, string name);
	[DllImport("kernel32.dll", SetLastError = true)]
	static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] information, int length);
	[DllImport("kernel32.dll", SetLastError = true)]
	static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
	[DllImport("kernel32.dll", SetLastError = true)]
	static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool inside);
	[DllImport("advapi32.dll", SetLastError = true)]
	static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
	[DllImport("advapi32.dll", SetLastError = true)]
	static extern bool GetTokenInformation(IntPtr token, int kind, out int information, int length, out int needed);

	static void Check(bool succeeded) {
		if (!succeeded) throw new Win32Exception();
	}

	// Puts this process into a new job, which ends its processes once its only handle closes, with this process.
	public static IntPtr Enter() {
		IntPtr job = CreateJobObject(IntPtr.Zero, null);
		Check(job != IntPtr.Zero);
		// A 64-bit JOBOBJECT_EXTENDED_LIMIT_INFORMATION. Its LimitFlags, at byte 16, are only
		// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (0x2000): nothing may break away.
		byte[] limits = new byte[144];
		limits[17] = 0x20;
		Check(SetInformationJobObject(job, 9, limits, limits.Length));
		Check(AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle));
		return job;
	}

	public static bool Holds(IntPtr job, Process process) {
		bool inside;
		Check(IsProcessInJob(process.Handle, job, out inside));
		return inside;
	}

	public static string Describe(int pid) {
		using (Process process = Process.GetProcessById(pid)) {
			IntPtr token;
			// TOKEN_QUERY | TOKEN_DUPLICATE
			Check(OpenProcessToken(process.Handle, 0xA, out token));
			int elevated, needed;
			// TokenElevation
			Check(GetTokenInformation(token, 20, out elevated, 4, out needed));
			using (WindowsIdentity identity = new WindowsIdentity(token)) {
				return String.Format("user={0} session={1} elevated={2} job={3}",
					identity.User.Value, process.SessionId, elevated != 0, Holds(IntPtr.Zero, process));
			}
		}
	}
}
`;

/** A terminal host: it enters a job, runs one command in it, and ends, and the job with it, when it is told to. */
const TERMINAL_HOST_SCRIPT = `$ErrorActionPreference = 'Stop'
Add-Type -Path $env:VOLT_TEST_JOBS
$job = [TestJobs]::Enter()
$start = [System.Diagnostics.ProcessStartInfo]::new($env:VOLT_TEST_NODE, $env:VOLT_TEST_ARGUMENTS)
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$terminal = [System.Diagnostics.Process]::Start($start)
[Console]::Out.WriteLine('terminal in job: {0}' -f [TestJobs]::Holds($job, $terminal))
while (-not [System.IO.File]::Exists($env:VOLT_TEST_CLOSE)) { [System.Threading.Thread]::Sleep(100) }`;

const DESCRIBE_SCRIPT = `$ErrorActionPreference = 'Stop'
Add-Type -Path $env:VOLT_TEST_JOBS
foreach ($id in $env:VOLT_TEST_PIDS.Split(',')) { [Console]::Out.WriteLine([TestJobs]::Describe([int]$id)) }`;

/**
 * Loaded into every Node program of the terminal: it lets `volt daemon start` run on once it is done, as a terminal
 * does, and writes down how it went. With VOLT_TEST_NO_POWERSHELL that command, and only that one, finds no PowerShell.
 *
 * It holds a daemon until the test has looked at it and removed its pid file. Node on Windows puts itself into a job of
 * its own when it first starts a process, and the daemon does so before it is ready. Only before that does "in no job"
 * say that the daemon got none from the terminal or from WMI.
 */
const TERMINAL_PRELOAD = `if (process.argv[2] === "daemon" && process.argv[3] === "start") {
	if (process.env.VOLT_TEST_NO_POWERSHELL) {
		const childProcess = require("node:child_process");
		const { execFile } = childProcess;
		childProcess.execFile = (program, ...rest) => execFile(program.replace(/powershell\\.exe$/, "missing.exe"), ...rest);
		require("node:module").syncBuiltinESMExports();
	}
	const said = [];
	console.error = (...line) => said.push(line.join(" "));
	process.once("beforeExit", () => {
		const { renameSync, writeFileSync } = require("node:fs");
		const record = process.env.VOLT_TEST_TERMINAL;
		writeFileSync(record + ".part", JSON.stringify({ pid: process.pid, exitCode: process.exitCode ?? 0, said }));
		renameSync(record + ".part", record);
		setInterval(() => {}, 1_000);
	});
} else if (process.argv[2] === "daemon" && process.argv[3] === "run") {
	const { existsSync, writeFileSync } = require("node:fs");
	const pidFile = process.env.VOLT_TEST_DAEMON;
	writeFileSync(pidFile, String(process.pid));
	const never = new Int32Array(new SharedArrayBuffer(4));
	while (existsSync(pidFile)) Atomics.wait(never, 0, 0, 50);
}
`;

describe.runIf(onWindows)("#1237 a daemon started from a terminal whose job ends its processes", () => {
	interface Terminal {
		readonly pid: number;
		readonly exitCode: number;
		readonly said: string[];
	}

	/**
	 * An installation of this run's bundle, whose folder has a space and a non-English letter in its name. It is beside
	 * the bundle, where the packages and native modules the bundle needs are found.
	 */
	const packageDir = `${testPackageDir()} für alle`;
	const cli = join(packageDir, "dist", "cli.js");
	let host: Promise<string> | undefined;

	beforeAll(async () => {
		const source = fileURLToPath(new URL("../../../", import.meta.url));
		await cp(join(testPackageDir(), "dist"), join(packageDir, "dist"), { recursive: true });
		copyFileSync(join(source, "package.json"), join(packageDir, "package.json"));
		const themes = join("core", "theme");
		mkdirSync(join(packageDir, "dist", themes), { recursive: true });
		for (const theme of ["dark.json", "light.json"]) {
			copyFileSync(join(source, "src", themes, theme), join(packageDir, "dist", themes, theme));
		}
	});

	afterAll(() => {
		rmSync(packageDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
	});

	beforeEach(() => {
		vi.stubEnv(ENV_AGENT_DIR, agentDir);
		vi.stubEnv("VOLT_IROH_RELAY_MODE", "disabled");
		vi.stubEnv("VOLT_TEST_JOBS", join(root, "jobs.cs"));
		vi.stubEnv("VOLT_TEST_CLOSE", join(root, "close"));
		vi.stubEnv("VOLT_TEST_TERMINAL", join(root, "terminal.json"));
		vi.stubEnv("VOLT_TEST_DAEMON", join(root, "daemon.pid"));
		writeFileSync(join(root, "jobs.cs"), JOBS_SOURCE);
		writeFileSync(join(root, "terminal.cjs"), TERMINAL_PRELOAD);
		preload("terminal.cjs");
	});

	afterEach(async () => {
		await closeTerminal().catch(() => undefined);
		// The daemon is in no process tree of this test, so nothing but this ends it.
		await volt("daemon", "stop");
	}, 2 * PROCESS_LIMIT_MS);

	/** Run `volt daemon start` in a terminal of its own; resolves once the command is done, with the terminal open. */
	async function openTerminal(env: Record<string, string> = {}): Promise<Terminal> {
		host = runWindowsPowerShell(TERMINAL_HOST_SCRIPT, {
			env: {
				VOLT_TEST_NODE: process.execPath,
				VOLT_TEST_ARGUMENTS: `"${cli}" daemon start`,
				...env,
			},
			timeoutMs: TEST_LIMIT_MS,
		});
		const opened = vi.waitUntil(() => existsSync(join(root, "terminal.json")), { timeout: 2 * PROCESS_LIMIT_MS });
		// A host that fails ends early, and says why.
		await Promise.race([opened, host]);
		const terminal = JSON.parse(readFileSync(join(root, "terminal.json"), "utf8")) as Terminal;
		expect(terminal, terminal.said.join("\n")).toMatchObject({ exitCode: 0 });
		return terminal;
	}

	/** End the terminal's job. Resolves with what its host said. */
	async function closeTerminal(): Promise<string | undefined> {
		writeFileSync(join(root, "close"), "");
		const said = await host;
		host = undefined;
		return said;
	}

	/** Run a command of the installation, outside the terminal. */
	function volt(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
		return new Promise((resolve) => {
			execFile(process.execPath, [cli, ...args], { timeout: PROCESS_LIMIT_MS }, (error, stdout, stderr) => {
				resolve({ code: error === null ? 0 : typeof error.code === "number" ? error.code : -1, stdout, stderr });
			});
		});
	}

	async function runningPid(): Promise<number> {
		const probe = await probeDaemon(agentDir);
		expect(probe).toMatchObject({ healthy: true, pid: expect.any(Number) });
		return probe.pid!;
	}

	/** The pid `volt daemon status` shows. Its exit code says whether phones can connect too, so it is not looked at. */
	async function statusPid(): Promise<unknown> {
		return (JSON.parse((await volt("daemon", "status", "--json")).stdout) as { pid?: unknown }).pid;
	}

	/** User, session, elevation, and whether it is in any job, for each process. */
	async function describeProcesses(...pids: number[]): Promise<string[]> {
		const env = { VOLT_TEST_PIDS: pids.join(",") };
		return (await runWindowsPowerShell(DESCRIBE_SCRIPT, { env, timeoutMs: PROCESS_LIMIT_MS })).trim().split(/\r?\n/);
	}

	/** Look at the daemon that is being started before it has started any process, then let it run on. */
	async function describeStartingDaemon(): Promise<{ pid: number; description: string }> {
		const pidFile = join(root, "daemon.pid");
		const pid = await waitForPid(pidFile, startedPids, 2 * PROCESS_LIMIT_MS);
		const [description] = await describeProcesses(pid);
		rmSync(pidFile);
		// From here on `volt daemon stop` ends it.
		startedPids.pop();
		return { pid, description: description! };
	}

	function terminalWarnings(): string[] {
		return daemonLog()
			.split("\n")
			.filter((line) => line.includes("it may end when that terminal is closed"));
	}

	it(
		"outlives it, in no job itself, and is what status, restart and stop work with",
		async () => {
			const [terminal, daemon] = await Promise.all([openTerminal(), describeStartingDaemon()]);
			// A warning says why the daemon was started as part of the terminal instead.
			expect(terminalWarnings()).toEqual([]);
			const [ofTerminal] = await describeProcesses(terminal.pid);
			expect(ofTerminal).toMatch(/^user=S-1-\S+ session=\d+ elevated=(?:True|False) job=True$/);
			expect(daemon.description).toBe(ofTerminal!.replace("job=True", "job=False"));
			expect(await runningPid()).toBe(daemon.pid);

			expect(await closeTerminal()).toContain("terminal in job: True");
			await expectGone(terminal.pid);
			expect(await runningPid()).toBe(daemon.pid);
			expect(await statusPid()).toBe(daemon.pid);

			const [restart, restarted] = await Promise.all([volt("daemon", "restart"), describeStartingDaemon()]);
			expect(restart).toMatchObject({ code: 0 });
			expect(terminalWarnings()).toEqual([]);
			expect(restarted.pid).not.toBe(daemon.pid);
			expect(restarted.description).toBe(daemon.description);
			expect(await runningPid()).toBe(restarted.pid);
			expect(await verifyPidfileProcess(readPidfile(getDaemonPaths(agentDir).pidfilePath)!)).toBe("match");
			expect(await volt("daemon", "stop")).toMatchObject({ code: 0 });
			await expectGone(restarted.pid);
		},
		TEST_LIMIT_MS,
	);

	it(
		"ends with it when PowerShell is missing, as every daemon did before, and voltd.log has one warning",
		async () => {
			const [terminal, daemon] = await Promise.all([
				openTerminal({ VOLT_TEST_NO_POWERSHELL: "1" }),
				describeStartingDaemon(),
			]);
			expect(daemon.description).toMatch(/ job=True$/);
			expect(await runningPid()).toBe(daemon.pid);
			expect(terminalWarnings()).toEqual([expect.stringMatching(/ warn daemon .*powershell\.exe was not found$/)]);

			expect(await closeTerminal()).toContain("terminal in job: True");
			await expectGone(terminal.pid);
			await expectGone(daemon.pid);
			expect(await probeDaemon(agentDir)).toMatchObject({ healthy: false });
		},
		TEST_LIMIT_MS,
	);

	it(
		"is one daemon for two terminals that start it at the same moment",
		async () => {
			preload("record-launch.cjs");
			const starts = await Promise.all([volt("daemon", "start"), volt("daemon", "start")]);
			const pid = await runningPid();
			for (const start of starts) {
				expect(start).toMatchObject({ code: 0, stderr: expect.stringContaining(`(pid ${pid})`) });
			}
			expect(await statusPid()).toBe(pid);
			// The other daemon ends by itself, as do both launchers, which have the daemon's command among their arguments.
			// One that still waited for the startup lock would take it once this daemon is stopped.
			const others = () => launches().filter((launch) => launch.args.includes("run") && launch.pid !== pid);
			await vi.waitUntil(() => !others().some((launch) => processIsAlive(launch.pid)), {
				timeout: PROCESS_LIMIT_MS,
			});
		},
		TEST_LIMIT_MS,
	);
});
