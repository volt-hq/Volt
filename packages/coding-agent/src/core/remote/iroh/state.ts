import { readFile } from "node:fs/promises";
import { writeDurableAtomicFile } from "../../../utils/durable-atomic-write.ts";
import { type PrReviewLaunch, parsePrReviewLaunches } from "../../pr-review-placement.ts";
import { parseSessionReference } from "../../session-entry-codec.ts";
import type { SessionReference } from "../../session-manager.ts";
import { cloneIrohRemoteRpcGrant, type IrohRemoteRpcGrant, parseIrohRemoteRpcGrant } from "./access-grant.ts";
import {
	canonicalizePersistedIrohRemoteAllowTools,
	isIrohRemoteWorkingDirectory,
	isIrohRemoteWorktreeId,
} from "./protocol.ts";

export interface IrohRemoteWorkspace {
	name: string;
	path: string;
	/**
	 * Conversations phones open in this workspace get no tools. Only a stored
	 * record that still had a tool list of its own sets it, so that dropping
	 * the list never widens access; only removing the workspace and adding it
	 * again clears it.
	 */
	toolsBlocked?: true;
	/**
	 * Local to this host (D17): a sensitive directory a TUI registered without
	 * sharing it. Paired devices neither see nor reach it unless their grant
	 * names it; an all-workspace grant does not. Absent for a shared workspace.
	 */
	localOnly?: true;
}

export interface IrohRemoteWorkspaceGeneration {
	workspaceName: string;
	generation: number;
}

/** A daemon-managed git worktree, keyed under its parent workspace. */
export interface IrohRemoteWorkspaceWorktree {
	/** ^[a-z0-9][a-z0-9._-]{0,63}$ — unique per workspace. */
	id: string;
	workspaceName: string;
	/** Absolute checkout path; host-local, never sent on the wire. */
	path: string;
	/** Registered-workspace-relative git repo root this worktree was created from. Omitted for the workspace root. */
	sourceRootRelativePath?: string;
	branch: string;
	baseRef?: string;
	createdAt: number;
	/** Host-created disposable checkout; adopted directories are never automatically reclaimed. */
	disposable?: boolean;
	/** Durable idle timestamp, reconstructed on startup rather than held only in timers. */
	inactiveAt?: number;
	/** Durable archive intent. Bindings and review receipts survive checkout reclamation. */
	checkoutArchive?: {
		head: string;
		commonDirectory: string;
		archivedAt: number;
		quarantinePath: string;
		restoring?: boolean;
	};
	/** Sessions bound to this worktree (usually exactly one): their stored cwd is in its checkout. */
	sessionIds: string[];
	/** Bindings known to use the default store, including sessions since deleted there. */
	defaultSessionIds?: string[];
	/** Host-only bindings outside the default session index. IDs alone cannot locate their cwds. */
	customSessionRefs?: SessionReference[];
	/**
	 * The conversation that created the worktree from elsewhere (its `worktree`
	 * tool) and may work in it. Not a binding: the session's cwd stays where it
	 * is. Reclamation and restoration treat it as one of the worktree's sessions.
	 */
	createdBySessionId?: string;
	/** The creator's log, null for an in-memory conversation, absent when its store is unknown. */
	createdBySessionRef?: SessionReference | null;
	/** Host-only PR preparation receipts; at most 64 per checkout. */
	prReviewLaunches?: PrReviewLaunch[];
}

export type IrohRemotePushTargetProvider = "fcm";
export type IrohRemotePushTargetPlatform = "ios";

export interface IrohRemotePushTarget {
	id: string;
	provider: IrohRemotePushTargetProvider;
	platform: IrohRemotePushTargetPlatform;
	pushTargetAuthToken: string;
	relayUrl?: string;
	tokenHash?: string;
	enabled: boolean;
	createdAt: number;
	updatedAt: number;
}

/**
 * A paired device's chat with all of a review run's findings, in one workspace registration: reserved as the
 * conversation id it is created as, then linked to that conversation's exact log. Kept on the device's client
 * record, so it ends with the pairing.
 */
export interface IrohRemoteReviewFindingsChat {
	workspace: string;
	workspaceGeneration: number;
	runId: string;
	/** The conversation whose log anchors the run. */
	sourceSessionId: string;
	sourceSessionGeneration: string;
	/** The chat's conversation id. */
	sessionId: string;
	/** The chat's log, once it was created and linked; absent while it is only reserved. */
	sessionGeneration?: string;
	createdAt: number;
}

export interface IrohRemoteClient {
	nodeId: string;
	label: string;
	allowedWorkspaces: string[];
	/** Explicitly customized tool grant. Absent means the client tracks the current default grant. */
	allowedTools?: string;
	rpcGrant: IrohRemoteRpcGrant;
	pairedAt: number;
	lastSeenAt: number;
	lastSessionIdByWorkspace?: Record<string, string>;
	pushTargets?: IrohRemotePushTarget[];
	/** The device's findings chats, oldest first. */
	reviewFindingsChats?: IrohRemoteReviewFindingsChat[];
}

export interface IrohRemoteRevokedClient {
	nodeId: string;
	label: string;
	allowedWorkspaces: string[];
	/** Explicitly customized tool grant. Absent means the client tracked the current default grant. */
	allowedTools?: string;
	rpcGrant: IrohRemoteRpcGrant;
	pairedAt: number;
	lastSeenAt: number;
	revokedAt: number;
	lastSessionIdByWorkspace?: Record<string, string>;
	rePairApprovedAt?: number;
}

export interface IrohRemotePendingPairingTicket {
	secretHash: string;
	workspace: string;
	/** Explicitly customized tool grant to apply on consume. Absent means default-grant intent. */
	allowedTools?: string;
	rpcGrant: IrohRemoteRpcGrant;
	expiresAt: number;
	createdAt: number;
	labelHint?: string;
	/** One-time managed relay claim that must approve the consuming client node. */
	relayCredentialClaimId?: string;
}

export type IrohRemotePairingSecretTombstoneOutcome = "pairing_secret_consumed" | "pairing_secret_expired";

export interface IrohRemotePairingSecretTombstone {
	secretHash: string;
	workspace: string;
	outcome: IrohRemotePairingSecretTombstoneOutcome;
	retainUntil: number;
	createdAt?: number;
	expiresAt?: number;
	labelHint?: string;
	consumedAt?: number;
	clientNodeId?: string;
	expiredAt?: number;
}

export interface IrohRemoteHostState {
	hostSecretKey?: number[];
	pairingSecretTombstones: IrohRemotePairingSecretTombstone[];
	workspaceGenerationCounter: number;
	workspaceGenerations: IrohRemoteWorkspaceGeneration[];
	workspaces: IrohRemoteWorkspace[];
	worktrees: IrohRemoteWorkspaceWorktree[];
	clients: IrohRemoteClient[];
	revokedClients: IrohRemoteRevokedClient[];
	pendingPairingTickets: IrohRemotePendingPairingTicket[];
}

export function createEmptyIrohRemoteHostState(): IrohRemoteHostState {
	return {
		hostSecretKey: undefined,
		pairingSecretTombstones: [],
		workspaceGenerationCounter: 0,
		workspaceGenerations: [],
		workspaces: [],
		worktrees: [],
		clients: [],
		revokedClients: [],
		pendingPairingTickets: [],
	};
}

export function allocateIrohRemoteWorkspaceGeneration(state: IrohRemoteHostState, workspaceName: string): void {
	const currentGeneration = state.workspaceGenerationCounter;
	if (currentGeneration === Number.MAX_SAFE_INTEGER) {
		throw new Error("Workspace generation counter is exhausted");
	}
	const generation = currentGeneration + 1;
	state.workspaceGenerationCounter = generation;
	state.workspaceGenerations = [
		...state.workspaceGenerations.filter((record) => record.workspaceName !== workspaceName),
		{ workspaceName, generation },
	];
}

export interface IrohRemoteStateParseOptions {
	/** Default grant to canonicalize against; tests inject alternate defaults. */
	defaultAllowTools?: string;
}

export async function readIrohRemoteHostState(
	path: string,
	options?: IrohRemoteStateParseOptions,
): Promise<IrohRemoteHostState> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(await readFile(path, "utf8"));
	} catch (error: unknown) {
		if (isNodeErrorWithCode(error, "ENOENT")) {
			return createEmptyIrohRemoteHostState();
		}
		throw error;
	}
	return parseIrohRemoteHostState(parsed, options);
}

export async function writeIrohRemoteHostState(path: string, state: IrohRemoteHostState): Promise<void> {
	await writeDurableAtomicFile(path, `${JSON.stringify(serializeIrohRemoteHostState(state), null, 2)}\n`);
}

export function parseIrohRemoteHostState(value: unknown, options?: IrohRemoteStateParseOptions): IrohRemoteHostState {
	const state = expectRecord(value, "Iroh remote host state");
	const parsed: IrohRemoteHostState = {
		hostSecretKey: parseOptionalByteArray(state.hostSecretKey, "hostSecretKey"),
		pairingSecretTombstones: parseArray(
			state.pairingSecretTombstones,
			"pairingSecretTombstones",
			parseIrohRemotePairingSecretTombstone,
		),
		...parseWorkspaceGenerationState(state),
		workspaces: parseArray(state.workspaces, "workspaces", parseIrohRemoteWorkspace),
		worktrees: parseArray(state.worktrees, "worktrees", parseIrohRemoteWorkspaceWorktree),
		clients: parseArray(state.clients, "clients", (entry) => parseIrohRemoteClient(entry, options)),
		revokedClients: parseArray(state.revokedClients, "revokedClients", (entry) =>
			parseIrohRemoteRevokedClient(entry, options),
		),
		pendingPairingTickets: parseArray(state.pendingPairingTickets, "pendingPairingTickets", (entry) =>
			parseIrohRemotePendingPairingTicket(entry, options),
		),
	};
	for (const workspace of parsed.workspaces) {
		if (!parsed.workspaceGenerations.some((record) => record.workspaceName === workspace.name)) {
			throw new Error(`workspace ${workspace.name} has no workspace generation`);
		}
	}
	return parsed;
}

function serializeIrohRemoteHostState(state: IrohRemoteHostState): IrohRemoteHostState {
	return {
		hostSecretKey: state.hostSecretKey ? [...state.hostSecretKey] : undefined,
		pairingSecretTombstones: state.pairingSecretTombstones.map((tombstone) => ({ ...tombstone })),
		workspaceGenerationCounter: state.workspaceGenerationCounter,
		workspaceGenerations: state.workspaceGenerations.map((record) => ({ ...record })),
		workspaces: state.workspaces.map((workspace) => ({ ...workspace })),
		worktrees: state.worktrees.map((worktree) => ({ ...worktree, sessionIds: [...worktree.sessionIds] })),
		clients: state.clients.map((client) => ({
			...client,
			allowedWorkspaces: [...client.allowedWorkspaces],
			rpcGrant: cloneIrohRemoteRpcGrant(client.rpcGrant),
			...(client.lastSessionIdByWorkspace
				? { lastSessionIdByWorkspace: { ...client.lastSessionIdByWorkspace } }
				: {}),
			...(client.pushTargets ? { pushTargets: client.pushTargets.map((target) => ({ ...target })) } : {}),
			...(client.reviewFindingsChats
				? { reviewFindingsChats: client.reviewFindingsChats.map((chat) => ({ ...chat })) }
				: {}),
		})),
		revokedClients: state.revokedClients.map((client) => ({
			...client,
			allowedWorkspaces: [...client.allowedWorkspaces],
			rpcGrant: cloneIrohRemoteRpcGrant(client.rpcGrant),
			...(client.lastSessionIdByWorkspace
				? { lastSessionIdByWorkspace: { ...client.lastSessionIdByWorkspace } }
				: {}),
		})),
		pendingPairingTickets: state.pendingPairingTickets.map((ticket) => ({
			...ticket,
			rpcGrant: cloneIrohRemoteRpcGrant(ticket.rpcGrant),
		})),
	};
}

function parseWorkspaceGenerationState(state: Record<string, unknown>): {
	workspaceGenerationCounter: number;
	workspaceGenerations: IrohRemoteWorkspaceGeneration[];
} {
	const workspaceGenerationCounter = expectNonNegativeSafeInteger(
		state.workspaceGenerationCounter,
		"workspaceGenerationCounter",
	);
	const workspaceGenerations = parseArray(
		state.workspaceGenerations,
		"workspaceGenerations",
		parseIrohRemoteWorkspaceGeneration,
	);
	const workspaceNames = new Set<string>();
	const generations = new Set<number>();
	for (const record of workspaceGenerations) {
		if (workspaceNames.has(record.workspaceName)) {
			throw new Error(`workspaceGenerations contains duplicate workspace name: ${record.workspaceName}`);
		}
		if (generations.has(record.generation)) {
			throw new Error(`workspaceGenerations contains duplicate generation: ${record.generation}`);
		}
		if (record.generation > workspaceGenerationCounter) {
			throw new Error("workspace generation cannot exceed workspaceGenerationCounter");
		}
		workspaceNames.add(record.workspaceName);
		generations.add(record.generation);
	}
	return { workspaceGenerationCounter, workspaceGenerations };
}

function parseIrohRemoteWorkspaceGeneration(value: unknown): IrohRemoteWorkspaceGeneration {
	const record = expectRecord(value, "Iroh remote workspace generation");
	return {
		workspaceName: expectString(record.workspaceName, "workspace generation workspaceName"),
		generation: expectPositiveSafeInteger(record.generation, "workspace generation"),
	};
}

export function parseIrohRemoteWorkspace(value: unknown): IrohRemoteWorkspace {
	const workspace = expectRecord(value, "Iroh remote workspace");
	const toolsBlocked =
		workspace.toolsBlocked === undefined ? false : expectBoolean(workspace.toolsBlocked, "workspace toolsBlocked");
	const localOnly =
		workspace.localOnly === undefined ? false : expectBoolean(workspace.localOnly, "workspace localOnly");
	return {
		name: expectString(workspace.name, "workspace name"),
		path: expectString(workspace.path, "workspace path"),
		// A list that is still there blocks, whatever its value: dropping it must not widen access.
		...(toolsBlocked || workspace.allowedTools !== undefined ? { toolsBlocked: true } : {}),
		...(localOnly ? { localOnly: true } : {}),
	};
}

export function parseIrohRemoteWorkspaceWorktree(value: unknown): IrohRemoteWorkspaceWorktree {
	const worktree = expectRecord(value, "Iroh remote worktree");
	const baseRef = expectOptionalString(worktree.baseRef, "worktree baseRef");
	const sourceRootRelativePath = expectOptionalWorkspaceRelativePath(
		worktree.sourceRootRelativePath,
		"worktree sourceRootRelativePath",
	);
	let checkoutArchive: IrohRemoteWorkspaceWorktree["checkoutArchive"];
	if (worktree.checkoutArchive !== undefined) {
		const archive = expectRecord(worktree.checkoutArchive, "worktree archive");
		const head = expectString(archive.head, "archive head");
		if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) throw new Error("invalid archive head");
		checkoutArchive = {
			head,
			commonDirectory: expectString(archive.commonDirectory, "archive common directory"),
			archivedAt: expectNonNegativeSafeInteger(archive.archivedAt, "archive timestamp"),
			quarantinePath: expectString(archive.quarantinePath, "archive quarantine path"),
			...(archive.restoring === undefined
				? {}
				: { restoring: expectBoolean(archive.restoring, "archive restoring") }),
		};
	}
	return {
		id: expectWorktreeId(worktree.id),
		...(worktree.disposable === undefined
			? {}
			: { disposable: expectBoolean(worktree.disposable, "disposable checkout") }),
		...(worktree.inactiveAt === undefined
			? {}
			: { inactiveAt: expectNonNegativeSafeInteger(worktree.inactiveAt, "inactive timestamp") }),
		...(checkoutArchive === undefined ? {} : { checkoutArchive }),
		workspaceName: expectString(worktree.workspaceName, "worktree workspaceName"),
		path: expectString(worktree.path, "worktree path"),
		...(sourceRootRelativePath === undefined ? {} : { sourceRootRelativePath }),
		...(worktree.prReviewLaunches === undefined
			? {}
			: { prReviewLaunches: parsePrReviewLaunches(worktree.prReviewLaunches) }),
		branch: expectString(worktree.branch, "worktree branch"),
		...(baseRef === undefined ? {} : { baseRef }),
		createdAt: expectNonNegativeSafeInteger(worktree.createdAt, "worktree createdAt"),
		sessionIds: parseArray(worktree.sessionIds, "worktree sessionIds", (entry) =>
			expectString(entry, "worktree session id"),
		),
		...(worktree.defaultSessionIds === undefined
			? {}
			: {
					defaultSessionIds: parseArray(worktree.defaultSessionIds, "worktree default sessions", (id) =>
						expectString(id, "default session id"),
					),
				}),
		...(worktree.customSessionRefs === undefined
			? {}
			: {
					customSessionRefs: parseArray(
						worktree.customSessionRefs,
						"worktree custom session references",
						parseSessionReference,
					),
				}),
		...(worktree.createdBySessionRef === undefined
			? {}
			: {
					createdBySessionRef:
						worktree.createdBySessionRef === null ? null : parseSessionReference(worktree.createdBySessionRef),
				}),
		...(worktree.createdBySessionId === undefined
			? {}
			: { createdBySessionId: expectString(worktree.createdBySessionId, "worktree creator session id") }),
	};
}

/**
 * `worktree` with `session` bound and qualified by the store that holds it, so
 * the binding stays accounted for once that store deletes the conversation.
 */
export function bindIrohRemoteWorktreeSessionReference(
	worktree: IrohRemoteWorkspaceWorktree,
	session: SessionReference,
	defaultSessionDir: string | undefined,
): IrohRemoteWorkspaceWorktree {
	const { sessionId } = session;
	const bound = {
		...worktree,
		sessionIds: worktree.sessionIds.includes(sessionId)
			? [...worktree.sessionIds]
			: [...worktree.sessionIds, sessionId],
	};
	if (session.sessionDirectory === defaultSessionDir) {
		if (!worktree.defaultSessionIds?.includes(sessionId))
			bound.defaultSessionIds = [...(worktree.defaultSessionIds ?? []), sessionId];
	} else if (
		!worktree.customSessionRefs?.some(
			(ref) =>
				ref.sessionId === sessionId &&
				ref.storeId === session.storeId &&
				ref.sessionGeneration === session.sessionGeneration &&
				ref.sessionDirectory === session.sessionDirectory,
		)
	) {
		bound.customSessionRefs = [
			...(worktree.customSessionRefs ?? []).filter(
				(ref) => ref.sessionId !== sessionId || ref.storeId !== session.storeId,
			),
			session,
		];
	}
	return bound;
}

function expectWorktreeId(value: unknown): string {
	if (!isIrohRemoteWorktreeId(value)) {
		throw new Error("worktree id must match lowercase worktree id syntax");
	}
	return value;
}

function expectOptionalWorkspaceRelativePath(value: unknown, label: string): string | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (!isIrohRemoteWorkingDirectory(value)) {
		throw new Error(`${label} must be a relative workspace path`);
	}
	return value;
}

export function parseIrohRemoteClient(value: unknown, options?: IrohRemoteStateParseOptions): IrohRemoteClient {
	const client = expectRecord(value, "Iroh remote client");
	const allowedTools = canonicalizePersistedIrohRemoteAllowTools(
		expectOptionalAllowTools(client.allowedTools, "client allowedTools"),
		options?.defaultAllowTools,
	);
	return {
		nodeId: expectString(client.nodeId, "client nodeId"),
		label: expectString(client.label, "client label"),
		allowedWorkspaces: parseArray(client.allowedWorkspaces, "client allowedWorkspaces", (entry) =>
			expectString(entry, "client allowed workspace"),
		),
		...(allowedTools === undefined ? {} : { allowedTools }),
		rpcGrant: parseIrohRemoteRpcGrant(client.rpcGrant, "client rpcGrant"),
		pairedAt: expectNonNegativeSafeInteger(client.pairedAt, "client pairedAt"),
		lastSeenAt: expectNonNegativeSafeInteger(client.lastSeenAt, "client lastSeenAt"),
		...parseOptionalStringRecordProperty(
			client.lastSessionIdByWorkspace,
			"client lastSessionIdByWorkspace",
			"client last session workspace",
			"client last session id",
		),
		...parseOptionalPushTargetsProperty(client.pushTargets, "client pushTargets"),
		...(client.reviewFindingsChats === undefined
			? {}
			: {
					reviewFindingsChats: parseArray(
						client.reviewFindingsChats,
						"client reviewFindingsChats",
						parseIrohRemoteReviewFindingsChat,
					),
				}),
	};
}

function parseIrohRemoteReviewFindingsChat(value: unknown): IrohRemoteReviewFindingsChat {
	const chat = expectRecord(value, "review findings chat");
	const sessionGeneration = expectOptionalString(chat.sessionGeneration, "review findings chat sessionGeneration");
	return {
		workspace: expectString(chat.workspace, "review findings chat workspace"),
		workspaceGeneration: expectPositiveSafeInteger(
			chat.workspaceGeneration,
			"review findings chat workspaceGeneration",
		),
		runId: expectString(chat.runId, "review findings chat runId"),
		sourceSessionId: expectString(chat.sourceSessionId, "review findings chat sourceSessionId"),
		sourceSessionGeneration: expectString(
			chat.sourceSessionGeneration,
			"review findings chat sourceSessionGeneration",
		),
		sessionId: expectString(chat.sessionId, "review findings chat sessionId"),
		...(sessionGeneration === undefined ? {} : { sessionGeneration }),
		createdAt: expectNonNegativeSafeInteger(chat.createdAt, "review findings chat createdAt"),
	};
}

export function parseIrohRemotePushTarget(value: unknown): IrohRemotePushTarget {
	const target = expectRecord(value, "push target");
	return {
		id: expectString(target.id, "push target id"),
		provider: expectPushTargetProvider(target.provider, "push target provider"),
		platform: expectPushTargetPlatform(target.platform, "push target platform"),
		pushTargetAuthToken: expectString(target.pushTargetAuthToken, "push target pushTargetAuthToken"),
		relayUrl: expectOptionalString(target.relayUrl, "push target relayUrl"),
		tokenHash: expectOptionalString(target.tokenHash, "push target tokenHash"),
		enabled: expectBoolean(target.enabled, "push target enabled"),
		createdAt: expectNumber(target.createdAt, "push target createdAt"),
		updatedAt: expectNumber(target.updatedAt, "push target updatedAt"),
	};
}

export function parseIrohRemoteRevokedClient(
	value: unknown,
	options?: IrohRemoteStateParseOptions,
): IrohRemoteRevokedClient {
	const client = expectRecord(value, "Iroh remote revoked client");
	const rePairApprovedAt =
		client.rePairApprovedAt === undefined
			? undefined
			: expectNonNegativeSafeInteger(client.rePairApprovedAt, "revoked client rePairApprovedAt");
	const allowedTools = canonicalizePersistedIrohRemoteAllowTools(
		expectOptionalAllowTools(client.allowedTools, "revoked client allowedTools"),
		options?.defaultAllowTools,
	);
	return {
		nodeId: expectString(client.nodeId, "revoked client nodeId"),
		label: expectString(client.label, "revoked client label"),
		allowedWorkspaces: parseArray(client.allowedWorkspaces, "revoked client allowedWorkspaces", (entry) =>
			expectString(entry, "revoked client allowed workspace"),
		),
		...(allowedTools === undefined ? {} : { allowedTools }),
		rpcGrant: parseIrohRemoteRpcGrant(client.rpcGrant, "revoked client rpcGrant"),
		pairedAt: expectNonNegativeSafeInteger(client.pairedAt, "revoked client pairedAt"),
		lastSeenAt: expectNonNegativeSafeInteger(client.lastSeenAt, "revoked client lastSeenAt"),
		revokedAt: expectNonNegativeSafeInteger(client.revokedAt, "revoked client revokedAt"),
		...parseOptionalStringRecordProperty(
			client.lastSessionIdByWorkspace,
			"revoked client lastSessionIdByWorkspace",
			"revoked client last session workspace",
			"revoked client last session id",
		),
		...(rePairApprovedAt === undefined ? {} : { rePairApprovedAt }),
	};
}

export function parseIrohRemotePairingSecretTombstone(value: unknown): IrohRemotePairingSecretTombstone {
	const tombstone = expectRecord(value, "Iroh remote pairing secret tombstone");
	const outcome = expectPairingSecretTombstoneOutcome(tombstone.outcome);
	const createdAt = expectOptionalNumber(tombstone.createdAt, "pairing secret tombstone createdAt");
	const expiresAt = expectOptionalNumber(tombstone.expiresAt, "pairing secret tombstone expiresAt");
	const labelHint = expectOptionalString(tombstone.labelHint, "pairing secret tombstone labelHint");
	const common = {
		secretHash: expectString(tombstone.secretHash, "pairing secret tombstone secretHash"),
		workspace: expectString(tombstone.workspace, "pairing secret tombstone workspace"),
		outcome,
		retainUntil: expectNumber(tombstone.retainUntil, "pairing secret tombstone retainUntil"),
		...(createdAt === undefined ? {} : { createdAt }),
		...(expiresAt === undefined ? {} : { expiresAt }),
		...(labelHint === undefined ? {} : { labelHint }),
	};
	if (outcome === "pairing_secret_consumed") {
		return {
			...common,
			consumedAt: expectNumber(tombstone.consumedAt, "pairing secret tombstone consumedAt"),
			clientNodeId: expectString(tombstone.clientNodeId, "pairing secret tombstone clientNodeId"),
		};
	}
	return {
		...common,
		expiredAt: expectNumber(tombstone.expiredAt, "pairing secret tombstone expiredAt"),
	};
}

export function parseIrohRemotePendingPairingTicket(
	value: unknown,
	options?: IrohRemoteStateParseOptions,
): IrohRemotePendingPairingTicket {
	const ticket = expectRecord(value, "Iroh remote pending pairing ticket");
	const labelHint = expectOptionalString(ticket.labelHint, "pending pairing ticket labelHint");
	const relayCredentialClaimId = expectOptionalString(
		ticket.relayCredentialClaimId,
		"pending pairing ticket relayCredentialClaimId",
	);
	if (relayCredentialClaimId !== undefined && !/^[A-Za-z0-9_-]{24}$/.test(relayCredentialClaimId)) {
		throw new Error("pending pairing ticket relayCredentialClaimId is invalid");
	}
	const allowedTools = canonicalizePersistedIrohRemoteAllowTools(
		expectOptionalAllowTools(ticket.allowedTools, "pending pairing ticket allowedTools"),
		options?.defaultAllowTools,
	);
	return {
		secretHash: expectString(ticket.secretHash, "pending pairing ticket secretHash"),
		workspace: expectString(ticket.workspace, "pending pairing ticket workspace"),
		...(allowedTools === undefined ? {} : { allowedTools }),
		rpcGrant: parseIrohRemoteRpcGrant(ticket.rpcGrant, "pending pairing ticket rpcGrant"),
		expiresAt: expectNumber(ticket.expiresAt, "pending pairing ticket expiresAt"),
		createdAt: expectNumber(ticket.createdAt, "pending pairing ticket createdAt"),
		...(labelHint === undefined ? {} : { labelHint }),
		...(relayCredentialClaimId === undefined ? {} : { relayCredentialClaimId }),
	};
}

function parseArray<T>(value: unknown, label: string, parseEntry: (value: unknown) => T): T[] {
	if (!Array.isArray(value)) {
		throw new Error(`${label} must be an array`);
	}
	return value.map((entry) => parseEntry(entry));
}

function parseOptionalByteArray(value: unknown, label: string): number[] | undefined {
	if (value === undefined) {
		return undefined;
	}
	return parseArray(value, label, (entry) => {
		if (typeof entry !== "number" || !Number.isInteger(entry) || entry < 0 || entry > 255) {
			throw new Error(`${label} must contain byte values`);
		}
		return entry;
	});
}

function parseOptionalStringRecordProperty(
	value: unknown,
	label: string,
	keyLabel: string,
	valueLabel: string,
): { lastSessionIdByWorkspace?: Record<string, string> } {
	if (value === undefined) {
		return {};
	}
	const record = expectRecord(value, label);
	const parsed: Record<string, string> = {};
	for (const [key, entry] of Object.entries(record)) {
		if (key.length === 0) {
			throw new Error(`${keyLabel} must be a non-empty string`);
		}
		parsed[key] = expectString(entry, valueLabel);
	}
	return { lastSessionIdByWorkspace: parsed };
}

function parseOptionalPushTargetsProperty(value: unknown, label: string): { pushTargets?: IrohRemotePushTarget[] } {
	if (value === undefined) {
		return {};
	}
	return { pushTargets: parseArray(value, label, parseIrohRemotePushTarget) };
}

function expectPairingSecretTombstoneOutcome(value: unknown): IrohRemotePairingSecretTombstoneOutcome {
	if (value === "pairing_secret_consumed" || value === "pairing_secret_expired") {
		return value;
	}
	throw new Error("pairing secret tombstone outcome must be pairing_secret_consumed or pairing_secret_expired");
}

function expectPushTargetProvider(value: unknown, label: string): IrohRemotePushTargetProvider {
	if (value === "fcm") {
		return value;
	}
	throw new Error(`${label} must be fcm`);
}

function expectPushTargetPlatform(value: unknown, label: string): IrohRemotePushTargetPlatform {
	if (value === "ios") {
		return value;
	}
	throw new Error(`${label} must be ios`);
}

function expectRecord(value: unknown, label: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`${label} must be an object`);
	}
	return value as Record<string, unknown>;
}

function expectString(value: unknown, label: string): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`${label} must be a non-empty string`);
	}
	return value;
}

function expectOptionalString(value: unknown, label: string): string | undefined {
	if (value === undefined) {
		return undefined;
	}
	return expectString(value, label);
}

function expectAllowTools(value: unknown, label: string): string {
	if (typeof value !== "string") {
		throw new Error(`${label} must be a string`);
	}
	return value;
}

function expectOptionalAllowTools(value: unknown, label: string): string | undefined {
	return value === undefined ? undefined : expectAllowTools(value, label);
}

function expectOptionalNumber(value: unknown, label: string): number | undefined {
	if (value === undefined) {
		return undefined;
	}
	return expectNumber(value, label);
}

function expectBoolean(value: unknown, label: string): boolean {
	if (typeof value !== "boolean") {
		throw new Error(`${label} must be a boolean`);
	}
	return value;
}

function expectNumber(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new Error(`${label} must be a finite number`);
	}
	return value;
}

function expectNonNegativeSafeInteger(value: unknown, label: string): number {
	const parsed = expectNumber(value, label);
	if (!Number.isSafeInteger(parsed) || parsed < 0) {
		throw new Error(`${label} must be a non-negative safe integer`);
	}
	return parsed;
}

function expectPositiveSafeInteger(value: unknown, label: string): number {
	const parsed = expectNumber(value, label);
	if (!Number.isSafeInteger(parsed) || parsed < 1) {
		throw new Error(`${label} must be a positive safe integer`);
	}
	return parsed;
}

function isNodeErrorWithCode(error: unknown, code: string): error is NodeJS.ErrnoException {
	return error instanceof Error && "code" in error && error.code === code;
}
