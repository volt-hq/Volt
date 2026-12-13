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
	Input,
	Loader,
	ScrollView,
	TuiAltScreen,
	TuiMainScreen,
	VirtualList,
} from "../src/index.ts";
import { flushTuiProfiles } from "../src/tui-profile.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

function setup(t: TestContext, value: "1" | "0" | "unset" = "1") {
	const directory = mkdtempSync(join(tmpdir(), "volt-tui-profile-"));
	const flag = "VOLT_TUI_PROFILE";
	const previous = process.env[flag];
	if (value === "unset") delete process.env[flag];
	else process.env[flag] = value;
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
	it("reports CPU deltas and loop lateness independently in periodic and final windows", async (t) => {
		const { directory, file, terminal } = setup(t);
		t.mock.timers.enable({ apis: ["setInterval"] });
		let cpu = { user: 100_000, system: 90_000 };
		t.mock.method(process, "cpuUsage", () => cpu);
		const loop = Object.assign(createHistogram(), {
			enable: t.mock.fn(() => true),
			disable: t.mock.fn(() => true),
		});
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
			assert.equal(loop.enable.mock.callCount(), 1);
			cpu = { user: 110_000, system: 92_000 };
			loop.record(26_000_000);
			t.mock.timers.tick(1000);
			await flushTuiProfiles();
			cpu = { user: 113_000, system: 94_000 };
			loop.record(9_000_000);
			assert.equal(loop.disable.mock.callCount(), 0);
		} finally {
			ui.stop();
		}
		assert.equal(loop.disable.mock.callCount(), 1);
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

	for (const value of ["unset", "0"] as const) {
		it(`does not write a profile when VOLT_TUI_PROFILE is ${value}`, async (t) => {
			const { terminal, directory, file } = setup(t, value);
			t.mock.timers.enable({ apis: ["setInterval"] });
			const writes = t.mock.method(terminal, "write");
			const tui = new TuiMainScreen(terminal, false, directory);
			tui.start();
			try {
				tui.renderNow();
				t.mock.timers.tick(1000);
				await flushTuiProfiles();
				assert.equal(existsSync(file), false);
			} finally {
				tui.stop();
			}
			await flushTuiProfiles();
			assert.equal(existsSync(file), false);
			assert.ok(!writes.mock.calls.some((call) => call.arguments[0] === "\x1b[5n"));
		});
	}

	it("takes periodic samples without writing to the terminal or consuming input", async (t) => {
		const { terminal, directory, file } = setup(t);
		t.mock.timers.enable({ apis: ["setInterval"] });
		const writes = t.mock.method(terminal, "write");
		const ui = new TuiMainScreen(terminal, false, directory);
		const input: string[] = [];
		ui.addInputListener((data) => {
			input.push(data);
		});
		ui.start();
		try {
			ui.renderNow();
			const before = writes.mock.callCount();
			t.mock.timers.tick(1000);
			assert.equal(writes.mock.callCount(), before);
			terminal.sendInput("a");
			terminal.sendInput("\x1b[0n");
			assert.deepEqual(input, ["a", "\x1b[0n"]);
			await flushTuiProfiles();
			assert.equal(JSON.parse(readFileSync(file, "utf8")).frameMs.count, 1);
		} finally {
			ui.stop();
		}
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
		t.mock.getter(
			view,
			"scrollTop",
			() => {
				now += 20; // Time spent computing thumb geometry on the first moving drag.
				return 0;
			},
			{ times: 1 },
		);
		terminal.sendInput("\x1b[<32;40;3M");
		const intermediate = view.scrollTop;
		assert.ok(intermediate > 0);
		now += 10;
		terminal.sendInput("\x1b[<32;40;5M");
		assert.ok(view.scrollTop > intermediate);
		now += 20;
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
