import "./fixtures/development-runtime.ts";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { printHelp } from "../src/cli/args.ts";
import { ConversationLockedError } from "../src/core/conversation-log/conversation-lock.ts";
import { resolveConversationProject } from "../src/core/project-trust.ts";
import {
	IrohRemoteWorkspaceHasWorktreesError,
	IrohRemoteWorkspaceNameTakenError,
} from "../src/core/remote/iroh/state-manager.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { REMOTE_TRANSPORT_REASON_MESSAGES } from "../src/daemon/control-protocol.ts";
import { getDaemonPaths, getWorkerLogDirectory } from "../src/daemon/paths.ts";
import {
	getDaemonServiceInvocation,
	installDaemonService,
	uninstallDaemonService,
} from "../src/daemon/service-install.ts";
import {
	closeLocalSessionManager,
	restoreLocalSessionWorktree,
	unavailableWorktreeMessage,
} from "../src/daemon/session-worktree.ts";
import { resolveDaemonCliInvocation } from "../src/daemon/spawn.ts";
import {
	createEmptyVoltdState,
	findRecoverableVoltdStateBackup,
	inspectVoltdStateFiles,
	recoverVoltdStateFromBackup,
	regenerateInvalidVoltdState,
} from "../src/daemon/state.ts";
import { getWorktreeCheckoutPath } from "../src/daemon/worktree-manager.ts";
import { worktreePathSpellings } from "../src/daemon/worktree-path.ts";
import { DaemonConnector } from "../src/modes/interactive/daemon-connector.ts";
import { programResumeOf } from "../src/modes/interactive/program-resume.ts";
import { createCliDirs } from "./cli-process.ts";
import { createDaemonHarness } from "./suite/daemon-harness.ts";

it("only inspects, recovers and regenerates development state", async () => {
	const { agentDir } = createCliDirs();
	const paths = getDaemonPaths(agentDir);
	const dev = join(agentDir, "dev", "daemon");
	expect(paths.daemonDir).toBe(dev);
	expect(getWorkerLogDirectory(agentDir)).toBe(join(dev, "workers"));
	for (const [key, path] of Object.entries(paths)) {
		if (key !== "socketPath" && key !== "daemonDir") expect(path).toBe(join(dev, basename(path)));
	}
	const installed = join(agentDir, "daemon", "state.json");
	mkdirSync(join(agentDir, "daemon"));
	mkdirSync(dev, { recursive: true });
	writeFileSync(installed, "installed");
	const valid = JSON.stringify(createEmptyVoltdState());
	writeFileSync(`${installed}.invalid-1`, valid);
	expect(inspectVoltdStateFiles(agentDir)).toBeUndefined();
	expect(findRecoverableVoltdStateBackup(agentDir)).toBeUndefined();
	writeFileSync(paths.statePath, "invalid");
	expect(inspectVoltdStateFiles(agentDir)?.path).toBe(paths.statePath);
	const backup = `${paths.statePath}.invalid-1`;
	writeFileSync(backup, valid);
	await expect(recoverVoltdStateFromBackup(agentDir, `${installed}.invalid-1`)).rejects.toThrow();
	await recoverVoltdStateFromBackup(agentDir, backup);
	expect(inspectVoltdStateFiles(agentDir)).toBeUndefined();
	writeFileSync(paths.statePath, "not valid");
	const { backupPath } = await regenerateInvalidVoltdState(agentDir);
	expect(readFileSync(backupPath, "utf8")).toBe("not valid");
	expect(readFileSync(installed, "utf8")).toBe("installed");
});

it("allocates separate checkouts without treating either runtime's unrecorded checkout as trusted", () => {
	const { agentDir, projectDir } = createCliDirs();
	const base = realpathSync.native(agentDir);
	const dev = getWorktreeCheckoutPath(agentDir, projectDir, "topic");
	const root = join(base, "dev", "worktrees");
	expect(dev.startsWith(root)).toBe(true);
	const installed = dev.replace(root, join(base, "worktrees"));
	expect(worktreePathSpellings(agentDir, dev)).not.toContain(installed);
	expect(worktreePathSpellings(agentDir, installed)).not.toContain(dev);
	for (const path of [installed, dev]) {
		mkdirSync(path, { recursive: true });
		expect(resolveConversationProject(agentDir, path).trustPath).toBeUndefined();
	}
});

it("refuses ephemeral sessions in a nested installed checkout instead of locking its parent", async () => {
	const { agentDir } = createCliDirs();
	const cwd = join(agentDir, "worktrees", "repo", "group", "topic", "src");
	mkdirSync(cwd, { recursive: true });
	const manager = SessionManager.inMemory(cwd);
	try {
		await expect(restoreLocalSessionWorktree(manager, agentDir)).rejects.toThrow(/other Volt runtime/);
	} finally {
		await closeLocalSessionManager(manager);
	}
});

it("explains the development session directory and points workspace recovery at development", () => {
	const output = vi.spyOn(console, "log").mockImplementation(() => {});
	try {
		printHelp();
		expect(output.mock.calls[0]?.[0]).toMatch(/VOLT_CODING_AGENT_SESSION_DIR .*ignored.*--session-dir/i);
	} finally {
		output.mockRestore();
	}
	const launcher = process.platform === "win32" ? "./volt-test.ps1" : "./volt-test.sh";
	expect(REMOTE_TRANSPORT_REASON_MESSAGES.endpoint_start_failed).toContain(`${launcher} daemon logs`);
	const conflict = new IrohRemoteWorkspaceNameTakenError({ name: "test", path: "elsewhere" });
	expect(conflict.message).toContain(`${launcher} remote workspace add`);
	expect(conflict.message).toContain(`${launcher} remote workspace remove test`);
	expect(new IrohRemoteWorkspaceHasWorktreesError("test", []).message).toContain(`${launcher} remote worktree remove`);
});

it("keeps the checkout and marker in worker and service launches, not in daemon-only arguments", () => {
	const { agentDir } = createCliDirs();
	const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
	const { nodeArgs, entryArgs } = resolveDaemonCliInvocation();
	expect(nodeArgs).toEqual(["--optimize-for-size"]);
	expect(entryArgs).toEqual(["--experimental-strip-types", "--conditions=volt-source", cli, "--volt-test"]);
	expect(getDaemonServiceInvocation(agentDir).programArguments.slice(1)).toEqual([
		...nodeArgs,
		...entryArgs,
		"daemon",
		"run",
		"--foreground",
		"--service",
	]);
});

it("directs a protocol mismatch to the development launcher and restores from the checkout", async () => {
	const { projectDir: cwd, agentDir, sessionDir } = createCliDirs();
	const mismatch = { healthy: false, state: "protocol-mismatch", socketPath: "unused", spawned: false } as const;
	const connector = new DaemonConnector({
		agentDir,
		startup: { target: { kind: "new" }, cwd },
		spawn: { cwd, persist: true, config: {}, env: {}, session: {} },
		daemon: {
			ensure: async () => mismatch,
			probe: async () => mismatch,
			isServiceProcess: async () => false,
			waitForExit: async () => "timeout",
		},
	});
	const windows = process.platform === "win32";
	const script = windows ? "volt-test.ps1" : "volt-test.sh";
	await expect(connector.open({ kind: "startup" })).rejects.toThrow(`./${script} daemon restart`);
	await connector.dispose();
	const prefix = windows ? ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File"] : ["bash"];
	const wrapper = fileURLToPath(new URL(`../../../${script}`, import.meta.url));
	const command = `${prefix.join(" ")} '${wrapper.replaceAll("'", windows ? "''" : "'\\''")}'`;
	const manager = await SessionManager.create(cwd, sessionDir, { id: "dev-session" });
	const ref = manager.getSessionRef()!;
	try {
		await manager.logWriter.appendMessage({ role: "user", content: "test", timestamp: Date.now() });
	} finally {
		await manager.closePersistence();
	}
	expect(await unavailableWorktreeMessage(ref)).toContain(`${command} --fork dev-session`);
	expect(new ConversationLockedError(ref.sessionId, "another_process").message).toContain(
		`${command} --session dev-session`,
	);
	const info = { id: ref.sessionId, cwd, sessionDir, defaultSessionDir: false, projectTrusted: true, persisted: true };
	expect(programResumeOf({ info, settings: { profile: "work" }, token: "test" })).toEqual({
		type: "report",
		resume: {
			cwd,
			token: "test",
			argv: [...prefix, wrapper, "--profile", "work", "--session-dir", sessionDir, "--session", info.id],
		},
	});
});

it("offers a launcher usable in another folder after declining reconnect in the current folder", async () => {
	const harness = await createDaemonHarness();
	const { agentDir, workspacePath: cwd } = harness;
	const sessionDir = join(agentDir, "dev", "sessions");
	const connector = new DaemonConnector({
		agentDir,
		sessionDir,
		spawn: { cwd, persist: true, config: {}, env: {}, session: {} },
	});
	try {
		const folder = join(cwd, "original");
		mkdirSync(folder);
		const manager = await SessionManager.create(folder, sessionDir);
		const sessionId = manager.getSessionId();
		try {
			await manager.logWriter.appendMessage({ role: "user", content: "saved", timestamp: Date.now() });
		} finally {
			await manager.closePersistence();
		}
		renameSync(folder, `${folder}-moved`);
		const launcher = process.platform === "win32" ? "volt-test.ps1" : "volt-test.sh";
		const path = fileURLToPath(new URL(`../../../${launcher}`, import.meta.url));
		await expect(
			connector.open(
				{ kind: "session", sessionId, resume: true },
				{ askHostRequest: async () => ({ confirmed: false }) },
			),
		).rejects.toThrow(`${path.replaceAll("'", process.platform === "win32" ? "''" : "'\\''")}' -r`);
	} finally {
		await connector.dispose();
		await harness.dispose();
	}
});

it.each(["darwin", "linux"] as const)("isolates %s service definitions and service commands", async (platform) => {
	const { root, agentDir } = createCliDirs();
	const calls: string[] = [];
	const options = {
		platform,
		home: root,
		agentDir,
		runCommand: async (command: string, args: string[]) => {
			calls.push([command, ...args].join(" "));
			return { code: 0, output: "" };
		},
	};
	const { definitionPath } = await installDaemonService(options);
	const name = platform === "linux" ? "voltd-dev.service" : "com.github.hansjm10.voltd.dev";
	expect(basename(definitionPath)).toBe(platform === "linux" ? name : `${name}.plist`);
	expect(readFileSync(definitionPath, "utf8")).toContain(join(agentDir, "dev", "daemon", "voltd.service.log"));
	await uninstallDaemonService(options);
	expect(existsSync(definitionPath)).toBe(false);
	const targeted = calls.filter((call) => !call.endsWith("daemon-reload"));
	expect(targeted.length).toBeGreaterThanOrEqual(2);
	for (const call of targeted) expect(call).toContain(name);
});
