import { vi } from "vitest";

/**
 * How long a test waits for something to happen when it does not say. Vitest gives up after one second, which a busy
 * CI machine can take for a write to disk. A wait ends as soon as it is met, so only one that fails takes this long.
 * `expect.poll` has the same limit, from vitest.config.ts: vitest has a setting for that one only.
 */
const WAIT_TIMEOUT_MS = 10_000;

const { waitFor, waitUntil } = vi;
vi.waitFor = (callback, options) =>
	waitFor(callback, typeof options === "number" ? options : { timeout: WAIT_TIMEOUT_MS, ...options });
vi.waitUntil = (callback, options) =>
	waitUntil(callback, typeof options === "number" ? options : { timeout: WAIT_TIMEOUT_MS, ...options });
