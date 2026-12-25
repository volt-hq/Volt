import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { ENV_AGENT_DIR } from "../../../src/config.ts";
import { handleDaemonCommand } from "../../../src/daemon/cli.ts";
import { handleRemoteControlCommand } from "../../../src/daemon/remote-cli.ts";
import type * as Spawn from "../../../src/daemon/spawn.ts";

// Everything that reaches a daemon or the login service, so that a command that runs by mistake reaches neither.
const reached = vi.hoisted(() => ({
	probeDaemon: vi.fn(async () => ({ healthy: false, state: "not-running", socketPath: "unused" })),
	ensureDaemonRunning: vi.fn(async () => ({
		healthy: false,
		state: "not-running",
		socketPath: "unused",
		spawned: false,
	})),
	waitForDaemonExit: vi.fn(async () => "exited"),
	installDaemonService: vi.fn(async () => ({ ok: true, definitionPath: "unused", messages: [] })),
	uninstallDaemonService: vi.fn(async () => ({ ok: true, definitionPath: "unused", messages: [] })),
	refreshDaemonService: vi.fn(async () => ({ status: "unchanged", definitionPath: "unused", messages: [] })),
	runForegroundDaemon: vi.fn(async () => 0),
}));

vi.mock("../../../src/daemon/spawn.ts", async (importOriginal) => ({
	...(await importOriginal<typeof Spawn>()),
	probeDaemon: reached.probeDaemon,
	ensureDaemonRunning: reached.ensureDaemonRunning,
	waitForDaemonExit: reached.waitForDaemonExit,
}));

vi.mock("../../../src/daemon/service-install.ts", () => ({
	installDaemonService: reached.installDaemonService,
	uninstallDaemonService: reached.uninstallDaemonService,
	refreshDaemonService: reached.refreshDaemonService,
}));

vi.mock("../../../src/daemon/foreground.ts", () => ({ runForegroundDaemon: reached.runForegroundDaemon }));

const originalExitCode = process.exitCode;
let agentDir: string;
let stderr: MockInstance<typeof console.error>;
let stdout: MockInstance<typeof console.log>;
let exit: MockInstance<typeof process.exit>;

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "volt-1705-"));
	vi.stubEnv(ENV_AGENT_DIR, agentDir);
	stderr = vi.spyOn(console, "error").mockImplementation(() => {});
	stdout = vi.spyOn(console, "log").mockImplementation(() => {});
	exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	process.exitCode = originalExitCode;
	rmSync(agentDir, { recursive: true, force: true });
});

/** Run one command from a clean slate and report what it printed, its exit code and what it reached. */
async function run(args: string[]) {
	for (const mock of [stderr, stdout, exit, ...Object.values(reached)]) mock.mockClear();
	process.exitCode = 0;
	const handled = (await handleDaemonCommand(args)) || (await handleRemoteControlCommand(args));
	return {
		handled,
		stderr: stderr.mock.calls.map((call) => call.join(" ")).join("\n"),
		stdout: stdout.mock.calls.map((call) => call.join(" ")).join("\n"),
		exitCode: process.exitCode,
		reached: Object.entries(reached)
			.filter(([, mock]) => mock.mock.calls.length > 0)
			.map(([name]) => name),
		agentFiles: readdirSync(agentDir),
	};
}

describe("#1705 --help after a daemon or remote command", () => {
	it.each([
		{ group: "daemon", known: ["start", "stop", "restart", "keep-awake", "uninstall-service", "run --foreground"] },
		{ group: "remote", known: ["pair", "revoke", "credential revoke", "workspace add", "worktree prune"] },
	])("prints the usage of volt $group and runs nothing", async ({ group, known }) => {
		const help = await run([group, "--help"]);
		expect(help).toMatchObject({ handled: true, stdout: "", exitCode: 0, reached: [], agentFiles: [] });
		expect(help.stderr).toContain(`Usage: volt ${group} <command>`);

		// Read from the usage, so that a command added to it is covered too.
		const commands = [...help.stderr.matchAll(/^ {2}([a-z-]+(?: [a-z-]+)*)/gm)].map((match) => match[1]);
		expect(commands).toEqual(expect.arrayContaining(known));

		for (const command of commands) {
			for (const flag of ["--help", "-h"]) {
				for (const rest of [[flag], ["--all", flag], [flag, "--all"]]) {
					const args = [group, ...command.split(" "), ...rest];
					expect(await run(args), `volt ${args.join(" ")}`).toEqual(help);
				}
			}
		}
	});
});

describe("#1705 daemon commands that take no arguments", () => {
	it.each([
		{ command: "start", reaches: "ensureDaemonRunning" },
		{ command: "stop", reaches: "probeDaemon" },
		{ command: "restart", reaches: "ensureDaemonRunning" },
		{ command: "regenerate-state", reaches: "probeDaemon" },
		{ command: "install-service", reaches: "installDaemonService" },
		{ command: "uninstall-service", reaches: "uninstallDaemonService" },
	])("$command refuses an unknown argument and does nothing", async ({ command, reaches }) => {
		for (const { rest, unknown } of [
			{ rest: ["--forse"], unknown: "--forse" },
			{ rest: ["now"], unknown: "now" },
			{ rest: ["--offline", "--forse"], unknown: "--forse" },
		]) {
			expect(await run(["daemon", command, ...rest]), rest.join(" ")).toEqual({
				handled: true,
				stderr: `Error: Unknown argument for volt daemon ${command}: ${unknown}`,
				stdout: "",
				exitCode: 1,
				reached: [],
				agentFiles: [],
			});
		}

		// Without one it still runs, also with the global option that main.ts leaves in the arguments.
		for (const rest of [[], ["--offline"]]) {
			expect((await run(["daemon", command, ...rest])).reached, rest.join(" ")).toContain(reaches);
		}
	});
});

describe("#1705 internal daemon commands", () => {
	it("run --foreground still takes --service", async () => {
		await run(["daemon", "run", "--foreground", "--service"]);
		expect(reached.runForegroundDaemon).toHaveBeenCalledExactlyOnceWith(agentDir, true);
		expect(exit).toHaveBeenCalledExactlyOnceWith(0);
	});

	it("refresh-service still refreshes the login service", async () => {
		expect(await run(["daemon", "refresh-service"])).toMatchObject({
			exitCode: 0,
			reached: ["refreshDaemonService"],
		});
	});
});
