import { createHash } from "node:crypto";
import {
	cloneIrohRemoteRpcGrant,
	createIrohRemotePresetAccess,
	type IrohRemoteRpcGrant,
	parseIrohRemoteRpcGrant,
} from "./access-grant.ts";
import type { IrohRemoteHello } from "./handshake.ts";
import {
	canonicalizePersistedIrohRemoteAllowTools,
	type IrohRemoteHostHandshakeFailureOutcome,
	normalizeIrohRemoteAllowTools,
} from "./protocol.ts";
import type {
	IrohRemoteClient,
	IrohRemoteHostState,
	IrohRemotePairingSecretTombstone,
	IrohRemotePendingPairingTicket,
	IrohRemoteRevokedClient,
	IrohRemoteWorkspace,
} from "./state.ts";
import {
	createAuthorizedIrohRemoteWorkspaceMetadata,
	type IrohRemoteWorkspaceAvailabilityClassifier,
	type IrohRemoteWorkspaceStatus,
	isIrohRemoteClientAllowedForWorkspace,
} from "./workspace.ts";

export const DEFAULT_IROH_REMOTE_PAIRING_SECRET_TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

// Pacing hint sent with transient workspace_unavailable rejections. Missing
// paths are rejected as workspace_missing without a hint: redialing cannot fix
// a deleted registration, so well-behaved clients stop automatic retries.
export const IROH_REMOTE_WORKSPACE_UNAVAILABLE_RETRY_AFTER_MS = 5_000;

// A re-pair approval for a revoked client is a standing grant to consume a
// pairing secret again. Bound it so a stale, unused approval cannot silently
// hijack an unrelated pairing ticket minted much later for a different device;
// the approval is otherwise cleared only when the revoked client actually
// re-pairs. The window comfortably covers a deliberate approve -> mint ticket
// -> scan operator flow.
export const DEFAULT_IROH_REMOTE_RE_PAIR_APPROVAL_TTL_MS = 30 * 60 * 1000;

export interface AuthorizeIrohRemoteClientOptions {
	allowTools: string;
	/** Default grant to resolve tracking clients against; tests inject alternate defaults. */
	defaultAllowTools?: string;
	rpcGrant?: IrohRemoteRpcGrant;
	classifyWorkspaceAvailability?: IrohRemoteWorkspaceAvailabilityClassifier;
	pairingExpiresAt?: number;
	pairingSecret?: string;
	validateWorkspace?: (workspace: IrohRemoteWorkspace) => boolean | Promise<boolean>;
	workspace?: IrohRemoteWorkspace;
	workspaceStatuses?: readonly IrohRemoteWorkspaceStatus[];
	now?: number;
}

export interface IrohRemoteClientAuthorizationSuccess {
	ok: true;
	allowTools: string;
	client: IrohRemoteClient;
	consumedPairingTicket?: IrohRemotePendingPairingTicket;
	expiredPairingTickets?: IrohRemotePendingPairingTicket[];
	paired: boolean;
	pairingSecretConsumed: boolean;
	workspace: IrohRemoteWorkspace;
	/** Persisted registration identity captured atomically with this authorization. */
	workspaceGeneration?: number;
	workspaceNames: string[];
	workspaces: IrohRemoteWorkspaceStatus[];
}

export interface IrohRemoteClientAuthorizationFailure {
	ok: false;
	client?: IrohRemoteClient;
	error: string;
	expiredPairingTickets?: IrohRemotePendingPairingTicket[];
	outcome: IrohRemoteHostHandshakeFailureOutcome;
	pairingSecretExpired: boolean;
	retryAfterMs?: number;
	workspace?: IrohRemoteWorkspace;
}

export type IrohRemoteClientAuthorizationResult =
	| IrohRemoteClientAuthorizationSuccess
	| IrohRemoteClientAuthorizationFailure;

export function authorizeIrohRemoteClient(
	state: IrohRemoteHostState,
	hello: IrohRemoteHello,
	remoteNodeId: string,
	options: AuthorizeIrohRemoteClientOptions,
): IrohRemoteClientAuthorizationResult {
	const workspace = options.workspace?.name === hello.workspace ? options.workspace : undefined;
	const registeredWorkspace =
		state.workspaces.find((entry) => entry.name === hello.workspace) ??
		(options.workspace?.name === hello.workspace ? options.workspace : undefined);
	const workspaceName = registeredWorkspace?.name ?? options.workspace?.name ?? hello.workspace;
	const workspaceCatalog = getIrohRemoteWorkspaceStatuses(state, options.workspaceStatuses);
	const now = options.now ?? Date.now();
	const revokedClient = findIrohRemoteRevokedClient(state, remoteNodeId);
	const existingClient = revokedClient ? undefined : findIrohRemoteClient(state, remoteNodeId);
	const pairingSecretHash = hello.secret ? hashIrohRemotePairingSecret(hello.secret) : undefined;
	const expiredPairingTickets = pruneExpiredPendingPairingTickets(state, now);
	const matchingExpiredPairingTicket = pairingSecretHash
		? expiredPairingTickets.find((ticket) => ticket.secretHash === pairingSecretHash)
		: undefined;
	const matchingPendingPairingTicket = pairingSecretHash
		? state.pendingPairingTickets.find((ticket) => ticket.secretHash === pairingSecretHash)
		: undefined;
	const matchingRuntimePairingSecret =
		options.pairingSecret !== undefined && hello.secret === options.pairingSecret ? options.pairingSecret : undefined;
	const hasPairingSecret = matchingRuntimePairingSecret !== undefined || matchingPendingPairingTicket !== undefined;
	const pairingSecretTombstones = prunePairingSecretTombstones(state, now);
	const matchingConsumedPairingSecret = pairingSecretHash
		? pairingSecretTombstones.find(
				(tombstone) =>
					tombstone.secretHash === pairingSecretHash && tombstone.outcome === "pairing_secret_consumed",
			)
		: undefined;
	const matchingExpiredPairingSecret = pairingSecretHash
		? pairingSecretTombstones.find(
				(tombstone) => tombstone.secretHash === pairingSecretHash && tombstone.outcome === "pairing_secret_expired",
			)
		: undefined;
	const runtimePairingSecretExpired =
		matchingRuntimePairingSecret !== undefined &&
		options.pairingExpiresAt !== undefined &&
		now > options.pairingExpiresAt;
	const pairingSecretExpired =
		runtimePairingSecretExpired ||
		matchingExpiredPairingTicket !== undefined ||
		matchingExpiredPairingSecret !== undefined;
	const expiredResultTickets = expiredPairingTickets.length > 0 ? expiredPairingTickets : undefined;
	const rePairApprovalActive =
		revokedClient?.rePairApprovedAt !== undefined &&
		// Fail closed on a future timestamp (host clock moved back, or state carried
		// across a clock change): without the lower bound a negative delta always
		// satisfies the TTL and keeps a revoked client's re-pair approval alive
		// indefinitely.
		now >= revokedClient.rePairApprovedAt &&
		now - revokedClient.rePairApprovedAt <= DEFAULT_IROH_REMOTE_RE_PAIR_APPROVAL_TTL_MS;
	const hasActivePairingSecretForRevokedClient =
		rePairApprovalActive &&
		hasPairingSecret &&
		!pairingSecretExpired &&
		matchingConsumedPairingSecret === undefined &&
		matchingExpiredPairingSecret === undefined;

	if (revokedClient && !hasActivePairingSecretForRevokedClient) {
		return {
			ok: false,
			error: "client is revoked",
			...(expiredResultTickets ? { expiredPairingTickets: expiredResultTickets } : {}),
			outcome: "client_revoked",
			pairingSecretExpired: false,
		};
	}

	if (!existingClient && pairingSecretExpired) {
		if (runtimePairingSecretExpired && pairingSecretHash) {
			upsertPairingSecretTombstone(state, {
				secretHash: pairingSecretHash,
				workspace: workspaceName,
				outcome: "pairing_secret_expired",
				expiresAt: options.pairingExpiresAt,
				expiredAt: now,
				retainUntil: getPairingSecretTombstoneRetainUntil(now, options.pairingExpiresAt),
			});
		}
		return {
			ok: false,
			error: "pairing ticket has expired",
			...(expiredResultTickets ? { expiredPairingTickets: expiredResultTickets } : {}),
			outcome: "pairing_secret_expired",
			pairingSecretExpired: true,
		};
	}

	// A workspace local to this host (D17) that the client's grant does not name reads to it as unregistered:
	// a new device's grant, or an all-workspace one, neither reaches it nor learns it exists.
	const hiddenWorkspace =
		registeredWorkspace?.localOnly === true &&
		!isIrohRemoteClientAllowedForWorkspace(
			existingClient ?? { allowedWorkspaces: [] },
			registeredWorkspace.name,
			state.workspaces,
		);
	if (!registeredWorkspace || hiddenWorkspace) {
		return {
			ok: false,
			error: `workspace is not registered: ${hello.workspace}`,
			...(expiredResultTickets ? { expiredPairingTickets: expiredResultTickets } : {}),
			outcome: "workspace_unregistered",
			pairingSecretExpired: false,
		};
	}

	if (!workspace) {
		const workspaceStatus = workspaceCatalog.find((entry) => entry.name === hello.workspace)?.status;
		if (workspaceStatus === "missing") {
			return {
				ok: false,
				error: `workspace path is missing: ${hello.workspace}`,
				...(expiredResultTickets ? { expiredPairingTickets: expiredResultTickets } : {}),
				outcome: "workspace_missing",
				pairingSecretExpired: false,
			};
		}
		return {
			ok: false,
			error: `workspace path is unavailable: ${hello.workspace}`,
			...(expiredResultTickets ? { expiredPairingTickets: expiredResultTickets } : {}),
			outcome: "workspace_unavailable",
			pairingSecretExpired: false,
			retryAfterMs: IROH_REMOTE_WORKSPACE_UNAVAILABLE_RETRY_AFTER_MS,
		};
	}

	if (existingClient && !isIrohRemoteClientAllowedForWorkspace(existingClient, workspace.name, state.workspaces)) {
		return {
			ok: false,
			client: existingClient,
			error: `workspace authorization has been removed: ${workspace.name}`,
			...(expiredResultTickets ? { expiredPairingTickets: expiredResultTickets } : {}),
			outcome: "workspace_authorization_removed",
			pairingSecretExpired: false,
			workspace,
		};
	}

	if (!existingClient && matchingConsumedPairingSecret) {
		return {
			ok: false,
			error: "pairing ticket has already been used",
			...(expiredResultTickets ? { expiredPairingTickets: expiredResultTickets } : {}),
			outcome: "pairing_secret_consumed",
			pairingSecretExpired: false,
		};
	}

	if (!existingClient && !hasPairingSecret) {
		return {
			ok: false,
			error: "client is not paired",
			...(expiredResultTickets ? { expiredPairingTickets: expiredResultTickets } : {}),
			outcome: "client_unknown",
			pairingSecretExpired: false,
		};
	}

	if (!existingClient) {
		if (!pairingSecretHash) {
			return {
				ok: false,
				error: "client is not paired",
				...(expiredResultTickets ? { expiredPairingTickets: expiredResultTickets } : {}),
				outcome: "client_unknown",
				pairingSecretExpired: false,
			};
		}
		if (matchingPendingPairingTicket && matchingPendingPairingTicket.workspace !== workspace.name) {
			return {
				ok: false,
				error: `pairing ticket is not valid for workspace: ${workspace.name}`,
				...(expiredResultTickets ? { expiredPairingTickets: expiredResultTickets } : {}),
				outcome: "workspace_authorization_removed",
				pairingSecretExpired: false,
			};
		}
		// A consumed ticket is the grant authority even when it carries no
		// customized tools: absence there means default-grant intent, so the new
		// client record tracks the current default instead of freezing a snapshot.
		const requestedAllowTools = matchingPendingPairingTicket
			? matchingPendingPairingTicket.allowedTools
			: options.allowTools;
		const persistedAllowedTools = canonicalizePersistedIrohRemoteAllowTools(
			requestedAllowTools,
			options.defaultAllowTools,
		);
		const allowedTools = normalizeIrohRemoteAllowTools(persistedAllowedTools, options.defaultAllowTools);
		let rpcGrant: IrohRemoteRpcGrant;
		try {
			const selectedGrant = parseIrohRemoteRpcGrant(
				matchingPendingPairingTicket?.rpcGrant ??
					options.rpcGrant ??
					createIrohRemotePresetAccess("coding").rpcGrant,
			);
			const revokedRevision = revokedClient === undefined ? 0 : revokedClient.rpcGrant.revision;
			if (revokedRevision === Number.MAX_SAFE_INTEGER) {
				throw new Error("revoked client RPC grant revision is exhausted");
			}
			rpcGrant = {
				...cloneIrohRemoteRpcGrant(selectedGrant),
				revision: Math.max(selectedGrant.revision, revokedRevision + 1),
			};
		} catch {
			return {
				ok: false,
				error: "pairing ticket RPC grant is missing or malformed",
				outcome: "client_unknown",
				pairingSecretExpired: false,
			};
		}
		const client: IrohRemoteClient = {
			nodeId: remoteNodeId,
			label: hello.clientLabel || matchingPendingPairingTicket?.labelHint || remoteNodeId.slice(0, 12),
			allowedWorkspaces: [],
			...(persistedAllowedTools === undefined ? {} : { allowedTools: persistedAllowedTools }),
			rpcGrant,
			pairedAt: now,
			lastSeenAt: now,
		};
		const secretUse = consumePairingSecret(state, {
			secretHash: pairingSecretHash,
			workspace: workspace.name,
			clientNodeId: remoteNodeId,
			now,
			ticket: matchingPendingPairingTicket,
			runtimeExpiresAt: options.pairingExpiresAt,
		});
		if (revokedClient) {
			state.revokedClients = state.revokedClients.filter((client) => client.nodeId !== remoteNodeId);
			state.clients = state.clients.filter((entry) => entry.nodeId !== remoteNodeId);
		}
		state.clients.push(client);
		return {
			ok: true,
			allowTools: allowedTools,
			client,
			...secretUse,
			...(expiredResultTickets ? { expiredPairingTickets: expiredResultTickets } : {}),
			paired: true,
			workspace,
			...getWorkspaceGenerationProperty(state, workspace.name),
			...createAuthorizedIrohRemoteWorkspaceMetadata(workspaceCatalog, client, state.workspaces),
		};
	}

	// Reconnects never write the grant back: a tracking client (no persisted
	// allowedTools) must keep resolving against the current default.
	const effectiveAllowTools = normalizeIrohRemoteAllowTools(existingClient.allowedTools, options.defaultAllowTools);
	existingClient.lastSeenAt = now;
	if (hello.clientLabel) {
		existingClient.label = hello.clientLabel;
	}
	// A paired client that scans a pairing ticket uses it up too, and keeps the access it has.
	const secretUse =
		matchingPendingPairingTicket?.workspace === workspace.name
			? consumePairingSecret(state, {
					secretHash: matchingPendingPairingTicket.secretHash,
					workspace: workspace.name,
					clientNodeId: remoteNodeId,
					now,
					ticket: matchingPendingPairingTicket,
				})
			: { pairingSecretConsumed: false };
	return {
		ok: true,
		allowTools: effectiveAllowTools,
		client: existingClient,
		...secretUse,
		...(expiredResultTickets ? { expiredPairingTickets: expiredResultTickets } : {}),
		paired: false,
		workspace,
		...getWorkspaceGenerationProperty(state, workspace.name),
		...createAuthorizedIrohRemoteWorkspaceMetadata(workspaceCatalog, existingClient, state.workspaces),
	};
}

function getWorkspaceGenerationProperty(
	state: IrohRemoteHostState,
	workspaceName: string,
): { workspaceGeneration?: number } {
	const generation = state.workspaceGenerations.find((record) => record.workspaceName === workspaceName)?.generation;
	return generation === undefined ? {} : { workspaceGeneration: generation };
}

function getIrohRemoteWorkspaceStatuses(
	state: IrohRemoteHostState,
	workspaceStatuses: readonly IrohRemoteWorkspaceStatus[] | undefined,
): IrohRemoteWorkspaceStatus[] {
	return state.workspaces.map((workspace) => ({
		name: workspace.name,
		status: workspaceStatuses?.find((entry) => entry.name === workspace.name)?.status ?? "available",
	}));
}

export function findIrohRemoteClient(state: IrohRemoteHostState, nodeId: string): IrohRemoteClient | undefined {
	return state.clients.find((client) => client.nodeId === nodeId);
}

export function findIrohRemoteRevokedClient(
	state: IrohRemoteHostState,
	nodeId: string,
): IrohRemoteRevokedClient | undefined {
	return state.revokedClients.find((client) => client.nodeId === nodeId);
}

export function hashIrohRemotePairingSecret(secret: string): string {
	return `sha256:${createHash("sha256").update(secret, "utf8").digest("base64url")}`;
}

function getPairingSecretTombstoneRetainUntil(terminalAt: number, expiresAt: number | undefined): number {
	return Math.max(terminalAt + DEFAULT_IROH_REMOTE_PAIRING_SECRET_TOMBSTONE_RETENTION_MS, expiresAt ?? terminalAt);
}

function prunePairingSecretTombstones(state: IrohRemoteHostState, now: number): IrohRemotePairingSecretTombstone[] {
	const tombstones = state.pairingSecretTombstones;
	const retainedTombstones = tombstones.filter((tombstone) => now <= tombstone.retainUntil);
	if (retainedTombstones.length !== tombstones.length) {
		state.pairingSecretTombstones = retainedTombstones;
	}
	return retainedTombstones;
}

function upsertPairingSecretTombstone(state: IrohRemoteHostState, tombstone: IrohRemotePairingSecretTombstone): void {
	const tombstones = state.pairingSecretTombstones;
	state.pairingSecretTombstones = [
		...tombstones.filter((entry) => entry.secretHash !== tombstone.secretHash),
		tombstone,
	];
}

/**
 * Use up the pairing secret that the accepted client `clientNodeId` presented: a tombstone refuses it to every other
 * client from now on, and its pending `ticket` is removed. A secret without a ticket is the host's runtime one, which
 * expires at `runtimeExpiresAt`. Returns what the authorization reports of it.
 */
function consumePairingSecret(
	state: IrohRemoteHostState,
	use: {
		secretHash: string;
		workspace: string;
		clientNodeId: string;
		now: number;
		ticket: IrohRemotePendingPairingTicket | undefined;
		runtimeExpiresAt?: number;
	},
): Pick<IrohRemoteClientAuthorizationSuccess, "consumedPairingTicket" | "pairingSecretConsumed"> {
	const { secretHash, workspace, clientNodeId, now, ticket } = use;
	const expiresAt = ticket?.expiresAt ?? use.runtimeExpiresAt;
	upsertPairingSecretTombstone(state, {
		secretHash,
		workspace,
		outcome: "pairing_secret_consumed",
		consumedAt: now,
		clientNodeId,
		...(ticket === undefined ? {} : { createdAt: ticket.createdAt }),
		...(expiresAt === undefined ? {} : { expiresAt }),
		...(ticket?.labelHint === undefined ? {} : { labelHint: ticket.labelHint }),
		retainUntil: getPairingSecretTombstoneRetainUntil(now, expiresAt),
	});
	state.pendingPairingTickets = state.pendingPairingTickets.filter((entry) => entry.secretHash !== secretHash);
	return { pairingSecretConsumed: true, ...(ticket === undefined ? {} : { consumedPairingTicket: ticket }) };
}

function pruneExpiredPendingPairingTickets(state: IrohRemoteHostState, now: number): IrohRemotePendingPairingTicket[] {
	const pendingPairingTickets = state.pendingPairingTickets;
	const expiredPairingTickets = pendingPairingTickets.filter((ticket) => now > ticket.expiresAt);
	if (expiredPairingTickets.length > 0) {
		state.pendingPairingTickets = pendingPairingTickets.filter((ticket) => now <= ticket.expiresAt);
		for (const ticket of expiredPairingTickets) {
			upsertPairingSecretTombstone(state, {
				secretHash: ticket.secretHash,
				workspace: ticket.workspace,
				outcome: "pairing_secret_expired",
				createdAt: ticket.createdAt,
				expiresAt: ticket.expiresAt,
				expiredAt: now,
				...(ticket.labelHint === undefined ? {} : { labelHint: ticket.labelHint }),
				retainUntil: getPairingSecretTombstoneRetainUntil(now, ticket.expiresAt),
			});
		}
	}
	return expiredPairingTickets;
}
