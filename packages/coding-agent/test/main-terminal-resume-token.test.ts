/**
 * A terminal's Program Resume (OSC 7577) token never reaches what Volt
 * starts: `main` removes it from the process's environment, which every
 * daemon, worker, tool, and editor it starts inherits.
 */

import { afterEach, expect, it, vi } from "vitest";
import { main } from "../src/main.ts";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

it("removes a terminal's resume token from its environment before it starts anything", async () => {
	vi.stubEnv("OSC7577_TOKEN", "terminal-resume-token");
	vi.spyOn(console, "error").mockImplementation(() => {});
	const exitCode = process.exitCode;
	try {
		// Arguments `main` refuses before it starts anything.
		await expect(main(["--profile"])).resolves.toBeUndefined();
		expect(process.exitCode).toBe(1);
		expect(process.env.OSC7577_TOKEN).toBeUndefined();
	} finally {
		process.exitCode = exitCode;
	}
});
