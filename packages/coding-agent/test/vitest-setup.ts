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

/**
 * How long a hook gets when it does not say: as long as a test, from `testTimeout` in vitest.config.ts. Many hooks stop
 * a daemon and its workers, which can take a busy machine longer than vitest's ten seconds. Keep this below the 60 s a
 * stopping worker gives a running turn (`WORKER_TURN_CAP_MS`), so that a worker which waits those out fails its test.
 */
vi.setConfig({ hookTimeout: 30_000 });
