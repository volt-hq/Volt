import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { describe, it, type TestContext } from "node:test";
import { createRenderFrame, Loader, TuiAltScreen, TuiMainScreen } from "../src/index.ts";
import { StdinBuffer } from "../src/stdin-buffer.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

function setup(t: TestContext, enabled = true) {
	const directory = mkdtempSync(join(tmpdir(), "volt-tui-profile-"));
	const flag = "VOLT_TUI_PROFILE";
	const previous = process.env[flag];
	process.env[flag] = enabled ? "1" : "0";
	t.after(() => {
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
	it("does not write a profile when disabled", (t) => {
		const { terminal, directory, file } = setup(t, false);
		t.mock.timers.enable({ apis: ["setInterval"] });
		const writes = t.mock.method(terminal, "write");
		const tui = new TuiMainScreen(terminal, false, directory);
		tui.start();
		tui.renderNow();
		t.mock.timers.tick(1000);
		tui.stop();
		assert.equal(existsSync(file), false);
		assert.ok(!writes.mock.calls.some((call) => call.arguments[0] === "\x1b[5n"));
	});

	it("measures the oldest coalesced scroll and focused input through frame completion, without recording content", (t) => {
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

	it("measures one terminal round trip at a time without passing replies to input listeners", (t) => {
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
		const sample = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(sample.terminalRttMs.count, 2);
		assert.ok(Math.abs(sample.terminalRttMs.max - 325) < 1);
		assert.equal(sample.inputToFrameMs.count, 0);
		assert.equal(sample.writeMs.count, 0);
	});

	it("reports an unanswered probe as pending, not a zero-latency sample", (t) => {
		const { terminal, directory, file } = setup(t);
		t.mock.timers.enable({ apis: ["setInterval"] });
		let now = 0;
		t.mock.method(performance, "now", () => now);
		const tui = new TuiMainScreen(terminal, false, directory);
		tui.start();
		t.mock.timers.tick(250);
		now = 435;
		tui.stop();
		const sample = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(sample.terminalRttMs.count, 0);
		assert.equal(sample.terminalRttPendingMs, 435);
	});

	it("records late loader ticks and starts a fresh window after restart", (t) => {
		const { terminal, directory, file } = setup(t);
		t.mock.timers.enable({ apis: ["setInterval"] });
		let now = 0;
		t.mock.method(performance, "now", () => now);
		const tui = new TuiMainScreen(terminal, false, directory);
		tui.start();
		const loader = new Loader(tui, String, String, "Working...");
		now = 120;
		t.mock.timers.tick(80);
		loader.stop();
		tui.stop();
		tui.start();
		tui.stop();
		t.mock.timers.tick(2000);
		const samples = readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		assert.equal(samples.length, 2);
		assert.equal(samples[0].mode, "regular");
		assert.equal(samples[0].loaderLateMs.count, 1);
		assert.ok(Math.abs(samples[0].loaderLateMs.max - 40) < 0.5);
		assert.equal(samples[1].loaderLateMs.count, 0);
	});
});
