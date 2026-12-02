// Throwaway experiment (not for merge): which fs.watch events does a settings reload produce on Windows?
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { it } from "vitest";
import { SettingsManager } from "../src/core/settings-manager.ts";

async function observe(label: string, dir: string, action: () => void | Promise<void>): Promise<void> {
	const events: string[] = [];
	const watcher = watch(dir, (eventType, fileName) => events.push(`${eventType}:${fileName}`));
	await new Promise((resolve) => setTimeout(resolve, 200));
	for (let i = 0; i < 20; i++) {
		await action();
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	await new Promise((resolve) => setTimeout(resolve, 500));
	watcher.close();
	const counts = new Map<string, number>();
	for (const event of events) counts.set(event, (counts.get(event) ?? 0) + 1);
	console.log(`EXPERIMENT ${process.platform} ${label}: ${JSON.stringify([...counts])}`);
}

it("logs the watch events a settings reload produces", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "volt-watch-agent-"));
	const projectCwd = mkdtempSync(join(tmpdir(), "volt-watch-project-"));
	const file = join(agentDir, "settings.json");
	writeFileSync(file, JSON.stringify({ theme: "dark" }));
	console.log(`EXPERIMENT ${process.platform} mode=${(statSync(file).mode & 0o777).toString(8)}`);
	await observe("lock", agentDir, () => lockfile.lockSync(file, { realpath: false })());
	await observe("read", agentDir, () => void readFileSync(file, "utf8"));
	await observe("chmod600", agentDir, () => chmodSync(file, 0o600));
	console.log(`EXPERIMENT ${process.platform} mode-after-chmod=${(statSync(file).mode & 0o777).toString(8)}`);
	const settings = SettingsManager.create(projectCwd, agentDir, { projectTrusted: true });
	await observe("reload", agentDir, () => settings.reload());
	rmSync(agentDir, { recursive: true, force: true });
	rmSync(projectCwd, { recursive: true, force: true });
}, 60_000);
