import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { testPackageDir } from "./cli-process.ts";

it.concurrent.each([
	["vi.waitFor", (met: () => boolean) => vi.waitFor(() => expect(met()).toBe(true))],
	["vi.waitUntil", (met: () => boolean) => vi.waitUntil(met)],
	["expect.poll", (met: () => boolean) => expect.poll(met).toBe(true)],
])("%s waits longer than vitest's one second for what a slow machine is late with", async (_name, wait) => {
	const started = performance.now();
	await wait(() => performance.now() - started > 1_200);
});

it("keeps a limit a test names", async () => {
	const started = performance.now();
	await expect(vi.waitFor(() => expect(false).toBe(true), { timeout: 100 })).rejects.toThrow();
	await expect(vi.waitFor(() => expect(false).toBe(true), 100)).rejects.toThrow();
	await expect(vi.waitUntil(() => false, { timeout: 100 })).rejects.toThrow();
	expect(performance.now() - started).toBeLessThan(5_000);
});

it.skipIf(process.platform === "win32")("gives tests a trash command that refuses, ahead of the system's", () => {
	const found = spawnSync("sh", ["-c", "command -v trash"], { encoding: "utf8" }).stdout.trim();
	expect(found).toBe(join(testPackageDir(), "bin", "trash"));
	// Only once it is known not to be the system's.
	expect(spawnSync("trash", { stdio: "ignore" }).status).toBe(1);
});
