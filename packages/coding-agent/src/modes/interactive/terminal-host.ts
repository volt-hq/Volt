import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { PassThrough, Writable } from "node:stream";
import { ProcessTerminal, withTerminalContext } from "@hansjm10/volt-tui";
import { isTruthyEnvFlag } from "../../cli/startup.ts";
import { terminalIds, ticketProof } from "../../cli/terminal-launcher.ts";
import { interactiveLaunch } from "../../cli/terminal-route.ts";
import { getAgentDir } from "../../config.ts";
import { applyHttpProxySettings, deferHttpDispatcher } from "../../core/http-dispatcher.ts";
import { assertValidSessionId } from "../../core/session-manager.ts";
import { SettingsManager } from "../../core/settings-manager.ts";
import { withViewTheme } from "../../core/theme/active.ts";
import { runInteractive } from "../../main-interactive.ts";
import { type ForegroundOutcome, type TerminalView, views } from "./terminal-view.ts";

export function runInTerminalView<T>(view: TerminalView, run: () => T): T {
	return views.run(view, () => withTerminalContext(view.env, () => withViewTheme(run)));
}

const MAX_INPUT = 128 * 1024;
const MAX_OUTPUT = 8 * 1024 * 1024;
const TICKET_LIFETIME = 15000;
/** What the native adapter's answers mean, by their number. */
const FOREGROUND_OUTCOMES: readonly ForegroundOutcome[] = ["failed", "succeeded", "not started"];

export function acceptTicket(hello: Buffer, key: string, used: Set<string>): string | undefined {
	const nonce = hello.subarray(0, 48).toString("utf8");
	if (hello.length !== 112 || !/^[a-f0-9]{48}$/.test(nonce) || used.has(nonce)) return;
	const age = Date.now() - Number.parseInt(nonce.slice(0, 16), 16);
	if (age < 0 || age > TICKET_LIFETIME) return;
	if (!timingSafeEqual(hello.subarray(48), Buffer.from(ticketProof(key, "terminal", nonce)))) return;
	used.add(nonce);
	setTimeout(() => used.delete(nonce), TICKET_LIFETIME + 1).unref();
	return ticketProof(key, "host", nonce);
}

// The native peer uses the same one-byte tag and big-endian byte length.
// Bound queues per socket so a stopped terminal cannot pin other views' frames.
function send(socket: Socket, tag: string, data: Buffer): void {
	if (socket.destroyed || socket.writableEnded) return;
	if (socket.writableLength + data.length > MAX_OUTPUT) {
		socket.destroy();
		return;
	}
	const header = Buffer.allocUnsafe(5);
	header[0] = tag.charCodeAt(0);
	header.writeUInt32BE(data.length, 1);
	socket.write(Buffer.concat([header, data]));
}

function openView(socket: Socket, payload: Buffer): (tag: string, data: Buffer) => PassThrough | undefined {
	const { ids, resume, argv } = JSON.parse(payload.subarray(4).toString("utf8")) as {
		ids: Record<string, unknown>;
		argv: unknown;
		resume?: unknown;
	};
	if (resume !== undefined && typeof resume !== "string") throw new Error("Invalid resume token");
	if (!Array.isArray(argv) || !argv.every((arg): arg is string => typeof arg === "string" && !arg.includes("\0")))
		throw new Error("Invalid terminal arguments");
	const parsed = interactiveLaunch(argv);
	if (
		!parsed ||
		(parsed.profile !== undefined && parsed.profile.trim() !== process.env.VOLT_PROFILE) ||
		(parsed.offline && !isTruthyEnvFlag(process.env.VOLT_OFFLINE))
	)
		throw new Error("Incompatible terminal arguments");
	const env = { ...process.env };
	for (const name of terminalIds) {
		const value = ids[name];
		if (value !== undefined && typeof value !== "string") throw new Error("Invalid terminal ID");
		if (value !== undefined) env[name] = value;
	}
	const input = new PassThrough({ highWaterMark: MAX_INPUT });
	const output = Object.assign(
		new Writable({
			write(data: Buffer, _encoding, callback) {
				send(socket, "O", data);
				callback();
			},
		}),
		{ columns: payload.readUInt16BE(0), rows: payload.readUInt16BE(2) },
	);
	const terminal = new ProcessTerminal({ input, output });
	const disconnect = new AbortController();
	let foreground: ((outcome: ForegroundOutcome) => void) | undefined;
	let exitCode = 0;
	const done = Promise.withResolvers<void>();
	const view: TerminalView = {
		terminal,
		env,
		disconnected: disconnect.signal,
		finished: done.promise,
		finish(status) {
			exitCode = status;
			done.resolve();
		},
		foreground(launch) {
			if (foreground || socket.destroyed) return Promise.resolve("failed");
			return new Promise((resolve) => {
				foreground = resolve;
				send(socket, launch ? "E" : "S", Buffer.from(launch?.join("\0") ?? ""));
			});
		},
	};
	return runInTerminalView(view, () => {
		socket.once(
			"close",
			AsyncLocalStorage.bind(() => {
				disconnect.abort();
				foreground?.("failed");
				input.end();
			}),
		);
		const cwd = process.cwd();
		const agentDir = getAgentDir();
		const requestedProfile = env.VOLT_PROFILE?.trim() || undefined;
		const startupSettingsManager = SettingsManager.create(cwd, agentDir, {
			projectTrusted: false,
			profile: requestedProfile,
		});
		// After this acknowledgement an attach must never be replayed, even if the host exits.
		send(socket, "A", Buffer.alloc(0));
		void Promise.resolve()
			.then(() => {
				if (parsed.sessionId !== undefined) assertValidSessionId(parsed.sessionId);
				return runInteractive(
					parsed,
					{
						cwd,
						agentDir,
						startupSettingsManager,
						requestedProfile,
						requestedSessionName: parsed.name?.trim(),
						extensionFactories: undefined,
					},
					resume,
				);
			})
			.catch((error) => {
				exitCode = 1;
				const message = error instanceof Error ? error.message : String(error);
				terminal.write(`Volt: ${message}\n`.replaceAll("\n", "\r\n"));
			})
			.finally(() => {
				send(socket, "Q", Buffer.from([exitCode]));
				socket.end();
				socket.setTimeout(2000, () => socket.destroy());
			});
		// The socket was accepted outside this view. Re-enter its context for each event.
		return AsyncLocalStorage.bind((tag: string, data: Buffer) => {
			if (tag === "I") {
				if (!input.write(data)) return input;
			} else if (tag === "R" && data.length === 4) {
				output.columns = data.readUInt16BE(0);
				output.rows = data.readUInt16BE(2);
				output.emit("resize");
			} else if (tag === "F" && data.length === 1 && foreground && data[0] < FOREGROUND_OUTCOMES.length) {
				foreground(FOREGROUND_OUTCOMES[data[0]]);
				foreground = undefined;
			} else socket.destroy();
			return undefined;
		});
	});
}

export function attachTerminal(socket: Socket, key: string, used: Set<string>, attached: () => void): void {
	socket.setNoDelay();
	socket.setTimeout(5000, () => socket.destroy());
	socket.on("error", () => socket.destroy());
	let authenticated = false;
	let receive: ReturnType<typeof openView> | undefined;
	let header: Buffer | undefined;
	let blocked = false;
	const consume = () => {
		if (blocked) return;
		try {
			if (!authenticated) {
				const hello: Buffer | null = socket.read(112);
				if (!hello) return;
				const proof = acceptTicket(hello, key, used);
				if (!proof) return void socket.destroy();
				socket.write(proof);
				authenticated = true;
			}
			while (!socket.destroyed) {
				header ??= socket.read(5) as Buffer | undefined;
				if (!header) return;
				const tag = String.fromCharCode(header[0]!);
				const size = header.readUInt32BE(1);
				if (!size || size > MAX_INPUT) return void socket.destroy();
				const data: Buffer | null = socket.read(size);
				if (!data) return;
				header = undefined;
				if (receive) {
					// Backpressure belongs to this socket alone, including pastes during startup.
					const input = receive(tag, data);
					if (input) {
						blocked = true;
						input.once("drain", () => {
							blocked = false;
							consume();
						});
						return;
					}
				} else {
					if (tag !== "A" || data.length < 5) return void socket.destroy();
					socket.setTimeout(0);
					attached();
					receive = openView(socket, data);
				}
			}
		} catch {
			socket.destroy();
		}
	};
	socket.on("readable", consume);
}

export async function serveTerminals(): Promise<void> {
	const key = randomBytes(32).toString("hex");
	const used = new Set<string>();
	if (isTruthyEnvFlag(process.env.VOLT_OFFLINE)) process.env.VOLT_SKIP_VERSION_CHECK = "1";
	const settings = SettingsManager.create(process.cwd(), getAgentDir(), {
		projectTrusted: false,
		profile: process.env.VOLT_PROFILE,
	});
	applyHttpProxySettings(settings.getGlobalSettings().httpProxy);
	deferHttpDispatcher();
	let live = 0;
	let idle = setTimeout(() => process.exit(0), 30000);
	const server = createServer((socket) => {
		attachTerminal(socket, key, used, () => {
			clearTimeout(idle);
			live++;
			socket.once("close", () => {
				if (--live === 0) idle = setTimeout(() => process.exit(0), 10000);
			});
		});
	});
	server.maxConnections = 64;
	server.listen(0, "127.0.0.1", () => {
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Missing terminal listener");
		process.send?.({ pid: process.pid, port: address.port, key });
	});
}
