import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { readFileSync, statSync, unlinkSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { lock } from "proper-lockfile";
import { getAgentDir, isStandaloneBinary, VERSION } from "../config.ts";
import {
	ensurePrivateDirectorySync,
	hardenPrivateRegularFileSync,
	writePrivateNewFileSync,
} from "../utils/private-files.ts";
import { removeUncarriedEnvironment } from "../utils/uncarried-environment.ts";

export const terminalIds = ["WT_SESSION", "TERM_SESSION_ID", "ITERM_SESSION_ID"] as const;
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

async function findHost(): Promise<Endpoint> {
	const path = recordPath();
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
				return saved;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
				unlinkSync(path);
			}
		}
		const endpoint = await startHost();
		writePrivateNewFileSync(path, JSON.stringify(endpoint));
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
	if (process.stdout.isTTY) throw new Error("The terminal adapter requires a private output pipe");
	const { port, key } = await findHost();
	// The native adapter exchanges single-use proofs before forwarding terminal data.
	// Send the per-view payload via its anonymous stdout pipe, never via argv or a file.
	const nonce = Date.now().toString(16).padStart(16, "0") + randomBytes(16).toString("hex");
	const hello = nonce + ticketProof(key, "terminal", nonce);
	process.stdout.write([port, hello, ticketProof(key, "host", nonce), JSON.stringify({ ids, resume })].join("\n"));
}
