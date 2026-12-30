// The daemon owns authority, de-duplication and persistence. Reuse the worker
// contract, notification sanitizer, retry rules and pinned push destination.
import { readFileSync } from "node:fs";
import { IrohRemotePushNotificationDispatcher, revokeIrohRemoteClientPushTargets } from "./src/core/remote/iroh/push.ts";
import { admitControlRequest } from "./src/daemon/control-protocol.ts";
import { createDaemonPushRelayClient } from "./src/daemon/push-relay-client.ts";

const { request, targets, access, workspace } = JSON.parse(readFileSync(0, "utf8"));
if (process.env.VOLT_OFFLINE === "1" && !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(process.env.VOLT_PUSH_RELAY_URL ?? "")) {
	throw new Error("Offline push relay unavailable");
}
const relayClient = createDaemonPushRelayClient({}, () =>
	access?.accessTokenExpiresAt > Date.now() ? access.accessToken : undefined,
);
const client = { pushTargets: targets };
async function run() {
	if (request.type === "client_revoke") return revokeIrohRemoteClientPushTargets(client, relayClient);
	if (request.type !== "worker_notification_delivery" || !admitControlRequest(request)) return { status: "failed" };
	let invalidTarget;
	let details;
	const dispatcher = new IrohRemotePushNotificationDispatcher({
		auditLogger: {
			async log(event) {
				if (event.type !== "push_notification_delivered") return;
				const { eventId, kind, pushTargetId, provider, platform, tokenHash } = event.details;
				details = { eventId, kind, pushTargetId, provider, platform, tokenHash };
			},
		},
		clientNodeId: request.clientNodeId,
		relayClient,
		workspace,
		stateManager: {
			getClient: async () => client,
			disableClientPushTarget: async (_, id) => {
				invalidTarget = id;
			},
		},
	});
	const status = await dispatcher.deliverNotification({
		...request.notification,
		workspaceName: workspace,
		sessionId: request.sessionId,
	});
	return { status, invalidTarget, details };
}
process.stdout.write(JSON.stringify(await run()));
