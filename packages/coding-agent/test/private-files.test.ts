import { chmodSync, mkdtempSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hardenPrivateRegularFileSync } from "../src/utils/private-files.ts";

const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function privateFile(): { directory: string; path: string } {
	const directory = mkdtempSync(join(tmpdir(), "volt-private-files-"));
	roots.push(directory);
	const path = join(directory, "private.json");
	writeFileSync(path, "{}");
	return { directory, path };
}

describe("hardenPrivateRegularFileSync", () => {
	// Readers harden on every read, and the settings and credential watchers reload on any event for their file:
	// an event here would make each reload start the next one (on Windows, where no mode reads back as 0o600).
	it("leaves a file it already hardened untouched, so a directory watch sees nothing", async () => {
		const { directory, path } = privateFile();
		hardenPrivateRegularFileSync(path);
		const events: string[] = [];
		const watcher = watch(directory, (eventType, fileName) => events.push(`${eventType}:${fileName}`));
		try {
			// macOS may report the file's creation late; only what follows the hardening counts.
			await new Promise((resolve) => setTimeout(resolve, 500));
			events.length = 0;
			for (let i = 0; i < 5; i++) {
				hardenPrivateRegularFileSync(path);
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			await new Promise((resolve) => setTimeout(resolve, 500));
		} finally {
			watcher.close();
		}
		expect(events).toEqual([]);
	});

	it("makes a read-only file writable by its owner", () => {
		const { path } = privateFile();
		chmodSync(path, 0o444);
		hardenPrivateRegularFileSync(path);
		expect(statSync(path).mode & 0o200).not.toBe(0);
	});
});
