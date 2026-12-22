import { expect, it, vi } from "vitest";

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
