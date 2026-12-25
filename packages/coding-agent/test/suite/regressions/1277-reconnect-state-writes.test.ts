/**
 * A paired device's plain reconnect is answered before the daemon's state file is written, and saved after the
 * store's delay; everything that changes authority is on disk before it is answered (#1277). The whole daemon runs
 * here, because it decides which saves wait.
 *
 * Each case reads the file synchronously right after the awaited call: only microtasks ran since the save, so a
 * delayed write cannot have happened yet.
 */

import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createIrohRemotePresetAccess } from "../../../src/core/remote/iroh/access-grant.ts";
import { hashIrohRemotePairingSecret } from "../../../src/core/remote/iroh/authorization.ts";
import { getDaemonPaths } from "../../../src/daemon/paths.ts";
import { parseVoltdState, type VoltdStateFileV1 } from "../../../src/daemon/state.ts";
import { createDaemonHarness, type DaemonHarness } from "../daemon-harness.ts";

const PHONE = "phone-node";
const T0 = 1_700_000_000_000;
const { allowedTools: allowTools, rpcGrant } = createIrohRemotePresetAccess("coding");

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function persisted(harness: DaemonHarness): VoltdStateFileV1 {
	return parseVoltdState(JSON.parse(readFileSync(getDaemonPaths(harness.agentDir).statePath, "utf8")));
}

async function addTicket(harness: DaemonHarness, secret: string, expiresAt: number): Promise<void> {
	await harness.services.stateManager.addPendingPairingTicket({
		secretHash: hashIrohRemotePairingSecret(secret),
		workspace: harness.workspaceName,
		rpcGrant,
		createdAt: T0,
		expiresAt,
	});
}

/** Open a stream from the device `nodeId` at the time `now`. */
function connect(
	harness: DaemonHarness,
	nodeId: string,
	now: number,
	hello: { secret?: string; clientLabel?: string } = {},
) {
	return harness.services.stateManager.authorizeClient(
		{
			type: "volt_iroh_hello",
			protocol: "volt/1",
			workspace: harness.workspaceName,
			mode: "conversation",
			conversation: { target: "last" },
			...hello,
		},
		nodeId,
		{ allowTools, now },
	);
}

/** A daemon with one device, paired as "old label" at `T0`. */
async function createPairedHarness(): Promise<DaemonHarness> {
	const harness = await createDaemonHarness();
	cleanups.push(() => harness.dispose());
	await addTicket(harness, "phone-secret", T0 + 60_000);
	expect(await connect(harness, PHONE, T0, { secret: "phone-secret", clientLabel: "old label" })).toMatchObject({
		ok: true,
		paired: true,
	});
	return harness;
}

describe("regression #1277: state writes of a paired device's reconnect", () => {
	it("answers a plain reconnect before its state is written, and saves it after the delay", async () => {
		const harness = await createPairedHarness();

		const reconnected = await connect(harness, PHONE, T0 + 1, { clientLabel: "new label" });
		const saved = persisted(harness).clients;

		expect(reconnected).toMatchObject({ ok: true, paired: false });
		expect(harness.services.state.getHostState().clients).toMatchObject([
			{ nodeId: PHONE, lastSeenAt: T0 + 1, label: "new label" },
		]);
		expect(saved).toMatchObject([{ nodeId: PHONE, lastSeenAt: T0, label: "old label" }]);
		await expect
			.poll(() => persisted(harness).clients)
			.toMatchObject([{ nodeId: PHONE, lastSeenAt: T0 + 1, label: "new label" }]);
	});

	it("saves the last session only when it changes", async () => {
		const harness = await createPairedHarness();
		const { stateManager } = harness.services;
		await stateManager.setClientLastSessionId(PHONE, "ws", "session-one");
		expect(persisted(harness).clients[0]?.lastSessionIdByWorkspace).toEqual({ ws: "session-one" });

		await connect(harness, PHONE, T0 + 1);
		const same = await stateManager.setClientLastSessionId(PHONE, "ws", "session-one");
		const savedAfterSame = persisted(harness).clients;
		const other = await stateManager.setClientLastSessionId(PHONE, "ws", "session-two");
		const savedAfterOther = persisted(harness).clients;

		expect(same).toMatchObject({ lastSeenAt: T0 + 1, lastSessionIdByWorkspace: { ws: "session-one" } });
		expect(savedAfterSame).toMatchObject([{ lastSeenAt: T0, lastSessionIdByWorkspace: { ws: "session-one" } }]);
		expect(other).toMatchObject({ lastSeenAt: T0 + 1, lastSessionIdByWorkspace: { ws: "session-two" } });
		expect(savedAfterOther).toMatchObject([{ lastSeenAt: T0 + 1, lastSessionIdByWorkspace: { ws: "session-two" } }]);
	});

	it("writes a pairing, an expired ticket, a rejection and a revocation before it answers", async () => {
		const harness = await createPairedHarness();
		const afterPairing = persisted(harness);
		expect(afterPairing.clients).toMatchObject([{ nodeId: PHONE, pairedAt: T0 }]);
		expect(afterPairing.pendingPairingTickets).toEqual([]);
		expect(afterPairing.pairingSecretTombstones).toMatchObject([
			{ secretHash: hashIrohRemotePairingSecret("phone-secret"), outcome: "pairing_secret_consumed" },
		]);

		await addTicket(harness, "unused-secret", T0 + 10);
		const retiring = await connect(harness, PHONE, T0 + 20);
		const afterExpiry = persisted(harness);
		expect(retiring).toMatchObject({ ok: true, paired: false, expiredPairingTickets: [{ expiresAt: T0 + 10 }] });
		expect(afterExpiry.pendingPairingTickets).toEqual([]);
		expect(afterExpiry.pairingSecretTombstones).toContainEqual(
			expect.objectContaining({
				secretHash: hashIrohRemotePairingSecret("unused-secret"),
				outcome: "pairing_secret_expired",
			}),
		);

		// The reconnect's save waits; the refusal that follows writes it with its own.
		await connect(harness, PHONE, T0 + 30);
		const savedAfterReconnect = persisted(harness).clients;
		const refused = await connect(harness, "unknown-node", T0 + 40);
		const savedAfterRefusal = persisted(harness).clients;
		expect(savedAfterReconnect).toMatchObject([{ nodeId: PHONE, lastSeenAt: T0 + 20 }]);
		expect(refused).toMatchObject({ ok: false, outcome: "client_unknown" });
		expect(savedAfterRefusal).toMatchObject([{ nodeId: PHONE, lastSeenAt: T0 + 30 }]);

		await harness.services.stateManager.revokeClient(PHONE, T0 + 50);
		const afterRevocation = persisted(harness);
		expect(afterRevocation.clients).toEqual([]);
		expect(afterRevocation.revokedClients).toMatchObject([{ nodeId: PHONE, revokedAt: T0 + 50 }]);
	});

	it("writes a paired device's use of a pairing code before it answers (#1727)", async () => {
		const harness = await createPairedHarness();
		await addTicket(harness, "second-secret", T0 + 60_000);

		const scanned = await connect(harness, PHONE, T0 + 1, { secret: "second-secret" });
		const saved = persisted(harness);

		expect(scanned).toMatchObject({ ok: true, paired: false });
		expect(saved.pendingPairingTickets).toEqual([]);
		expect(saved.pairingSecretTombstones).toContainEqual(
			expect.objectContaining({
				secretHash: hashIrohRemotePairingSecret("second-secret"),
				outcome: "pairing_secret_consumed",
				clientNodeId: PHONE,
			}),
		);
	});

	it("accepts a paired device's reconnect on a full disk, and no use of a pairing code", async () => {
		const harness = await createPairedHarness();
		const { state, stateManager } = harness.services;
		await addTicket(harness, "second-secret", T0 + 60_000);
		vi.spyOn(state, "persistHostState").mockRejectedValue(
			Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }),
		);

		expect(await connect(harness, PHONE, T0 + 1)).toMatchObject({ ok: true, paired: false });
		for (const nodeId of ["second-node", PHONE]) {
			await expect(connect(harness, nodeId, T0 + 2, { secret: "second-secret" })).rejects.toThrow();
		}
		expect(await stateManager.getState()).toMatchObject({
			clients: [{ nodeId: PHONE, lastSeenAt: T0 + 1 }],
			pendingPairingTickets: [{ secretHash: hashIrohRemotePairingSecret("second-secret") }],
		});
	});

	it("writes a waiting save when the daemon shuts down", async () => {
		const harness = await createPairedHarness();

		// The delay runs on a clock that never moves, so that only the shutdown can write the save.
		vi.useFakeTimers({ toFake: ["setTimeout"] });
		await connect(harness, PHONE, T0 + 1);
		vi.useRealTimers();
		expect(persisted(harness).clients).toMatchObject([{ nodeId: PHONE, lastSeenAt: T0 }]);

		expect(await harness.shutdown()).toBe(0);
		expect(persisted(harness).clients).toMatchObject([{ nodeId: PHONE, lastSeenAt: T0 + 1 }]);
	});
});
