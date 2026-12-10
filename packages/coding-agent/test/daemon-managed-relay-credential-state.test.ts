import type { RpcPushDeliveryState } from "@hansjm10/volt-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ManagedRelayCredentialState } from "../src/daemon/managed-relay-credential-state.ts";
import type { IrohManagedRelayCredential } from "../src/daemon/relay-credential.ts";

function credential(lifetimeMs: number, accessToken = "host.payload.signature"): IrohManagedRelayCredential {
	return {
		schemaVersion: 2,
		serviceUrl: "https://relay-credentials.example.test",
		relayUrls: ["https://relay.example.test"],
		endpointNodeId: "a".repeat(64),
		endpointId: "host-endpoint",
		grantId: "grant-id",
		accessToken,
		accessTokenExpiresAt: Date.now() + lifetimeMs,
		refreshToken: `vrr_${"r".repeat(43)}`,
	};
}

function holder(initial: IrohManagedRelayCredential | undefined, live = true) {
	const announced: RpcPushDeliveryState[] = [];
	const state = new ManagedRelayCredentialState({
		credential: initial,
		live,
		onPushDeliveryChanged: (pushDelivery) => {
			announced.push(pushDelivery);
		},
	});
	return { state, announced };
}

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

describe("managed relay credential push delivery", () => {
	it("is active only while the live credential has an unexpired access token", () => {
		expect(holder(undefined).state.pushDelivery).toBe("unavailable");
		expect(holder(credential(60_000)).state.pushDelivery).toBe("active");
		expect(holder(credential(-1)).state.pushDelivery).toBe("unavailable");
	});

	it("reports a dormant credential outside production relay mode unavailable", () => {
		const { state, announced } = holder(credential(60_000), false);
		expect(state.active).toBeUndefined();
		expect(state.credential).toBeDefined();
		expect(state.pushDelivery).toBe("unavailable");
		state.markSubscriptionInactive();
		expect(state.pushDelivery).toBe("unavailable");
		expect(announced).toEqual([]);
	});

	it("announces each change, never the initial state or a mutation that keeps the state", () => {
		const { state, announced } = holder(credential(60_000));
		state.setCredential(credential(120_000, "renewed.payload.signature"));
		state.clearVerdicts();
		expect(announced).toEqual([]);

		state.markSubscriptionInactive();
		state.markSubscriptionInactive();
		expect(state.pushDelivery).toBe("subscription_inactive");
		state.clearVerdicts();
		expect(state.pushDelivery).toBe("active");
		state.setCredential(undefined);
		expect(state.pushDelivery).toBe("unavailable");
		expect(announced).toEqual(["subscription_inactive", "active", "unavailable"]);
	});

	it("keeps delivering until the token of a revoked credential expires", () => {
		const { state, announced } = holder(credential(60_000));
		state.markSubscriptionInactive();
		state.markRevoked();
		expect(state.revoked).toBe(true);
		expect(state.subscriptionInactive).toBe(false);
		expect(state.pushDelivery).toBe("active");
		vi.advanceTimersByTime(60_000);
		expect(announced).toEqual(["subscription_inactive", "active", "unavailable"]);
	});

	it("announces the access token's expiry, and the next installed token restores delivery", () => {
		const { state, announced } = holder(credential(30_000));
		vi.advanceTimersByTime(29_999);
		expect(announced).toEqual([]);
		vi.advanceTimersByTime(1);
		expect(state.pushDelivery).toBe("unavailable");
		expect(announced).toEqual(["unavailable"]);

		state.setCredential(credential(30_000, "renewed.payload.signature"));
		expect(announced).toEqual(["unavailable", "active"]);
		// The replaced token's expiry no longer applies: only the new one's does.
		vi.advanceTimersByTime(29_999);
		expect(announced).toEqual(["unavailable", "active"]);
		vi.advanceTimersByTime(1);
		expect(announced).toEqual(["unavailable", "active", "unavailable"]);
	});

	it("announces nothing after dispose", () => {
		const { state, announced } = holder(credential(30_000));
		state.dispose();
		state.markSubscriptionInactive();
		vi.advanceTimersByTime(30_000);
		expect(announced).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("reports relay access status from the stored credential and verdicts", () => {
		const { state } = holder(credential(60_000), false);
		expect(state.status(undefined, false).state).toBe("active");
		state.markSubscriptionInactive();
		expect(state.status(undefined, false, 123).state).toBe("subscription_inactive");
		expect(state.status(undefined, false, 123).nextRefreshAt).toBe(123);
		state.markRevoked();
		expect(state.status(undefined, false).state).toBe("revoked");
		expect(state.status(undefined, true).state).toBe("revocation_pending");
	});
});
