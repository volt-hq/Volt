import assert from "node:assert";
import { PassThrough, Writable } from "node:stream";
import { describe, it, mock } from "node:test";
import { setKittyProtocolActive } from "../src/keys.ts";
import { hasNativeModifierSupport } from "../src/native-modifiers.ts";
import {
	normalizeNativeShiftEnterInput,
	ProcessTerminal,
	parseFocusEvent,
	parseKeyboardProtocolNegotiationSequence,
	resolveEscapeTimeoutMs,
} from "../src/terminal.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";

describe("resolveEscapeTimeoutMs", () => {
	it("uses VOLT_TUI_ESC_TIMEOUT when configured", () => {
		assert.equal(resolveEscapeTimeoutMs({ VOLT_TUI_ESC_TIMEOUT: "80" }), 80);
		assert.equal(resolveEscapeTimeoutMs({ VOLT_TUI_ESC_TIMEOUT: "80", SSH_TTY: "/dev/pts/1" }), 80);
	});

	it("ignores invalid VOLT_TUI_ESC_TIMEOUT values", () => {
		assert.equal(resolveEscapeTimeoutMs({ VOLT_TUI_ESC_TIMEOUT: "abc" }), 10);
		assert.equal(resolveEscapeTimeoutMs({ VOLT_TUI_ESC_TIMEOUT: "0" }), 10);
		assert.equal(resolveEscapeTimeoutMs({ VOLT_TUI_ESC_TIMEOUT: "-5" }), 10);
		assert.equal(resolveEscapeTimeoutMs({ VOLT_TUI_ESC_TIMEOUT: "" }), 10);
	});

	it("defaults to 100ms over SSH", () => {
		assert.equal(resolveEscapeTimeoutMs({ SSH_CONNECTION: "10.0.0.1 22" }), 100);
		assert.equal(resolveEscapeTimeoutMs({ SSH_TTY: "/dev/pts/1" }), 100);
	});

	it("defaults to 10ms otherwise", () => {
		assert.equal(resolveEscapeTimeoutMs({}), 10);
	});
});

describe("native modifier support", () => {
	it(
		"loads the native modifier helper on supported Windows architectures",
		{ skip: process.platform !== "win32" || (process.arch !== "x64" && process.arch !== "arm64") },
		() => {
			assert.equal(hasNativeModifierSupport(), true);
		},
	);
});

describe("normalizeNativeShiftEnterInput", () => {
	it("rewrites Return to CSI-u Shift+Enter when native Shift detection is enabled and Shift is pressed", () => {
		assert.equal(normalizeNativeShiftEnterInput("\r", true, true), "\x1b[13;2u");
	});

	it("leaves Return unchanged when native Shift detection is disabled", () => {
		assert.equal(normalizeNativeShiftEnterInput("\r", false, true), "\r");
	});

	it("leaves Return unchanged when Shift is not pressed", () => {
		assert.equal(normalizeNativeShiftEnterInput("\r", true, false), "\r");
	});

	it("leaves non-Return input unchanged", () => {
		assert.equal(normalizeNativeShiftEnterInput("\x1b[13;2u", true, true), "\x1b[13;2u");
		assert.equal(normalizeNativeShiftEnterInput("a", true, true), "a");
	});
});

describe("parseKeyboardProtocolNegotiationSequence", () => {
	it("preserves primary device attributes for capability negotiation", () => {
		assert.deepStrictEqual(parseKeyboardProtocolNegotiationSequence("\x1b[?62;4;52c"), {
			type: "device-attributes",
			attributes: [62, 4, 52],
		});
		assert.deepStrictEqual(parseKeyboardProtocolNegotiationSequence("\x1b[?c"), {
			type: "device-attributes",
			attributes: [],
		});
	});
});

const KITTY_QUERY = "\x1b[>7u\x1b[?u\x1b[c";

function terminalStreams(initiallyRaw = false) {
	const rawModes: boolean[] = [];
	const input = Object.assign(new PassThrough(), {
		isRaw: initiallyRaw,
		setRawMode(raw: boolean) {
			this.isRaw = raw;
			rawModes.push(raw);
		},
	});
	const writes: string[] = [];
	const output = new Writable({
		write(chunk, _encoding, done) {
			writes.push(String(chunk));
			done();
		},
	});
	const terminal = new ProcessTerminal({ input, output });
	return { terminal, input, output, writes, rawModes };
}

function startTerminal() {
	const { terminal, input, writes } = terminalStreams();
	const inputs: string[] = [];
	const focusChanges: boolean[] = [];
	terminal.onFocusChange = (focused) => focusChanges.push(focused);
	terminal.start((data) => inputs.push(data), noopResize);
	let stopped = false;
	return {
		terminal,
		writes,
		inputs,
		focusChanges,
		send: (data: string) => input.write(data),
		cleanup() {
			if (stopped) return;
			stopped = true;
			terminal.stop();
		},
	};
}

describe("ProcessTerminal Kitty keyboard protocol negotiation", () => {
	it("queries Kitty mode before enabling modifyOtherKeys fallback", () => {
		const harness = startTerminal();
		try {
			assert.equal(harness.writes.at(-1), KITTY_QUERY);
			assert.equal(harness.writes.includes("\x1b[>4;2m"), false);
			assert.equal(harness.terminal.kittyProtocolActive, false);
		} finally {
			harness.cleanup();
		}
	});

	it("activates Kitty mode for non-zero negotiated flags", () => {
		const harness = startTerminal();
		try {
			harness.send("\x1b[?7u");

			assert.deepStrictEqual(harness.inputs, []);
			assert.equal(harness.terminal.kittyProtocolActive, true);
			assert.equal(harness.writes.includes("\x1b[>4;2m"), false);
			assert.equal(harness.writes.includes("\x1b[>4;0m"), false);

			harness.cleanup();
			assert.equal(harness.writes.filter((write) => write === "\x1b[<u").length, 1);
			assert.equal(harness.writes.includes("\x1b[>4;0m"), false);
		} finally {
			harness.cleanup();
		}
	});

	it("falls back to modifyOtherKeys for zero Kitty flags", () => {
		const harness = startTerminal();
		try {
			harness.send("\x1b[?0u");

			assert.deepStrictEqual(harness.inputs, []);
			assert.equal(harness.terminal.kittyProtocolActive, false);
			assert.equal(harness.writes.filter((write) => write === "\x1b[>4;2m").length, 1);

			harness.cleanup();
			assert.equal(harness.writes.filter((write) => write === "\x1b[>4;0m").length, 1);
		} finally {
			harness.cleanup();
		}
	});

	it("reports device attributes before falling back to modifyOtherKeys", () => {
		const harness = startTerminal();
		let attributes: readonly number[] | undefined;
		harness.terminal.onDeviceAttributes = (reported) => {
			attributes = reported;
		};
		try {
			harness.send("\x1b[?62;4;52c");

			assert.deepStrictEqual(harness.inputs, []);
			assert.deepStrictEqual(attributes, [62, 4, 52]);
			assert.equal(harness.terminal.kittyProtocolActive, false);
			assert.equal(harness.writes.filter((write) => write === "\x1b[>4;2m").length, 1);
		} finally {
			harness.cleanup();
		}
	});

	it("forwards normal input while waiting for Kitty response", () => {
		const harness = startTerminal();
		try {
			harness.send("a");

			assert.deepStrictEqual(harness.inputs, ["a"]);
			assert.equal(harness.terminal.kittyProtocolActive, false);
		} finally {
			harness.cleanup();
		}
	});

	it("tracks split Kitty confirmation", () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const harness = startTerminal();
		try {
			harness.send("\x1b[?7");
			mock.timers.tick(10);

			assert.deepStrictEqual(harness.inputs, []);

			harness.send("u");

			assert.equal(harness.terminal.kittyProtocolActive, true);
			assert.equal(harness.writes.includes("\x1b[>4;2m"), false);
		} finally {
			harness.cleanup();
			mock.timers.reset();
		}
	});

	it("replays buffered CSI-prefix input when it is not a Kitty response", () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const harness = startTerminal();
		try {
			harness.send("\x1b[");
			mock.timers.tick(50); // StdinBuffer sequence timeout, not the lone-ESC timeout

			assert.deepStrictEqual(harness.inputs, []);

			mock.timers.tick(150);

			assert.deepStrictEqual(harness.inputs, ["\x1b["]);
		} finally {
			harness.cleanup();
			mock.timers.reset();
		}
	});
});

describe("parseFocusEvent", () => {
	it("parses focus-in and focus-out events", () => {
		assert.equal(parseFocusEvent("\x1b[I"), "in");
		assert.equal(parseFocusEvent("\x1b[O"), "out");
	});

	it("ignores other sequences", () => {
		assert.equal(parseFocusEvent("I"), undefined);
		assert.equal(parseFocusEvent("\x1b[1I"), undefined);
		assert.equal(parseFocusEvent("\x1b[Ix"), undefined);
		assert.equal(parseFocusEvent("\x1b[A"), undefined);
		assert.equal(parseFocusEvent(""), undefined);
	});
});

describe("ProcessTerminal focus reporting", () => {
	it("starts with unknown focus state", () => {
		const harness = startTerminal();
		try {
			assert.equal(harness.terminal.focusState, "unknown");
		} finally {
			harness.cleanup();
		}
	});

	it("tracks focus events without forwarding them as input", () => {
		const harness = startTerminal();
		try {
			harness.send("\x1b[O");
			assert.equal(harness.terminal.focusState, "unfocused");

			harness.send("\x1b[I");
			assert.equal(harness.terminal.focusState, "focused");

			assert.deepEqual(harness.focusChanges, [false, true]);
			assert.deepEqual(harness.inputs, []);
		} finally {
			harness.cleanup();
		}
	});

	it("does not fire onFocusChange for repeated focus events", () => {
		const harness = startTerminal();
		try {
			harness.send("\x1b[I");
			harness.send("\x1b[I");
			assert.deepEqual(harness.focusChanges, [true]);
		} finally {
			harness.cleanup();
		}
	});

	it("still forwards normal input", () => {
		const harness = startTerminal();
		try {
			harness.send("\x1b[I");
			harness.send("a");
			assert.deepEqual(harness.inputs, ["a"]);
		} finally {
			harness.cleanup();
		}
	});

	it("disables focus reporting and resets state on stop", () => {
		const harness = startTerminal();
		try {
			harness.send("\x1b[I");
			harness.cleanup();
			assert.equal(harness.writes.includes("\x1b[?1004l"), true);
			assert.equal(harness.terminal.focusState, "unknown");
		} finally {
			harness.cleanup();
		}
	});
});

describe("ProcessTerminal fullscreen startup", () => {
	function recordKeys(tui: TuiAltScreen): string[] {
		const keys: string[] = [];
		tui.addInputListener((data) => {
			keys.push(data);
			return { consume: true };
		});
		return keys;
	}

	it("reads keys while suspended, then negotiates on the alternate screen before enabling the mouse", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { terminal, input, output, writes, rawModes } = terminalStreams();
		const tui = new TuiAltScreen(terminal);
		t.after(() => tui.stop({ preserveScreen: true }));
		const keys = recordKeys(tui);
		for (let cycle = 0; cycle < 2; cycle++) {
			const lease = tui.suspendRendering();
			tui.start();
			assert.strictEqual(input.isRaw, true);
			assert.strictEqual(input.listenerCount("data"), 1);
			assert.strictEqual(output.listenerCount("resize"), 1);
			input.write("\x1b");
			t.mock.timers.tick(resolveEscapeTimeoutMs());
			input.write("\x03");
			assert.deepStrictEqual(keys.splice(0), ["\x1b", "\x03"]);
			assert.doesNotMatch(writes.join(""), /\x1b\[(?:>7u|\?u|\?1049h|\?100[0236]h|\?25l)/);

			lease.release();
			tui.renderNow();
			const entry = writes.findIndex((data) => data.includes("\x1b[?1049h"));
			const query = writes.indexOf(KITTY_QUERY);
			const mouse = writes.findIndex((data) => data.includes("\x1b[?1006h"));
			assert.ok(entry >= 0 && entry < query && query < mouse);
			input.write("\x1b[?7u");
			assert.strictEqual(terminal.kittyProtocolActive, true);
			tui.renderNow(true);
			assert.strictEqual(writes.filter((write) => write === KITTY_QUERY).length, 1);
			assert.strictEqual(writes.filter((write) => write.includes("\x1b[?1006h")).length, 1);

			tui.stop({ preserveScreen: true });
			const disable = writes.findIndex((data) => data.includes("\x1b[?1006l"));
			const pop = writes.indexOf("\x1b[<u");
			const exit = writes.findIndex((data) => data.includes("\x1b[?1049l"));
			assert.ok(mouse < disable && disable < pop && pop < exit);
			assert.ok(writes[exit]!.includes("\x1b[?25h"));
			assert.strictEqual(terminal.kittyProtocolActive, false);
			assert.deepStrictEqual(rawModes.splice(0), [true, false]);
			writes.length = 0;
		}
	});

	for (const [prefix, delay, suffix] of [
		["\x1b[?7", 50, "u"], // Already in the negotiation buffer at paint.
		["\x1b[?62;", 10, "4c"], // Still in StdinBuffer at paint.
		["\x1b[", 50, ""], // Genuine input, replayed on fragment timeout.
	] as const) {
		it(`preserves ${JSON.stringify(prefix)} across first paint without accepting an old reply`, (t) => {
			t.mock.timers.enable({ apis: ["setTimeout"] });
			const { terminal, input, writes } = terminalStreams();
			const tui = new TuiAltScreen(terminal);
			t.after(() => tui.stop({ preserveScreen: true }));
			const keys = recordKeys(tui);
			const lease = tui.suspendRendering();
			tui.start();
			input.write(prefix);
			t.mock.timers.tick(delay);
			lease.release();
			tui.renderNow();
			assert.ok(writes.includes(KITTY_QUERY));
			assert.deepStrictEqual(keys, []);

			if (suffix) input.write(suffix);
			t.mock.timers.tick(150);
			assert.deepStrictEqual(keys, suffix ? [] : [prefix]);
			assert.strictEqual(terminal.kittyProtocolActive, false);
			assert.strictEqual(terminal.modifyOtherKeysActive, false);
			input.write("\x1b[?7u");
			assert.strictEqual(terminal.kittyProtocolActive, true);
		});
	}

	it("does not push or pop Kitty flags when first paint occurs during input drain", async (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
		const { terminal, writes } = terminalStreams();
		const tui = new TuiAltScreen(terminal);
		const lease = tui.suspendRendering();
		tui.start();
		const draining = terminal.drainInput();
		lease.release();
		tui.renderNow();
		assert.match(writes.join(""), /\x1b\[\?1049h/);
		t.mock.timers.tick(50);
		await draining;
		tui.stop({ preserveScreen: true });
		assert.match(writes.join(""), /\x1b\[\?1049l/);
		assert.doesNotMatch(writes.join(""), /\x1b\[(?:>7u|\?u|<u)/);
	});

	it("cancels a suspended start without pushing or popping protocols, even with late replies", async () => {
		const { terminal, input, output, writes, rawModes } = terminalStreams(true);
		const tui = new TuiAltScreen(terminal);
		const lease = tui.suspendRendering();
		tui.start();
		input.write("\x1b[?7u\x1b[?62;4c");
		tui.stop();
		assert.deepStrictEqual(rawModes, [true, true]);
		assert.strictEqual(input.isRaw, true);
		assert.strictEqual(input.listenerCount("data"), 0);
		assert.strictEqual(output.listenerCount("resize"), 0);
		assert.ok(writes.includes("\x1b[?25h"));
		assert.doesNotMatch(writes.join(""), /\x1b\[(?:>7u|\?u|<u|>4;|\?(?:1049|100[0236]|2026|7)[hl])/);
		const stopped = writes.length;
		lease.release();
		tui.renderNow(true);
		await new Promise<void>((resolve) => process.nextTick(resolve));
		assert.strictEqual(writes.length, stopped);
		assert.strictEqual(tui.getRenderMetrics().frames, 0);

		terminal.start(noopInput, noopResize);
		assert.strictEqual(writes.at(-1), KITTY_QUERY);
		terminal.stop();
	});
});

describe("ProcessTerminal start and stop", () => {
	const PUSH = "\x1b[22;0t";
	const POP = "\x1b[23;0t";

	type TerminalHarness = {
		terminal: ProcessTerminal;
		/** Title-related writes (push, pop, OSC 0) since the last take(). */
		take(): string[];
		cleanup(): void;
	};

	function setupTerminal(): TerminalHarness {
		const terminal = new ProcessTerminal();
		const writes: string[] = [];
		const restores: Array<() => void> = [];
		const stub = <T extends object>(target: T, key: PropertyKey, value: unknown): void => {
			const previous = Object.getOwnPropertyDescriptor(target, key);
			Object.defineProperty(target, key, { value, configurable: true, writable: true });
			restores.push(() => {
				if (previous) Object.defineProperty(target, key, previous);
				else Reflect.deleteProperty(target, key);
			});
		};

		stub(process.stdout, "write", (chunk: string | Uint8Array) => {
			writes.push(String(chunk));
			return true;
		});
		stub(process.stdin, "on", () => process.stdin);
		stub(process.stdin, "removeListener", () => process.stdin);
		stub(process.stdin, "resume", () => process.stdin);
		stub(process.stdin, "pause", () => process.stdin);
		stub(process.stdin, "setEncoding", () => process.stdin);
		stub(process.stdin, "setRawMode", () => process.stdin);

		let cleaned = false;
		return {
			terminal,
			take(): string[] {
				return writes.splice(0).filter((data) => data === PUSH || data === POP || data.startsWith("\x1b]0;"));
			},
			cleanup(): void {
				if (cleaned) return;
				cleaned = true;
				try {
					terminal.stop();
				} finally {
					for (const restore of restores.reverse()) restore();
					setKittyProtocolActive(false);
				}
			},
		};
	}

	for (const [name, resize, skip] of [
		["stdout resize", () => process.stdout.emit("resize"), false],
		["SIGWINCH without a stdout resize", () => process.emit("SIGWINCH", "SIGWINCH"), process.platform === "win32"],
	] as const) {
		it(`reports ${name} only while started`, { skip }, () => {
			const harness = setupTerminal();
			let resizes = 0;
			try {
				for (let cycle = 1; cycle <= 2; cycle++) {
					harness.terminal.start(noopInput, () => resizes++);
					resize();
					assert.strictEqual(resizes, cycle);
					harness.terminal.stop();
					resize();
					assert.strictEqual(resizes, cycle);
				}
			} finally {
				harness.cleanup();
			}
		});
	}

	it(
		"reports a size change only once when Node emits resize during SIGWINCH",
		{ skip: process.platform === "win32" },
		() => {
			const harness = setupTerminal();
			let changed = false;
			let resizes = 0;
			const refresh = () => {
				if (changed) process.stdout.emit("resize");
			};
			process.on("SIGWINCH", refresh);
			try {
				harness.terminal.start(noopInput, () => resizes++);
				changed = true;
				process.emit("SIGWINCH", "SIGWINCH");
				assert.strictEqual(resizes, 1);
				changed = false;
				process.emit("SIGWINCH", "SIGWINCH");
				assert.strictEqual(resizes, 2);
			} finally {
				process.removeListener("SIGWINCH", refresh);
				harness.cleanup();
			}
		},
	);

	it("pushes the title on start and pops it once on stop", () => {
		const harness = setupTerminal();
		try {
			harness.terminal.start(noopInput, noopResize);
			assert.deepEqual(harness.take(), [PUSH]);
			harness.terminal.stop();
			assert.deepEqual(harness.take(), [POP]);
		} finally {
			harness.cleanup();
		}
	});

	it("applies the title again after a restart", () => {
		const harness = setupTerminal();
		try {
			harness.terminal.start(noopInput, noopResize);
			harness.take();
			harness.terminal.setTitle("A");
			assert.deepEqual(harness.take(), ["\x1b]0;A\x07"]);
			harness.terminal.stop();
			assert.deepEqual(harness.take(), [POP]);
			harness.terminal.start(noopInput, noopResize);
			assert.deepEqual(harness.take(), [PUSH, "\x1b]0;A\x07"]);
		} finally {
			harness.cleanup();
		}
	});

	it("does not pop again on a repeated stop", () => {
		const harness = setupTerminal();
		try {
			harness.terminal.start(noopInput, noopResize);
			harness.terminal.stop();
			harness.terminal.stop();
			assert.deepEqual(harness.take(), [PUSH, POP]);
		} finally {
			harness.cleanup();
		}
	});

	it("defers a title set while stopped to the next start", () => {
		const harness = setupTerminal();
		try {
			harness.terminal.setTitle("A");
			assert.deepEqual(harness.take(), []);
			harness.terminal.start(noopInput, noopResize);
			assert.deepEqual(harness.take(), [PUSH, "\x1b]0;A\x07"]);
			harness.terminal.stop();
			harness.take();
			harness.terminal.setTitle("B");
			assert.deepEqual(harness.take(), []);
			harness.terminal.start(noopInput, noopResize);
			assert.deepEqual(harness.take(), [PUSH, "\x1b]0;B\x07"]);
		} finally {
			harness.cleanup();
		}
	});
});

function noopInput(_data: string): void {}
function noopResize(): void {}

describe("ProcessTerminal alerts", () => {
	it("writes a BEL sequence", () => {
		const terminal = new ProcessTerminal();
		const writes: string[] = [];
		const previousWrite = process.stdout.write;

		process.stdout.write = ((chunk: string | Uint8Array) => {
			writes.push(String(chunk));
			return true;
		}) as typeof process.stdout.write;

		try {
			terminal.alert();
			assert.deepEqual(writes, ["\x07"]);
		} finally {
			process.stdout.write = previousWrite;
		}
	});
});

describe("ProcessTerminal dimensions", () => {
	it("falls back to COLUMNS and LINES before default dimensions", () => {
		const previousColumnsDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "columns");
		const previousRowsDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "rows");
		const { COLUMNS: previousColumns, LINES: previousLines } = process.env;

		try {
			Object.defineProperty(process.stdout, "columns", { value: undefined, configurable: true });
			Object.defineProperty(process.stdout, "rows", { value: undefined, configurable: true });
			Object.assign(process.env, { COLUMNS: "123", LINES: "45" });

			const terminal = new ProcessTerminal();

			assert.equal(terminal.columns, 123);
			assert.equal(terminal.rows, 45);
		} finally {
			if (previousColumnsDescriptor) {
				Object.defineProperty(process.stdout, "columns", previousColumnsDescriptor);
			} else {
				Reflect.deleteProperty(process.stdout, "columns");
			}
			if (previousRowsDescriptor) {
				Object.defineProperty(process.stdout, "rows", previousRowsDescriptor);
			} else {
				Reflect.deleteProperty(process.stdout, "rows");
			}
			if (previousColumns === undefined) {
				Reflect.deleteProperty(process.env, "COLUMNS");
			} else {
				Object.assign(process.env, { COLUMNS: previousColumns });
			}
			if (previousLines === undefined) {
				Reflect.deleteProperty(process.env, "LINES");
			} else {
				Object.assign(process.env, { LINES: previousLines });
			}
		}
	});
});
