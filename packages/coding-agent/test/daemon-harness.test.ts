import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDaemonHarness, daemonImplementations } from "./suite/daemon-harness.ts";

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("daemon integration harness", () => {
	it("defaults to TypeScript and rejects unknown targets instead of silently falling back", () => {
		vi.stubEnv("VOLT_TEST_DAEMON_IMPL", undefined);
		expect(daemonImplementations()).toEqual(["typescript"]);
		vi.stubEnv("VOLT_TEST_DAEMON_IMPL", "rust");
		expect(daemonImplementations()).toEqual(["rust"]);
		vi.stubEnv("VOLT_TEST_DAEMON_IMPL", "both");
		expect(daemonImplementations()).toEqual(["typescript", "rust"]);
		vi.stubEnv("VOLT_TEST_DAEMON_IMPL", "unknown");
		expect(daemonImplementations).toThrow(/VOLT_TEST_DAEMON_IMPL/);
	});

	it("reports a missing Rust executable with build instructions", async () => {
		vi.stubEnv("VOLT_TEST_RUST_VOLTD", join(import.meta.filename, "missing-voltd"));
		await expect(createDaemonHarness({ implementation: "rust" })).rejects.toThrow(/cargo build --locked/);
	});

	it.each(daemonImplementations())("[%s] serves and removes a private test profile", async (implementation) => {
		const harness = await createDaemonHarness({ implementation, detachedRuntimeTtlMs: 12_345 });
		try {
			const tui = await harness.connect("tui");
			const status = await harness.status();
			if (implementation === "typescript") expect(status.pid).toBe(process.pid);
			else expect(status.pid).not.toBe(process.pid);
			expect(await tui.request({ type: "status" })).toMatchObject({
				type: "status_result",
				pid: status.pid,
				workspaces: [{ name: harness.workspaceName, path: harness.workspacePath }],
				remotePolicy: { detachedRuntimeTtlMs: 12_345 },
			});
			expect(harness.audit()).toContainEqual(
				expect.objectContaining({ type: "workspace_registered", workspace: harness.workspaceName, success: true }),
			);
			expect(await harness.shutdown()).toBe(0);
			expect(tui.connectionState).toBe("gone");
			expect(harness.control.connectionState).toBe("gone");
		} finally {
			await harness.dispose();
		}
		await harness.dispose();
		expect(existsSync(harness.agentDir)).toBe(false);
		expect(existsSync(harness.workspacePath)).toBe(false);
	});
});
