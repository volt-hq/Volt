// One bounded broker operation. The Rust host owns scheduling, the current
// endpoint and every V1 write. No token, URL or broker response enters argv.
import { readFileSync } from "node:fs";
import {
	activateIrohManagedRelayCredential,
	createIrohManagedRelayCredentialClaim,
	exchangeIrohManagedRelayCredentialClaim,
	IrohRelayCredentialRevokedError,
	IrohRelayCredentialSubscriptionInactiveError,
	managedRelayCredentialFailureRetryMs,
	managedRelayCredentialPendingRetryMs,
	managedRelayCredentialRateLimitRetryMs,
	managedRelayCredentialRefreshAt,
	parseIrohManagedRelayAppEndpoint,
	refreshIrohManagedRelayCredential,
	revokeIrohManagedRelayAppEndpoint,
	revokeIrohManagedRelayCredential,
} from "./src/daemon/relay-credential.ts";
import {
	VOLT_CANARY_RELAY_CREDENTIAL_SERVICE_URL,
	VOLT_CANARY_RELAY_URLS,
	VOLT_LOCAL_RELAY_CREDENTIAL_SERVICE_URL,
	VOLT_LOCAL_RELAY_URLS,
	VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL,
	VOLT_PRODUCTION_RELAY_URLS,
} from "./src/daemon/relay-deployments.ts";

const input = JSON.parse(readFileSync(0, "utf8"));
const { operation, credential, claim, revocation, endpoint } = input;
function configuration() {
	const saved = revocation ?? credential ?? claim;
	const defaults = input.testflight ? VOLT_CANARY_RELAY_URLS : VOLT_PRODUCTION_RELAY_URLS;
	const urls = (input.urls ?? saved?.relayUrls ?? defaults).map((value) => {
		const url = new URL(value);
		if (url.href !== `${url.origin}/` || (url.protocol !== "https:" && !VOLT_LOCAL_RELAY_URLS.includes(url.origin))) {
			throw new Error("Invalid relay origin");
		}
		return url.origin;
	});
	if (!urls.length || urls.length > 8 || new Set(urls).size !== urls.length) throw new Error("Invalid relay set");
	const same = (other) => other.length === urls.length && other.every((url) => urls.includes(new URL(url).origin));
	const deployment = [
		["production", VOLT_PRODUCTION_RELAY_URLS, VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL],
		["testflight", VOLT_CANARY_RELAY_URLS, VOLT_CANARY_RELAY_CREDENTIAL_SERVICE_URL],
		["local development", VOLT_LOCAL_RELAY_URLS, VOLT_LOCAL_RELAY_CREDENTIAL_SERVICE_URL],
	].find(([, candidates]) => same(candidates));
	const service = deployment?.[2] ?? saved?.serviceUrl;
	for (const record of [credential, claim, revocation]) {
		if (record && (record.serviceUrl !== service || !same(record.relayUrls))) throw new Error("Deployment mismatch");
	}
	return { urls, service, inUse: deployment?.[0] ?? "custom", refreshAt: credential && managedRelayCredentialRefreshAt(credential) };
}
async function run() {
	switch (operation) {
		case "config":
			return configuration();
		case "create":
			return { claim: await createIrohManagedRelayCredentialClaim(claim, credential) };
		case "exchange": {
			const result = await exchangeIrohManagedRelayCredentialClaim(claim);
			if (result.status === "pending") {
				return { status: result.status, retry: managedRelayCredentialPendingRetryMs(result.retryAfterMs, input.attempt) };
			}
			if (result.status === "rate_limited") {
				return { status: result.status, retry: managedRelayCredentialRateLimitRetryMs(result.retryAfterMs) };
			}
			const activated = activateIrohManagedRelayCredential(claim, result.exchange, credential);
			return {
				credential: activated,
				refreshAt: managedRelayCredentialRefreshAt(activated),
				endpoint: parseIrohManagedRelayAppEndpoint({
					schemaVersion: 1,
					claimId: claim.claimId,
					nodeId: result.exchange.appNodeId,
					endpointId: result.exchange.appEndpointId,
					revocationPending: false,
				}),
			};
		}
		case "refresh": {
			const refreshed = await refreshIrohManagedRelayCredential(credential);
			return { credential: refreshed, refreshAt: managedRelayCredentialRefreshAt(refreshed) };
		}
		case "revoke":
			// A dormant credential may not have gone through production startup.
			configuration();
			await revokeIrohManagedRelayCredential(revocation);
			return { status: "revoked" };
		case "remove":
			// A device can be revoked while the stored deployment is dormant.
			configuration();
			await revokeIrohManagedRelayAppEndpoint(credential, endpoint.endpointId);
			return { status: "removed" };
		default:
			throw new Error("Unknown operation");
	}
}
try {
	process.stdout.write(JSON.stringify(await run()));
} catch (error) {
	if (error instanceof IrohRelayCredentialSubscriptionInactiveError) {
		process.stdout.write(JSON.stringify({ status: "subscription_inactive", retry: error.retryAfterMs }));
	} else if (error instanceof IrohRelayCredentialRevokedError) {
		process.stdout.write(JSON.stringify({ status: "denied" }));
	} else if (operation === "exchange" || operation === "refresh") {
		const retry = managedRelayCredentialFailureRetryMs(input.failureCount ?? 1);
		process.stdout.write(JSON.stringify({ status: "failed", retry }));
	} else {
		process.exitCode = 1;
	}
}
