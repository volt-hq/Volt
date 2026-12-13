import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resetCapabilitiesCache, setCapabilities, type Terminal, TuiAltScreen, TuiMainScreen } from "../src/index.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

class AccessorTerminal extends VirtualTerminal {
	#callbacks = new Map<string, unknown>();

	constructor() {
		super();
		// VirtualTerminal's instance field would shadow the prototype accessor.
		delete this.onFocusChange;
	}

	static {
		for (const key of ["onDeviceAttributes", "onFocusChange"]) {
			Object.defineProperty(AccessorTerminal.prototype, key, {
				get(this: AccessorTerminal) {
					return this.#callbacks.get(key);
				},
				set(this: AccessorTerminal, callback: unknown) {
					this.#callbacks.set(key, callback);
				},
			});
		}
	}
}

describe("custom terminal callbacks", () => {
	it("calls instance methods on the adapter without rebinding its callbacks", () => {
		class FieldTerminal extends VirtualTerminal {
			#handler: ((data: string) => void) | undefined;

			override start = function (this: FieldTerminal, onInput: (data: string) => void) {
				this.#handler = onInput;
			};

			override sendInput(data: string): void {
				this.#handler?.(data);
			}
		}
		const terminal = new FieldTerminal();
		const callback = () => {};
		const ui = new TuiAltScreen(terminal);
		Object.defineProperty(ui.terminal, "onFocusChange", { value: callback, writable: true, configurable: true });
		assert.equal(terminal.onFocusChange, callback);
		const keys: string[] = [];
		ui.addInputListener((key) => {
			keys.push(key);
		});
		ui.start();
		try {
			terminal.sendInput("x");
			assert.deepEqual(keys, ["x"]);
		} finally {
			ui.stop({ preserveScreen: true });
		}
		assert.equal(ui.terminal.onFocusChange, callback);
	});

	it("can still render with a read-only write method", () => {
		const terminal = new VirtualTerminal();
		const writes: string[] = [];
		Object.defineProperty(terminal, "write", { value: (data: string) => writes.push(data) });
		const ui = new TuiMainScreen(terminal);
		ui.start();
		try {
			ui.terminal.write("output");
			assert.ok(writes.includes("output"));
		} finally {
			ui.stop();
		}
	});

	for (const installed of [false, true]) {
		it(`restores ${installed ? "existing" : "empty"} prototype callbacks across restarts`, () => {
			const terminal: Terminal = new AccessorTerminal();
			const events: (boolean | readonly number[])[] = [];
			if (installed) {
				terminal.onDeviceAttributes = function (attributes) {
					assert.equal(this, terminal);
					events.push(attributes);
				};
				terminal.onFocusChange = function (focused) {
					assert.equal(this, terminal);
					events.push(focused);
				};
			}
			const { onDeviceAttributes, onFocusChange } = terminal;
			const ui = new TuiAltScreen(terminal);
			for (const focused of [false, true]) {
				ui.start();
				try {
					terminal.onDeviceAttributes?.([1]);
					terminal.onFocusChange?.(focused);
				} finally {
					ui.stop({ preserveScreen: true });
				}
				assert.equal(terminal.onDeviceAttributes, onDeviceAttributes);
				assert.equal(terminal.onFocusChange, onFocusChange);
			}
			assert.deepEqual(events, installed ? [[1], false, [1], true] : []);
		});
	}

	it("queries cell size on Sixel negotiation only while active", (t) => {
		const env = process.env;
		process.env = { ...env, TERM: "xterm", TMUX: "", WT_SESSION: "test" };
		t.after(() => {
			process.env = env;
			resetCapabilitiesCache();
		});
		const terminal: Terminal = new VirtualTerminal();
		const writes = t.mock.method(terminal, "write");
		const ui = new TuiMainScreen(terminal);
		for (const shutdown of [false, true]) {
			setCapabilities({ images: null, trueColor: true, hyperlinks: true });
			ui.start();
			try {
				if (shutdown) ui.quiesceForShutdown();
				writes.mock.resetCalls();
				terminal.onDeviceAttributes?.([62, 4]);
				assert.deepEqual(
					writes.mock.calls.map((call) => call.arguments[0]),
					shutdown ? [] : ["\x1b[16t"],
				);
			} finally {
				ui.stop();
			}
		}
	});
});
