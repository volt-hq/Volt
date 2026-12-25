import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDaemonClient } from "../../../src/daemon/control-client.ts";
import { runForegroundDaemon } from "../../../src/daemon/foreground.ts";
import { readPidfile, runVoltDaemon, type VoltdRuntimeServices } from "../../../src/daemon/main.ts";
import { createDaemonControlSocketPath, getDaemonPaths } from "../../../src/daemon/paths.ts";
import { probeDaemon } from "../../../src/daemon/spawn.ts";
import { restrictWindowsPipeAccess } from "../../../src/daemon/windows-pipe-access.ts";
import { runWindowsPowerShell } from "../../../src/daemon/windows-powershell.ts";

vi.mock("../../../src/daemon/paths.ts", async (importOriginal) => {
	const original = await importOriginal<{ createDaemonControlSocketPath: typeof createDaemonControlSocketPath }>();
	return { ...original, createDaemonControlSocketPath: vi.fn(original.createDaemonControlSocketPath) };
});

vi.mock("../../../src/daemon/main.ts", async (importOriginal) => {
	const original = await importOriginal<{ runVoltDaemon: typeof runVoltDaemon }>();
	return { ...original, runVoltDaemon: vi.fn(original.runVoltDaemon) };
});

const onWindows = process.platform === "win32";
/** A cold start of PowerShell has taken over 10 s on CI, where the product's own limit must not decide a test. */
const POWERSHELL_LIMIT_MS = 120_000;
/** For a test that starts the real PowerShell, up to three times. */
const TEST_LIMIT_MS = 4 * POWERSHELL_LIMIT_MS;

const restrictForReal = (pipePath: string) => restrictWindowsPipeAccess(pipePath, POWERSHELL_LIMIT_MS);

let agentDir: string;
let services: VoltdRuntimeServices | undefined;
let exit: Promise<number> | undefined;

function startDaemon(restrictPipeAccess: (pipePath: string) => Promise<void>): void {
	exit = runVoltDaemon({ agentDir, foreground: false, restrictPipeAccess }, [
		(running) => {
			services = running;
			return {};
		},
	]);
}

/** The daemon's services, once it serves its published endpoint. */
async function serving(): Promise<VoltdRuntimeServices> {
	const running = await vi.waitUntil(() => services, { timeout: POWERSHELL_LIMIT_MS });
	expect(await probeDaemon(agentDir)).toMatchObject({ healthy: true, socketPath: running.paths.socketPath });
	expect(readPidfile(running.paths.pidfilePath)?.socketPath).toBe(running.paths.socketPath);
	return running;
}

function logLines(pattern: RegExp): string[] {
	return readFileSync(getDaemonPaths(agentDir).logPath, "utf8")
		.split("\n")
		.filter((line) => pattern.test(line));
}

/** A client that opens the endpoint, says nothing and hangs up, as the PowerShell script does. */
function connectAndHangUp(socketPath: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(socketPath, () => socket.destroy());
		socket.once("error", reject);
		socket.once("close", () => resolve());
	});
}

/** Prints the user this runs as, whether the pipe's list is cut off from inherited entries, and a line to each entry. */
const READ_PIPE_ACCESS_SCRIPT = `$ErrorActionPreference = 'Stop'
$pipe = [System.IO.Pipes.NamedPipeClientStream]::new(
	'.',
	$env:VOLT_TEST_PIPE_NAME,
	[System.IO.Pipes.PipeAccessRights]'ReadData, ReadPermissions',
	[System.IO.Pipes.PipeOptions]::None,
	[System.Security.Principal.TokenImpersonationLevel]::None,
	[System.IO.HandleInheritability]::None
)
$pipe.Connect(5000)
$access = $pipe.GetAccessControl()
$pipe.Dispose()
[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
'protected={0}' -f $access.AreAccessRulesProtected
foreach ($rule in $access.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
	'{0} {1} {2} inherited={3}' -f $rule.IdentityReference, $rule.AccessControlType, $rule.PipeAccessRights, $rule.IsInherited
}`;

/** Nothing inherited, and full control for the current user and SYSTEM: no Everyone, ANONYMOUS LOGON, Administrators. */
async function expectOnlyUserAndSystem(pipePath: string): Promise<void> {
	const output = await runWindowsPowerShell(READ_PIPE_ACCESS_SCRIPT, {
		env: { VOLT_TEST_PIPE_NAME: pipePath.replace(/^.*\\/, "") },
		timeoutMs: POWERSHELL_LIMIT_MS,
	});
	const [user, inheritance, ...rules] = output.trim().split(/\r?\n/);
	expect(user).toMatch(/^S-1-\d+-/);
	expect(inheritance).toBe("protected=True");
	expect(rules.toSorted()).toEqual(
		[user, "S-1-5-18"].map((sid) => `${sid} Allow FullControl inherited=False`).toSorted(),
	);
}

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "voltd-1238-"));
});

afterEach(async () => {
	vi.unstubAllEnvs();
	services?.requestShutdown("cli");
	await exit;
	services = undefined;
	exit = undefined;
	rmSync(agentDir, { recursive: true, force: true });
});

describe("#1238 the access list of the daemon's control pipe", () => {
	it.each([
		{ title: "was replaced", failure: undefined },
		{ title: "could not be replaced", failure: "no PowerShell today" },
	])("is settled before the pidfile names the pipe: it $title", async ({ failure }) => {
		const { pidfilePath } = getDaemonPaths(agentDir);
		const replaced = Promise.withResolvers<void>();
		const restrictPipeAccess = vi.fn(() => replaced.promise);
		startDaemon(restrictPipeAccess);
		try {
			await vi.waitUntil(() => restrictPipeAccess.mock.calls.length > 0);
			expect((await probeDaemon(agentDir)).healthy).toBe(false);
			expect(existsSync(pidfilePath)).toBe(false);
		} finally {
			if (failure === undefined) replaced.resolve();
			else replaced.reject(new Error(failure));
		}
		const { paths } = await serving();
		expect(restrictPipeAccess.mock.calls).toEqual([[paths.socketPath]]);
		expect(logLines(/ warn control /)).toEqual(failure === undefined ? [] : [expect.stringContaining(failure)]);
	});

	it(
		"is replaced on the endpoint the daemon binds after its first was taken",
		async () => {
			const occupant = createServer((socket) => socket.destroy());
			let takenPath = getDaemonPaths(agentDir).socketPath;
			if (onWindows) {
				takenPath = `\\\\.\\pipe\\volt-test-${randomUUID()}`;
				await new Promise<void>((resolve) => occupant.listen(takenPath, resolve));
				vi.mocked(createDaemonControlSocketPath).mockReturnValueOnce(takenPath);
			} else {
				mkdirSync(dirname(takenPath), { recursive: true });
				writeFileSync(takenPath, "");
			}
			try {
				const restrictPipeAccess = vi.fn(onWindows ? restrictForReal : async () => {});
				startDaemon(restrictPipeAccess);
				const { paths } = await serving();
				expect(logLines(/retrying bind once/)).toHaveLength(1);
				expect(restrictPipeAccess.mock.calls).toEqual([[paths.socketPath]]);
				if (onWindows) {
					expect(paths.socketPath).not.toBe(takenPath);
					await expectOnlyUserAndSystem(paths.socketPath);
				}
			} finally {
				if (occupant.listening) await new Promise<void>((resolve) => occupant.close(() => resolve()));
			}
		},
		TEST_LIMIT_MS,
	);

	it("stays as it is, with one warning that says why, when there is no PowerShell", async () => {
		vi.stubEnv("SystemRoot", join(agentDir, "no-windows"));
		startDaemon(restrictWindowsPipeAccess);
		await serving();
		expect(logLines(/ warn control /)).toEqual([expect.stringMatching(/powershell\.exe was not found$/)]);
	});

	it(
		"is replaced over a connection that leaves nothing behind",
		async () => {
			const listen = vi.spyOn(Server.prototype, "listen");
			try {
				startDaemon(onWindows ? restrictForReal : connectAndHangUp);
				const { controlServer, paths } = await serving();
				const listening = listen.mock.calls.findIndex(([path]) => (path as unknown) === paths.socketPath);
				const server = listen.mock.contexts[listening] as Server;
				const openConnections = () =>
					new Promise<number>((resolve, reject) => {
						server.getConnections((error, count) => (error ? reject(error) : resolve(count)));
					});
				await expect.poll(openConnections).toBe(0);
				await expect.poll(() => controlServer.connections()).toEqual([]);
				expect(logLines(/ (?:warn|error) /)).toEqual([]);
			} finally {
				listen.mockRestore();
			}
		},
		TEST_LIMIT_MS,
	);

	it.runIf(onWindows)(
		"lets in the current user and SYSTEM only, now and after more connections, and the token still decides",
		async () => {
			startDaemon(restrictForReal);
			const { paths } = await serving();
			await expectOnlyUserAndSystem(paths.socketPath);

			// More at once than the four instances that wait for a client: later ones are created after the list was replaced.
			const connections = await Promise.all(
				Array.from(
					{ length: 6 },
					() =>
						new Promise<Socket>((resolve, reject) => {
							const socket = createConnection(paths.socketPath, () => resolve(socket));
							socket.once("error", reject);
						}),
				),
			);
			for (const connection of connections) connection.destroy();
			await expectOnlyUserAndSystem(paths.socketPath);

			const connect = (authToken: string | undefined) =>
				createDaemonClient({
					socketPath: paths.socketPath,
					client: "cli",
					version: "test",
					authToken,
					reconnect: false,
				});
			const stranger = connect("another-daemons-token");
			await expect(stranger.connect()).rejects.toThrow(/auth_failed/);
			await stranger.close();
			const client = connect(readPidfile(paths.pidfilePath)?.token);
			await expect(client.request({ type: "status" })).resolves.toMatchObject({ type: "status_result" });
			await expect(client.request({ type: "shutdown" })).resolves.toMatchObject({ type: "ok" });
			await client.close();
			await expect(exit).resolves.toBe(0);
		},
		TEST_LIMIT_MS,
	);

	it.each([
		{ platform: "win32", restrictPipeAccess: restrictWindowsPipeAccess },
		{ platform: "darwin", restrictPipeAccess: undefined },
		{ platform: "linux", restrictPipeAccess: undefined },
	])("is the foreground daemon's business on Windows alone: $platform", async ({ platform, restrictPipeAccess }) => {
		const actual = Object.getOwnPropertyDescriptor(process, "platform")!;
		vi.mocked(runVoltDaemon).mockClear().mockResolvedValueOnce(0);
		Object.defineProperty(process, "platform", { ...actual, value: platform });
		try {
			await expect(runForegroundDaemon(agentDir, false)).resolves.toBe(0);
		} finally {
			Object.defineProperty(process, "platform", actual);
		}
		expect(vi.mocked(runVoltDaemon).mock.calls).toEqual([
			[expect.objectContaining({ agentDir, foreground: true }), expect.any(Array)],
		]);
		expect(vi.mocked(runVoltDaemon).mock.lastCall?.[0].restrictPipeAccess).toBe(restrictPipeAccess);
	});
});
