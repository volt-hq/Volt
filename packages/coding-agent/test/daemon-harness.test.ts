import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createIrohRemotePresetAccess } from "../src/core/remote/iroh/access-grant.ts";
import { createControlClientStatus } from "../src/daemon/control-protocol.ts";
import { getDaemonPaths } from "../src/daemon/paths.ts";
import { DEFAULT_DETACHED_RUNTIME_TTL_MS, VoltdStateStore } from "../src/daemon/state.ts";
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

	it.each(daemonImplementations())(
		"[%s] restarts repeatedly without re-registering a removed workspace",
		async (implementation) => {
			const harness = await createDaemonHarness({ implementation, restartable: true });
			try {
				expect(
					await harness.control.request({ type: "workspace_unregister", name: harness.workspaceName }),
				).toMatchObject({ type: "ok" });
				for (const mode of ["clean", "crash"] as const) {
					const previous = harness.control;
					await harness.restart(mode);
					expect(previous.connectionState).toBe("gone");
					expect((await harness.status()).workspaces).toEqual([]);
				}
				expect(await harness.shutdown()).toBe(0);
			} finally {
				await harness.dispose();
			}
			expect(existsSync(harness.agentDir)).toBe(false);
		},
		60_000,
	);

	it.each(daemonImplementations())(
		"[%s] exchanges V1 state with the TypeScript store across restarts",
		async (implementation) => {
			const harness = await createDaemonHarness({ implementation, restartable: true });
			try {
				// Only one writer owns the profile at a time. Keep the harness's workspace and generation.
				expect(await harness.shutdown()).toBe(0);
				const { agentDir, workspaceName, workspacePath } = harness;
				const { statePath } = getDaemonPaths(agentDir);
				const seed = new VoltdStateStore({ statePath });
				await seed.load();
				const { rpcGrant } = createIrohRemotePresetAccess("coding", 4);
				const client = { label: "Phone", allowedWorkspaces: [workspaceName], rpcGrant, pairedAt: 1, lastSeenAt: 2 };
				const nodeId = "a".repeat(64);
				const claimId = "b".repeat(24);
				seed.setHostState({
					...seed.getHostState(),
					hostSecretKey: Array.from({ length: 32 }, (_, i) => i),
					workspaces: [{ name: workspaceName, path: workspacePath, toolsBlocked: true }],
					worktrees: [
						{
							id: "topic",
							workspaceName,
							path: join(agentDir, "worktrees", "topic"),
							branch: "volt/topic",
							createdAt: 1,
							sessionIds: ["session-1"],
							defaultSessionIds: ["session-1"],
						},
					],
					clients: [
						{ ...client, nodeId },
						{ ...client, nodeId: "c".repeat(64), allowedTools: "read,edit" },
					],
					revokedClients: [{ ...client, nodeId: "d".repeat(64), allowedTools: "", revokedAt: 3 }],
					pendingPairingTickets: [
						{
							secretHash: "pending",
							workspace: workspaceName,
							rpcGrant,
							allowedTools: "",
							createdAt: 1.5,
							expiresAt: 2.5,
						},
					],
					pairingSecretTombstones: [
						{
							secretHash: "used",
							workspace: workspaceName,
							outcome: "pairing_secret_consumed",
							clientNodeId: nodeId,
							consumedAt: 2.5,
							retainUntil: 3.5,
						},
					],
				});
				seed.updateSettings({
					themeName: "dark",
					worktreeCleanup: { pruneOnStart: false, retention: { enabled: false, ttlMs: 1 } },
					relayCredentialAppEndpoints: [
						{ schemaVersion: 1, claimId, nodeId, endpointId: "test-endpoint-id", revocationPending: true },
					],
				});
				await seed.close();

				await harness.restart("clean");
				const status = await harness.status();
				expect(status.remotePolicy.detachedRuntimeTtlMs).toBe(DEFAULT_DETACHED_RUNTIME_TTL_MS);
				expect(status.workspaces).toEqual(seed.state.workspaces);
				expect(status.clients).toEqual(seed.state.clients.map(createControlClientStatus));
				expect(await harness.control.request({ type: "theme_set", theme: "light" })).toMatchObject({ type: "ok" });
				expect(await harness.shutdown()).toBe(0);

				const expected = { ...seed.state, settings: { ...seed.state.settings, themeName: "light" } };
				expect(JSON.parse(readFileSync(statePath, "utf8"))).toEqual(expected);
				const reopened = new VoltdStateStore({ statePath });
				expect(await reopened.load()).toEqual(expected);
				reopened.updateSettings({ detachedRuntimeTtlMs: 54_321 });
				await reopened.close();
				await harness.restart("clean");
				expect((await harness.status()).remotePolicy.detachedRuntimeTtlMs).toBe(54_321);
			} finally {
				await harness.dispose();
			}
		},
		60_000,
	);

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
