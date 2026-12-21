import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { connect, createServer } from "node:net";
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
import { describe, expect, it, vi } from "vitest";
import { terminalGroup, ticketProof } from "../src/cli/terminal-launcher.ts";
import { getCurrentThemeName, initTheme, onThemeChange, setTheme, theme } from "../src/core/theme/state.ts";
import { acceptTicket, attachTerminal, runInTerminalView } from "../src/modes/interactive/terminal-host.ts";
import { terminalView } from "../src/modes/interactive/terminal-view.ts";

function proof(key: string, time: number) {
	const nonce = time.toString(16).padStart(16, "0") + randomBytes(16).toString("hex");
	return { nonce, hello: Buffer.from(nonce + ticketProof(key, "terminal", nonce)) };
}

describe("native terminal host", () => {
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
					foreground: async () => false,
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
