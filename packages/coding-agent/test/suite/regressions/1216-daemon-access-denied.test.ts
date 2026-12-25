import * as childProcess from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationUnavailableError } from "../../../src/client/conversation-connector.ts";
import { handleDaemonCommand } from "../../../src/daemon/cli.ts";
import { probeControlSocket } from "../../../src/daemon/control-server.ts";
import { VOLTD_EXIT_STARTUP_CONTENDED } from "../../../src/daemon/main.ts";
import { getDaemonPaths } from "../../../src/daemon/paths.ts";
import { verifyPidfileProcess, verifyVoltdProcessIdentity } from "../../../src/daemon/process-identity.ts";
import { type EnsureDaemonResult, ensureDaemonRunning, spawnDetachedDaemon } from "../../../src/daemon/spawn.ts";
import type { startWindowsDaemon } from "../../../src/daemon/windows-daemon-start.ts";
import { DaemonConnector } from "../../../src/modes/interactive/daemon-connector.ts";
import { createHarness, type Harness } from "../harness.ts";

vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof childProcess>()),
	spawn: vi.fn(),
}));

vi.mock("../../../src/daemon/control-server.ts", async (importOriginal) => ({
	...(await importOriginal<{ probeControlSocket: typeof probeControlSocket }>()),
	probeControlSocket: vi.fn(),
}));

vi.mock("../../../src/daemon/process-identity.ts", async (importOriginal) => ({
	...(await importOriginal<{
		verifyPidfileProcess: typeof verifyPidfileProcess;
		verifyVoltdProcessIdentity: typeof verifyVoltdProcessIdentity;
	}>()),
	verifyPidfileProcess: vi.fn(),
	verifyVoltdProcessIdentity: vi.fn(),
}));

// Without PowerShell, Windows starts the daemon as every other system does.
vi.mock("../../../src/daemon/windows-daemon-start.ts", async (importOriginal) => ({
	...(await importOriginal<{ startWindowsDaemon: typeof startWindowsDaemon }>()),
	startWindowsDaemon: async () => {
		throw new Error("no PowerShell today");
	},
}));

class DaemonChild extends childProcess.ChildProcess {
	override readonly pid = 4242;
	override exitCode: number | null = null;
	override signalCode: NodeJS.Signals | null = null;
}

/** The elevated daemon that refuses this terminal's connections. */
const RUNNING_PID = 7777;
const PUBLISHED_ENDPOINT = "published-endpoint";

let harness: Harness;
let child: DaemonChild;
const originalExitCode = process.exitCode;

function publishRunningDaemon(options: { lockOwnerPid?: number } = {}): void {
	const paths = getDaemonPaths(harness.tempDir);
	mkdirSync(paths.lockDirPath, { recursive: true });
	writeFileSync(
		paths.pidfilePath,
		JSON.stringify({
			pid: RUNNING_PID,
			version: "test",
			startedAtMs: 0,
			socketPath: PUBLISHED_ENDPOINT,
			token: "published-token",
		}),
	);
	writeFileSync(
		join(paths.lockDirPath, "owner.json"),
		JSON.stringify({ pid: options.lockOwnerPid ?? RUNNING_PID, startedAtMs: 0, token: "lock-token" }),
	);
}

beforeEach(async () => {
	harness = await createHarness({ tools: [], settings: { lsp: { enabled: false } } });
	harness.session.dispose();
	await harness.session.waitForClosed();
	child = new DaemonChild();
	vi.mocked(childProcess.spawn).mockReset().mockReturnValue(child);
	// The published endpoint refuses this process; the default path has nothing on it.
	vi.mocked(probeControlSocket)
		.mockReset()
		.mockImplementation(async (socketPath) =>
			socketPath === PUBLISHED_ENDPOINT
				? { kind: "denied", error: "connect EPERM" }
				: { kind: "no-listener", cause: "not-found" },
		);
	vi.mocked(verifyPidfileProcess).mockReset().mockResolvedValue("match");
	vi.mocked(verifyVoltdProcessIdentity).mockReset().mockResolvedValue("match");
	process.exitCode = 0;
});

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	process.exitCode = originalExitCode;
	await harness.cleanup();
});

describe("#1216 a running daemon that refuses this terminal's connections", () => {
	it("is reported as access-denied with its pid, and no second daemon is spawned", async () => {
		publishRunningDaemon();
		const result = await ensureDaemonRunning(harness.tempDir);
		expect(result).toMatchObject({
			healthy: false,
			state: "access-denied",
			pid: RUNNING_PID,
			spawned: false,
			error: expect.stringContaining(`The Volt daemon (pid ${RUNNING_PID}) is running, but this`),
		});
		expect(childProcess.spawn).not.toHaveBeenCalled();
	});

	it("spawns no second daemon when its command line is unreadable to this process", async () => {
		publishRunningDaemon();
		vi.mocked(verifyPidfileProcess).mockResolvedValue("mismatch");
		vi.mocked(verifyVoltdProcessIdentity).mockResolvedValue("unknown");
		const spawnDetached = vi.fn(spawnDetachedDaemon);
		const result = await ensureDaemonRunning(harness.tempDir, { spawnDetachedDaemon: spawnDetached });
		expect(result).toMatchObject({
			state: "access-denied",
			pid: RUNNING_PID,
			spawned: false,
			error: expect.stringContaining(`The Volt daemon (pid ${RUNNING_PID}) is running, but this`),
		});
		expect(spawnDetached).not.toHaveBeenCalled();
	});

	it.each(["mismatch", "gone"] as const)("starts a daemon when the pidfile process is %s", async (identity) => {
		publishRunningDaemon();
		vi.mocked(verifyVoltdProcessIdentity).mockResolvedValue(identity);
		const spawnDetached = vi.fn(async () => ({
			ok: false as const,
			state: "not-running" as const,
			socketPath: PUBLISHED_ENDPOINT,
			error: "spawn attempted",
		}));
		const result = await ensureDaemonRunning(harness.tempDir, { spawnDetachedDaemon: spawnDetached });
		expect(spawnDetached).toHaveBeenCalledOnce();
		expect(result).toMatchObject({ spawned: true, error: "spawn attempted" });
	});

	it("stops waiting on a contended start once the lock owner is the published daemon", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		publishRunningDaemon();
		setTimeout(() => {
			child.exitCode = VOLTD_EXIT_STARTUP_CONTENDED;
			child.emit("exit", child.exitCode, null);
		}, 25);
		const pending = spawnDetachedDaemon(harness.tempDir);
		await vi.advanceTimersByTimeAsync(1_000);
		await expect(pending).resolves.toMatchObject({
			ok: false,
			state: "access-denied",
			pid: RUNNING_PID,
			error: expect.stringContaining(`The Volt daemon (pid ${RUNNING_PID}) is running`),
		});
		expect(vi.getTimerCount()).toBe(0);
	});

	it("keeps waiting on a contended start whose lock owner has not published its endpoint", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		publishRunningDaemon({ lockOwnerPid: 8888 });
		setTimeout(() => {
			child.exitCode = VOLTD_EXIT_STARTUP_CONTENDED;
			child.emit("exit", child.exitCode, null);
		}, 25);
		let settled = false;
		const pending = spawnDetachedDaemon(harness.tempDir).then((result) => {
			settled = true;
			return result;
		});
		await vi.advanceTimersByTimeAsync(30_000);
		expect(settled).toBe(false);
		await vi.advanceTimersByTimeAsync(30_000);
		await expect(pending).resolves.toMatchObject({ ok: false, state: "starting" });
	});

	it("fails the TUI's connection at once with the cause, without waiting for a start", async () => {
		const ensured: EnsureDaemonResult = {
			healthy: false,
			state: "access-denied",
			pid: RUNNING_PID,
			socketPath: PUBLISHED_ENDPOINT,
			spawned: false,
			error: "denied for a reason",
		};
		const probe = vi.fn(async () => ensured);
		const tui = new DaemonConnector({
			agentDir: harness.tempDir,
			startup: { target: { kind: "new" }, cwd: harness.tempDir },
			spawn: { env: {}, config: {}, cwd: harness.tempDir, persist: true, session: {} },
			daemon: {
				ensure: async () => ensured,
				probe,
				waitForExit: async () => "exited",
				isServiceProcess: async () => false,
			},
		});
		try {
			const refused = tui.open({ kind: "startup" });
			await expect(refused).rejects.toBeInstanceOf(ConversationUnavailableError);
			await expect(refused).rejects.toThrow("denied for a reason");
			expect(probe).not.toHaveBeenCalled();
		} finally {
			await tui.dispose();
		}
	});

	it("says so in `volt daemon status` instead of claiming no daemon runs", async () => {
		publishRunningDaemon();
		const output = vi.spyOn(console, "error").mockImplementation(() => {});
		await expect(handleDaemonCommand(["daemon", "status"], { agentDir: harness.tempDir })).resolves.toBe(true);
		expect(process.exitCode).toBe(1);
		expect(output).toHaveBeenCalledWith(
			expect.stringContaining(`The Volt daemon (pid ${RUNNING_PID}) is running, but this`),
		);
		expect(output).not.toHaveBeenCalledWith("voltd is not running");
	});

	it("reports the denied daemon as running in `volt daemon status --json`", async () => {
		publishRunningDaemon();
		const output = vi.spyOn(console, "log").mockImplementation(() => {});
		await expect(handleDaemonCommand(["daemon", "status", "--json"], { agentDir: harness.tempDir })).resolves.toBe(
			true,
		);
		expect(process.exitCode).toBe(1);
		expect(output).toHaveBeenCalledOnce();
		expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toEqual({
			running: true,
			state: "access-denied",
			pid: RUNNING_PID,
			error: expect.stringContaining(`The Volt daemon (pid ${RUNNING_PID}) is running, but this`),
		});
	});
});
