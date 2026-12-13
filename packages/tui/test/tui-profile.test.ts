import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import perfHooks, { createHistogram, performance } from "node:perf_hooks";
import { describe, it, type TestContext } from "node:test";
import {
	CURSOR_MARKER,
	createRenderFrame,
	Editor,
	flushTuiProfiles,
	Input,
	Loader,
	ProcessTerminal,
	prepareTuiHandoff,
	ScrollView,
	TuiAltScreen,
	TuiMainScreen,
	VirtualList,
} from "../src/index.ts";
import { StdinBuffer } from "../src/stdin-buffer.ts";
import { processStreams } from "./process-streams.ts";
import { defaultEditorTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

function setup(t: TestContext, enabled = true) {
	const directory = mkdtempSync(join(tmpdir(), "volt-tui-profile-"));
	const flag = "VOLT_TUI_PROFILE";
	const previous = process.env[flag];
	process.env[flag] = enabled ? "1" : "0";
	t.after(async () => {
		await flushTuiProfiles();
		if (previous === undefined) delete process.env[flag];
		else process.env[flag] = previous;
		rmSync(directory, { recursive: true, force: true });
	});
	return {
		directory,
		file: join(directory, `tui-profile-${process.pid}.jsonl`),
		terminal: new VirtualTerminal(40, 6),
	};
}

describe("TUI responsiveness profile", () => {
	for (const enabled of [false, true]) {
		it(`cuts off input in the shortcut's chunk with profiling ${enabled ? "on" : "off"}`, async (t) => {
			const { directory } = setup(t, enabled);
			const { send, queries } = processStreams(t);
			t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const terminal = new ProcessTerminal();
			const ui = new TuiMainScreen(terminal, false, directory);
			const seen: string[] = [];
			let drain: Promise<void> | undefined;
			ui.addInputListener((data) => {
				seen.push(data);
				if (data === "\x07") drain = prepareTuiHandoff(terminal);
			});
			ui.start();
			try {
				send("\x07\r\x1b[200~paste\x1b[201~\x1b[<64;2;2M");
				assert.deepEqual(seen, ["\x07"]);
				assert.ok(drain);
				assert.equal(prepareTuiHandoff(terminal), drain);
				await drain; // No pending query, no clock advancement.
				t.mock.timers.tick(250);
				assert.equal(queries(), 0);
				send("x");
				assert.deepEqual(seen, ["\x07"]);
				ui.stop();
				ui.start();
				send("y");
				assert.deepEqual(seen, ["\x07", "y"]);
			} finally {
				ui.stop();
			}
		});
	}

	it("defers probes across split paste markers and preserves reply-shaped paste content", (t) => {
		const { directory } = setup(t);
		const { send, queries } = processStreams(t);
		t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
		const ui = new TuiMainScreen(new ProcessTerminal(), false, directory);
		const seen: string[] = [];
		ui.addInputListener((key) => {
			seen.push(key);
		});
		ui.start();
		try {
			t.mock.timers.tick(249);
			send("\x1b[20");
			t.mock.timers.tick(1);
			assert.equal(queries(), 0);
			send("0~a\x1b[0n");
			t.mock.timers.tick(250);
			assert.equal(queries(), 0);
			send("b\x1b[3n\x1b[201");
			t.mock.timers.tick(250);
			assert.equal(queries(), 0);
			send("~");
			t.mock.timers.tick(250);
			assert.equal(queries(), 1);
			send("\x1b[0nx");
			assert.deepEqual(seen, ["\x1b[200~a\x1b[0nb\x1b[3n\x1b[201~", "x"]);
			t.mock.timers.tick(250);
			assert.equal(queries(), 2);
		} finally {
			ui.stop();
		}
	});

	it("finishes when a reply follows the handoff shortcut in the same chunk", async (t) => {
		const { directory } = setup(t);
		const { send, queries } = processStreams(t);
		t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
		const terminal = new ProcessTerminal();
		const ui = new TuiMainScreen(terminal, false, directory);
		let finished = false;
		ui.addInputListener(() => {
			void prepareTuiHandoff(terminal).then(() => {
				finished = true;
			});
		});
		ui.start();
		try {
			t.mock.timers.tick(250);
			assert.equal(queries(), 1);
			send("\x1a\x1b[0n");
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert.equal(finished, true);
		} finally {
			ui.stop();
		}
	});

	it("silences signal cleanup without writing or losing the pending status reply", async (t) => {
		const { directory, file } = setup(t);
		const { send, writes, queries, stdin } = processStreams(t);
		t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
		const terminal = new ProcessTerminal();
		const ui = new TuiMainScreen(terminal, false, directory);
		const seen: string[] = [];
		ui.addInputListener((key) => {
			seen.push(key);
		});
		ui.start();
		try {
			const inspector = ui.showOverlay(new Input());
			ui.setTerminalProgress("indeterminate");
			t.mock.timers.tick(250);
			assert.equal(queries(), 1);
			ui.requestRender(true);
			const before = writes.length;
			ui.quiesceForShutdown();
			ui.quiesceForShutdown();
			inspector.hide();
			ui.setTerminalProgress("paused");
			ui.renderNow(true);
			send("x\x1b[?62;4c\x1b[200~paste\x1b[201~\x1b");
			t.mock.timers.tick(150);
			send("[0n");
			await new Promise<void>((resolve) => setImmediate(resolve));
			t.mock.timers.tick(2500);
			assert.deepEqual(writes.slice(before), []);
			assert.deepEqual(seen, []);
			assert.equal(stdin.listenerCount("data"), 1);
			const drain = terminal.drainInput();
			ui.quiesceForShutdown();
			assert.equal(terminal.drainInput(), drain);
			t.mock.timers.tick(50);
			await drain;
		} finally {
			ui.stop();
		}
		assert.equal(writes.filter((write) => write === "\x1b[<u").length, 1);
		assert.equal(stdin.listenerCount("data"), 0);
		await flushTuiProfiles();
		const windows = readFileSync(file, "utf8").trim().split("\n");
		assert.equal(JSON.parse(windows[0]!).terminalRttMs.count, 1);
	});

	it("silences direct output even when shutdown interrupts a handoff", async (t) => {
		const { directory } = setup(t);
		const { send, writes } = processStreams(t);
		t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
		const terminal = new ProcessTerminal();
		const ui = new TuiMainScreen(terminal, false, directory);
		ui.start();
		try {
			t.mock.timers.tick(250);
			const handoff = prepareTuiHandoff(terminal);
			const before = writes.length;
			ui.quiesceForShutdown();
			terminal.setTitle("closing");
			send("\x1b[0n");
			await handoff;
			terminal.write("late output");
			terminal.hideCursor();
			terminal.alert();
			terminal.notify("Volt", "done");
			assert.deepEqual(writes.slice(before), []);
		} finally {
			ui.stop();
		}
		assert.ok(writes.includes("\x1b[?25h"));
		assert.equal(writes.filter((s) => s === "\x1b[<u").length, 1);
	});

	for (const replied of [false, true]) {
		it(`requires shell quiet time after a ${replied ? "completed" : "pending"} editor drain`, async (t) => {
			const { directory } = setup(t);
			const { send, writes } = processStreams(t);
			t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
			const terminal = new ProcessTerminal();
			const ui = new TuiMainScreen(terminal, false, directory);
			ui.start();
			try {
				t.mock.timers.tick(250);
				const editor = prepareTuiHandoff(terminal);
				if (replied) {
					send("\x1b[0n");
					await editor;
				}
				const shell = terminal.drainInput();
				assert.equal(terminal.drainInput(), shell);
				let finished = false;
				void shell.then(() => {
					finished = true;
				});
				if (!replied) send("\x1b[0n");
				t.mock.timers.tick(49);
				await Promise.resolve();
				assert.equal(finished, false);
				send("\x1b[97;1:3u");
				t.mock.timers.tick(49);
				await Promise.resolve();
				assert.equal(finished, false);
				t.mock.timers.tick(1);
				await Promise.all([editor, shell]);
			} finally {
				ui.stop();
			}
			assert.equal(writes.filter((s) => s === "\x1b[<u").length, 1);
		});
	}

	it("keeps the shell drain when an editor handoff starts during the keyboard reset", async (t) => {
		const { stdout, writes } = processStreams(t);
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const terminal = new ProcessTerminal();
		terminal.start(
			() => {},
			() => {},
		);
		try {
			let editor: Promise<void> | undefined;
			const write = stdout.write;
			stdout.write = (chunk) => {
				stdout.write = write;
				editor = prepareTuiHandoff(terminal);
				return write(chunk);
			};
			const shell = terminal.drainInput();
			assert.equal(editor, shell);
			assert.equal(writes.filter((chunk) => chunk === "\x1b[<u").length, 1);
			let finished = false;
			void shell.then(() => {
				finished = true;
			});
			t.mock.timers.tick(49);
			await Promise.resolve();
			assert.equal(finished, false);
			t.mock.timers.tick(1);
			await shell;
		} finally {
			terminal.stop();
		}
	});

	it("retries a failed keyboard reset without re-enabling input", async (t) => {
		const { send, stdout, writes } = processStreams(t);
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const terminal = new ProcessTerminal();
		const seen: string[] = [];
		terminal.start(
			(key) => seen.push(key),
			() => {},
		);
		try {
			t.mock.method(
				stdout,
				"write",
				() => {
					throw new Error("reset failed");
				},
				{ times: 1 },
			);
			assert.throws(() => terminal.drainInput(), /reset failed/);
			send("x");
			const retry = terminal.drainInput();
			assert.ok(writes.includes("\x1b[<u"));
			t.mock.timers.tick(50);
			await retry;
			assert.deepEqual(seen, []);
		} finally {
			terminal.stop();
		}
	});

	for (const maxMs of [80, 200]) {
		it(`starts shell quiet time after slow keyboard resets within ${maxMs} ms`, async (t) => {
			const { send, stdout } = processStreams(t);
			t.mock.timers.enable({ apis: ["setTimeout"] });
			const terminal = new ProcessTerminal();
			const seen: string[] = [];
			terminal.start(
				(key) => seen.push(key),
				() => {},
			);
			try {
				send("\x1b[?0u");
				const write = stdout.write;
				stdout.write = (chunk) => {
					if (chunk === "\x1b[<u" || chunk === "\x1b[>4;0m") {
						send("x");
						t.mock.timers.tick(30);
					}
					return write(chunk);
				};
				let finished = false;
				const drain = terminal.drainInput(maxMs, 50).then(() => {
					finished = true;
				});
				assert.deepEqual(seen, []);
				t.mock.timers.tick(Math.min(50, maxMs - 60) - 1);
				await Promise.resolve();
				assert.equal(finished, false);
				t.mock.timers.tick(1);
				await drain;
			} finally {
				terminal.stop();
			}
		});
	}

	it("resets exit idle time on data and settles an interrupted drain before restart", async (t) => {
		const { send, stdin } = processStreams(t);
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const terminal = new ProcessTerminal();
		const seen: string[] = [];
		const start = () =>
			terminal.start(
				(key) => seen.push(key),
				() => {},
			);
		start();
		let finished = false;
		const waiting = terminal.drainInput().then(() => {
			finished = true;
		});
		t.mock.timers.tick(49);
		send("x");
		t.mock.timers.tick(49);
		await Promise.resolve();
		assert.equal(finished, false);
		t.mock.timers.tick(1);
		await waiting;
		terminal.stop();
		start();
		const interrupted = terminal.drainInput();
		terminal.stop();
		start();
		await interrupted;
		t.mock.timers.tick(1000);
		send("y");
		assert.deepEqual(seen, ["y"]);
		terminal.stop();
		assert.equal(stdin.listenerCount("data"), 0);
	});

	for (const failure of ["\x1b]9;4;0;\x07", "\x1b[?2004l"]) {
		it(`releases raw mode and renegotiates input when writing ${JSON.stringify(failure)} fails`, async (t) => {
			const { directory } = setup(t, false);
			const { stdin, stdout, writes } = processStreams(t);
			const ui = new TuiAltScreen(new ProcessTerminal(), false, directory);
			ui.start();
			ui.setTerminalProgress("indeterminate");
			await prepareTuiHandoff(ui.terminal);
			const write = stdout.write;
			stdout.write = (chunk) => {
				if (chunk === failure) throw new Error("restore failed");
				return write(chunk);
			};
			assert.throws(() => ui.stop({ preserveScreen: true }), /restore failed/);
			stdout.write = write;
			assert.equal(stdin.isRaw, false);
			writes.length = 0;
			ui.start();
			try {
				assert.equal(stdin.listenerCount("data"), 1);
				assert.equal(stdout.listenerCount("resize"), 1);
				assert.ok(writes.some((data) => data.includes("\x1b[?u")));
			} finally {
				ui.stop({ preserveScreen: true });
			}
			assert.equal(stdin.isRaw, false);
			assert.equal(stdin.listenerCount("data"), 0);
			assert.equal(stdout.listenerCount("resize"), 0);
		});
	}

	it("coalesces handoffs, drains a fragmented reply and leaves no extra stdin listeners", async (t) => {
		const { directory } = setup(t);
		const { stdin, send, queries } = processStreams(t);
		t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
		const terminal = new ProcessTerminal();
		const ui = new TuiMainScreen(terminal, false, directory);
		ui.start();
		await prepareTuiHandoff(terminal);
		t.mock.timers.tick(250);
		assert.equal(queries(), 0);
		ui.stop();
		ui.start();
		t.mock.timers.tick(250);
		const waiting = prepareTuiHandoff(terminal);
		assert.equal(prepareTuiHandoff(terminal), waiting);
		assert.equal(stdin.listenerCount("data"), 1);
		send("\x1b[3");
		t.mock.timers.tick(51);
		send("n");
		await waiting;
		assert.equal(stdin.listenerCount("data"), 1);
		t.mock.timers.tick(250);
		assert.equal(queries(), 1);
		ui.stop();
		assert.equal(stdin.listenerCount("data"), 0);
	});

	it("bounds the wait from handoff, then discards a stale reply after resume", async (t) => {
		const { directory, file } = setup(t);
		const { stdin, send, queries } = processStreams(t);
		t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
		let now = 0;
		t.mock.method(performance, "now", () => now);
		const terminal = new ProcessTerminal();
		const ui = new TuiMainScreen(terminal, false, directory);
		ui.start();
		t.mock.timers.tick(250);
		now = 5000;
		let finished = false;
		const waiting = prepareTuiHandoff(terminal).then(() => {
			finished = true;
		});
		t.mock.timers.tick(999);
		await Promise.resolve();
		assert.equal(finished, false);
		t.mock.timers.tick(1);
		await waiting;
		assert.equal(stdin.listenerCount("data"), 1);
		ui.stop();
		ui.start();
		t.mock.timers.tick(250);
		assert.equal(queries(), 1);
		send("\x1b[0n");
		t.mock.timers.tick(250);
		assert.equal(queries(), 2);
		ui.stop();
		await flushTuiProfiles();
		for (const line of readFileSync(file, "utf8").trim().split("\n")) {
			assert.equal(JSON.parse(line).terminalRttMs.count, 0);
		}
	});

	it("ignores custom terminal drains before start and after stop", async (t) => {
		const { directory, terminal } = setup(t, false);
		const ui = new TuiMainScreen(terminal, false, directory);
		const input = new Input();
		ui.setFocus(input);
		const drain = t.mock.method(terminal, "drainInput");
		for (const key of ["x", "y"]) {
			await prepareTuiHandoff(ui.terminal);
			ui.start();
			terminal.sendInput(key);
			ui.stop();
		}
		assert.equal(input.getValue(), "xy");
		assert.equal(drain.mock.callCount(), 0);
	});

	for (const target of ["adapter", "view"]) {
		it(`drains input started directly on the custom terminal ${target}`, async (t) => {
			const { directory, terminal } = setup(t, false);
			const ui = new TuiMainScreen(terminal, false, directory);
			const direct = target === "adapter" ? terminal : ui.terminal;
			const seen: string[] = [];
			direct.start(
				(key) => seen.push(key),
				() => {},
			);
			try {
				terminal.sendInput("a");
				await prepareTuiHandoff(direct);
				terminal.sendInput("b");
			} finally {
				direct.stop();
			}
			ui.addInputListener((key) => {
				seen.push(key);
			});
			ui.start();
			terminal.sendInput("c");
			ui.stop();
			assert.deepEqual(seen, ["a", "c"]);
		});
	}

	for (const failure of ["throw", "reject"]) {
		it(`retries a custom drain after an adapter ${failure} without resuming input`, async (t) => {
			const { terminal, directory } = setup(t, false);
			const { terminal: view } = new TuiMainScreen(terminal, false, directory);
			const seen: string[] = [];
			let calls = 0;
			t.mock.method(terminal, "drainInput", () => {
				if (++calls > 1) return Promise.resolve();
				if (failure === "throw") throw new Error("release failed");
				return Promise.reject(new Error("release failed"));
			});
			view.start(
				(key) => seen.push(key),
				() => {},
			);
			try {
				await assert.rejects(async () => prepareTuiHandoff(view), /release failed/);
				terminal.sendInput("x");
				const retry = prepareTuiHandoff(view);
				assert.equal(prepareTuiHandoff(view), retry);
				await retry;
				assert.equal(calls, 2);
				assert.deepEqual(seen, []);
			} finally {
				view.stop();
			}
		});
	}

	it("bounds a shell drain that joins an already running adapter release", async (t) => {
		const { terminal, directory } = setup(t, false);
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const ui = new TuiMainScreen(terminal, false, directory);
		const release = Promise.withResolvers<void>();
		const drain = t.mock.method(terminal, "drainInput", () => release.promise);
		ui.start();
		const editor = prepareTuiHandoff(ui.terminal);
		try {
			assert.equal(drain.mock.callCount(), 1);
			let finished = false;
			const shell = ui.terminal.drainInput(100).then(() => {
				finished = true;
			});
			t.mock.timers.tick(99);
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert.equal(finished, false);
			t.mock.timers.tick(1);
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert.equal(finished, true);
			await shell;
			assert.equal(drain.mock.callCount(), 1);
		} finally {
			release.resolve();
			await editor;
			ui.stop();
		}
	});

	it("waits for an in-flight custom editor release and shell quiet time without overlapping drains", async (t) => {
		const { terminal, directory } = setup(t, false);
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { terminal: view } = new TuiMainScreen(terminal, false, directory);
		const release = Promise.withResolvers<void>();
		let calls = 0;
		let shell: Promise<void> | undefined;
		t.mock.method(terminal, "drainInput", () => {
			if (++calls > 1) return Promise.resolve();
			shell = view.drainInput(); // Reentrant shutdown during the editor release.
			return release.promise;
		});
		view.start(
			() => {},
			() => {},
		);
		try {
			const editor = prepareTuiHandoff(view);
			assert.equal(calls, 1);
			assert.ok(shell);
			assert.equal(view.drainInput(), shell);
			let finished = false;
			void shell.then(() => {
				finished = true;
			});
			t.mock.timers.tick(50);
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert.equal(calls, 1);
			assert.equal(finished, false);
			terminal.sendInput("x");
			release.resolve();
			await editor;
			t.mock.timers.tick(49);
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert.equal(finished, false);
			t.mock.timers.tick(1);
			await shell;
		} finally {
			release.resolve();
			view.stop();
		}
	});

	it("keeps the installed callback when an adapter ignores a redundant start", (t) => {
		const { directory, terminal } = setup(t, false);
		const ui = new TuiMainScreen(terminal, false, directory);
		const input = new Input();
		ui.setFocus(input);
		ui.start();
		try {
			terminal.sendInput("a");
			t.mock.method(terminal, "start", () => {});
			ui.start();
			terminal.sendInput("b");
			assert.equal(input.getValue(), "ab");
		} finally {
			ui.stop();
		}
	});

	for (const action of ["stop", "restart", "handoff"]) {
		it(`honors a synchronous ${action} from custom terminal startup input`, async (t) => {
			const { directory, terminal, file } = setup(t);
			t.mock.timers.enable({ apis: ["setInterval"] });
			const ui = new TuiMainScreen(terminal, false, directory);
			const start = terminal.start.bind(terminal);
			t.mock.method(
				terminal,
				"start",
				(...[onInput, onResize]: Parameters<typeof start>) => {
					start(onInput, onResize);
					onInput("select");
					onInput("late");
				},
				{ times: 1 },
			);
			const hide = t.mock.method(terminal, "hideCursor");
			const writes = t.mock.method(terminal, "write");
			const seen: string[] = [];
			let handoff: Promise<void> | undefined;
			ui.addInputListener((key) => {
				seen.push(key);
				if (key !== "select") return;
				if (action === "handoff") handoff = prepareTuiHandoff(ui.terminal);
				else {
					ui.stop();
					if (action === "restart") ui.start();
				}
			});
			ui.start();
			try {
				await handoff;
				t.mock.timers.tick(1000);
				const queries = writes.mock.calls.filter((call) => call.arguments[0] === "\x1b[5n");
				assert.equal(queries.length, action === "restart" ? 1 : 0);
				assert.equal(hide.mock.callCount(), action === "restart" ? 1 : 0);
				assert.deepEqual(seen, ["select"]);
				if (action === "stop") {
					await flushTuiProfiles();
					assert.equal(existsSync(file), false);
				}
			} finally {
				ui.stop();
			}
			ui.start();
			terminal.sendInput("x");
			ui.stop();
			assert.deepEqual(seen, ["select", "x"]);
		});
	}

	for (const timeout of [false, true]) {
		it(`keeps custom terminal replies but not keys until ${timeout ? "the deadline" : "the reply"}`, async (t) => {
			const { directory, terminal, file } = setup(t);
			t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
			const ui = new TuiMainScreen(terminal, false, directory);
			const seen: string[] = [];
			ui.addInputListener((key) => {
				seen.push(key);
			});
			const drain = t.mock.method(terminal, "drainInput");
			// Keep xterm's asynchronous parsing off the simulated handoff clock.
			const writes = t.mock.method(terminal, "write", (_data: string) => {});
			const queries = () => writes.mock.calls.filter((call) => call.arguments[0] === "\x1b[5n").length;
			ui.start();
			try {
				t.mock.timers.tick(250);
				assert.equal(queries(), 1);
				const handoff = prepareTuiHandoff(terminal);
				terminal.sendInput("x");
				t.mock.timers.tick(999);
				assert.equal(drain.mock.callCount(), 0);
				if (timeout) t.mock.timers.tick(1);
				else terminal.sendInput("\x1b[3n");
				await Promise.resolve();
				assert.equal(drain.mock.callCount(), 1);
				await handoff;
				ui.stop();
				ui.start();
				if (timeout) {
					t.mock.timers.tick(250);
					assert.equal(queries(), 1);
					terminal.sendInput("\x1b[0n");
				}
				terminal.sendInput("y");
				t.mock.timers.tick(250);
				assert.equal(queries(), 2);
				assert.deepEqual(seen, ["y"]);
			} finally {
				ui.stop();
			}
			await flushTuiProfiles();
			const windows = readFileSync(file, "utf8").trim().split("\n");
			const samples = windows.reduce((sum, line) => sum + JSON.parse(line).terminalRttMs.count, 0);
			assert.equal(samples, timeout ? 0 : 1);
		});
	}

	it("filters a ProcessTerminal subclass's own input independently of process stdin", async (t) => {
		const { directory } = setup(t);
		const { queries, send } = processStreams(t);
		t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
		class Adapter extends ProcessTerminal {
			inputHandler?: (data: string) => void;
			override start(onInput: (data: string) => void): void {
				this.inputHandler = onInput;
			}
		}
		const adapter = new Adapter();
		const custom = new TuiMainScreen(adapter, false, directory);
		const real = new TuiMainScreen(new ProcessTerminal(), false, directory);
		const seen: string[] = [];
		custom.addInputListener((data) => {
			seen.push(data);
		});
		custom.start();
		try {
			t.mock.timers.tick(250);
			adapter.inputHandler?.("\x1b[0n");
			adapter.inputHandler?.("x");
			assert.deepEqual(seen, ["x"]);
			t.mock.timers.tick(250);
			assert.equal(queries(), 2);
			real.start();
			t.mock.timers.tick(250);
			assert.equal(queries(), 3);
			send("\x1b[0n");
			const handoff = prepareTuiHandoff(custom.terminal);
			adapter.inputHandler?.("y");
			adapter.inputHandler?.("\x1b[3n");
			await handoff;
			assert.deepEqual(seen, ["x"]);
		} finally {
			custom.stop();
			real.stop();
		}
	});

	it("keeps a delegated start on the process stream across renderer replacement and drain", async (t) => {
		const { directory } = setup(t);
		const { queries, send } = processStreams(t);
		t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
		class DelegatingTerminal extends ProcessTerminal {
			override start(onInput: (data: string) => void, onResize: () => void): void {
				super.start(onInput, onResize);
			}
		}
		const first = new TuiMainScreen(new ProcessTerminal(), false, directory);
		first.start();
		t.mock.timers.tick(250);
		first.stop();
		const second = new TuiMainScreen(new DelegatingTerminal(), false, directory);
		second.start();
		try {
			t.mock.timers.tick(250);
			assert.equal(queries(), 1);
			send("\x1b[0n");
			t.mock.timers.tick(250);
			assert.equal(queries(), 2);
			const drain = second.terminal.drainInput();
			send("\x1b[3n");
			t.mock.timers.tick(50);
			await drain;
		} finally {
			second.stop();
		}
	});

	it("pauses a failed probe without interrupting input or delaying a handoff", async (t) => {
		const { directory, file, terminal } = setup(t);
		t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
		let attempts = 0;
		t.mock.method(terminal, "write", (data: string) => {
			if (data === "\x1b[5n") {
				attempts++;
				throw new Error("probe failed");
			}
		});
		const ui = new TuiMainScreen(terminal, false, directory);
		const input = new Input();
		ui.addChild(input);
		ui.setFocus(input);
		ui.start();
		try {
			t.mock.timers.tick(250);
			t.mock.timers.tick(250);
			assert.equal(attempts, 1);
			terminal.sendInput("x");
			assert.equal(input.getValue(), "x");
			await prepareTuiHandoff(ui.terminal); // No clock advancement for an unsent query.
		} finally {
			ui.stop();
		}
		await flushTuiProfiles();
		const sample = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(sample.terminalRttMs.count, 0);
		assert.equal(sample.terminalRttPendingMs, undefined);
	});

	it("keeps custom shell input attached through the reply and restarts quiet time on late keys", async (t) => {
		const { directory, terminal } = setup(t);
		t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
		const ui = new TuiMainScreen(terminal, false, directory);
		const drain = t.mock.method(terminal, "drainInput");
		const writes = t.mock.method(terminal, "write", (_data: string) => {});
		const queries = () => writes.mock.calls.filter((call) => call.arguments[0] === "\x1b[5n").length;
		const seen: string[] = [];
		ui.addInputListener((key) => {
			seen.push(key);
		});
		ui.start();
		try {
			t.mock.timers.tick(250);
			assert.equal(queries(), 1);
			const shell = ui.terminal.drainInput();
			assert.equal(ui.terminal.drainInput(), shell);
			assert.equal(prepareTuiHandoff(terminal), shell);
			terminal.sendInput("x");
			t.mock.timers.tick(200);
			await Promise.resolve();
			assert.equal(drain.mock.callCount(), 0);
			terminal.sendInput("\x1b[0n");
			t.mock.timers.tick(49);
			terminal.sendInput("\x1b[97;1:3u");
			t.mock.timers.tick(49);
			await Promise.resolve();
			assert.equal(drain.mock.callCount(), 0);
			assert.equal(queries(), 1);
			t.mock.timers.tick(1);
			await shell;
			assert.equal(drain.mock.callCount(), 1);
			assert.deepEqual(seen, []);
			ui.stop();
			ui.start();
			t.mock.timers.tick(250);
			assert.equal(queries(), 2);
		} finally {
			ui.stop();
		}
	});

	it("bounds a custom shell drain even when it supersedes a pending editor handoff", async (t) => {
		const { directory, terminal } = setup(t);
		t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
		const ui = new TuiMainScreen(terminal, false, directory);
		const drain = t.mock.method(terminal, "drainInput");
		t.mock.method(terminal, "write", (_data: string) => {});
		ui.start();
		try {
			t.mock.timers.tick(250);
			const editor = prepareTuiHandoff(ui.terminal);
			const shell = ui.terminal.drainInput(100);
			t.mock.timers.tick(99);
			await Promise.resolve();
			assert.equal(drain.mock.callCount(), 0);
			t.mock.timers.tick(1);
			await Promise.all([editor, shell]);
			assert.equal(drain.mock.callCount(), 1);
			assert.equal(drain.mock.calls[0]!.arguments[0], 0);
		} finally {
			ui.stop();
		}
	});

	it("pauses probes before a custom adapter begins an asynchronous shell drain", async (t) => {
		const { directory, terminal } = setup(t);
		t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
		const ui = new TuiMainScreen(terminal, false, directory);
		const release = Promise.withResolvers<void>();
		const drain = t.mock.method(terminal, "drainInput", () => release.promise);
		const writes = t.mock.method(terminal, "write", (_data: string) => {});
		ui.start();
		try {
			const shell = ui.terminal.drainInput();
			t.mock.timers.tick(250);
			await Promise.resolve();
			assert.equal(drain.mock.callCount(), 1);
			assert.ok(!writes.mock.calls.some((call) => call.arguments[0] === "\x1b[5n"));
			release.resolve();
			await shell;
		} finally {
			release.resolve();
			ui.stop();
		}
	});

	it("reports CPU deltas and loop lateness independently in periodic and final windows", async (t) => {
		const { directory, file, terminal } = setup(t);
		t.mock.timers.enable({ apis: ["setInterval"] });
		let cpu = { user: 100_000, system: 90_000 };
		t.mock.method(process, "cpuUsage", () => cpu);
		const loop = Object.assign(createHistogram(), { enable: () => true, disable: () => true });
		const monitor = t.mock.method(perfHooks, "monitorEventLoopDelay", () => loop);
		// Update the profiler's named import only while it creates the monitor.
		const ui = new TuiMainScreen(terminal, false, directory);
		try {
			syncBuiltinESMExports();
			ui.start();
		} finally {
			monitor.mock.restore();
			syncBuiltinESMExports();
		}
		try {
			cpu = { user: 110_000, system: 92_000 };
			loop.record(26_000_000);
			t.mock.timers.tick(1000);
			await flushTuiProfiles();
			cpu = { user: 113_000, system: 94_000 };
			loop.record(9_000_000);
		} finally {
			ui.stop();
		}
		await flushTuiProfiles();
		const windows = readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		assert.deepEqual(
			windows.map((sample) => sample.cpuMs),
			[12, 5],
		);
		assert.deepEqual(
			windows.map((sample) => sample.loopLateMs.count),
			[1, 1],
		);
		for (const metric of ["p50", "p95", "max"]) {
			// Histogram buckets round the 26 ms sample slightly; the 9 ms sample clamps to zero.
			assert.ok(Math.abs(windows[0].loopLateMs[metric] - 16) < 0.03);
			assert.equal(windows[1].loopLateMs[metric], 0);
		}
	});

	it("orders final windows after a blocked append across renderers", async (t) => {
		const { directory, terminal, file } = setup(t);
		t.mock.timers.enable({ apis: ["setInterval"] });
		let now = 0;
		t.mock.method(performance, "now", () => now);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const append = fs.appendFile;
		const writes = t.mock.method(fs, "appendFile", async (...args: Parameters<typeof append>) => {
			entered.resolve();
			await release.promise;
			await append(...args);
		});
		const regular = new TuiMainScreen(terminal, false, directory);
		regular.start();
		now = 1000;
		t.mock.timers.tick(1000);
		await entered.promise;
		now += 5;
		regular.stop();
		regular.stop();
		const fullscreen = new TuiAltScreen(terminal, false, directory);
		fullscreen.start();
		now += 1500;
		t.mock.timers.tick(1500); // Don't enqueue periodic writes while the disk is busy.
		fullscreen.stop({ preserveScreen: true });
		let flushed = false;
		const done = flushTuiProfiles().then(() => {
			flushed = true;
		});
		try {
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert.equal(flushed, false);
			assert.equal(writes.mock.callCount(), 1);
			assert.equal(existsSync(file), false);
		} finally {
			release.resolve();
			await done;
		}
		const windows = readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((line) => {
				const { mode, windowMs } = JSON.parse(line);
				return [mode, windowMs];
			});
		assert.deepEqual(windows, [
			["regular", 1000],
			["regular", 5],
			["fullscreen", 1500],
		]);
	});

	it("creates missing parents and releases the terminal even if the path is invalid", async (t) => {
		const { directory, terminal } = setup(t);
		const nested = join(directory, "new", "profile");
		const file = join(nested, `tui-profile-${process.pid}.jsonl`);
		const stopped = t.mock.method(terminal, "stop");
		for (const path of [nested, file]) {
			const ui = new TuiMainScreen(terminal, false, path);
			ui.start();
			ui.stop();
			await flushTuiProfiles();
		}
		assert.equal(stopped.mock.callCount(), 2);
		assert.equal(JSON.parse(readFileSync(file, "utf8")).mode, "regular");
		if (process.platform !== "win32") assert.equal((await fs.stat(file)).mode & 0o077, 0);
	});

	for (const reply of ["\x1b[0n", "\x1b[3n"]) {
		it(`keeps ${JSON.stringify(reply)} after unfinished CSI and SS3 out of the editor and drains promptly`, async (t) => {
			const { directory, file } = setup(t);
			const { send, queries } = processStreams(t);
			t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
			const ui = new TuiMainScreen(new ProcessTerminal(), false, directory);
			const editor = new Editor(ui, defaultEditorTheme);
			ui.addChild(editor);
			ui.setFocus(editor);
			ui.start();
			try {
				t.mock.timers.tick(250);
				assert.equal(queries(), 1);
				send("x\x1b[");
				send(`${reply}y`);
				assert.equal(editor.getText(), "xy");
				t.mock.timers.tick(250);
				assert.equal(queries(), 2);
				send(`\x1bO${reply}z`);
				assert.equal(editor.getText(), "xyz");
				t.mock.timers.tick(250);
				assert.equal(queries(), 3);
				let drained = false;
				void prepareTuiHandoff(ui.terminal).then(() => {
					drained = true;
				});
				send("\x1b[");
				send("\x1bO");
				send(reply.slice(0, 2));
				send(reply.slice(2));
				await Promise.resolve();
				assert.equal(drained, true);
			} finally {
				ui.stop();
			}
			await flushTuiProfiles();
			assert.equal(JSON.parse(readFileSync(file, "utf8")).terminalRttMs.count, 3);
		});

		it(`consumes ${JSON.stringify(reply)} after interrupted OSC, DCS and APC strings`, (t) => {
			const { directory } = setup(t);
			const { send, queries } = processStreams(t);
			t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
			const ui = new TuiMainScreen(new ProcessTerminal(), false, directory);
			const seen: string[] = [];
			ui.addInputListener((key) => {
				seen.push(key);
			});
			ui.start();
			try {
				t.mock.timers.tick(250);
				for (const prefix of ["\x1b]", "\x1bP", "\x1b_"]) {
					const before = queries();
					send(prefix);
					send(reply);
					t.mock.timers.tick(250);
					assert.deepEqual(seen.splice(0), [prefix]);
					assert.equal(queries(), before + 1);
				}
			} finally {
				ui.stop();
			}
		});

		it(`separates Escape from every chunking of ${JSON.stringify(reply)}`, async (t) => {
			const { directory, file } = setup(t);
			const { send, queries } = processStreams(t);
			t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
			const ui = new TuiMainScreen(new ProcessTerminal(), false, directory);
			const input = new Input();
			ui.addChild(input);
			ui.setFocus(input);
			const seen: string[] = [];
			ui.addInputListener((key) => {
				seen.push(key);
			});
			let replies = 0;
			ui.start();
			try {
				t.mock.timers.tick(250);
				for (const key of ["", "\x1b"]) {
					const bytes = key + reply;
					// One bit per gap: set means a chunk ends here.
					for (let mask = 0; mask < 1 << (bytes.length - 1); mask++) {
						let start = 0;
						for (let end = 1; end < bytes.length; end++) {
							if (mask & (1 << (end - 1))) {
								send(bytes.slice(start, end));
								start = end;
							}
						}
						send(bytes.slice(start));
						assert.deepEqual(seen.splice(0), [...key], `split mask ${mask}`);
						assert.equal(input.getValue(), "");
						replies++;
						t.mock.timers.tick(250);
						assert.equal(queries(), replies + 1);
					}
				}
			} finally {
				ui.stop();
			}
			await flushTuiProfiles();
			const windows = readFileSync(file, "utf8").trim().split("\n");
			const samples = windows.reduce((sum, line) => sum + JSON.parse(line).terminalRttMs.count, 0);
			assert.equal(samples, replies);
		});

		it(`recognizes the delayed tail of ${JSON.stringify(reply)} after a single or paired Escape`, (t) => {
			const { directory } = setup(t);
			const { send, queries } = processStreams(t);
			t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
			const ui = new TuiMainScreen(new ProcessTerminal(), false, directory);
			const seen: string[] = [];
			ui.addInputListener((key) => {
				seen.push(key);
			});
			ui.start();
			try {
				t.mock.timers.tick(250);
				for (const key of ["\x1b", "\x1b\x1b"]) {
					const before = queries();
					send(key);
					t.mock.timers.tick(150);
					assert.deepEqual(seen.splice(0), key.length === 1 ? [] : [key]);
					send("[");
					if (key.length === 1) t.mock.timers.tick(100);
					send(`${reply.slice(2)}x`);
					assert.deepEqual(seen.splice(0), ["x"]);
					t.mock.timers.tick(250);
					assert.equal(queries(), before + 1);
				}
			} finally {
				ui.stop();
			}
		});

		it(`drains ${JSON.stringify(reply)} split past the Escape timeout`, async (t) => {
			const { directory } = setup(t);
			const flag = "VOLT_TUI_ESC_TIMEOUT";
			const previous = process.env[flag];
			process.env[flag] = "10";
			t.after(() => {
				if (previous === undefined) delete process.env[flag];
				else process.env[flag] = previous;
			});
			const { send, queries } = processStreams(t);
			t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
			const ui = new TuiMainScreen(new ProcessTerminal(), false, directory);
			ui.start();
			try {
				t.mock.timers.tick(250);
				let done = false;
				void prepareTuiHandoff(ui.terminal).then(() => {
					done = true;
				});
				send(reply[0]!);
				t.mock.timers.tick(11);
				await Promise.resolve();
				assert.equal(done, false);
				send(reply.slice(1));
				await Promise.resolve();
				assert.equal(done, true);
				ui.stop();
				ui.start();
				t.mock.timers.tick(250);
				assert.equal(queries(), 2);
			} finally {
				ui.stop();
			}
		});
	}

	it("keeps a partial reply that arrived between the Escape pair and its timeout", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const buffer = new StdinBuffer({ pendingStatus: () => "active", escapeTimeout: 10, timeout: 50 });
		const keys: string[] = [];
		buffer.on("data", (key) => keys.push(key));
		buffer.process("\x1b\x1b");
		buffer.process("[0");
		t.mock.timers.tick(10);
		assert.deepEqual(keys.splice(0), ["\x1b\x1b"]);
		buffer.process("n");
		assert.deepEqual(keys, ["\x1b[0n"]);
		buffer.destroy();
	});

	it("does not claim a real Escape already buffered when a probe tick arrives", (t) => {
		const { directory } = setup(t);
		const { send, queries } = processStreams(t);
		t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
		const ui = new TuiMainScreen(new ProcessTerminal(), false, directory);
		const seen: string[] = [];
		ui.addInputListener((key) => {
			seen.push(key);
		});
		ui.start();
		try {
			t.mock.timers.tick(249);
			send("\x1b");
			t.mock.timers.tick(150);
			assert.deepEqual(seen, ["\x1b"]);
			assert.equal(queries(), 0);
			t.mock.timers.tick(101);
			assert.equal(queries(), 1);
		} finally {
			ui.stop();
		}
	});

	it("replays ordinary typing after a timed-out Escape exactly once", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const buffer = new StdinBuffer({ pendingStatus: () => "active", escapeTimeout: 10, timeout: 50 });
		const keys: string[] = [];
		buffer.on("data", (key) => keys.push(key));
		buffer.process("\x1b");
		t.mock.timers.tick(10);
		buffer.process("[0");
		t.mock.timers.tick(50);
		assert.deepEqual(keys, []);
		buffer.process("q");
		assert.deepEqual(keys.splice(0), ["\x1b", "[", "0", "q"]);
		buffer.process("\x1b");
		t.mock.timers.tick(10);
		buffer.process("[");
		buffer.process("3x");
		assert.deepEqual(keys, ["\x1b", "[", "3", "x"]);
		buffer.destroy();
	});

	it("keeps typing after a timed-out CSI separate from the original event on mismatch", (t) => {
		const { directory } = setup(t);
		const { send } = processStreams(t);
		t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
		const ui = new TuiMainScreen(new ProcessTerminal(), false, directory);
		const input = new Input();
		ui.setFocus(input);
		ui.start();
		try {
			t.mock.timers.tick(250);
			for (const digit of ["3", "0"]) {
				send("\x1b[");
				t.mock.timers.tick(51);
				send(digit);
				send("x");
			}
			send("\x1b[");
			t.mock.timers.tick(51);
			send("3");
			send("ny");
			assert.equal(input.getValue(), "3x0xy");
		} finally {
			ui.stop();
		}
	});

	it("keeps Kitty printable deduplication intact across a profiling reply", async (t) => {
		const { directory, file } = setup(t);
		const { send } = processStreams(t);
		t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
		const ui = new TuiMainScreen(new ProcessTerminal(), false, directory);
		const input = new Input();
		ui.setFocus(input);
		ui.start();
		try {
			send("\x1b[64u");
			send("@");
			assert.equal(input.getValue(), "@");
			send("\x1b[64u");
			t.mock.timers.tick(250);
			send("\x1b[0n");
			send("@");
			assert.equal(input.getValue(), "@@");
		} finally {
			ui.stop();
		}
		await flushTuiProfiles();
		assert.equal(JSON.parse(readFileSync(file, "utf8")).terminalRttMs.count, 1);
	});

	it("keeps split status replies out of focused input across timeouts and stdin replacement", (t) => {
		const { directory } = setup(t);
		const { send, queries } = processStreams(t);
		t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
		const input = new Input();
		const seen: string[] = [];
		const start = () => {
			const tui = new TuiMainScreen(new ProcessTerminal(), false, directory);
			tui.addInputListener((data) => {
				seen.push(data);
			});
			tui.addChild(input);
			tui.setFocus(input);
			tui.start();
			return tui;
		};
		let tui = start();
		t.mock.timers.tick(250);
		for (const wait of [49, 51]) {
			for (const code of [0, 3]) {
				const before = queries();
				send(`x\x1b[${code}`);
				t.mock.timers.tick(wait);
				send("ny");
				t.mock.timers.tick(250 - wait);
				assert.equal(queries(), before + 1);
			}
		}
		assert.equal(input.getValue(), "xyxyxyxy");
		assert.deepEqual(seen.splice(0), [...input.getValue()]);
		send("\x1b[3");
		tui.stop();
		tui = start();
		send("nz");
		t.mock.timers.tick(250);
		assert.equal(queries(), 6);
		send("\x1b[0");
		t.mock.timers.tick(51);
		send("qn\x1b[A");
		send("\x1b[200~\x1b[0n\x1b[201~");
		send("\x1b[");
		t.mock.timers.tick(51);
		send("0n!");
		tui.stop();
		assert.deepEqual(seen, ["z", "\x1b[0", "q", "n", "\x1b[A", "\x1b[200~\x1b[0n\x1b[201~", "!"]);
	});
	for (const replace of [false, true]) {
		it(`transfers a trailing Escape pair during input dispatch to a ${replace ? "new" : "reused"} terminal`, (t) => {
			const { directory } = setup(t);
			const { send, queries } = processStreams(t);
			t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
			const terminal = new ProcessTerminal();
			const first = new TuiMainScreen(terminal, false, directory);
			const second = new TuiMainScreen(replace ? new ProcessTerminal() : terminal, false, directory);
			const seen: string[] = [];
			first.addInputListener((key) => {
				assert.equal(key, "x");
				first.stop();
				second.start();
			});
			second.addInputListener((key) => {
				seen.push(key);
			});
			first.start();
			try {
				t.mock.timers.tick(250);
				assert.equal(queries(), 1);
				send("x\x1b\x1b");
				send("[3n");
				t.mock.timers.tick(250);
				assert.deepEqual(seen, []);
				assert.equal(queries(), 2);
				second.stop();
				first.start();
				// The rest of the old chunk still owns the reply, but not the new UI.
				send("xy\x1b[0n\x1b\x1b");
				send("[3n");
				t.mock.timers.tick(250);
				assert.deepEqual(seen, ["[", "3", "n"]);
				assert.equal(queries(), 3);
			} finally {
				second.stop();
			}
		});

		it(`recognizes every status reply split with a ${replace ? "new" : "reused"} terminal wrapper`, async (t) => {
			const { directory, file } = setup(t);
			const { send, queries } = processStreams(t);
			t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
			let now = 0;
			t.mock.method(performance, "now", () => now);
			let terminal = new ProcessTerminal();
			let sent = 0;
			for (const reply of ["\x1b[0n", "\x1b[3n"]) {
				for (let split = 1; split < reply.length; split++) {
					const regular = new TuiMainScreen(terminal, false, directory);
					regular.start();
					now += 250;
					t.mock.timers.tick(250);
					assert.equal(queries(), ++sent);
					send(reply.slice(0, split));
					regular.stop({ preserveScreen: true });
					if (replace) terminal = new ProcessTerminal();
					const fullscreen = new TuiAltScreen(terminal, false, directory);
					const input = new Input();
					fullscreen.addChild(input);
					fullscreen.setFocus(input);
					fullscreen.start();
					now += 42;
					for (const byte of reply.slice(split)) {
						t.mock.timers.tick(51);
						send(byte);
					}
					send("x");
					fullscreen.stop({ preserveScreen: true });
					assert.equal(input.getValue(), "x");
				}
			}
			await flushTuiProfiles();
			const windows = readFileSync(file, "utf8").trim().split("\n");
			assert.equal(windows.length, 2 * sent);
			for (const line of windows) {
				const { mode, terminalRttMs } = JSON.parse(line);
				assert.equal(terminalRttMs.count, mode === "fullscreen" ? 1 : 0);
				if (mode === "fullscreen") assert.ok(Math.abs(terminalRttMs.max - 42) < 1);
			}
		});
	}

	it("carries only the possible reply in a trailing Escape pair through renderer replacement", (t) => {
		const { directory } = setup(t);
		const { send, queries } = processStreams(t);
		t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
		const first = new TuiMainScreen(new ProcessTerminal(), false, directory);
		first.start();
		t.mock.timers.tick(250);
		send("\x1b\x1b");
		first.stop();
		const second = new TuiMainScreen(new ProcessTerminal(), false, directory);
		const seen: string[] = [];
		second.addInputListener((key) => {
			seen.push(key);
		});
		second.start();
		send("[3n");
		t.mock.timers.tick(250);
		send("\x1b[0");
		t.mock.timers.tick(51);
		second.stop();
		second.start();
		send("nx");
		t.mock.timers.tick(250);
		second.stop();
		assert.deepEqual(seen, ["x"]);
		assert.equal(queries(), 3);
	});

	it("replays only the new renderer's keys when a carried reply prefix mismatches", (t) => {
		const { directory } = setup(t);
		const { send } = processStreams(t);
		t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
		const ui = new TuiMainScreen(new ProcessTerminal(), false, directory);
		const seen: string[] = [];
		ui.addInputListener((data) => {
			seen.push(data);
		});
		ui.start();
		t.mock.timers.tick(250);
		send("\x1b");
		ui.stop();
		ui.start();
		send("[0");
		t.mock.timers.tick(51);
		assert.deepEqual(seen, []);
		send("x");
		send("\x1b[3");
		ui.stop();
		ui.start();
		send("\x1b[200~n\x1b[201~");
		send("\x1b");
		t.mock.timers.tick(150);
		ui.stop();
		ui.start();
		send("[");
		t.mock.timers.tick(51);
		assert.deepEqual(seen, ["[", "0", "x", "\x1b[200~n\x1b[201~"]);
		send("\x1b[0n");
		ui.stop();
		assert.equal(seen.at(-1), "[");
	});

	it("does not write a profile when disabled", async (t) => {
		const { terminal, directory, file } = setup(t, false);
		t.mock.timers.enable({ apis: ["setInterval"] });
		const writes = t.mock.method(terminal, "write");
		const tui = new TuiMainScreen(terminal, false, directory);
		tui.start();
		tui.renderNow();
		t.mock.timers.tick(1000);
		tui.stop();
		await flushTuiProfiles();
		assert.equal(existsSync(file), false);
		assert.ok(!writes.mock.calls.some((call) => call.arguments[0] === "\x1b[5n"));
	});

	it("times regular frame cursor visibility writes separately from buffered movement", async (t) => {
		const { terminal, directory, file } = setup(t);
		let now = 0;
		t.mock.method(performance, "now", () => now);
		const ui = new TuiMainScreen(terminal, true, directory);
		let line = "row";
		ui.addChild({ render: () => createRenderFrame([line]), invalidate() {} });
		ui.start();
		try {
			ui.renderNow();
			t.mock.method(terminal, "hideCursor", () => {
				now += 7;
			});
			t.mock.method(terminal, "showCursor", () => {
				now += 5;
			});
			ui.renderNow(); // Same row, only hideCursor writes.
			line += CURSOR_MARKER;
			ui.renderNow(); // Position, then showCursor.
		} finally {
			ui.stop();
		}
		await flushTuiProfiles();
		const sample = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(sample.totals.terminalWrites, 2);
		assert.equal(sample.writeMs.count, 5);
		assert.ok(Math.abs(sample.writeMs.max - 7) < 0.1);
	});

	it("measures the oldest coalesced scroll and focused input through frame completion, without recording content", async (t) => {
		const { terminal, directory, file } = setup(t);
		let now = 0;
		t.mock.method(performance, "now", () => now);
		const tui = new TuiAltScreen(terminal, false, directory);
		const component = {
			render: () => {
				now += 5;
				return createRenderFrame(Array.from({ length: 24 }, (_, i) => `private-output-${i}`));
			},
			handleInput: () => {},
			invalidate: () => {},
		};
		tui.addChild(component);
		tui.setFocus(component);
		tui.start();
		tui.renderNow();
		const write = terminal.write.bind(terminal);
		t.mock.method(terminal, "write", (data: string) => {
			now += 3;
			write(data);
		});
		terminal.sendInput("\x1b[<64;2;2M");
		now += 40;
		terminal.sendInput("\x1b[<64;2;2M");
		terminal.sendInput("private-input-first");
		now += 20;
		terminal.sendInput("private-input-last");
		tui.renderNow();
		tui.stop({ preserveScreen: true });
		await flushTuiProfiles();
		const raw = readFileSync(file, "utf8");
		assert.doesNotMatch(raw, /private-input|private-output/);
		const sample = JSON.parse(raw);
		assert.equal(sample.mode, "fullscreen");
		assert.equal(sample.frameMs.count, 2);
		assert.ok(sample.frameMs.max >= 8);
		assert.equal(sample.writeMs.count, 2);
		assert.ok(Math.abs(sample.writeMs.max - 3) < 0.1);
		assert.equal(sample.scrollToFrameMs.count, 1);
		assert.ok(sample.scrollToFrameMs.max >= 68);
		assert.equal(sample.inputToFrameMs.count, 1);
		// Include the 20 ms between focused inputs, then 5 ms rendering and 3 ms writing.
		assert.ok(Math.abs(sample.inputToFrameMs.max - 28) < 0.1);
		assert.ok(sample.inputToFrameMs.max < sample.scrollToFrameMs.max);
	});

	it("keeps the oldest input pending until the first frame after resize settles", async (t) => {
		const { terminal, directory, file } = setup(t);
		let now = 0;
		t.mock.method(performance, "now", () => now);
		const tui = new TuiMainScreen(terminal, false, directory);
		tui.setScrollback({ requestReplay() {}, takeCommitted: () => ({ frames: [], replay: false }) });
		const input = new Input();
		tui.addChild(input);
		tui.setFocus(input);
		tui.start();
		try {
			tui.renderNow();
			terminal.resize(60, 6);
			terminal.sendInput("a");
			tui.renderNow();
			now = 60;
			terminal.sendInput("b");
			tui.renderNow();
			assert.equal(tui.getRenderMetrics().frames, 1);
			now = 120;
			tui.renderNow();
			assert.match((await terminal.flushAndGetViewport()).join("\n"), /ab/);
		} finally {
			tui.stop();
		}
		await flushTuiProfiles();
		const sample = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(sample.frameMs.count, 2);
		assert.equal(sample.inputToFrameMs.count, 1);
		assert.ok(Math.abs(sample.inputToFrameMs.max - 120) < 1);
	});

	it("measures one terminal round trip at a time without passing replies to input listeners", async (t) => {
		const { terminal, directory, file } = setup(t);
		t.mock.timers.enable({ apis: ["setInterval"] });
		let now = 0;
		t.mock.method(performance, "now", () => now);
		const writes = t.mock.method(terminal, "write");
		const queries = () => writes.mock.calls.filter((call) => call.arguments[0] === "\x1b[5n").length;
		const tui = new TuiAltScreen(terminal, false, directory);
		const input: string[] = [];
		tui.addInputListener((data) => {
			input.push(data);
		});
		const buffer = new StdinBuffer();
		buffer.on("data", (data) => terminal.sendInput(data));
		tui.start();
		now = 250;
		t.mock.timers.tick(250);
		assert.equal(queries(), 1);
		now = 500;
		t.mock.timers.tick(250);
		assert.equal(queries(), 1);
		buffer.process("x\x1b[0");
		now = 575;
		buffer.process("ny");
		terminal.sendInput("\x1b[0n"); // duplicate, not another sample
		terminal.sendInput("\x1b[200~\x1b[0n\x1b[201~");
		now = 750;
		t.mock.timers.tick(250);
		assert.equal(queries(), 2);
		now = 790;
		terminal.sendInput("\x1b[3n");
		tui.stop({ preserveScreen: true });
		t.mock.timers.tick(1000);
		assert.equal(queries(), 2);
		assert.deepEqual(input, ["x", "y", "\x1b[200~\x1b[0n\x1b[201~"]);
		await flushTuiProfiles();
		const sample = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(sample.terminalRttMs.count, 2);
		assert.ok(Math.abs(sample.terminalRttMs.max - 325) < 1);
		assert.equal(sample.inputToFrameMs.count, 0);
		assert.equal(sample.writeMs.count, 0);
	});

	it("separates custom replies from adjacent typing, including a split after typing", async (t) => {
		const { terminal, directory, file } = setup(t);
		t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
		const ui = new TuiMainScreen(terminal, false, directory);
		const input = new Input();
		ui.setFocus(input);
		ui.start();
		try {
			t.mock.timers.tick(250);
			terminal.sendInput("\x1b[0nx");
			t.mock.timers.tick(250);
			terminal.sendInput("y\x1b[3");
			terminal.sendInput("nz");
			assert.equal(input.getValue(), "xyz");
		} finally {
			ui.stop();
		}
		await flushTuiProfiles();
		assert.equal(JSON.parse(readFileSync(file, "utf8")).terminalRttMs.count, 2);
	});

	it("does not count a custom terminal's pasted reply as a probe response", async (t) => {
		const { terminal, directory, file } = setup(t);
		t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
		const ui = new TuiMainScreen(terminal, false, directory);
		const input = new Input();
		ui.setFocus(input);
		ui.start();
		try {
			t.mock.timers.tick(250);
			terminal.sendInput("\x1b[200~");
			terminal.sendInput("\x1b[0n");
			terminal.sendInput("\x1b[201~");
			assert.equal(input.getValue(), "\x1b[0n");
			t.mock.timers.tick(250);
			terminal.sendInput("\x1b[20");
			terminal.sendInput("0~\x1b[3n\x1b[201");
			terminal.sendInput("~\x1b[0nx");
			assert.equal(input.getValue(), "\x1b[0n\x1b[3nx");
		} finally {
			ui.stop();
		}
		await flushTuiProfiles();
		assert.equal(JSON.parse(readFileSync(file, "utf8")).terminalRttMs.count, 1);
	});

	it("protects a custom paste split before the first probe or immediately after a reply", (t) => {
		const { terminal, directory } = setup(t);
		t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
		const writes = t.mock.method(terminal, "write", (_data: string) => {});
		const queries = () => writes.mock.calls.filter((call) => call.arguments[0] === "\x1b[5n").length;
		const ui = new TuiMainScreen(terminal, false, directory);
		const input = new Input();
		ui.setFocus(input);
		ui.start();
		try {
			t.mock.timers.tick(249);
			terminal.sendInput("\x1b[20");
			t.mock.timers.tick(1);
			assert.equal(queries(), 0);
			terminal.sendInput("0~");
			terminal.sendInput("\x1b[0n");
			t.mock.timers.tick(250);
			assert.equal(queries(), 0);
			terminal.sendInput("\x1b[201~");
			t.mock.timers.tick(250);
			assert.equal(queries(), 1);
			terminal.sendInput("\x1b[0nx\x1b[20");
			terminal.sendInput("0~\x1b[3n\x1b[201~y");
			assert.equal(input.getValue(), "\x1b[0nx\x1b[3ny");
		} finally {
			ui.stop();
		}
	});

	it("keeps custom terminal replies split past the buffer timeout out of focused input", async (t) => {
		const { terminal, directory, file } = setup(t);
		t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
		const buffer = new StdinBuffer();
		buffer.on("data", (data) => terminal.sendInput(data));
		t.mock.method(terminal, "write", (_data: string) => {});
		const ui = new TuiMainScreen(terminal, false, directory);
		const input = new Input();
		ui.setFocus(input);
		const seen: string[] = [];
		ui.addInputListener((data) => {
			seen.push(data);
		});
		ui.start();
		try {
			t.mock.timers.tick(250);
			buffer.process("x\x1b[0");
			t.mock.timers.tick(51);
			assert.equal(buffer.getBuffer(), "");
			buffer.process("ny");
			assert.equal(input.getValue(), "xy");
			assert.deepEqual(seen.splice(0), ["x", "y"]);
			t.mock.timers.tick(250);
			buffer.process("\x1b");
			t.mock.timers.tick(51);
			buffer.process("[3x"); // Not a reply. Replay the adapter's original events in order.
			assert.deepEqual(seen.splice(0), ["\x1b", "[", "3", "x"]);
			buffer.process("\x1b[");
			t.mock.timers.tick(51);
			const handoff = prepareTuiHandoff(ui.terminal);
			buffer.process("3n");
			await handoff; // No deadline tick needed.
			assert.deepEqual(seen, []);
		} finally {
			buffer.destroy();
			ui.stop();
		}
		await flushTuiProfiles();
		assert.equal(JSON.parse(readFileSync(file, "utf8")).terminalRttMs.count, 2);
	});

	it("preserves the current renderer's typing across stale callbacks and delayed replies after Escape pairs", (t) => {
		const { terminal, directory } = setup(t);
		t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
		t.mock.method(terminal, "write", (_data: string) => {});
		const start = t.mock.method(terminal, "start");
		const ui = new TuiMainScreen(terminal, false, directory);
		const seen: string[] = [];
		ui.addInputListener((key) => {
			seen.push(key);
		});
		ui.start();
		t.mock.timers.tick(250);
		const stale = start.mock.calls[0]!.arguments[0];
		ui.stop();
		ui.start();
		try {
			stale("\x1b[200~"); // An old paste must not capture the current renderer's reply.
			terminal.sendInput("\x1b[0n");
			assert.deepEqual(seen, []);
			t.mock.timers.tick(250);
			for (const key of "\x1b[0") terminal.sendInput(key);
			stale("late");
			terminal.sendInput("q");
			assert.deepEqual(seen.splice(0), ["\x1b", "[", "0", "q"]);
			for (const key of "\x1b[2") terminal.sendInput(key);
			t.mock.timers.tick(51);
			assert.deepEqual(seen.splice(0), ["\x1b", "[", "2"]);
			terminal.sendInput("\x1b\x1b");
			t.mock.timers.tick(65);
			for (const key of "[0nx") terminal.sendInput(key);
			assert.deepEqual(seen, ["\x1b\x1b", "x"]);
		} finally {
			ui.stop();
		}
	});

	it("records a synchronous startup reply in the receiving renderer at its arrival time", async (t) => {
		const { terminal, directory, file } = setup(t);
		t.mock.timers.enable({ apis: ["setInterval"] });
		let now = 0;
		t.mock.method(performance, "now", () => now);
		const regular = new TuiMainScreen(terminal, false, directory);
		regular.start();
		now = 250;
		t.mock.timers.tick(250);
		regular.stop();
		const start = terminal.start.bind(terminal);
		t.mock.method(terminal, "start", (...[onInput, onResize]: Parameters<typeof start>) => {
			start(onInput, onResize);
			now = 310;
			onInput("\x1b[3n");
			now = 400;
		});
		const fullscreen = new TuiAltScreen(terminal, false, directory);
		fullscreen.start();
		fullscreen.stop({ preserveScreen: true });
		await flushTuiProfiles();
		const [first, second] = readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		assert.equal(first.terminalRttMs.count, 0);
		assert.equal(second.terminalRttMs.count, 1);
		assert.ok(Math.abs(second.terminalRttMs.max - 60) < 1);
	});

	it("times a reply across a renderer switch from the original query", async (t) => {
		const { terminal, directory, file } = setup(t);
		t.mock.timers.enable({ apis: ["setInterval"] });
		let now = 0;
		t.mock.method(performance, "now", () => now);
		const writes = t.mock.method(terminal, "write");
		const queries = () => writes.mock.calls.filter((call) => call.arguments[0] === "\x1b[5n").length;
		const regular = new TuiMainScreen(terminal, false, directory);
		regular.start();
		now = 250;
		t.mock.timers.tick(250);
		regular.stop({ preserveScreen: true });
		const fullscreen = new TuiAltScreen(terminal, false, directory);
		fullscreen.start();
		now = 500;
		t.mock.timers.tick(250);
		assert.equal(queries(), 1);
		now = 510;
		terminal.sendInput("\x1b[0n");
		now = 750;
		t.mock.timers.tick(250);
		assert.equal(queries(), 2);
		fullscreen.stop({ preserveScreen: true });
		await flushTuiProfiles();
		const [first, second] = readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		assert.equal(first.terminalRttMs.count, 0);
		assert.equal(second.terminalRttMs.count, 1);
		assert.ok(Math.abs(second.terminalRttMs.max - 260) < 1);
	});

	it("reports an unanswered probe as pending, not a zero-latency sample", async (t) => {
		const { terminal, directory, file } = setup(t);
		t.mock.timers.enable({ apis: ["setInterval"] });
		let now = 0;
		t.mock.method(performance, "now", () => now);
		const tui = new TuiMainScreen(terminal, false, directory);
		tui.start();
		t.mock.timers.tick(250);
		now = 435;
		tui.stop();
		await flushTuiProfiles();
		const sample = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(sample.terminalRttMs.count, 0);
		assert.equal(sample.terminalRttPendingMs, 435);
	});

	for (const mode of ["list", "document"]) {
		it(`includes ${mode} prompt lookup in scroll latency only when a prompt is found`, async (t) => {
			const { terminal, directory, file } = setup(t);
			let now = 0;
			t.mock.method(performance, "now", () => now);
			const tui = new TuiAltScreen(terminal, false, directory);
			const lines = Array.from({ length: 12 }, (_, i) => (i === 4 ? "\x1b]133;A\x07prompt" : String(i)));
			const view =
				mode === "list"
					? new VirtualList(
							lines.map((line, i) => ({
								key: String(i),
								prompt: i === 4,
								component: { render: () => createRenderFrame([line]), invalidate() {} },
							})),
							{ primary: true },
						)
					: new ScrollView({ render: () => createRenderFrame(lines), invalidate() {} }, { primary: true });
			tui.setLayoutRoot(view);
			tui.start();
			try {
				tui.renderNow();
				terminal.sendInput("\x1b[1;6A"); // No previous prompt.
				tui.renderNow();
				now = 100;
				t.mock.getter(
					view,
					"scrollTop",
					() => {
						now += 25;
						return 0;
					},
					{ times: 1 },
				);
				terminal.sendInput("\x1b[1;6B");
				assert.equal(tui.viewportTop, 4);
				now += 5;
				tui.renderNow();
			} finally {
				tui.stop({ preserveScreen: true });
				if (view instanceof VirtualList) view.dispose();
			}
			await flushTuiProfiles();
			const { scrollToFrameMs } = JSON.parse(readFileSync(file, "utf8"));
			assert.equal(scrollToFrameMs.count, 1);
			assert.ok(Math.abs(scrollToFrameMs.max - 30) < 0.1);
		});
	}

	it("measures selection auto-scroll from the first moving tick, not a tick at the boundary", async (t) => {
		const { terminal, directory, file } = setup(t);
		t.mock.timers.enable({ apis: ["setInterval"] });
		let now = 0;
		t.mock.method(performance, "now", () => now);
		const tui = new TuiAltScreen(terminal, false, directory);
		const view = new ScrollView(
			{
				render: () => createRenderFrame(Array.from({ length: 8 }, (_, i) => String(i))),
				invalidate() {},
			},
			{ primary: true, follow: "end" },
		);
		const scrollBy = view.scrollBy.bind(view);
		t.mock.method(view, "scrollBy", (lines: number) => {
			now += 8;
			return scrollBy(lines);
		});
		tui.setLayoutRoot(view);
		tui.start();
		try {
			tui.renderNow();
			assert.equal(tui.viewportTop, 2);
			terminal.sendInput("\x1b[<0;1;3M");
			terminal.sendInput("\x1b[<32;1;1M");
			now = 50;
			t.mock.timers.tick(50);
			now = 100;
			t.mock.timers.tick(50);
			assert.equal(tui.viewportTop, 0);
			now = 110;
			tui.renderNow();
			now = 150;
			t.mock.timers.tick(50);
			tui.renderNow();
		} finally {
			tui.stop({ preserveScreen: true });
		}
		await flushTuiProfiles();
		const sample = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(sample.scrollToFrameMs.count, 1);
		assert.ok(Math.abs(sample.scrollToFrameMs.max - 60) < 0.1);
	});

	it("measures only moving thumb drags, from the first move through the frame", async (t) => {
		const { terminal, directory, file } = setup(t);
		let now = 0;
		t.mock.method(performance, "now", () => now);
		const tui = new TuiAltScreen(terminal, false, directory);
		const content = {
			render: () => createRenderFrame(Array.from({ length: 30 }, (_, i) => String(i))),
			invalidate() {},
		};
		const view = new ScrollView(content, { primary: true, scrollbar: "always" });
		tui.setLayoutRoot(view);
		tui.start();
		tui.renderNow();
		terminal.sendInput("\x1b[<0;40;1M");
		terminal.sendInput("\x1b[<32;40;1M");
		tui.renderNow();
		assert.equal(view.scrollTop, 0);
		now = 10;
		terminal.sendInput("\x1b[<32;40;3M");
		const intermediate = view.scrollTop;
		assert.ok(intermediate > 0);
		now = 40;
		terminal.sendInput("\x1b[<32;40;5M");
		assert.ok(view.scrollTop > intermediate);
		now = 60;
		tui.renderNow();
		terminal.sendInput("\x1b[<0;40;5m");
		tui.renderNow();
		tui.stop({ preserveScreen: true });
		await flushTuiProfiles();
		const sample = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(sample.scrollToFrameMs.count, 1);
		assert.ok(Math.abs(sample.scrollToFrameMs.max - 50) < 0.1);
	});

	it("records late loader ticks and starts a fresh window after restart", async (t) => {
		const { terminal, directory, file } = setup(t);
		t.mock.timers.enable({ apis: ["setInterval"] });
		let now = 0;
		t.mock.method(performance, "now", () => now);
		const tui = new TuiMainScreen(terminal, false, directory);
		tui.start();
		const loader = new Loader(tui, String, String, "Working...");
		now = 120;
		t.mock.timers.tick(80);
		tui.stop();
		now += 5000; // The loader survives suspension, but no interval callbacks run.
		tui.start();
		now += 80;
		t.mock.timers.tick(80);
		now += 100;
		t.mock.timers.tick(80);
		loader.stop();
		tui.stop();
		t.mock.timers.tick(2000);
		await flushTuiProfiles();
		const samples = readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		assert.equal(samples.length, 2);
		assert.equal(samples[0].mode, "regular");
		assert.equal(samples[0].loaderLateMs.count, 1);
		assert.ok(Math.abs(samples[0].loaderLateMs.max - 40) < 0.5);
		assert.equal(samples[1].loaderLateMs.count, 1);
		assert.ok(Math.abs(samples[1].loaderLateMs.max - 20) < 0.5);
	});
});
