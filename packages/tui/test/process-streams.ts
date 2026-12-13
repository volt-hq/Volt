import { EventEmitter } from "node:events";
import type { TestContext } from "node:test";

// Exercise the real stdin buffer without changing the test runner's terminal.
export function processStreams(t: TestContext, columns = 40, rows = 6) {
	const stdin = Object.assign(new EventEmitter(), {
		isRaw: false,
		setRawMode(raw: boolean) {
			this.isRaw = raw;
		},
		setEncoding() {},
		resume() {},
		pause() {},
	});
	const writes: string[] = [];
	const stdout = Object.assign(new EventEmitter(), {
		columns,
		rows,
		write(chunk: string) {
			writes.push(chunk);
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
	return {
		stdin,
		stdout,
		writes,
		queries: () => writes.filter((chunk) => chunk === "\x1b[5n").length,
		send: (chunk: string) => stdin.emit("data", chunk),
	};
}
