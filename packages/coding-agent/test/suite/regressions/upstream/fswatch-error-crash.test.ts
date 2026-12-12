// Upstream Pi regression: https://github.com/earendil-works/pi/issues/2791

import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { setTheme, stopThemeWatcher } from "../../../../src/core/theme/runtime.ts";

// Capture the real watcher created by the theme runtime, not an arbitrary process handle.
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof fs>();
	return { ...actual, watch: vi.fn(actual.watch) };
});

it("handles an error on the custom theme watcher and closes it", () => {
	const agentDir = fs.mkdtempSync(join(tmpdir(), "volt-2791-"));
	vi.stubEnv("VOLT_CODING_AGENT_DIR", agentDir);
	try {
		const themesDir = join(agentDir, "themes");
		fs.mkdirSync(themesDir);
		const darkTheme = JSON.parse(fs.readFileSync(join(__dirname, "../../../../src/core/theme/dark.json"), "utf8"));
		darkTheme.name = "custom-test";
		fs.writeFileSync(join(themesDir, "custom-test.json"), JSON.stringify(darkTheme));

		expect(setTheme("custom-test", true)).toEqual({ success: true });
		const watch = vi.mocked(fs.watch);
		expect(watch).toHaveBeenCalledExactlyOnceWith(themesDir, expect.any(Function));
		const [result] = watch.mock.results;
		if (result.type !== "return") throw result.value;
		const watcher = result.value;
		const close = vi.spyOn(watcher, "close");

		// Without a listener, EventEmitter throws synchronously when emitting "error".
		expect(watcher.emit("error", new Error("simulated OS watcher failure"))).toBe(true);
		expect(close).toHaveBeenCalledOnce();
	} finally {
		stopThemeWatcher();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		fs.rmSync(agentDir, { recursive: true, force: true });
	}
});
