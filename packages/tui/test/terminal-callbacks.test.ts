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
			#writes: string[] = [];

			override write = function (this: FieldTerminal, data: string) {
				this.#writes.push(data);
			};

			get writes(): readonly string[] {
				return this.#writes;
			}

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
			ui.terminal.write("output");
			assert.equal(terminal.writes.at(-1), "output");
			terminal.sendInput("x");
			assert.deepEqual(keys, ["x"]);
		} finally {
			ui.stop({ preserveScreen: true });
		}
		assert.equal(ui.terminal.onFocusChange, callback);
	});

	it("installs and restores a non-configurable writable callback through the view", () => {
		const terminal = new VirtualTerminal();
		const ui = new TuiAltScreen(terminal);
		const focused: boolean[] = [];
		const callback = (value: boolean) => focused.push(value);
		Object.defineProperty(ui.terminal, "onFocusChange", { value: callback, writable: true, configurable: false });
		const descriptor = Object.getOwnPropertyDescriptor(terminal, "onFocusChange");
		assert.equal(descriptor?.configurable, false);
		assert.deepEqual(Object.getOwnPropertyDescriptor(ui.terminal, "onFocusChange"), descriptor);
		ui.start();
		try {
			terminal.setFocus(true);
			assert.deepEqual(focused, [true]);
			assert.notEqual(terminal.onFocusChange, callback);
			assert.equal(Object.getOwnPropertyDescriptor(ui.terminal, "onFocusChange")?.value, terminal.onFocusChange);
		} finally {
			ui.stop({ preserveScreen: true });
		}
		assert.equal(terminal.onFocusChange, callback);
		assert.deepEqual(Object.getOwnPropertyDescriptor(ui.terminal, "onFocusChange"), descriptor);
	});

	it("clears empty fixed fields and setters without deleting them on stop", () => {
		const terminal: Terminal = new VirtualTerminal();
		let focus: Terminal["onFocusChange"];
		Object.defineProperty(terminal, "onFocusChange", {
			configurable: false,
			get: () => focus,
			set: (callback: Terminal["onFocusChange"]) => {
				focus = callback;
			},
		});
		const ui = new TuiAltScreen(terminal);
		Object.defineProperty(ui.terminal, "onDeviceAttributes", {
			value: undefined,
			writable: true,
			configurable: false,
		});
		assert.equal(Object.getOwnPropertyDescriptor(ui.terminal, "onFocusChange")?.configurable, false);
		ui.start();
		try {
			assert.equal(typeof terminal.onFocusChange, "function");
			assert.equal(typeof terminal.onDeviceAttributes, "function");
		} finally {
			ui.stop({ preserveScreen: true });
		}
		assert.equal(terminal.onFocusChange, undefined);
		assert.equal(terminal.onDeviceAttributes, undefined);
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
