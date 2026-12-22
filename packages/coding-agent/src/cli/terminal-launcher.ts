import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { readFileSync, statSync, unlinkSync } from "node:fs";
import { createConnection } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { isatty } from "node:tty";
import { lock } from "proper-lockfile";
import { getAgentDir, getPackageDir, isStandaloneBinary, VERSION } from "../config.ts";
import { loadWorkspaceFsNativeAddon } from "../core/workspace-fs/native-loader.ts";
import {
	ensurePrivateDirectorySync,
	hardenPrivateRegularFileSync,
	writePrivateNewFileSync,
} from "../utils/private-files.ts";
import { cleanupSelfUpdateQuarantine } from "../utils/self-update-native-quarantine.ts";
import { removeUncarriedEnvironment } from "../utils/uncarried-environment.ts";
import { interactiveLaunch } from "./terminal-route.ts";

export const terminalIds = ["WT_SESSION", "TERM_SESSION_ID", "ITERM_SESSION_ID", "TMUX_PANE"] as const;
interface Endpoint {
	pid: number;
	port: number;
	key: string;
}

/** Share only within the same installation, user, cwd, settings profile and environment. */
export function terminalGroup(env: NodeJS.ProcessEnv): string {
	const cli = isStandaloneBinary ? process.execPath : process.argv[1]!;
	const user = userInfo();
	return createHash("sha256")
		.update(
			JSON.stringify([
				user.uid,
				user.username,
				process.cwd(),
				process.execPath,
				cli,
				statSync(cli).mtimeMs,
				VERSION,
				Object.keys(env)
					.sort()
					.map((name) => [name, env[name]]),
			]),
		)
		.digest("hex");
}

export function ticketProof(key: string, role: "terminal" | "host", nonce: string): string {
	return createHmac("sha256", key).update(role).update(nonce).digest("hex");
}

function isEndpoint(value: unknown): value is Endpoint {
	if (!value || typeof value !== "object") return false;
	const { pid, port, key } = value as Partial<Endpoint>;
	return (
		typeof pid === "number" &&
		Number.isInteger(pid) &&
		pid > 0 &&
		typeof port === "number" &&
		Number.isInteger(port) &&
		port > 0 &&
		port <= 65535 &&
		typeof key === "string" &&
		/^[a-f0-9]{64}$/.test(key)
	);
}

async function startHost(): Promise<Endpoint> {
	const args = isStandaloneBinary ? [] : [process.argv[1]!];
	const child = spawn(process.execPath, [...args, "--terminal-host"], {
		detached: true,
		windowsHide: true,
		stdio: ["ignore", "ignore", "ignore", "ipc"],
	});
	try {
		return await new Promise<Endpoint>((resolve, reject) => {
			const timeout = setTimeout(() => reject(new Error("Terminal host startup timed out")), 15000);
			child.once("error", (error) => {
				clearTimeout(timeout);
				reject(error);
			});
			child.once("exit", () => {
				clearTimeout(timeout);
				reject(new Error("Terminal host exited during startup"));
			});
			child.once("message", (data) => {
				clearTimeout(timeout);
				if (isEndpoint(data) && data.pid === child.pid) resolve(data);
				else reject(new Error("Invalid terminal host endpoint"));
			});
		});
	} finally {
		if (child.connected) child.disconnect();
		child.unref();
	}
}

function recordPath(): string {
	const directory = join(getAgentDir(), "terminal-hosts");
	ensurePrivateDirectorySync(directory);
	return join(directory, `${terminalGroup(process.env)}.json`);
}

function readRecord(path: string): Endpoint | undefined {
	try {
		const stat = hardenPrivateRegularFileSync(path);
		if (process.getuid && stat.uid !== process.getuid()) throw new Error("Terminal host belongs to a different user");
		const saved: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!isEndpoint(saved)) throw new Error("Invalid terminal host record");
		return saved;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return undefined;
	}
}

// PID reuse and a concurrent idle shutdown can leave a record without a listener.
// The actual connection still has to prove the key before receiving view data.
function listening(port: number): Promise<boolean> {
	return new Promise((resolve, reject) => {
		const probe = createConnection(port, "127.0.0.1");
		probe.once("connect", () => {
			probe.destroy();
			resolve(true);
		});
		probe.once("error", (error: NodeJS.ErrnoException) => {
			if (error.code === "ECONNREFUSED") resolve(false);
			else reject(error);
		});
		probe.setTimeout(2000, () => probe.destroy(new Error("Terminal host probe timed out")));
	});
}

async function findHost(): Promise<Endpoint> {
	const path = recordPath();
	if (process.platform === "win32") {
		// The native writer also checks ownership and protects the directory DACL.
		const check = `${path}.${randomBytes(12).toString("hex")}`;
		await loadWorkspaceFsNativeAddon().writeWindowsPrivateFile(check, Buffer.alloc(0));
		unlinkSync(check);
	}
	const release = await lock(path, {
		realpath: false,
		stale: 30000,
		retries: { retries: 100, minTimeout: 50, maxTimeout: 150 },
	});
	try {
		const saved = readRecord(path);
		if (saved) {
			try {
				process.kill(saved.pid, 0);
				if (await listening(saved.port)) return saved;
				unlinkSync(path);
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code !== "ESRCH" && code !== "ENOENT") throw error;
				if (code === "ESRCH" && readRecord(path)?.key === saved.key) unlinkSync(path);
			}
		}
		const endpoint = await startHost();
		if (process.platform === "win32")
			await loadWorkspaceFsNativeAddon().writeWindowsPrivateFile(path, Buffer.from(JSON.stringify(endpoint)));
		else writePrivateNewFileSync(path, JSON.stringify(endpoint));
		return endpoint;
	} finally {
		await release();
	}
}

export async function launchTerminal(host: boolean): Promise<void> {
	const resume = process.env.OSC7577_TOKEN;
	removeUncarriedEnvironment(process.env);
	const ids: Record<string, string> = {};
	for (const name of terminalIds) {
		const value = process.env[name];
		if (value !== undefined) ids[name] = value;
		delete process.env[name];
	}
	if (host) {
		if (!process.send) throw new Error("A terminal host requires the native launcher");
		cleanupSelfUpdateQuarantine(getPackageDir());
		const path = recordPath();
		process.once("exit", () => {
			try {
				if (readRecord(path)?.pid === process.pid) unlinkSync(path);
			} catch {
				// A later launcher also checks for records left behind by a crashed host.
			}
		});
		// Launchers are transient. Only the shared host loads the interactive renderer.
		const { serveTerminals } = await import("../modes/interactive/terminal-host.ts");
		await serveTerminals();
		return;
	}
	if (isatty(0) || isatty(1)) throw new Error("The terminal adapter requires a private output pipe");
	// argv comes from the foreground adapter through an anonymous pipe, never a host command line.
	const request = readFileSync(0);
	if (request.length > 120000 || (request.length && request.at(-1) !== 0)) throw new Error("Invalid terminal request");
	const argv = request.length ? request.toString("utf8").split("\0").slice(0, -1) : [];
	const parsed = interactiveLaunch(argv);
	const payload = JSON.stringify({ ids, resume, argv });
	if (!parsed || Buffer.byteLength(payload) > 128 * 1024 - 4) {
		process.stdout.write("direct");
		return;
	}
	if (parsed.profile !== undefined) process.env.VOLT_PROFILE = parsed.profile.trim();
	if (argv.includes("--offline")) process.env.VOLT_OFFLINE = "1";
	const { port, key } = await findHost();
	// The native adapter exchanges single-use proofs before forwarding terminal data.
	// Send the per-view payload via its anonymous stdout pipe, never via argv or a file.
	const nonce = Date.now().toString(16).padStart(16, "0") + randomBytes(16).toString("hex");
	const hello = nonce + ticketProof(key, "terminal", nonce);
	process.stdout.write([port, hello, ticketProof(key, "host", nonce), payload].join("\n"));
}
