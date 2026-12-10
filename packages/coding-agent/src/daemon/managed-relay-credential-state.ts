/**
 * The daemon's managed relay host credential and the credential broker's last
 * verdicts on it. The credential is the authority behind both managed relay
 * access and managed push delivery: the push relay accepts only its unexpired
 * access token. Every change to the credential or a verdict goes through this
 * holder, so the push delivery state devices read (`host_status.pushDelivery`)
 * is announced whenever it changes, including when the access token expires.
 */

import type { RpcPushDeliveryState } from "@hansjm10/volt-protocol";
import type { ControlRelayCredentialStatus } from "./control-protocol.ts";
import type { IrohManagedRelayCredential, IrohManagedRelayCredentialClaim } from "./relay-credential.ts";

/** Longest delay `setTimeout` honors; a longer one fires immediately. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** The relay access state the daemon reports to its local clients (`volt daemon status`, `/remote`). */
export function createRelayCredentialStatus(
	credential: IrohManagedRelayCredential | undefined,
	claim: IrohManagedRelayCredentialClaim | undefined,
	revocationPending = false,
	subscriptionInactive = false,
	nextRefreshAt?: number,
	revoked = false,
): ControlRelayCredentialStatus {
	const expiresAt = credential?.accessTokenExpiresAt;
	const state = revocationPending
		? "revocation_pending"
		: revoked
			? "revoked"
			: subscriptionInactive
				? "subscription_inactive"
				: expiresAt !== undefined && expiresAt <= Date.now()
					? "expired"
					: claim !== undefined && (claim.expiresAt === undefined || claim.expiresAt > Date.now())
						? "pairing"
						: credential !== undefined
							? "active"
							: "unpaired";
	return {
		state,
		...(expiresAt === undefined ? {} : { expiresAt }),
		...(nextRefreshAt === undefined ? {} : { nextRefreshAt }),
	};
}

export interface ManagedRelayCredentialStateOptions {
	readonly credential: IrohManagedRelayCredential | undefined;
	/**
	 * Whether a credential is live authority (production relay mode). Outside it a credential kept from an earlier
	 * managed-relay pairing is dormant: it authorizes no push delivery and is neither refreshed nor expired.
	 */
	readonly live: boolean;
	/** Called after the push delivery state changes, never for the initial state. */
	readonly onPushDeliveryChanged?: (state: RpcPushDeliveryState) => void;
	readonly now?: () => number;
}

export class ManagedRelayCredentialState {
	private currentCredential: IrohManagedRelayCredential | undefined;
	private currentSubscriptionInactive = false;
	private currentRevoked = false;
	private announcedPushDelivery: RpcPushDeliveryState;
	private expiryTimer: ReturnType<typeof setTimeout> | undefined;
	private disposed = false;
	private readonly live: boolean;
	private readonly onPushDeliveryChanged: ((state: RpcPushDeliveryState) => void) | undefined;
	private readonly now: () => number;

	constructor(options: ManagedRelayCredentialStateOptions) {
		this.currentCredential = options.credential;
		this.live = options.live;
		this.onPushDeliveryChanged = options.onPushDeliveryChanged;
		this.now = options.now ?? Date.now;
		this.announcedPushDelivery = this.pushDelivery;
		this.scheduleExpiry();
	}

	/** The stored credential, live or dormant: what refresh, revocation, and reset act on. */
	get credential(): IrohManagedRelayCredential | undefined {
		return this.currentCredential;
	}

	/** The credential as live authority: undefined while dormant outside production relay mode. */
	get active(): IrohManagedRelayCredential | undefined {
		return this.live ? this.currentCredential : undefined;
	}

	/** The broker refused the last refresh because the host's subscription is inactive. */
	get subscriptionInactive(): boolean {
		return this.currentSubscriptionInactive;
	}

	/** The broker rejected the refresh secret; refresh stays stopped until reset or a new credential. */
	get revoked(): boolean {
		return this.currentRevoked;
	}

	/** Whether agent alerts reach phones through the managed push relay. */
	get pushDelivery(): RpcPushDeliveryState {
		const credential = this.active;
		if (credential === undefined) return "unavailable";
		if (this.currentSubscriptionInactive) return "subscription_inactive";
		return credential.accessTokenExpiresAt > this.now() ? "active" : "unavailable";
	}

	/** Install `credential` as the stored credential, or remove it. Verdicts stay until cleared. */
	setCredential(credential: IrohManagedRelayCredential | undefined): void {
		this.currentCredential = credential;
		this.changed();
	}

	markSubscriptionInactive(): void {
		this.currentSubscriptionInactive = true;
		this.changed();
	}

	/** A revoked refresh secret replaces any subscription verdict. */
	markRevoked(): void {
		this.currentRevoked = true;
		this.currentSubscriptionInactive = false;
		this.changed();
	}

	/** The broker accepted the credential, or it was reset: forget earlier verdicts. */
	clearVerdicts(): void {
		this.currentSubscriptionInactive = false;
		this.currentRevoked = false;
		this.changed();
	}

	/** The relay access status of the stored credential. */
	status(
		claim: IrohManagedRelayCredentialClaim | undefined,
		revocationPending: boolean,
		nextRefreshAt?: number,
	): ControlRelayCredentialStatus {
		return createRelayCredentialStatus(
			this.currentCredential,
			claim,
			revocationPending,
			this.currentSubscriptionInactive,
			nextRefreshAt,
			this.currentRevoked,
		);
	}

	/** Stop announcing changes. */
	dispose(): void {
		this.disposed = true;
		clearTimeout(this.expiryTimer);
		this.expiryTimer = undefined;
	}

	private changed(): void {
		if (this.disposed) return;
		this.scheduleExpiry();
		const pushDelivery = this.pushDelivery;
		if (pushDelivery === this.announcedPushDelivery) return;
		this.announcedPushDelivery = pushDelivery;
		this.onPushDeliveryChanged?.(pushDelivery);
	}

	/** While delivery is active, recheck when the access token expires. */
	private scheduleExpiry(): void {
		clearTimeout(this.expiryTimer);
		this.expiryTimer = undefined;
		const credential = this.active;
		if (this.disposed || credential === undefined || this.pushDelivery !== "active") return;
		const delay = Math.min(credential.accessTokenExpiresAt - this.now(), MAX_TIMER_DELAY_MS);
		this.expiryTimer = setTimeout(() => {
			this.expiryTimer = undefined;
			this.changed();
		}, delay);
		this.expiryTimer.unref?.();
	}
}
