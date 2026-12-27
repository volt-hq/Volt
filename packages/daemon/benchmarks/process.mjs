// From packages/daemon: node --conditions=volt-source benchmarks/process.mjs [--runs N] [--binary PATH]
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { openDaemonConversation } from "../../coding-agent/src/client/daemon-conversation.ts";
import { ProtocolClient } from "../../coding-agent/src/client/protocol-client.ts";
import { VERSION } from "../../coding-agent/src/config.ts";
import { createDaemonClient } from "../../coding-agent/src/daemon/control-client.ts";
import { readPidfile } from "../../coding-agent/src/daemon/pidfile.ts";

const windows = process.platform === "win32";
const target = process.env.CARGO_TARGET_DIR || join(import.meta.dirname, "../target");
const release = resolve(target, "release", windows ? "voltd.exe" : "voltd");
const cli = resolve(import.meta.dirname, "../../coding-agent/src/cli.ts");

function rssBytes(pid, env) {
	assert.ok(Number.isSafeInteger(pid) && pid > 0);
	const options = { env, cwd: env.HOME, encoding: "utf8", windowsHide: true, timeout: 5000, killSignal: "SIGKILL" };
	let bytes;
	if (windows) {
		const shell = join(env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
		const command = `[Diagnostics.Process]::GetProcessById(${pid}).WorkingSet64`;
		bytes = Number(execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", command], options));
	} else if (process.platform === "linux") {
		const status = readFileSync(`/proc/${pid}/status`, "utf8");
		bytes = Number(/^VmRSS:\s+(\d+) kB/m.exec(status)?.[1]) * 1024;
	} else {
		bytes = Number(execFileSync("ps", ["-p", String(pid), "-o", "rss="], options)) * 1024;
	}
	assert.ok(Number.isSafeInteger(bytes) && bytes > 0, `Could not measure RSS for pid ${pid}`);
	return bytes;
}

async function bounded(operation, phase, ms = 5000) {
	const { promise, reject } = Promise.withResolvers();
	const timer = setTimeout(() => reject(new Error(`${phase} timed out`)), ms);
	const interrupt = () => reject(new Error(`${phase} interrupted`));
	process.once("SIGINT", interrupt);
	process.once("SIGTERM", interrupt);
	try {
		return await Promise.race([operation, promise]);
	} finally {
		clearTimeout(timer);
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", interrupt);
	}
}

async function waitForEndpoint(agent, daemon) {
	const path = join(agent, "daemon/voltd.pid");
	while (daemon.exitCode === null && daemon.signalCode === null) {
		const endpoint = readPidfile(path);
		if (endpoint) return endpoint;
		await delay(1);
	}
	throw new Error(`voltd exited before publishing its endpoint (${daemon.exitCode ?? daemon.signalCode})`);
}

async function sample(binary, root) {
	const home = join(root, "home");
	const agent = join(root, "agent");
	const cwd = join(root, "workspace");
	mkdirSync(home);
	mkdirSync(cwd);
	// Use the same allowlist for the daemon and the terminal environment it gives the worker.
	const env = {
		...(windows ? { SystemRoot: process.env.SystemRoot, APPDATA: home, LOCALAPPDATA: home } : {}),
		PATH: windows ? join(process.env.SystemRoot, "System32") : "/usr/bin:/bin",
		HOME: home,
		USERPROFILE: home,
		TMPDIR: root,
		TMP: root,
		TEMP: root,
		GIT_CEILING_DIRECTORIES: root,
		GIT_CONFIG_NOSYSTEM: "1",
		VOLT_DAEMON_INHERIT_ENV: "1",
		VOLT_OFFLINE: "1",
		NODE_DISABLE_COMPILE_CACHE: "1",
	};
	const client = new ProtocolClient();
	let control;
	// Run the TypeScript worker directly, without a checkout-local transpiler cache.
	const args = ["--agent-dir", agent, "--", process.execPath, "--conditions=volt-source", cli];
	const start = performance.now();
	const daemon = spawn(binary, args, { cwd: root, env, windowsHide: true, stdio: ["ignore", "ignore", "inherit"] });
	await once(daemon, "spawn");
	const exit = once(daemon, "exit");
	try {
		const endpoint = await bounded(waitForEndpoint(agent, daemon), "voltd startup", 10_000);
		assert.equal(endpoint.pid, daemon.pid);
		control = createDaemonClient({
			socketPath: endpoint.socketPath,
			authToken: endpoint.token,
			client: "tui",
			version: VERSION,
			reconnect: false,
		});
		const idle = await bounded(control.request({ type: "status" }), "authenticated status");
		const startupMs = performance.now() - start;
		assert.equal(idle.pid, daemon.pid);
		assert.deepEqual(idle.workers, []);
		const idleDaemonRssBytes = rssBytes(daemon.pid, env);

		const request = {
			target: { kind: "new" },
			clientKey: "benchmark",
			workspaceRegistration: "local",
			spawn: {
				cwd,
				env,
				config: { trust: false, noExtensions: true, noSkills: true, noContextFiles: true },
				session: {},
				persist: true,
			},
		};
		const opening = performance.now();
		const { opened, transport } = await bounded(
			openDaemonConversation(control, request),
			"conversation open",
			60_000,
		);
		await bounded(client.connect(transport), "conversation connect", 15_000);
		const openConnectMs = performance.now() - opening;
		assert.equal(opened.spawned, true);
		assert.equal(opened.selection, "created");
		assert.equal(client.conversation, opened.sessionId);
		const { workers } = await bounded(control.request({ type: "status" }), "worker status");
		assert.equal(workers.length, 1);
		assert.equal(workers[0].state, "live");
		assert.deepEqual(workers[0].sessionIds, [opened.sessionId]);
		return { startupMs, idleDaemonRssBytes, openConnectMs, workerRssBytes: rssBytes(workers[0].pid, env) };
	} finally {
		try {
			await bounded(client.stop(), "client stop");
			if (control?.connectionState === "connected") {
				const response = await bounded(control.request({ type: "shutdown" }), "daemon shutdown");
				assert.equal(response.type, "ok");
				const [code] = await bounded(exit, "daemon exit", 10_000);
				assert.equal(code, 0);
			}
		} finally {
			await control?.close();
			if (daemon.exitCode === null && daemon.signalCode === null) {
				daemon.kill("SIGKILL");
				await bounded(exit, "forced daemon exit");
			}
		}
	}
}

async function main() {
	const { values } = parseArgs({
		options: { runs: { type: "string", default: "5" }, binary: { type: "string", default: release } },
	});
	const runs = Number(values.runs);
	if (!/^\d+$/.test(values.runs) || !Number.isSafeInteger(runs) || runs < 1) {
		throw new Error("--runs must be a positive integer");
	}
	const binary = resolve(values.binary);
	const samples = [];
	for (let i = 0; i < runs; i++) {
		const root = mkdtempSync(join(tmpdir(), "voltd-bench-"));
		try {
			samples.push(await sample(binary, root));
		} finally {
			rmSync(root, { recursive: true, force: true, maxRetries: 10 });
		}
	}
	const medians = {};
	for (const key of Object.keys(samples[0])) {
		const sorted = samples.map((sample) => sample[key]).sort((a, b) => a - b);
		medians[key] = (sorted[Math.floor((runs - 1) / 2)] + sorted[Math.floor(runs / 2)]) / 2;
	}
	console.log(JSON.stringify({ binary, runs, samples, medians }, null, 2));
}

main().catch((error) => {
	console.error(error.message);
	process.exitCode = 1;
});
