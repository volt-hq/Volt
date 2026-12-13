import assert from "node:assert";
import { describe, it, mock, type TestContext } from "node:test";
import { setKittyProtocolActive } from "../src/keys.ts";
import { hasNativeModifierSupport } from "../src/native-modifiers.ts";
import {
	normalizeNativeShiftEnterInput,
	ProcessTerminal,
	parseFocusEvent,
	parseKeyboardProtocolNegotiationSequence,
	prepareTuiHandoff,
	resolveEscapeTimeoutMs,
	terminalSession,
} from "../src/terminal.ts";
import { processStreams } from "./process-streams.ts";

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

function startTerminal(t: TestContext) {
	const { send, writes } = processStreams(t);
	const terminal = new ProcessTerminal();
	const inputs: string[] = [];
	const focusChanges: boolean[] = [];
	terminal.onFocusChange = (focused) => focusChanges.push(focused);
	terminal.start((data) => inputs.push(data), noopResize);
	return {
		terminal,
		writes,
		inputs,
		focusChanges,
		send,
		getInput: () => inputs.at(-1),
		cleanup: () => terminal.stop(),
	};
}

describe("ProcessTerminal startup", () => {
	for (const failure of ["\x1b[?2004h", "\x1b[>7u\x1b[?u\x1b[c"]) {
		it(`rolls back a failed ${JSON.stringify(failure)} write before retrying start`, (t) => {
			const { stdin, stdout, send, writes } = processStreams(t);
			const terminal = new ProcessTerminal();
			const pause = t.mock.method(stdin, "pause");
			const write = stdout.write;
			stdout.write = (data) => {
				if (data === failure) {
					stdout.write = write;
					throw new Error("startup failed");
				}
				return write(data);
			};
			const seen: string[] = [];
			const stale = () => seen.push("stale");
			try {
				assert.throws(() => terminal.start(stale, stale), /startup failed/);
				assert.equal(stdin.isRaw, false);
				assert.equal(pause.mock.callCount(), 1);
				assert.equal(stdin.listenerCount("data"), 0);
				assert.equal(stdout.listenerCount("resize"), 0);
				terminal.start(
					(key) => seen.push(key),
					() => seen.push("resize"),
				);
				terminal.start(stale, stale);
				send("x");
				stdout.emit("resize");
				assert.deepStrictEqual(seen, ["x", "resize"]);
			} finally {
				terminal.stop();
			}
			assert.equal(stdin.isRaw, false);
			assert.equal(writes.filter((chunk) => chunk === "\x1b[<u").length, 1);
		});
	}
});

describe("ProcessTerminal Kitty keyboard protocol negotiation", () => {
	it("queries Kitty mode before enabling modifyOtherKeys fallback", (t) => {
		const harness = startTerminal(t);
		try {
			assert.ok(harness.writes.includes("\x1b[>7u\x1b[?u\x1b[c"));
			assert.equal(harness.writes.includes("\x1b[>4;2m"), false);
			assert.equal(harness.terminal.kittyProtocolActive, false);
		} finally {
			harness.cleanup();
		}
	});

	it("activates Kitty mode for non-zero negotiated flags", (t) => {
		const harness = startTerminal(t);
		try {
			harness.send("\x1b[?7u");

			assert.equal(harness.getInput(), undefined);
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

	it("ignores late negotiation while draining and pops once per startup push", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
		const { terminal, send, writes, inputs } = startTerminal(t);
		const probe = terminalSession(terminal).probe;
		probe.start(terminal, () => {});
		try {
			t.mock.timers.tick(250);
			assert.ok(writes.includes("\x1b[5n"));
			const drain = prepareTuiHandoff(terminal);
			send("\x1b[?62;4c\x1b[?0u\x1b[?7u");
			send("\x1b[0n");
			await drain;
			assert.equal(terminal.kittyProtocolActive, false);
			assert.equal(terminal.modifyOtherKeysActive, false);
			assert.ok(!writes.includes("\x1b[>4;2m"));
			assert.deepEqual(inputs, []);
			terminal.stop();
			terminal.stop();
			assert.equal(writes.filter((s) => s === "\x1b[<u").length, 1);
			terminal.start(noopInput, noopResize);
			send("\x1b[?7u");
			assert.equal(terminal.kittyProtocolActive, true);
			terminal.stop();
			assert.equal(writes.filter((s) => s.startsWith("\x1b[>7u")).length, 2);
			assert.equal(writes.filter((s) => s === "\x1b[<u").length, 2);
		} finally {
			probe.detach();
			terminal.stop();
		}
	});

	for (const failure of ["drain pop", "stop pop", "title pop", "paste disable"]) {
		it(`balances successful title and keyboard pushes after a failed ${failure}`, async (t) => {
			const { stdout, writes, send } = processStreams(t);
			const terminal = new ProcessTerminal();
			terminal.start(noopInput, noopResize);
			terminal.setTitle("Volt");
			send("\x1b[?7u");
			const write = stdout.write;
			const sequence =
				failure === "title pop" ? "\x1b[23;0t" : failure === "paste disable" ? "\x1b[?2004l" : "\x1b[<u";
			stdout.write = (chunk) => {
				if (chunk === sequence) {
					stdout.write = write;
					throw new Error("restore failed");
				}
				return write(chunk);
			};
			if (failure === "drain pop") {
				await assert.rejects(async () => prepareTuiHandoff(terminal), /restore failed/);
				terminal.stop();
			} else {
				assert.throws(() => terminal.stop(), /restore failed/);
			}
			terminal.start(noopInput, noopResize);
			terminal.stop();
			for (const [push, pop] of [
				["\x1b[22;0t", "\x1b[23;0t"],
				["\x1b[>7u", "\x1b[<u"],
			] as const) {
				let depth = 0;
				for (const chunk of writes) {
					if (chunk.startsWith(push)) assert.equal(++depth, 1, `duplicate ${push}`);
					if (chunk === pop) assert.equal(--depth, 0, `extra ${pop}`);
				}
				assert.equal(depth, 0, `missing ${pop}`);
			}
		});
	}

	it("falls back to modifyOtherKeys for zero Kitty flags", (t) => {
		const harness = startTerminal(t);
		try {
			harness.send("\x1b[?0u");

			assert.equal(harness.getInput(), undefined);
			assert.equal(harness.terminal.kittyProtocolActive, false);
			assert.equal(harness.writes.filter((write) => write === "\x1b[>4;2m").length, 1);

			harness.cleanup();
			assert.equal(harness.writes.filter((write) => write === "\x1b[>4;0m").length, 1);
		} finally {
			harness.cleanup();
		}
	});

	it("reports device attributes before falling back to modifyOtherKeys", (t) => {
		const harness = startTerminal(t);
		let attributes: readonly number[] | undefined;
		harness.terminal.onDeviceAttributes = (reported) => {
			attributes = reported;
		};
		try {
			harness.send("\x1b[?62;4;52c");

			assert.equal(harness.getInput(), undefined);
			assert.deepStrictEqual(attributes, [62, 4, 52]);
			assert.equal(harness.terminal.kittyProtocolActive, false);
			assert.equal(harness.writes.filter((write) => write === "\x1b[>4;2m").length, 1);
		} finally {
			harness.cleanup();
		}
	});

	it("forwards normal input while waiting for Kitty response", (t) => {
		const harness = startTerminal(t);
		try {
			harness.send("a");

			assert.equal(harness.getInput(), "a");
			assert.equal(harness.terminal.kittyProtocolActive, false);
		} finally {
			harness.cleanup();
		}
	});

	it("tracks split Kitty confirmation", (t) => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const harness = startTerminal(t);
		try {
			harness.send("\x1b[?7");
			mock.timers.tick(10);

			assert.equal(harness.getInput(), undefined);

			harness.send("u");

			assert.equal(harness.terminal.kittyProtocolActive, true);
			assert.equal(harness.writes.includes("\x1b[>4;2m"), false);
		} finally {
			harness.cleanup();
			mock.timers.reset();
		}
	});

	it("replays buffered CSI-prefix input when it is not a Kitty response", (t) => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const harness = startTerminal(t);
		try {
			harness.send("\x1b[");
			mock.timers.tick(50); // StdinBuffer sequence timeout, not the lone-ESC timeout

			assert.equal(harness.getInput(), undefined);

			mock.timers.tick(150);

			assert.equal(harness.getInput(), "\x1b[");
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
	it("starts with unknown focus state", (t) => {
		const harness = startTerminal(t);
		try {
			assert.equal(harness.terminal.focusState, "unknown");
		} finally {
			harness.cleanup();
		}
	});

	it("tracks focus events without forwarding them as input", (t) => {
		const harness = startTerminal(t);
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

	it("does not fire onFocusChange for repeated focus events", (t) => {
		const harness = startTerminal(t);
		try {
			harness.send("\x1b[I");
			harness.send("\x1b[I");
			assert.deepEqual(harness.focusChanges, [true]);
		} finally {
			harness.cleanup();
		}
	});

	it("still forwards normal input", (t) => {
		const harness = startTerminal(t);
		try {
			harness.send("\x1b[I");
			harness.send("a");
			assert.deepEqual(harness.inputs, ["a"]);
		} finally {
			harness.cleanup();
		}
	});

	it("disables focus reporting and resets state on stop", (t) => {
		const harness = startTerminal(t);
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

describe("ProcessTerminal title stack", () => {
	const PUSH = "\x1b[22;0t";
	const POP = "\x1b[23;0t";

	type TitleHarness = {
		terminal: ProcessTerminal;
		/** Title-related writes (push, pop, OSC 0) since the last take(). */
		take(): string[];
		cleanup(): void;
	};

	function setupTitleHarness(): TitleHarness {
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
		const noop = () => {};

		stub(process.stdout, "write", (chunk: string | Uint8Array) => {
			writes.push(String(chunk));
			return true;
		});
		stub(process.stdout, "on", () => process.stdout);
		stub(process.stdout, "removeListener", () => process.stdout);
		stub(process.stdin, "on", () => process.stdin);
		stub(process.stdin, "removeListener", () => process.stdin);
		stub(process.stdin, "resume", () => process.stdin);
		stub(process.stdin, "pause", () => process.stdin);
		stub(process.stdin, "setEncoding", () => process.stdin);
		stub(process.stdin, "setRawMode", () => process.stdin);
		stub(process, "kill", noop);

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

	it("pushes the title on start and pops it once on stop", () => {
		const harness = setupTitleHarness();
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
		const harness = setupTitleHarness();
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
		const harness = setupTitleHarness();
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
		const harness = setupTitleHarness();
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
