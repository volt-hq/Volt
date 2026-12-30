import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import { describe, expect, it, type TestContext } from "vitest";
import { createIrohRemotePresetAccess } from "../src/core/remote/iroh/access-grant.ts";
import { DEFAULT_IROH_REMOTE_PUSH_RELAY_URL } from "../src/core/remote/iroh/push.ts";
import { getDaemonPaths } from "../src/daemon/paths.ts";
import { parseVoltdState } from "../src/daemon/state.ts";
import { createDaemonHarness, daemonImplementations } from "./suite/daemon-harness.ts";
import { nativeIrohAvailable, pairPhone } from "./utilities/daemon-phone.ts";

async function pushRelay(onTestFinished: TestContext["onTestFinished"], status: (call: number) => number) {
	const calls: { path: string | undefined; body: unknown }[] = [];
	const server = createServer(async (req, res) => {
		let body = "";
		req.setEncoding("utf8");
		for await (const chunk of req) body += chunk;
		calls.push({ path: req.url, body: JSON.parse(body) });
		res.writeHead(status(calls.length), { "content-type": "application/json" });
		res.end(JSON.stringify({ status: "revoked" }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing test relay address");
	return { calls, url: `http://127.0.0.1:${address.port}/` };
}

it.runIf(daemonImplementations().includes("rust"))(
	"revokes a device before push cleanup without an Iroh endpoint, even when the relay fails",
	async ({ onTestFinished }) => {
		const harness = await createDaemonHarness({ implementation: "rust", restartable: true });
		onTestFinished(() => harness.dispose());
		expect(await harness.shutdown()).toBe(0);
		const { statePath, logPath } = getDaemonPaths(harness.agentDir);
		const readState = () => parseVoltdState(JSON.parse(readFileSync(statePath, "utf8")));
		const state = readState();
		const clientNodeId = "b".repeat(64);
		const target = { id: "offline-device", pushTargetAuthToken: "only-the-offline-test-relay" };
		state.clients.push({
			nodeId: clientNodeId,
			label: "phone",
			allowedWorkspaces: [],
			rpcGrant: createIrohRemotePresetAccess("coding").rpcGrant,
			pairedAt: 1,
			lastSeenAt: 1,
			pushTargets: [{ ...target, provider: "fcm", platform: "ios", enabled: false, createdAt: 1, updatedAt: 2 }],
		});
		state.settings.relayCredentialAppEndpoints = [
			{
				schemaVersion: 1,
				nodeId: clientNodeId,
				claimId: "c".repeat(24),
				endpointId: "e".repeat(24),
				revocationPending: false,
			},
		];
		writeFileSync(statePath, JSON.stringify(state));

		let atCleanup: ReturnType<typeof readState> | undefined;
		const relay = await pushRelay(onTestFinished, () => {
			atCleanup = readState();
			return 503;
		});
		harness.workerEnv.VOLT_PUSH_RELAY_URL = relay.url;
		await harness.restart("clean");
		expect((await harness.status()).remoteTransport).toMatchObject({ state: "unavailable" });
		const update = { type: "client_access_update", clientNodeId, expectedRevision: 1, access: "review" } as const;
		expect(await harness.control.request(update)).toMatchObject({ type: "client_access_updated" });
		expect(await harness.control.request(update)).toMatchObject({ code: "revision_conflict" });
		expect(await harness.control.request({ type: "client_revoke", clientNodeId })).toMatchObject({ type: "ok" });
		expect(relay.calls).toEqual([
			{
				path: "/v1/push-targets/revoke",
				body: { pushTargetId: target.id, pushTargetAuthToken: target.pushTargetAuthToken },
			},
		]);
		expect(atCleanup).toMatchObject({
			clients: [],
			revokedClients: [{ nodeId: clientNodeId, rpcGrant: { revision: 2 } }],
			settings: { relayCredentialAppEndpoints: [{ nodeId: clientNodeId, revocationPending: true }] },
		});
		expect(await harness.control.request({ type: "client_approve_repair", clientNodeId })).toMatchObject({
			type: "ok",
		});
		const review = createIrohRemotePresetAccess("review");
		const updates = harness
			.audit()
			.filter(
				(event) =>
					event.clientNodeId === clientNodeId &&
					(event.type.startsWith("client_") ||
						event.type === "active_connection_revoked" ||
						event.type === "push_targets_revoked"),
			);
		expect(updates).toMatchObject([
			{
				type: "client_access_updated",
				success: true,
				details: {
					expectedRevision: 1,
					revision: 2,
					allowedTools: review.allowedTools,
					usesDefaultTools: false,
					rpcCapabilities: review.rpcGrant.capabilities,
				},
			},
			{
				type: "client_access_updated",
				success: false,
				error: "revision_conflict",
				details: { expectedRevision: 1, currentRevision: 2 },
			},
			{ type: "client_revoked", success: true },
			{
				type: "active_connection_revoked",
				success: false,
				error: "no active connection found",
				details: {
					activeRelayCount: 0,
					pendingRelayCount: 0,
					closedConnectionCount: 0,
					stoppedRuntimeCount: 0,
					closeReason: "revoked",
					source: "control_channel",
				},
			},
			{
				type: "push_targets_revoked",
				success: false,
				error: "remote push-target cleanup incomplete; relay TTL remains the lifetime bound",
				details: { attempted: 1, failed: 1, skipped: 0, remainingLifetimeBound: "relay_target_ttl" },
			},
			{ type: "client_repair_approved", success: true },
		]);
		await harness.restart("clean");
		expect(await harness.status()).toMatchObject({ clients: [], revokedClients: [{ clientNodeId }] });
		expect(readState().settings.relayCredentialAppEndpoints).toMatchObject([
			{ nodeId: clientNodeId, revocationPending: true },
		]);
		for (const path of [statePath, logPath])
			expect(readFileSync(path, "utf8")).not.toContain(target.pushTargetAuthToken);
		expect(JSON.stringify(harness.audit())).not.toContain(target.pushTargetAuthToken);
	},
	60_000,
);

describe.runIf(daemonImplementations().includes("rust") && nativeIrohAvailable)("Rust phone notifications", () => {
	it("audits each active workspace stream of the revoked phone", async ({ onTestFinished }) => {
		const harness = await createDaemonHarness({ implementation: "rust", loopbackIroh: true });
		onTestFinished(() => harness.dispose());
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		const sessions = (await paired.openWorkspace("workspaceDiscovery", "list_sessions")).phone!;
		await sessions.hello();
		const trees = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
		await trees.hello();
		expect(await harness.control.request({ type: "client_revoke", clientNodeId: paired.nodeId })).toMatchObject({
			type: "ok",
		});
		await Promise.all([sessions.ended, trees.ended]);
		const events = harness.audit().filter((event) => event.type === "active_connection_revoked");
		expect(events).toHaveLength(2);
		for (const event of events) {
			expect(event).toMatchObject({
				clientNodeId: paired.nodeId,
				workspace: harness.workspaceName,
				success: true,
				details: { streamId: expect.any(String), closedConnectionCount: 2, stoppedRuntimeCount: 0 },
			});
		}
		expect(events[0].details?.streamId).not.toBe(events[1].details?.streamId);
	}, 30_000);

	it("reports push delivery for an explicitly selected managed relay without sending a notification", async ({
		onTestFinished,
	}) => {
		const harness = await createDaemonHarness({ implementation: "rust", restartable: true, loopbackIroh: true });
		onTestFinished(() => harness.dispose());
		harness.workerEnv.VOLT_PUSH_RELAY_URL = DEFAULT_IROH_REMOTE_PUSH_RELAY_URL;
		await harness.restart("clean");
		const paired = await pairPhone(harness, { pairOnFirstConversation: true });
		onTestFinished(() => paired.close());
		const { sessionId } = await harness.createSession();
		const phone = (await paired.openConversation({ target: "session", sessionId })).phone!;
		await phone.hello();
		await phone.subscribe(sessionId);
		expect(await phone.query("host_status")).toMatchObject({ type: "result", data: { pushDelivery: "unavailable" } });
		expect(await harness.control.request({ type: "client_revoke", clientNodeId: paired.nodeId })).toMatchObject({
			type: "ok",
		});
		expect((await harness.status()).workers.flatMap((worker) => worker.sessionIds)).not.toContain(sessionId);
		expect(harness.audit().find((event) => event.type === "active_connection_revoked")).toMatchObject({
			clientNodeId: paired.nodeId,
			success: true,
			details: { activeRelayCount: 1, pendingRelayCount: 0, closedConnectionCount: 1, stoppedRuntimeCount: 1 },
		});
	}, 60_000);

	it("delivers a worker completion, disables an invalid target and revokes it after disconnect", async ({
		onTestFinished,
	}) => {
		const { calls, url } = await pushRelay(onTestFinished, (call) => (call === 2 ? 410 : 200));
		const harness = await createDaemonHarness({ implementation: "rust", restartable: true, loopbackIroh: true });
		onTestFinished(() => harness.dispose());
		harness.workerEnv.VOLT_PUSH_RELAY_URL = url;
		await harness.restart("clean");
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		expect(await harness.status()).toMatchObject({
			remoteTransport: { state: "ready" },
			relayEnvironment: { inUse: "disabled" },
		});
		expect(await harness.control.request({ type: "relay_credential_check" })).toMatchObject({
			code: "relay_credential_check_unavailable",
		});
		const { sessionId } = await harness.createSession();
		const stream = await paired.openConversation({ target: "session", sessionId });
		const phone = stream.phone!;
		await phone.hello();
		await phone.subscribe(sessionId);
		const status = await phone.query("host_status");
		expect(status).toMatchObject({ type: "result", data: { keepAwake: { enabled: false } } });
		expect(status).not.toHaveProperty("data.pushDelivery");
		const target = { pushTargetId: "example-device", pushTargetAuthToken: "only-the-test-relay" };
		expect(
			await phone.intent("register_push_target", { ...target, provider: "fcm", platform: "ios", enabled: true }),
		).toMatchObject({ type: "accepted" });
		const caller = { clientNodeId: paired.nodeId, workspace: harness.workspaceName };
		const destination = { pushTargetId: target.pushTargetId, provider: "fcm", platform: "ios" };
		expect(harness.audit().find((event) => event.type === "push_target_registered")).toMatchObject({
			...caller,
			success: true,
			details: { ...destination, enabled: true, createdAt: expect.any(Number), updatedAt: expect.any(Number) },
		});
		for (const [index, type] of [
			"push_notification_delivered",
			"push_notification_delivered",
			"push_notification_skipped",
		].entries()) {
			harness.faux.setResponses([fauxAssistantMessage(`Reply ${index}`)]);
			expect(await phone.intent("prompt", { message: `turn ${index}` })).toMatchObject({ type: "accepted" });
			await expect
				.poll(() => harness.audit().filter((e) => e.type.startsWith("push_notification_"))[index], {
					timeout: 15_000,
				})
				.toMatchObject({
					...caller,
					type,
					success: index !== 1,
					details: {
						eventId: expect.any(String),
						kind: "conversation_completed",
						...(index === 2 ? { reason: "no_push_target" } : destination),
					},
				});
		}
		expect(calls).toHaveLength(2);
		expect(calls[0]).toMatchObject({
			path: "/v1/notifications",
			body: { ...target, kind: "conversation_completed", data: { sessionId, workspaceName: harness.workspaceName } },
		});
		await stream.close();
		await expect
			.poll(() => harness.status())
			.toMatchObject({
				phoneConnections: 0,
				workers: [{ clients: { remote: 0 } }],
			});
		expect(await harness.control.request({ type: "client_revoke", clientNodeId: paired.nodeId })).toMatchObject({
			type: "ok",
		});
		expect(calls[2]).toEqual({ path: "/v1/push-targets/revoke", body: target });
		const revoked = harness
			.audit()
			.filter(
				(event) =>
					(event.type === "worker_close" && !event.details?.requested) ||
					event.type === "active_connection_revoked" ||
					event.type === "push_targets_revoked",
			);
		expect(revoked).toMatchObject([
			{ type: "worker_close", details: { sessionId, reason: "authority" } },
			{
				type: "active_connection_revoked",
				clientNodeId: paired.nodeId,
				success: true,
				details: { activeRelayCount: 0, pendingRelayCount: 0, closedConnectionCount: 0, stoppedRuntimeCount: 1 },
			},
			{
				type: "push_targets_revoked",
				clientNodeId: paired.nodeId,
				success: true,
				details: { attempted: 1, revoked: 1, failed: 0, skipped: 0, remainingLifetimeBound: "relay_target_ttl" },
			},
		]);
		expect((await harness.status()).clients).toEqual([]);
		expect(JSON.stringify([harness.audit(), await harness.status()])).not.toContain(target.pushTargetAuthToken);
	}, 90_000);
});
