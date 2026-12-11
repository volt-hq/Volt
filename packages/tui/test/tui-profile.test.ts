import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { describe, it, type TestContext } from "node:test";
import {
	createRenderFrame,
	flushTuiProfiles,
	Input,
	Loader,
	ProcessTerminal,
	prepareTuiHandoff,
	ScrollView,
	TuiAltScreen,
	TuiMainScreen,
} from "../src/index.ts";
import { StdinBuffer } from "../src/stdin-buffer.ts";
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

// Exercise the real stdin buffer without changing the test runner's terminal.
function processStreams(t: TestContext) {
	const stdin = Object.assign(new EventEmitter(), { setEncoding() {}, resume() {}, pause() {} });
	let queries = 0;
	const stdout = Object.assign(new EventEmitter(), {
		columns: 40,
		rows: 6,
		write(chunk: string) {
			if (chunk === "\x1b[5n") queries++;
			return true;
		},
	});
	for (const [name, value] of Object.entries({ stdin, stdout })) {
		const original = Object.getOwnPropertyDescriptor(process, name)!;
		Object.defineProperty(process, name, { value, configurable: true });
		t.after(() => {
			Object.defineProperty(process, name, original);
		});
	}
	t.mock.method(process, "kill", () => true);
	return { stdin, queries: () => queries, send: (chunk: string) => stdin.emit("data", chunk) };
}

describe("TUI responsiveness profile", () => {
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
		assert.equal(stdin.listenerCount("data"), 2);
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
		const waiting = prepareTuiHandoff(terminal);
		t.mock.timers.tick(999);
		await Promise.resolve();
		assert.equal(stdin.listenerCount("data"), 2);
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
		terminal.sendInput("private-input");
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
		assert.ok(sample.scrollToFrameMs.max >= 48);
		assert.equal(sample.inputToFrameMs.count, 1);
		assert.ok(sample.inputToFrameMs.max >= 8);
		assert.ok(sample.inputToFrameMs.max < sample.scrollToFrameMs.max);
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
