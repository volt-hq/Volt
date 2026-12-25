/**
 * The native terminal adapter, built from its source and run in a pseudo-terminal against a host the test plays. It
 * runs the program and arguments the host sends, and answers 0 when that ended with an error, 1 when it ended well and
 * 2 when it could not start.
 */

import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const BUILD_SCRIPT = new URL("../../../scripts/terminal-adapter.mjs", import.meta.url).href;
const HELLO = "h".repeat(112);
const PROOF = "p".repeat(64);
const TOKEN = "terminal-resume-token";
/** Runs its arguments in a pseudo-terminal and passes on what they print, such as why the adapter gave up. */
const TERMINAL = `
import os, pty, sys
pid, terminal = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
try:
    while data := os.read(terminal, 65536):
        os.write(1, data)
except OSError:
    pass
sys.exit(os.WEXITSTATUS(os.waitpid(pid, 0)[1]))
`;
/** A cold build with a busy machine's compiler. */
const BUILD_LIMIT_MS = 180_000;

const runs = (tool: string) => spawnSync(tool, ["--version"], { stdio: "ignore" }).status === 0;
// The adapter's terminal is a pseudo-terminal of Python's. CI's Linux has all three, and may not skip this quietly.
const required = process.platform === "linux" && !!process.env.CI && process.env.CI !== "false";
const buildable = process.platform !== "win32" && (required || ["rustc", "cc", "python3"].every(runs));

interface Adapter {
	pid: number;
	/** The resume token in the adapter's environment. */
	token: string | undefined;
	/** Send a frame and resolve the adapter's answer to it. */
	ask(tag: "E" | "S", words?: readonly string[]): Promise<number>;
}

describe.skipIf(!buildable)("the native terminal adapter", () => {
	let folder: string;
	let binary: string;
	let bootstrap: string;
	let server: Server | undefined;
	let terminal: ChildProcess | undefined;
	let socket: Socket | undefined;

	beforeAll(() => {
		folder = realpathSync(mkdtempSync(join(tmpdir(), "volt-adapter-")));
		// It takes the paths of Node and the bootstrap from its arguments under this name only.
		binary = join(folder, "volt-ui");
		bootstrap = join(folder, "bootstrap.cjs");
		execFileSync(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				`import { buildTerminalAdapter } from ${JSON.stringify(BUILD_SCRIPT)}; buildTerminalAdapter(...process.argv.slice(1));`,
				binary,
				join(folder, "notices"),
			],
			{ stdio: ["ignore", "ignore", "inherit"] },
		);
		writeFileSync(
			bootstrap,
			`const payload = JSON.stringify({ pid: process.ppid, token: process.env.OSC7577_TOKEN });
process.stdout.write([process.env.TEST_PORT, "${HELLO}", "${PROOF}", payload].join("\\n"));\n`,
		);
	}, BUILD_LIMIT_MS);

	afterEach(async () => {
		const ended = terminal && terminal.exitCode === null ? once(terminal, "exit") : undefined;
		// The host's last frame: the adapter leaves with this status.
		socket?.end(Buffer.from([81, 0, 0, 0, 1, 0]));
		server?.close();
		if (!socket) terminal?.kill();
		await ended;
		server = terminal = socket = undefined;
	});

	afterAll(() => rmSync(folder, { recursive: true, force: true }));

	/** Start the adapter as the npm bin does, and attach it. */
	async function start(env: NodeJS.ProcessEnv = {}): Promise<Adapter> {
		server = createServer();
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("No listener");
		const environment: NodeJS.ProcessEnv = { ...process.env, ...env, TEST_PORT: String(address.port) };
		// With one of these the adapter starts Volt without a host.
		for (const name of ["NODE_OPTIONS", "VOLT_SHARED_UI", "VOLT_STARTUP_BENCHMARK"]) delete environment[name];
		terminal = spawn("python3", ["-c", TERMINAL, binary, process.execPath, bootstrap], {
			env: environment,
			stdio: ["ignore", "inherit", "inherit"],
		});
		const attached = once(server, "connection") as Promise<[Socket]>;
		const left = once(terminal, "exit").then(([status]) => {
			throw new Error(`The adapter left with ${status} before it attached`);
		});
		// Of no interest once it attached.
		left.catch(() => {});
		const [connection] = await Promise.race([attached, left]);
		socket = connection;
		let received = Buffer.alloc(0);
		connection.on("data", (data) => {
			received = Buffer.concat([received, data]);
		});
		const take = async (length: number): Promise<Buffer> => {
			await vi.waitUntil(() => received.length >= length);
			const taken = received.subarray(0, length);
			received = received.subarray(length);
			return taken;
		};
		const receive = async (): Promise<{ tag: string; data: Buffer }> => {
			const header = await take(5);
			return { tag: header.toString("latin1", 0, 1), data: await take(header.readUInt32BE(1)) };
		};
		const send = (tag: string, data: Buffer) => {
			const header = Buffer.from([tag.charCodeAt(0), 0, 0, 0, 0]);
			header.writeUInt32BE(data.length, 1);
			connection.write(Buffer.concat([header, data]));
		};

		expect((await take(HELLO.length)).toString()).toBe(HELLO);
		connection.write(PROOF);
		const { tag, data } = await receive();
		expect(tag).toBe("A");
		send("A", Buffer.alloc(0));
		return {
			// The terminal's size comes before what the bootstrap said.
			...(JSON.parse(data.toString("utf8", 4)) as Pick<Adapter, "pid" | "token">),
			async ask(tag, words = []) {
				send(tag, Buffer.from(words.join("\0")));
				const answer = await receive();
				expect({ tag: answer.tag, length: answer.data.length }).toEqual({ tag: "F", length: 1 });
				return answer.data[0]!;
			},
		};
	}

	it("answers whether the program ended with an error, ended well or could not start", async () => {
		const plain = join(folder, "plain");
		writeFileSync(plain, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
		const adapter = await start();
		expect(await adapter.ask("E", [process.execPath, "-e", "process.exit(3)"])).toBe(0);
		expect(await adapter.ask("E", [process.execPath, "-e", ""])).toBe(1);
		expect(await adapter.ask("E", ["volt-missing", "draft"])).toBe(2);
		expect(await adapter.ask("E", [join(folder, "missing"), "draft"])).toBe(2);
		expect(await adapter.ask("E", [plain, "draft"])).toBe(2);
	});

	it("runs what the host sends and not VISUAL or EDITOR, and keeps its resume token to itself", async () => {
		const marker = join(folder, "marker");
		const configured = join(folder, "configured");
		writeFileSync(configured, `#!/bin/sh\n: > '${marker}'\n`, { mode: 0o755 });
		const editor = join(folder, "editor.cjs");
		writeFileSync(
			editor,
			`const [out, ...args] = process.argv.slice(2);
require("node:fs").writeFileSync(out, JSON.stringify({ args, token: process.env.OSC7577_TOKEN ?? null }));\n`,
		);
		const out = join(folder, "out.json");
		const adapter = await start({ VISUAL: configured, EDITOR: configured, OSC7577_TOKEN: TOKEN });
		expect(adapter.token).toBe(TOKEN);
		expect(await adapter.ask("E", [process.execPath, editor, out, "--wait", "a draft", ""])).toBe(1);
		expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({ args: ["--wait", "a draft", ""], token: null });
		expect(existsSync(marker)).toBe(false);
	});

	it("stops itself for Ctrl+Z, and answers once it is continued", async () => {
		const adapter = await start();
		const state = () => execFileSync("ps", ["-o", "stat=", "-p", String(adapter.pid)], { encoding: "utf8" }).trim();
		let answered = false;
		const answer = adapter.ask("S").finally(() => {
			answered = true;
		});
		try {
			await vi.waitFor(() => expect(state()).toMatch(/^T/));
			expect(answered).toBe(false);
		} finally {
			process.kill(adapter.pid, "SIGCONT");
		}
		expect(await answer).toBe(1);
	});
});
