import { expect, it, vi } from "vitest";
import { supportsFirstTimeSetup } from "../src/cli/startup-ui.ts";
import { ENV_AGENT_DIR } from "../src/config.ts";

vi.mock("../src/config.ts", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	PACKAGE_NAME: "@example/volt-coding-agent",
}));

it("does not offer setup in a forked distribution even with the default agent directory", () => {
	vi.stubEnv(ENV_AGENT_DIR, undefined);
	try {
		expect(supportsFirstTimeSetup()).toBe(false);
	} finally {
		vi.unstubAllEnvs();
	}
});
