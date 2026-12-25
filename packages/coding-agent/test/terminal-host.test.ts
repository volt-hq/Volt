import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
	getCapabilities,
	getCellDimensions,
	getKeybindings,
	isKittyProtocolActive,
	KeybindingsManager,
	ProcessTerminal,
	setCapabilities,
	setCellDimensions,
	setKeybindings,
	setKittyProtocolActive,
	TUI_KEYBINDINGS,
} from "@hansjm10/volt-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../src/cli/args.ts";
import { processFileArguments } from "../src/cli/file-processor.ts";
import { terminalGroup, ticketProof } from "../src/cli/terminal-launcher.ts";
import { interactiveLaunch, resolveAppMode } from "../src/cli/terminal-route.ts";
import { getCurrentThemeName, initTheme, onThemeChange, setTheme, theme } from "../src/core/theme/state.ts";
import { runInteractive } from "../src/main-interactive.ts";
import { editInExternalEditor, editorLaunch } from "../src/modes/interactive/external-editor.ts";
import { acceptTicket, attachTerminal, runInTerminalView } from "../src/modes/interactive/terminal-host.ts";
import { terminalView } from "../src/modes/interactive/terminal-view.ts";

vi.mock("../src/main-interactive.ts", () => ({ runInteractive: vi.fn() }));

function proof(key: string, time: number) {
	const nonce = time.toString(16).padStart(16, "0") + randomBytes(16).toString("hex");
	return { nonce, hello: Buffer.from(nonce + ticketProof(key, "terminal", nonce)) };
}

/** Play the adapter up to its request for a view with `argv`. `received` gives what the host sent after its proof. */
async function attachAdapter(argv: string[]) {
	const key = randomBytes(32).toString("hex");
	const server = createServer((socket) => attachTerminal(socket, key, new Set(), () => {}));
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No listener");
	const socket = connect(address.port, "127.0.0.1");
	const close = () => {
		socket.destroy();
		server.close();
	};
	try {
		const { hello, nonce } = proof(key, Date.now());
		socket.write(hello);
		const [response] = await once(socket, "data");
		expect(response.toString()).toBe(ticketProof(key, "host", nonce));
		const replies: Buffer[] = [];
		socket.on("data", (chunk) => replies.push(chunk));
		const args = Buffer.from(JSON.stringify({ ids: {}, argv }));
		const header = Buffer.from([65, 0, 0, 0, 0, 0, 80, 0, 24]);
		header.writeUInt32BE(args.length + 4, 1);
		socket.write(Buffer.concat([header, args]));
		return { socket, received: () => Buffer.concat(replies), close };
	} catch (error) {
		close();
		throw error;
	}
}

describe("terminal routing", () => {
	it("keeps pipes and commands in the original CLI", () => {
		for (const [input, output] of [
			[true, false],
			[false, true],
			[false, false],
		]) {
			expect(resolveAppMode(parseArgs([]), input, output)).toBe("print");
		}
		for (const argv of [
			["--version"],
			["--help"],
			["--list-models"],
			["--export", "file"],
			["--print"],
			["--mode", "json"],
			["--mode", "rpc"],
			["--profile", "foo", "daemon", "worker"],
			["remote"],
			["config"],
			["store"],
			["mcp"],
			["install"],
			["remove"],
			["uninstall"],
			["update"],
			["list"],
			["lsp", "audit"],
			["--api-key", "example"],
			["--api-key=example"],
			["--session-id", "foo", "--resume"],
			["--fork", "foo", "--continue"],
			["--profile"],
			["--name", " "],
		])
			expect(interactiveLaunch(argv), argv.join(" ")).toBeUndefined();
	});

	it("preserves session, trust, prompt, extension and file arguments", () => {
		for (const argv of [
			[],
			["--resume"],
			["-c"],
			["--fork", "target"],
			["--session", "a path"],
			["--session-id", "new"],
			["--no-session"],
			["--approve"],
			["--no-approve"],
		]) {
			expect(interactiveLaunch(argv)).toEqual(parseArgs(argv));
		}
		const argv = ["--profile", "work", "--offline", "--model", "example", "--custom=yes", "@a file", "test prompt"];
		const parsed = interactiveLaunch(argv);
		expect(parsed).toMatchObject({
			profile: "work",
			offline: true,
			model: "example",
			messages: ["test prompt"],
			fileArgs: ["a file"],
		});
		expect(parsed?.unknownFlags.get("custom")).toBe("yes");
	});
});

describe("native terminal host", () => {
	it("acknowledges a view before a local session error and reports its exit status", async () => {
		const { socket, received, close } = await attachAdapter(["--session-id", "../invalid"]);
		try {
			await once(socket, "end");
			const bytes = received();
			expect(bytes.subarray(0, 5)).toEqual(Buffer.from([65, 0, 0, 0, 0]));
			expect(bytes.toString()).toContain("Volt:");
			expect(bytes.subarray(-6)).toEqual(Buffer.from([81, 0, 0, 0, 1, 1]));
		} finally {
			close();
		}
	});

	describe("starting the external editor through the adapter", () => {
		const command = "node --wait";
		let folder: string;

		beforeEach(() => {
			folder = mkdtempSync(join(tmpdir(), "volt-terminal-host-"));
		});

		afterEach(() => {
			vi.mocked(runInteractive).mockReset();
			rmSync(folder, { recursive: true, force: true });
		});

		/** Edit "draft" in a view, change the draft as an editor would, and give the adapter's answer. */
		async function edit(answer: number) {
			const draftFolder = join(folder, "draft");
			const ui = { mode: "regular" as const, stop: vi.fn(), start: vi.fn(), requestRender: vi.fn() };
			const scratch = {
				create: () => {
					mkdirSync(draftFolder);
					return draftFolder;
				},
				remove: (path: string) => rmSync(path, { recursive: true }),
			};
			const edited = Promise.withResolvers<string | undefined>();
			vi.mocked(runInteractive).mockImplementation(async () => {
				edited.resolve(editInExternalEditor(ui, command, "draft", scratch));
				await edited.promise.catch(() => {});
			});
			const { socket, received, close } = await attachAdapter([]);
			try {
				// After the five bytes that acknowledge the view.
				const frame = await vi.waitFor(() => {
					const bytes = received().subarray(5);
					expect(bytes.length).toBeGreaterThan(5);
					expect(bytes.length).toBe(5 + bytes.readUInt32BE(1));
					return bytes;
				});
				const draftFile = join(draftFolder, "draft.volt.md");
				expect(frame.toString("utf8", 0, 1)).toBe("E");
				expect(frame.toString("utf8", 5).split("\0")).toEqual([...editorLaunch(command)!, draftFile]);
				expect(readFileSync(draftFile, "utf8")).toBe("draft");
				writeFileSync(draftFile, "changed\n");
				const closed = once(socket, "close");
				socket.write(Buffer.from([70, 0, 0, 0, 1, answer]));
				const outcome = await edited.promise.then(
					(text) => ({ text }),
					(error: Error) => ({ error: error.message }),
				);
				await closed;
				expect(existsSync(draftFolder)).toBe(false);
				return {
					outcome,
					restarted: ui.start.mock.calls.length === 1,
					frames: received().subarray(5 + frame.length),
				};
			} finally {
				close();
			}
		}

		/** The host's last frame: the view ended well. */
		const ended = Buffer.from([81, 0, 0, 0, 1, 0]);

		it.each([
			{ answer: 0, means: "ended with an error", outcome: { text: undefined } },
			{ answer: 1, means: "ended well", outcome: { text: "changed" } },
			{
				answer: 2,
				means: "could not start",
				outcome: { error: `Could not start the external editor: ${command}. Check $VISUAL and $EDITOR.` },
			},
		])("reads answer $answer as an editor that $means", async ({ answer, outcome }) => {
			expect(await edit(answer)).toEqual({ outcome, restarted: true, frames: ended });
		});

		it("drops an adapter that gives any other answer", async () => {
			expect(await edit(3)).toEqual({ outcome: { text: undefined }, restarted: false, frames: Buffer.alloc(0) });
		});
	});

	it("splits incompatible launch environments and ignores key ordering", () => {
		const a = { VOLT_PROFILE: "work", EDITOR: "vim" };
		expect(terminalGroup(a)).toBe(terminalGroup({ EDITOR: "vim", VOLT_PROFILE: "work" }));
		expect(terminalGroup(a)).not.toBe(terminalGroup({ ...a, VOLT_PROFILE: "home" }));
		expect(terminalGroup(a)).not.toBe(terminalGroup({ ...a, EDITOR: "code" }));
	});

	it("requires a fresh, single-use proof before sending the host proof", () => {
		const key = randomBytes(32).toString("hex");
		const used = new Set<string>();
		const { nonce, hello } = proof(key, Date.now());
		expect(acceptTicket(hello, "other", used)).toBeUndefined();
		expect(acceptTicket(hello.subarray(1), key, used)).toBeUndefined();
		expect(acceptTicket(proof(key, Date.now() - 30000).hello, key, used)).toBeUndefined();
		expect(acceptTicket(hello, key, used)).toBe(ticketProof(key, "host", nonce));
		expect(acceptTicket(hello, key, used)).toBeUndefined();
	});

	it("handles a fragmented handshake and rejects oversized frames before opening a view", async () => {
		const key = randomBytes(32).toString("hex");
		const attach = vi.fn();
		const server = createServer((socket) => attachTerminal(socket, key, new Set(), attach));
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("No listener");
		const socket = connect(address.port, "127.0.0.1");
		try {
			const { nonce, hello } = proof(key, Date.now());
			socket.write(hello.subarray(0, 13));
			await new Promise((resolve) => setTimeout(resolve, 10));
			socket.write(hello.subarray(13));
			const [response] = await once(socket, "data");
			expect(response.toString()).toBe(ticketProof(key, "host", nonce));
			socket.write(Buffer.from([65, 255, 255, 255, 255]));
			await once(socket, "close");
			expect(attach).not.toHaveBeenCalled();
		} finally {
			socket.destroy();
			server.close();
		}
	});

	it("isolates async input, resizing, themes, keybindings and capabilities between live views", async () => {
		const original = getKeybindings();
		const ready = Promise.withResolvers<void>();
		let count = 0;
		await Promise.all(
			["dark", "light"].map((name, index) => {
				const input = new PassThrough();
				const output = Object.assign(new PassThrough(), { columns: 80 + index, rows: 24 });
				const terminal = new ProcessTerminal({ input, output });
				const view = {
					terminal,
					env: { WT_SESSION: name },
					disconnected: new AbortController().signal,
					finish: vi.fn(),
					finished: Promise.resolve(),
					foreground: async () => "failed" as const,
				};
				return runInTerminalView(view, async () => {
					const change = vi.fn();
					const resize = vi.fn();
					const keys = new KeybindingsManager(TUI_KEYBINDINGS);
					initTheme(name);
					onThemeChange(change);
					setKeybindings(keys);
					setCapabilities({ trueColor: !!index, hyperlinks: false, images: null });
					setCellDimensions({ widthPx: 10 + index, heightPx: 18 });
					const typed: string[] = [];
					terminal.start((key) => typed.push(key), resize);
					try {
						setKittyProtocolActive(!!index);
						if (++count === 2) ready.resolve();
						await ready.promise;
						input.write("x");
						output.emit("resize");
						await new Promise((resolve) => setTimeout(resolve, 25));
						expect(terminalView()).toBe(view);
						await expect(processFileArguments([`missing-${randomBytes(12).toString("hex")}`])).rejects.toThrow(
							"File not found",
						);
						expect(typed).toEqual(["x"]);
						expect(resize).toHaveBeenCalledTimes(1);
						expect(terminal.columns).toBe(80 + index);
						expect(getCurrentThemeName()).toBe(name);
						expect(theme.name).toBe(name);
						expect(getKeybindings()).toBe(keys);
						expect(isKittyProtocolActive()).toBe(!!index);
						expect(getCapabilities().trueColor).toBe(!!index);
						expect(getCellDimensions().widthPx).toBe(10 + index);
						setTheme(name);
						expect(change).toHaveBeenCalledTimes(1);
					} finally {
						terminal.stop();
						expect(output.listenerCount("resize")).toBe(0);
						expect(input.listenerCount("data")).toBe(0);
					}
				});
			}),
		);
		expect(getKeybindings()).toBe(original);
		expect(terminalView()).toBeUndefined();
	});
});
