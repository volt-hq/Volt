import { Buffer } from "node:buffer";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type DurableAtomicWriteOperations,
	type DurableAtomicWriteSyncOperations,
	writeDurableAtomicFile,
	writeDurableAtomicFileSync,
} from "../src/utils/durable-atomic-write.ts";

function createOperations(events: string[]): DurableAtomicWriteOperations {
	return {
		mkdir: vi.fn(async () => {
			events.push("mkdir");
		}),
		open: vi.fn(async (_path, flags) => {
			const kind = flags === "r" ? "parent" : "temp";
			events.push(`open:${kind}`);
			return {
				writeFile: vi.fn(async (content: string | Uint8Array) => {
					events.push(
						typeof content === "string"
							? `write:${content}`
							: `write-binary:${Buffer.from(content).toString("hex")}`,
					);
				}),
				sync: vi.fn(async () => {
					events.push(`sync:${kind}`);
				}),
				close: vi.fn(async () => {
					events.push(`close:${kind}`);
				}),
			};
		}),
		rename: vi.fn(async () => {
			events.push("rename");
		}),
		rm: vi.fn(async () => {
			events.push("rm");
		}),
	};
}

function createSyncOperations(events: string[]): DurableAtomicWriteSyncOperations {
	let nextFd = 1;
	const kinds = new Map<number, "parent" | "temp">();
	return {
		mkdir: vi.fn(() => {
			events.push("mkdir");
		}),
		open: vi.fn((_path, flags) => {
			const kind = flags === "r" ? "parent" : "temp";
			const fd = nextFd++;
			kinds.set(fd, kind);
			events.push(`open:${kind}`);
			return fd;
		}),
		writeFile: vi.fn((fd, content) => {
			events.push(`write:${kinds.get(fd)}:${content}`);
		}),
		fsync: vi.fn((fd) => {
			events.push(`sync:${kinds.get(fd)}`);
		}),
		close: vi.fn((fd) => {
			events.push(`close:${kinds.get(fd)}`);
		}),
		rename: vi.fn(() => {
			events.push("rename");
		}),
		rm: vi.fn(() => {
			events.push("rm");
		}),
	};
}

const platform = Object.getOwnPropertyDescriptor(process, "platform");

function setPlatform(value: NodeJS.Platform): void {
	Object.defineProperty(process, "platform", { configurable: true, value });
}

function renameError(code: string): Error {
	return Object.assign(new Error(`${code}: rename refused`), { code });
}

afterEach(() => {
	if (platform) Object.defineProperty(process, "platform", platform);
});

describe("durable atomic writes", () => {
	it("uses the supported durability ordering for asynchronous writes", async () => {
		const events: string[] = [];
		await writeDurableAtomicFile("/state/host.json", "payload", { operations: createOperations(events) });

		expect(events).toEqual([
			"mkdir",
			"open:temp",
			"write:payload",
			"sync:temp",
			"close:temp",
			"rename",
			...(process.platform === "win32" ? [] : ["open:parent", "sync:parent", "close:parent"]),
		]);
	});

	it("writes binary content without changing the asynchronous durability ordering", async () => {
		const events: string[] = [];
		await writeDurableAtomicFile("/images/generated.png", Uint8Array.from([0, 1, 2, 255]), {
			operations: createOperations(events),
		});

		expect(events).toEqual([
			"mkdir",
			"open:temp",
			"write-binary:000102ff",
			"sync:temp",
			"close:temp",
			"rename",
			...(process.platform === "win32" ? [] : ["open:parent", "sync:parent", "close:parent"]),
		]);
	});

	it("closes and removes an unrenamed temp file when fsync fails", async () => {
		const events: string[] = [];
		const operations = createOperations(events);
		operations.open = vi.fn(async (_path, flags) => {
			const kind = flags === "r" ? "parent" : "temp";
			events.push(`open:${kind}`);
			return {
				writeFile: vi.fn(async () => {
					events.push(`write:${kind}`);
				}),
				sync: vi.fn(async () => {
					events.push(`sync:${kind}`);
					throw new Error("injected fsync failure");
				}),
				close: vi.fn(async () => {
					events.push(`close:${kind}`);
				}),
			};
		});

		await expect(writeDurableAtomicFile("/state/host.json", "payload", { operations })).rejects.toThrow(
			"injected fsync failure",
		);
		expect(events).toEqual(["mkdir", "open:temp", "write:temp", "sync:temp", "close:temp", "rm"]);
		expect(operations.rename).not.toHaveBeenCalled();
	});

	it("uses the supported durability ordering for synchronous writes", () => {
		const events: string[] = [];
		writeDurableAtomicFileSync("/state/host.json", "payload", { operations: createSyncOperations(events) });

		expect(events).toEqual([
			"mkdir",
			"open:temp",
			"write:temp:payload",
			"sync:temp",
			"close:temp",
			"rename",
			...(process.platform === "win32" ? [] : ["open:parent", "sync:parent", "close:parent"]),
		]);
	});

	it("closes and removes a synchronous temp file when fsync fails", () => {
		const events: string[] = [];
		const operations = createSyncOperations(events);
		operations.fsync = vi.fn(() => {
			events.push("sync:temp");
			throw new Error("injected synchronous fsync failure");
		});

		expect(() => writeDurableAtomicFileSync("/state/host.json", "payload", { operations })).toThrow(
			"injected synchronous fsync failure",
		);
		expect(events).toEqual(["mkdir", "open:temp", "write:temp:payload", "sync:temp", "close:temp", "rm"]);
		expect(operations.rename).not.toHaveBeenCalled();
	});

	it("tries a rename that Windows refuses again until it succeeds", () => {
		setPlatform("win32");
		const operations = createSyncOperations([]);
		const refusals = [renameError("EPERM"), renameError("EACCES")];
		operations.rename = vi.fn(() => {
			const refusal = refusals.shift();
			if (refusal) throw refusal;
		});

		writeDurableAtomicFileSync("/state/host.json", "payload", { operations });

		expect(operations.rename).toHaveBeenCalledTimes(3);
		expect(operations.rm).not.toHaveBeenCalled();
	});

	it.each([
		{ on: "win32", code: "EBUSY", attempts: 10 },
		{ on: "win32", code: "ENOENT", attempts: 1 },
		{ on: "linux", code: "EPERM", attempts: 1 },
	] as const)(
		"gives up on a rename that keeps failing with $code on $on after $attempts",
		({ on, code, attempts }) => {
			setPlatform(on);
			const operations = createSyncOperations([]);
			const refusal = renameError(code);
			operations.rename = vi.fn(() => {
				throw refusal;
			});

			let thrown: unknown;
			try {
				writeDurableAtomicFileSync("/state/host.json", "payload", { operations });
			} catch (error) {
				thrown = error;
			}

			expect(thrown).toBe(refusal);
			expect(operations.rename).toHaveBeenCalledTimes(attempts);
			const [tempPath] = vi.mocked(operations.rename).mock.calls[0];
			expect(operations.rm).toHaveBeenCalledExactlyOnceWith(tempPath, { force: true });
		},
	);
});
