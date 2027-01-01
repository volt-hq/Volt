import { getCliCommand } from "../config.ts";
import type {
	ControlRelayCredentialStatus,
	ControlRelayEnvironmentStatus,
	RemoteTransportHealth,
} from "./control-protocol.ts";

type RelayAccessState = ControlRelayCredentialStatus["state"];

const RELAY_ACCESS_LABELS: Readonly<Record<RelayAccessState, string>> = {
	unpaired: "not set up",
	pairing: "setup in progress",
	active: "active",
	expired: "expired",
	subscription_inactive: "paused (Volt Pro inactive)",
	revoked: "revoked by the credential service",
	revocation_pending: "credential reset pending",
};

/**
 * Guidance for states where phones cannot reach this computer through the managed relay. Relay
 * access only adds reachability from anywhere: paired phones still connect directly in every state.
 */
const RELAY_ACCESS_GUIDANCE: Readonly<Partial<Record<RelayAccessState, string>>> = {
	unpaired:
		"Phones connect directly. To reach this computer from anywhere, enable relay access from a phone with Volt Pro.",
	subscription_inactive:
		"Phones still connect directly. To resume relay connections, open Volt on a phone with an active Volt Pro subscription to renew or relink it; Volt reconnects automatically. To check sooner, use /remote → Check relay access now.",
	expired: "Phones still connect directly. Volt retries automatically. Check this computer's network connection.",
	revoked: `Phones still connect directly. Volt stopped retrying. Run \`${getCliCommand()} remote credential revoke\`, then pair a phone again.`,
	revocation_pending: `Phones still pair and connect directly. Retry \`${getCliCommand()} remote credential revoke\` when online to set up relay access again.`,
};

/** Relay access faults: what Volt cannot recover by itself. An inactive subscription is a billing state. */
const RELAY_ACCESS_FAULTS: ReadonlySet<RelayAccessState> = new Set(["expired", "revoked", "revocation_pending"]);

/**
 * Phone access is ready when local transport is ready and managed relay access,
 * if configured, is not expired, revoked, or awaiting a reset. Unpaired, pairing, and
 * an inactive Volt Pro subscription leave direct connections working and do not count as unavailable.
 */
export function isRemoteAccessReady(status: {
	remoteTransport?: RemoteTransportHealth;
	relayCredential?: ControlRelayCredentialStatus;
}): boolean {
	return (
		status.remoteTransport?.state === "ready" &&
		(status.relayCredential === undefined || !RELAY_ACCESS_FAULTS.has(status.relayCredential.state))
	);
}

/**
 * This build has no phone transport: a standalone binary, an install without
 * the optional native binding, or a platform with none. The daemon still serves
 * local clients and workers; only remote access is unavailable.
 */
export function isPhoneTransportAbsent(status: { remoteTransport?: RemoteTransportHealth }): boolean {
	return (
		status.remoteTransport?.state === "unavailable" && status.remoteTransport.reasonCode === "native_binding_missing"
	);
}

/** One-line relay access summary plus guidance for states without relay access. */
export function formatRelayAccessStatus(
	relayCredential: ControlRelayCredentialStatus,
	now = Date.now(),
): { summary: string; guidance?: string } {
	const { state, nextRefreshAt } = relayCredential;
	let timing = "";
	if (state === "expired" || state === "subscription_inactive") {
		timing =
			nextRefreshAt === undefined ? " · checking now" : ` · next check in ${formatCheckDelay(nextRefreshAt - now)}`;
	}
	const guidance = RELAY_ACCESS_GUIDANCE[state];
	return { summary: `${RELAY_ACCESS_LABELS[state]}${timing}`, ...(guidance === undefined ? {} : { guidance }) };
}

/** How this computer gets to the relay environment `remote.relay` names; undefined when there is no move to make. */
export function formatRelayEnvironmentGuidance({
	inUse,
	setting,
	move,
}: ControlRelayEnvironmentStatus): string | undefined {
	switch (move) {
		case undefined:
			return undefined;
		case "restart":
			return `\`remote.relay\` is \`${setting}\`, but the running daemon still uses ${inUse}. Run \`${getCliCommand()} daemon restart\`, then pair a phone.`;
		case "reset":
			return `\`remote.relay\` is \`${setting}\`, but this computer has relay credentials for ${inUse} and stays there. To move it, keep \`remote.relay\` at \`${setting}\`, run \`${getCliCommand()} remote credential revoke\`, run \`${getCliCommand()} daemon restart\`, and pair again. Phones that use relay access must scan a new code.`;
	}
}

function formatCheckDelay(ms: number): string {
	const seconds = Math.max(0, Math.ceil(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return seconds % 60 === 0 ? `${minutes}m` : `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
