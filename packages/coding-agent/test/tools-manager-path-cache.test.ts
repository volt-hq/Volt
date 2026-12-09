import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as Config from "../src/config.ts";
import type * as ChildProcess from "../src/utils/child-process.ts";
import { getToolPath } from "../src/utils/tools-manager.ts";

const spawnProcessSync = vi.hoisted(() => vi.fn());

// No managed tool directory, so every lookup goes to PATH.
vi.mock("../src/config.ts", async (importOriginal) => ({
	...(await importOriginal<typeof Config>()),
	getBinDir: () => "/nonexistent/volt-tools-path-cache-test",
}));
vi.mock("../src/utils/child-process.ts", async (importOriginal) => ({
	...(await importOriginal<typeof ChildProcess>()),
	spawnProcessSync,
}));

beforeEach(() => {
	spawnProcessSync.mockReset();
});

describe("getToolPath", () => {
	it("runs a tool on PATH once and answers later lookups without spawning it again", () => {
		spawnProcessSync.mockReturnValue({ error: undefined });

		expect(getToolPath("rg")).toBe("rg");
		expect(getToolPath("rg")).toBe("rg");
		expect(spawnProcessSync).toHaveBeenCalledTimes(1);
		expect(spawnProcessSync).toHaveBeenCalledWith("rg", ["--version"], expect.anything());
	});

	it("looks again after a miss, so a tool installed later is found", () => {
		spawnProcessSync.mockReturnValue({ error: Object.assign(new Error("not found"), { code: "ENOENT" }) });
		expect(getToolPath("fd")).toBeNull();
		const misses = spawnProcessSync.mock.calls.length;
		expect(misses).toBeGreaterThan(0);

		spawnProcessSync.mockReturnValue({ error: undefined });
		expect(getToolPath("fd")).not.toBeNull();
		expect(spawnProcessSync.mock.calls.length).toBeGreaterThan(misses);
		expect(getToolPath("fd")).not.toBeNull();
		expect(spawnProcessSync.mock.calls.length).toBe(misses + 1);
	});
});
