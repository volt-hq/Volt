import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { parseArgs } from "../src/cli/args.ts";
import { createWorkerSpawnOptions } from "../src/cli/worker-options.ts";
import { openDaemonConversation } from "../src/client/daemon-conversation.ts";
import { ProtocolClient } from "../src/client/protocol-client.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { createDaemonClient } from "../src/daemon/control-client.ts";
import { readPidfile } from "../src/daemon/pidfile.ts";
import { createCliDirs, testPackageDir } from "./cli-process.ts";
import { developmentCliEnv } from "./fixtures/development-cli.ts";

const checkout = fileURLToPath(new URL("../../../", import.meta.url));
const bash = ["bash", join(checkout, "volt-test.sh").replaceAll("\\", "/")];
const windows = process.platform === "win32";
const powershell = [
	windows ? "powershell.exe" : "pwsh",
	"-NoProfile",
	...(windows ? ["-ExecutionPolicy", "Bypass"] : []),
	"-File",
	join(checkout, "volt-test.ps1"),
];

function runtime(dir: string, cwd: string, env: NodeJS.ProcessEnv, launcher: string[]) {
	const daemon = join(dir, "daemon");
	const sessions = join(dir, "sessions");
	const pidfile = join(daemon, "voltd.pid");
	function instance() {
		const file = readPidfile(pidfile);
		if (!file) throw new Error(`No daemon at ${pidfile}`);
		return file;
	}
	function command(action: string, [program, ...args] = launcher) {
		const result = spawnSync(program, [...args, "daemon", action], {
			cwd,
			env,
			encoding: "utf8",
			windowsHide: true,
			timeout: 60_000,
		});
		// Phone transport is optional on the test host. Status reports local workers even when it exits 1.
		if (result.error) throw result.error;
		expect(action === "status" ? [0, 1] : [0], result.stderr).toContain(result.status);
		return result.stderr;
	}
	let close: (() => Promise<void>) | undefined;
	async function detach() {
		await close?.();
		close = undefined;
	}
	async function open(sessionId?: string) {
		const { socketPath, token, pid, version } = instance();
		const tui = createDaemonClient({ socketPath, authToken: token, version, client: "tui", reconnect: false });
		const client = new ProtocolClient({ followMoves: "reconnect" });
		close = async () => {
			try {
				await client.stop();
			} finally {
				await tui.close();
			}
		};
		const { opened, transport } = await openDaemonConversation(tui, {
			target: sessionId ? { kind: "session", sessionId } : { kind: "new" },
			spawn: createWorkerSpawnOptions(parseArgs(["--approve"]), { cwd, env }),
			clientKey: "test-tui",
		});
		await client.connect(transport);
		const status = await tui.request({ type: "status" });
		if (status.type !== "status_result" || !status.workers[0]?.logPath) throw new Error("No worker log");
		const { workerId, pid: workerPid, logPath } = status.workers[0];
		expect(logPath).toBe(join(daemon, "workers", `${workerId}.log`));
		expect(existsSync(logPath)).toBe(true);
		expect(existsSync(join(daemon, "voltd.log"))).toBe(true);
		async function reply(text: string) {
			await client.promptAndWait(text, { timeoutMs: 30_000 });
			expect(JSON.stringify(client.state.entries)).toContain(`Faux reply to: ${text}`);
			expect(await tui.request({ type: "status" })).toMatchObject({
				pid,
				workers: [{ workerId, pid: workerPid, sessionIds: [opened.sessionId] }],
			});
		}
		return { client, id: opened.sessionId, reply, workerPid };
	}
	async function stop() {
		try {
			await detach();
		} finally {
			if (existsSync(pidfile)) command("stop");
		}
		expect(existsSync(pidfile)).toBe(false);
	}
	return { command, instance, sessions, open, stop, detach };
}

it("serves installed and development conversations independently with live shared settings and login", async () => {
	const { root, agentDir, projectDir } = createCliDirs();
	const env = developmentCliEnv(root, agentDir);
	// Give the test bundle its own package boundary and assets so every child runs that bundle too.
	const sourceDir = join(checkout, "packages", "coding-agent");
	const pkg = join(testPackageDir(), "installed");
	const bundle = join(pkg, "dist", "core", "npm");
	cpSync(join(testPackageDir(), "dist"), bundle, { recursive: true });
	const native = join("native", "workspace-fs", "prebuilds");
	cpSync(join(sourceDir, native), join(pkg, native), { recursive: true });
	copyFileSync(join(sourceDir, "package.json"), join(pkg, "package.json"));
	const themes = join(pkg, "dist", "core", "theme");
	mkdirSync(themes, { recursive: true });
	for (const file of ["dark.json", "light.json"]) {
		copyFileSync(join(sourceDir, "src", "core", "theme", file), join(themes, file));
	}
	// A second source tree with the same version. Record the processes that actually load its CLI.
	const alternate = join(testPackageDir(), "checkout B");
	const alternatePackage = join(alternate, "packages", "coding-agent");
	cpSync(join(sourceDir, "src"), join(alternatePackage, "src"), { recursive: true });
	cpSync(join(sourceDir, native), join(alternatePackage, native), { recursive: true });
	copyFileSync(join(sourceDir, "package.json"), join(alternatePackage, "package.json"));
	copyFileSync(join(checkout, "volt-test.sh"), join(alternate, "volt-test.sh"));
	const marker = join(root, "checkout-b-pids");
	appendFileSync(
		join(alternatePackage, "src", "cli.ts"),
		`\nimport { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, process.pid + "\\n");\n`,
	);
	const alternateLauncher = ["bash", join(alternate, "volt-test.sh").replaceAll("\\", "/")];
	const installed = runtime(agentDir, projectDir, env, [process.execPath, join(bundle, "cli.js")]);
	const hasPowerShell = windows || spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"], { env }).status === 0;
	const dev = runtime(join(agentDir, "dev"), projectDir, env, hasPowerShell ? powershell : bash);
	try {
		installed.command("start");
		dev.command("start");
		const first = installed.instance();
		const second = dev.instance();
		expect(second.pid).not.toBe(first.pid);
		expect(second.socketPath).not.toBe(first.socketPath);
		const status = dev.command("status", alternateLauncher);
		expect(status).toContain(`pid: ${second.pid}`);
		expect(status).toContain("Development daemon");
		expect(status).toContain(`${windows ? "./volt-test.ps1" : "./volt-test.sh"} daemon restart`);
		const installedStatus = installed.command("status");
		expect(installedStatus).toContain(`pid: ${first.pid}`);
		expect(installedStatus).not.toContain("Development daemon");

		const normal = await installed.open();
		const source = await dev.open();
		expect(normal.workerPid).not.toBe(source.workerPid);
		await normal.reply("installed");
		await source.reply("development");
		for (const [side, own, other] of [
			[installed, normal, source],
			[dev, source, normal],
		] as const) {
			expect(await SessionManager.findForResume(side.sessions, own.id)).toBeDefined();
			expect(await SessionManager.findForResume(side.sessions, other.id)).toBeUndefined();
			expect(await own.client.query("settings")).toMatchObject({ blockImages: false });
			expect((await own.client.query("models")).models.some((model) => model.provider === "anthropic")).toBe(false);
		}
		const path = join(agentDir, "settings.json");
		const settings = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		writeFileSync(path, JSON.stringify({ ...settings, images: { blockImages: true } }));
		AuthStorage.create(join(agentDir, "auth.json")).set("anthropic", { type: "api_key", key: "sk-test" });
		for (const { client } of [normal, source]) {
			await vi.waitFor(
				async () => {
					expect(await client.query("settings")).toMatchObject({ blockImages: true });
					expect((await client.query("models")).models.some((model) => model.provider === "anthropic")).toBe(true);
				},
				{ timeout: 15_000, interval: 200 },
			);
		}

		await dev.detach();
		dev.command("restart", alternateLauncher);
		const replacement = dev.instance();
		expect(replacement.pid).not.toBe(second.pid);
		const switched = await dev.open(source.id);
		await switched.reply("after checkout switch");
		const loaded = readFileSync(marker, "utf8").trim().split(/\r?\n/).map(Number);
		expect(loaded).toContain(replacement.pid);
		expect(loaded).toContain(switched.workerPid);
		await normal.reply("after dev restart");
		await dev.stop();
		await normal.reply("after dev stop");
		dev.command("start");
		const resumed = await dev.open(source.id);
		expect(JSON.stringify(resumed.client.state.entries)).toContain("Faux reply to: development");
		await installed.detach();
		installed.command("restart");
		expect(installed.instance().pid).not.toBe(first.pid);
		await resumed.reply("after installed restart");
		await installed.stop();
		await resumed.reply("after installed stop");
	} finally {
		await Promise.all([dev.stop(), installed.stop()]);
	}
}, 240_000);
