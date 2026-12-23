/**
 * `volt daemon status` reports the daemon: it exits 0 when remote access is
 * ready, and also when the build has no phone transport at all (a standalone
 * binary, an `--omit=optional` install, a platform without the binding), since
 * that daemon still serves its local clients and workers. `volt remote status`
 * reports remote access and exits nonzero whenever it is not ready. Every other
 * transport or relay problem fails both.
 */

import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import type { DaemonClient, DaemonClientOptions, DistributiveOmit } from "../src/daemon/control-client.ts";
import {
	type ControlRelayCredentialStatus,
	type ControlRequest,
	type ControlResponse,
	type ControlWorkspaceStatus,
	type DaemonRemotePolicyStatus,
	REMOTE_TRANSPORT_REASON_MESSAGES,
	type RemoteTransportHealth,
	STANDALONE_REMOTE_TRANSPORT_MESSAGE,
} from "../src/daemon/control-protocol.ts";
import type * as Spawn from "../src/daemon/spawn.ts";

const mockDaemon = vi.hoisted(() => ({
	remoteTransport: { state: "ready" } as RemoteTransportHealth,
	relayCredential: undefined as ControlRelayCredentialStatus | undefined,
	remotePolicy: { denyTools: [], toolsBlockedBy: [], detachedRuntimeTtlMs: 1_800_000 } as DaemonRemotePolicyStatus,
	workspaces: [] as ControlWorkspaceStatus[],
}));

vi.mock("../src/daemon/spawn.ts", async (importOriginal) => {
	const running = {
		healthy: true,
		state: "running",
		socketPath: "/tmp/voltd-status-exit.sock",
		authToken: "test-token",
		pid: 42,
	};
	return {
		...(await importOriginal<typeof Spawn>()),
		ensureDaemonRunning: vi.fn(async () => running),
		probeDaemon: vi.fn(async () => running),
	};
});

vi.mock("../src/daemon/control-client.ts", () => ({
	createDaemonClient: (_options: DaemonClientOptions): DaemonClient => ({
		connectionState: "connected",
		serverInfo: undefined,
		goneReason: undefined,
		async connect() {},
		async request(request: DistributiveOmit<ControlRequest, "id">): Promise<ControlResponse> {
			if (request.type !== "status") throw new Error(`unexpected request ${request.type}`);
			return {
				type: "status_result",
				id: "status-1",
				version: "test",
				protocolVersion: 1,
				pid: 42,
				startedAtMs: Date.now(),
				environment: { source: "inherited", reason: "not resolved" },
				phoneConnections: 0,
				workspaces: mockDaemon.workspaces,
				clients: [],
				revokedClients: [],
				remotePolicy: mockDaemon.remotePolicy,
				remoteTransport: mockDaemon.remoteTransport,
				...(mockDaemon.relayCredential === undefined ? {} : { relayCredential: mockDaemon.relayCredential }),
				keepAwake: { enabled: false, state: "disabled" },
				workers: [],
			};
		},
		async openRelay() {
			throw new Error("not used");
		},
		async openConversationRelay() {
			throw new Error("not used");
		},
		async close() {},
	}),
}));

import { handleDaemonCommand } from "../src/daemon/cli.ts";
import { handleRemoteControlCommand } from "../src/daemon/remote-cli.ts";

interface StatusCase {
	name: string;
	remoteTransport: RemoteTransportHealth;
	relayCredential?: ControlRelayCredentialStatus;
	daemonExitCode: number;
	remoteExitCode: number;
}

const BINDING_MISSING: RemoteTransportHealth = {
	state: "unavailable",
	reasonCode: "native_binding_missing",
	message: REMOTE_TRANSPORT_REASON_MESSAGES.native_binding_missing,
	wrapperVersion: "1.1.1-volt.2",
};

const CASES: StatusCase[] = [
	{ name: "ready", remoteTransport: { state: "ready" }, daemonExitCode: 0, remoteExitCode: 0 },
	{
		name: "ready with active relay access",
		remoteTransport: { state: "ready" },
		relayCredential: { state: "active" },
		daemonExitCode: 0,
		remoteExitCode: 0,
	},
	{
		name: "no binding in an npm install",
		remoteTransport: BINDING_MISSING,
		daemonExitCode: 0,
		remoteExitCode: 1,
	},
	{
		name: "no binding in a standalone binary",
		remoteTransport: {
			state: "unavailable",
			reasonCode: "native_binding_missing",
			message: STANDALONE_REMOTE_TRANSPORT_MESSAGE,
		},
		daemonExitCode: 0,
		remoteExitCode: 1,
	},
	{
		name: "no binding and expired persisted relay access",
		remoteTransport: BINDING_MISSING,
		relayCredential: { state: "expired" },
		daemonExitCode: 0,
		remoteExitCode: 1,
	},
	{
		name: "no phone transport extension",
		remoteTransport: { state: "unavailable", reasonCode: "extension_missing" },
		daemonExitCode: 1,
		remoteExitCode: 1,
	},
	{
		name: "endpoint start failed",
		remoteTransport: { state: "unavailable", reasonCode: "endpoint_start_failed" },
		daemonExitCode: 1,
		remoteExitCode: 1,
	},
	{
		name: "storage full, unavailable",
		remoteTransport: { state: "unavailable", reasonCode: "host_storage_full" },
		daemonExitCode: 1,
		remoteExitCode: 1,
	},
	{
		name: "storage full, degraded",
		remoteTransport: { state: "degraded", reasonCode: "host_storage_full" },
		daemonExitCode: 1,
		remoteExitCode: 1,
	},
	{ name: "starting", remoteTransport: { state: "starting" }, daemonExitCode: 1, remoteExitCode: 1 },
	...(["expired", "revoked", "revocation_pending"] as const).map((state) => ({
		name: `ready with ${state} relay access`,
		remoteTransport: { state: "ready" } satisfies RemoteTransportHealth,
		relayCredential: { state },
		daemonExitCode: 1,
		remoteExitCode: 1,
	})),
	// Relay connections are paused, but phones still connect directly.
	...(["unpaired", "subscription_inactive"] as const).map((state) => ({
		name: `ready with ${state} relay access`,
		remoteTransport: { state: "ready" } satisfies RemoteTransportHealth,
		relayCredential: { state },
		daemonExitCode: 0,
		remoteExitCode: 0,
	})),
];

describe("status exit codes", () => {
	let originalExitCode: typeof process.exitCode;
	let logSpy: MockInstance<typeof console.log>;
	let errorSpy: MockInstance<typeof console.error>;

	beforeEach(() => {
		originalExitCode = process.exitCode;
		logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
	});

	afterEach(() => {
		logSpy.mockRestore();
		errorSpy.mockRestore();
		process.exitCode = originalExitCode;
		mockDaemon.remoteTransport = { state: "ready" };
		mockDaemon.relayCredential = undefined;
		mockDaemon.remotePolicy = { denyTools: [], toolsBlockedBy: [], detachedRuntimeTtlMs: 1_800_000 };
		mockDaemon.workspaces = [];
	});

	async function exitCodeOf(run: () => Promise<boolean>): Promise<number> {
		process.exitCode = undefined;
		await expect(run()).resolves.toBe(true);
		return Number(process.exitCode ?? 0);
	}

	it.each(CASES)("$name: daemon status exits $daemonExitCode, remote status $remoteExitCode", async (testCase) => {
		mockDaemon.remoteTransport = testCase.remoteTransport;
		mockDaemon.relayCredential = testCase.relayCredential;
		for (const json of [false, true]) {
			const flags = json ? ["--json"] : [];
			expect(
				await exitCodeOf(() => handleDaemonCommand(["daemon", "status", ...flags], { agentDir: "/unused" })),
				`daemon status ${flags.join(" ")}`,
			).toBe(testCase.daemonExitCode);
			expect(
				await exitCodeOf(() => handleRemoteControlCommand(["remote", "status", ...flags])),
				`remote status ${flags.join(" ")}`,
			).toBe(testCase.remoteExitCode);
		}
	});

	it("still shows a no-binding daemon's transport as unavailable", async () => {
		mockDaemon.remoteTransport = BINDING_MISSING;
		await handleDaemonCommand(["daemon", "status"], { agentDir: "/unused" });
		const shown = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
		expect(shown).toContain("remote transport: unavailable · wrapper 1.1.1-volt.2 · native_binding_missing");
		expect(shown).toContain(REMOTE_TRANSPORT_REASON_MESSAGES.native_binding_missing);
	});

	it("shows denied phone tools and leftover allowlists only when there are any, and still exits 0", async () => {
		const shownLines = async (policy: Partial<DaemonRemotePolicyStatus>): Promise<unknown[]> => {
			mockDaemon.remotePolicy = { ...mockDaemon.remotePolicy, ...policy };
			errorSpy.mockClear();
			expect(await exitCodeOf(() => handleDaemonCommand(["daemon", "status"], { agentDir: "/unused" }))).toBe(0);
			return errorSpy.mock.calls
				.map(([line]) => line)
				.filter((line) => /denied phone tools|remote\.(allow|deny)Tools/.test(String(line)));
		};
		expect(await shownLines({})).toEqual([]);
		expect(await shownLines({ denyTools: ["bash", "deploy"] })).toEqual([
			"denied phone tools: bash, deploy (not a built-in tool)",
		]);
		expect(
			await shownLines({
				denyTools: [],
				toolsBlockedBy: ["remote.allowTools", "profiles.away.remote.allowTools"],
			}),
		).toEqual([
			"`remote.allowTools` is no longer supported and blocks every tool in conversations phones open: remove it from settings.json, list the tools phones must not have in `remote.denyTools`, then run `volt daemon restart`.",
			"`profiles.away.remote.allowTools` is no longer supported and blocks every tool in conversations phones open: remove it from settings.json, list the tools phones must not have in `remote.denyTools`, then run `volt daemon restart`.",
		]);
	});

	it("names a blocked workspace with the remedy under its line, and still exits 0", async () => {
		mockDaemon.workspaces = [
			{ name: "old", path: "/tmp/old", toolsBlocked: true },
			{ name: "new", path: "/tmp/new" },
		];
		expect(await exitCodeOf(() => handleDaemonCommand(["daemon", "status"], { agentDir: "/unused" }))).toBe(0);
		const lines = errorSpy.mock.calls.map(([line]) => line);
		expect(lines.slice(lines.indexOf("workspaces: 2"), lines.indexOf("paired clients: 0"))).toEqual([
			"workspaces: 2",
			"  old -> /tmp/old",
			"    Workspace `old` still had a tool list of its own, which is no longer supported, so conversations phones open in it get no tools. List any tools phones must not have in `remote.denyTools` and run `volt daemon restart`; then run `volt remote workspace remove` and `volt remote workspace add` for it.",
			"  new -> /tmp/new",
		]);
	});
});
