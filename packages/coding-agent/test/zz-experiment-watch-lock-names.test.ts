// Throwaway experiment (not for merge): which names does fs.watch report on Windows
// while a reload takes and releases settings.json.lock?
import { mkdtempSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { it } from "vitest";

it("logs the watch events a lock produces", async () => {
	const dir = mkdtempSync(join(tmpdir(), "volt-watch-names-"));
	const file = join(dir, "settings.json");
	writeFileSync(file, "{}");
	const events: string[] = [];
	const watcher = watch(dir, (eventType, fileName) => events.push(`${eventType}:${fileName}`));
	await new Promise((resolve) => setTimeout(resolve, 200));
	for (let i = 0; i < 100; i++) {
		const release = lockfile.lockSync(file, { realpath: false });
		release();
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	await new Promise((resolve) => setTimeout(resolve, 500));
	watcher.close();
	rmSync(dir, { recursive: true, force: true });
	const counts = new Map<string, number>();
	for (const event of events) counts.set(event, (counts.get(event) ?? 0) + 1);
	console.log(`EXPERIMENT platform=${process.platform} events=${JSON.stringify([...counts])}`);
}, 30_000);
