/**
 * What the daemon gives a paired device's intents and queries beyond the
 * conversation (Phase 3 plan, "remote host commands"): its push target, the
 * host's keep-awake and web search key, and the stream's registered
 * workspace (sessions, worktrees, folders, configured agents, pull request
 * reviews, device logs, and unregistering it). Every operation acts on the
 * workspace the stream was admitted for; the registry admits each intent and
 * query on the device's grant first.
 *
 * A stream's purpose decides which of these it serves: a conversation stream
 * serves the conversation's intents and the workspace operations a phone uses
 * beside a conversation; each workspace stream serves its purpose only. The
 * workspace's extension inventory (what a new conversation there would load)
 * is told in its remote view (core/extensions/inventory.ts).
 */

import { isAbsolute, relative, resolve, sep } from "node:path";
import type {
	CodeHostDescription,
	IrohRemoteWorkspaceDiscoveryTarget,
	IrohRemoteWorkspaceManagementTarget,
	IrohRemoteWorktreeSummary,
	IssueListItem,
	IssueListRequest,
	IssueListResponse,
	PrReviewPrepareRequest,
	PrReviewPrepareResponse,
	PrReviewPullRequest,
	PrReviewResolveResponse,
	PrReviewSourceRequest,
	PullRequestListItem,
	PullRequestListRequest,
	PullRequestListResponse,
	PullRequestMergeRequest,
	PullRequestMergeResponse,
	RepositoryListResponse,
	ReviewRefsRequest,
	RpcExtensionInventory,
	RpcKeepAwakeStatus,
	RpcPushDeliveryState,
	RpcSessionChangeContextSchema,
	RpcSessionListItemSchema,
} from "@hansjm10/volt-protocol";
import {
	DYNAMIC_INTENT_PATTERN,
	type RejectionReason,
	RpcExtensionInventorySchema,
	RpcListIssuesResponseSchema,
	RpcListPullRequestsResponseSchema,
	RpcListRepositoriesResponseSchema,
	RpcMergePullRequestResponseSchema,
	RpcPreparePrReviewResponseSchema,
	RpcResolvePrReviewResponseSchema,
} from "@hansjm10/volt-protocol";
import type { Static } from "typebox";
import { Compile } from "typebox/compile";
import { issueLabel } from "../core/code-host/issue-label.ts";
import {
	type ExtensionInventory,
	remoteExtensionInventoryView,
	standardReviewOptions,
} from "../core/extensions/inventory.ts";
import { cutSessionPage, type SessionPage, type SessionPageRange } from "../core/host/session-summaries.ts";
import {
	type IntentHostTheme,
	type IntentKeepAwakeService,
	type IntentPushTargetService,
	type IntentRelayAccessService,
	type IntentReviewSource,
	type IntentServices,
	type IntentWebSearchKeyService,
	type IntentWorkspaceServices,
	WorkspaceIntentError,
} from "../core/protocol/intents/types.ts";
import { hasIrohRemoteRpcCapability } from "../core/remote/iroh/access-grant.ts";
import type { IrohRemoteAgentOptionsRpcBackend } from "../core/remote/iroh/agent-options.ts";
import type { IrohRemoteAuditLogger } from "../core/remote/iroh/audit.ts";
import type { IrohRemoteClientAuthorizationSuccess } from "../core/remote/iroh/authorization.ts";
import { uploadIrohRemoteDeviceLog } from "../core/remote/iroh/device-log-rpc.ts";
import {
	type IrohRemotePrReviewRpcBackend,
	IssueListError,
	PrReviewPreparationError,
	PullRequestListError,
	PullRequestMergeError,
} from "../core/remote/iroh/pr-review-rpc.ts";
import { isIrohRemoteWorkingDirectory } from "../core/remote/iroh/protocol.ts";
import { createStreamSanitizer } from "../core/remote/iroh/sanitizer.ts";
import {
	type IrohRemoteSessionContextsRpcBackend,
	isIrohRemoteSessionContextsAnswer,
} from "../core/remote/iroh/session-contexts.ts";
import type { IrohRemoteHostStateManager } from "../core/remote/iroh/state-manager.ts";
import type { IrohRemoteWorktreeRpcBackend, IrohRemoteWorktreeRpcRecord } from "../core/remote/iroh/worktree-rpc.ts";
import { getReviewDiscussionLink } from "../core/review-discussion-link.ts";
import { canonicalizePath } from "../utils/paths.ts";
import type { KeepAwakeStatus } from "./keep-awake.ts";
import { listWorkspaceDirectories } from "./workspace-directory.ts";
import type { WorkspaceSession, WorkspaceSessions } from "./workspace-sessions.ts";
import { getRegisteredWorkingDirectoryForWorktree, getWorktreesRootSpellings } from "./worktree-manager.ts";

type SessionListItem = Static<typeof RpcSessionListItemSchema>;
type SessionChangeContext = Static<typeof RpcSessionChangeContextSchema>;
/** Whether a client is on a session a worker hosts, and whether it runs. */
export type RemoteSessionRuntime = Required<Pick<SessionListItem, "runtimeState" | "runtimeActivity">>;

/** Longest session title a device is sent, in Unicode scalars. */
const SESSION_TITLE_MAX_SCALARS = 160;

/** The daemon's backends the remote services call. */
export interface RemoteIntentHost {
	readonly agentDir: string;
	/** The stored sessions each workspace owns. */
	readonly workspaceSessions: WorkspaceSessions;
	readonly auditLogger: IrohRemoteAuditLogger;
	readonly stateManager: IrohRemoteHostStateManager;
	readonly keepAwake?: IntentKeepAwakeService;
	readonly webSearchKey?: IntentWebSearchKeyService;
	/** The theme the daemon shares with devices, when it shares one. */
	hostTheme?(): IntentHostTheme | undefined;
	/** Whether the daemon's agent alerts reach phones through the managed push relay, when it uses that relay. */
	pushDelivery?(): RpcPushDeliveryState | undefined;
	pushTargets(authorization: IrohRemoteClientAuthorizationSuccess): IntentPushTargetService;
	/** The device's managed relay enrollment. */
	relayAccess(authorization: IrohRemoteClientAuthorizationSuccess): IntentRelayAccessService;
	worktrees(authorization: IrohRemoteClientAuthorizationSuccess): IrohRemoteWorktreeRpcBackend;
	agentOptions(authorization: IrohRemoteClientAuthorizationSuccess): IrohRemoteAgentOptionsRpcBackend;
	sessionContexts(authorization: IrohRemoteClientAuthorizationSuccess): IrohRemoteSessionContextsRpcBackend;
	prReviews(authorization: IrohRemoteClientAuthorizationSuccess, signal?: AbortSignal): IrohRemotePrReviewRpcBackend;
	/**
	 * What a new conversation in the device's workspace, or its worktree checkout `worktreeId`, would load (the
	 * local view); absent when the daemon cannot evaluate one. An unknown worktree throws
	 * {@link WorkspaceIntentError} `worktree_not_found`.
	 */
	extensionInventory?(
		authorization: IrohRemoteClientAuthorizationSuccess,
		worktreeId: string | undefined,
		signal?: AbortSignal,
	): Promise<ExtensionInventory>;
	/**
	 * Where a conversation of the device opened at the source would run, and whether its project is trusted; absent
	 * when the daemon does not say. A source that is not there throws.
	 */
	reviewSource?(
		authorization: IrohRemoteClientAuthorizationSuccess,
		request: ReviewRefsRequest,
	): Promise<IntentReviewSource>;
	/** Whether a client is on each session a worker of the workspace hosts, and whether it runs. */
	listRuntimeStates?(workspaceName: string): ReadonlyMap<string, RemoteSessionRuntime>;
	/** The daemon's change and pull request association of a session. */
	getChangeContext?(
		workspaceName: string,
		workspaceGeneration: number,
		sessionId: string,
	): SessionChangeContext | undefined;
	/**
	 * Unregister the workspace and retire its streams, runtimes, and relays,
	 * except what `keep` names: the requesting stream, so it is still answered.
	 * Failures throw {@link WorkspaceIntentError}.
	 */
	unregisterWorkspace(
		workspaceName: string,
		keep: RemoteStreamKeep,
	): Promise<{ closedStreamCount: number; stoppedRuntimeCount: number }>;
}

/** What a workspace unregister leaves running so the request is answered. */
export interface RemoteStreamKeep {
	/** The requesting stream's id. */
	readonly streamId?: string;
	/** The requesting relays, for a stream a worker serves. */
	readonly relayIds?: ReadonlySet<string>;
}

/** The kind of stream a device opened: a relayed conversation, or one workspace purpose. */
export type RemoteStreamScope =
	/** Frames the worker serving a phone's conversation `sessionId` relays to the daemon. */
	| { readonly kind: "relay"; readonly sessionId: string }
	| { readonly kind: "discovery"; readonly purpose: IrohRemoteWorkspaceDiscoveryTarget["purpose"] }
	| { readonly kind: "management"; readonly purpose: IrohRemoteWorkspaceManagementTarget["purpose"] };

/** The intents and queries each workspace stream purpose serves. */
const PURPOSE_FRAMES: Readonly<Record<string, { intents: readonly string[]; queries: readonly string[] }>> = {
	list_sessions: { intents: [], queries: ["sessions"] },
	agent_options: { intents: [], queries: ["agent_options"] },
	session_contexts: { intents: [], queries: ["session_contexts"] },
	review: { intents: [], queries: ["pr_review", "pull_requests", "issues", "repositories", "review_refs"] },
	extensions: { intents: [], queries: ["extension_inventory"] },
	unregister_workspace: { intents: ["unregister_workspace"], queries: [] },
	list_workspace_directories: { intents: [], queries: ["workspace_directories"] },
	manage_worktrees: { intents: ["create_worktree", "remove_worktree", "prepare_pr_review"], queries: ["worktrees"] },
	code_host: { intents: ["merge_pull_request"], queries: [] },
};

/** The purposes whose answers can come from a managed worktree checkout, outside the workspace's own root. */
const WORKTREE_PURPOSES: ReadonlySet<string> = new Set(["manage_worktrees", "extensions", "review"]);

/**
 * The roots a workspace stream of `purpose` redacts from every frame: the workspace's, and for a purpose whose
 * answers can come from a worktree checkout (worktree management; an extension inventory evaluated there, whose
 * load errors name the checkout; the review refs read there), the managed worktrees root too, as a conversation in a
 * worktree redacts it.
 */
export function workspaceStreamRedaction(
	purpose: Extract<RemoteStreamScope, { kind: "discovery" | "management" }>["purpose"],
	workspacePath: string,
	agentDir: string,
): { workspacePath: string; remoteWorkspacePath: string; additionalRedactedPaths?: string[] } {
	return {
		workspacePath,
		remoteWorkspacePath: "/workspace",
		...(WORKTREE_PURPOSES.has(purpose) ? { additionalRedactedPaths: getWorktreesRootSpellings(agentDir) } : {}),
	};
}

/** Which intents and queries a stream serves; every remote-safe one on a conversation stream. */
export function remoteStreamAllows(
	scope: RemoteStreamScope,
): ((kind: "intent" | "query", name: string) => boolean) | undefined {
	if (scope.kind === "relay") return undefined;
	const frames = PURPOSE_FRAMES[scope.purpose];
	return (kind, name) => (kind === "intent" ? frames?.intents : frames?.queries)?.includes(name) === true;
}

function truncateScalars(value: string, limit: number): string {
	if (value.length <= limit) return value;
	const scalars = Array.from(value);
	return scalars.length <= limit ? value : scalars.slice(0, limit).join("");
}

/** A session's work context with only the fields a device may see. */
function projectChangeContext(changeContext: SessionChangeContext): SessionChangeContext {
	const base = {
		changeId: changeContext.changeId,
		repository: changeContext.repository,
		branch: changeContext.branch,
	};
	if (changeContext.resolutionState !== "resolved") return { ...base, resolutionState: changeContext.resolutionState };
	const { provider, number, title, status, stale } = changeContext.pullRequest;
	return { ...base, resolutionState: "resolved", pullRequest: { provider, number, title, status, stale } };
}

/** A worktree summary with only the fields a device may see: never a checkout path. */
function worktreeSummary(worktree: IrohRemoteWorktreeRpcRecord): IrohRemoteWorktreeSummary {
	return {
		id: worktree.id,
		branch: worktree.branch,
		...(worktree.baseRef === undefined ? {} : { baseRef: worktree.baseRef }),
		...(worktree.sourceRootRelativePath === undefined ? {} : { repositoryPath: worktree.sourceRootRelativePath }),
		createdAt: worktree.createdAt,
		sessionIds: [...worktree.sessionIds],
		...(worktree.available === undefined ? {} : { available: worktree.available }),
		...(worktree.dirty === undefined ? {} : { dirty: worktree.dirty }),
		...(worktree.aheadBehind === undefined
			? {}
			: { aheadBehind: { ahead: worktree.aheadBehind.ahead, behind: worktree.aheadBehind.behind } }),
	};
}

function pullRequestSummary(pullRequest: PrReviewPullRequest): PrReviewPullRequest {
	return {
		provider: pullRequest.provider,
		url: pullRequest.url,
		number: pullRequest.number,
		title: pullRequest.title,
		repository: pullRequest.repository,
		headRefName: pullRequest.headRefName,
		headRefOid: pullRequest.headRefOid,
	};
}

function codeHostDescription(codeHost: CodeHostDescription): CodeHostDescription {
	return {
		name: codeHost.name,
		terms: {
			pullRequest: codeHost.terms.pullRequest,
			pullRequests: codeHost.terms.pullRequests,
			pullRequestPrefix: codeHost.terms.pullRequestPrefix,
			open: codeHost.terms.open,
			check: codeHost.terms.check,
			checks: codeHost.terms.checks,
			merge: codeHost.terms.merge,
			merged: codeHost.terms.merged,
			issue: codeHost.terms.issue,
			issues: codeHost.terms.issues,
			issuePrefix: codeHost.terms.issuePrefix,
		},
	};
}

function issueListItem(item: IssueListItem): IssueListItem {
	return {
		number: item.number,
		title: item.title,
		url: item.url,
		...(item.author === undefined ? {} : { author: item.author }),
		...(item.updatedAt === undefined ? {} : { updatedAt: item.updatedAt }),
		...(item.labels === undefined ? {} : { labels: item.labels.map(({ name, color }) => issueLabel(name, color)) }),
		...(item.assignees === undefined ? {} : { assignees: [...item.assignees] }),
		...(item.commentCount === undefined ? {} : { commentCount: item.commentCount }),
		...(item.viewerIsAuthor === undefined ? {} : { viewerIsAuthor: item.viewerIsAuthor }),
		...(item.viewerIsAssigned === undefined ? {} : { viewerIsAssigned: item.viewerIsAssigned }),
	};
}

/** A listed pull request's display fields; its own merge methods only for a client the list offers methods to. */
function pullRequestListItem(item: PullRequestListItem, offersMergeMethods: boolean): PullRequestListItem {
	const checks = item.checks;
	return {
		number: item.number,
		title: item.title,
		url: item.url,
		headRefName: item.headRefName,
		isDraft: item.isDraft,
		...(item.author === undefined ? {} : { author: item.author }),
		...(item.updatedAt === undefined ? {} : { updatedAt: item.updatedAt }),
		...(item.createdAt === undefined ? {} : { createdAt: item.createdAt }),
		...(item.baseRefName === undefined ? {} : { baseRefName: item.baseRefName }),
		...(item.headRefOid === undefined ? {} : { headRefOid: item.headRefOid }),
		...(checks === undefined
			? {}
			: {
					checks: {
						state: checks.state,
						totalCount: checks.totalCount,
						passedCount: checks.passedCount,
						pendingCount: checks.pendingCount,
						failedCount: checks.failedCount,
						neutralCount: checks.neutralCount,
						unknownCount: checks.unknownCount,
					},
				}),
		...(item.reviewDecision === undefined ? {} : { reviewDecision: item.reviewDecision }),
		...(item.mergeState === undefined ? {} : { mergeState: item.mergeState }),
		...(item.mergeBlocker === undefined ? {} : { mergeBlocker: item.mergeBlocker }),
		...(item.mergeMethods === undefined || !offersMergeMethods
			? {}
			: { mergeMethods: item.mergeMethods.map((method) => ({ id: method.id, label: method.label })) }),
		...(item.viewerIsAuthor === undefined ? {} : { viewerIsAuthor: item.viewerIsAuthor }),
		...(item.viewerReviewRequested === undefined ? {} : { viewerReviewRequested: item.viewerReviewRequested }),
	};
}

const RESOLVE_RESPONSE = Compile(RpcResolvePrReviewResponseSchema);
const LIST_RESPONSE = Compile(RpcListPullRequestsResponseSchema);
const ISSUES_RESPONSE = Compile(RpcListIssuesResponseSchema);
const REPOSITORIES_RESPONSE = Compile(RpcListRepositoriesResponseSchema);
const PREPARE_RESPONSE = Compile(RpcPreparePrReviewResponseSchema);
const MERGE_RESPONSE = Compile(RpcMergePullRequestResponseSchema);
const INVENTORY_RESPONSE = Compile(RpcExtensionInventorySchema);

/** A review preparation failure as its stable code: backend diagnostics, git output, and paths stay on the host. */
function reviewFailure(error: unknown): WorkspaceIntentError {
	return new WorkspaceIntentError(
		error instanceof PrReviewPreparationError ? error.code : "review_preparation_failed",
	);
}

async function logAudit(
	auditLogger: IrohRemoteAuditLogger,
	event: Parameters<IrohRemoteAuditLogger["log"]>[0],
): Promise<void> {
	try {
		await auditLogger.log(event);
	} catch {
		// Audit logging is best-effort and never changes the outcome.
	}
}

/** A session's working directory relative to `root`: undefined at the root, null outside it. */
function relativeWorkingDirectory(root: string, cwd: string | undefined): string | null | undefined {
	if (!cwd) return undefined;
	const path = relative(resolve(root), resolve(cwd));
	if (path === "" || path === ".") return undefined;
	if (path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) return null;
	return path.split(sep).join("/");
}

function timestamp(value: string | Date): string {
	const date = value instanceof Date ? value : new Date(value);
	return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

/**
 * A page of the sessions of the stream's workspace, newest first: the stored
 * sessions it owns, wherever under it or its worktrees they were started
 * (`currentId` the stream's own), the worktree each is in or bound to,
 * whether a worker hosts it with a client on it and whether it runs, and the
 * daemon's change association. What a row shows beyond its stored summary is
 * looked up for the page alone.
 */
export async function listRemoteWorkspaceSessions(
	host: Pick<
		RemoteIntentHost,
		"agentDir" | "workspaceSessions" | "stateManager" | "listRuntimeStates" | "getChangeContext"
	>,
	authorization: IrohRemoteClientAuthorizationSuccess,
	range: SessionPageRange,
	currentId?: string,
): Promise<SessionPage<SessionListItem>> {
	const workspace = authorization.workspace;
	const stored = await host.workspaceSessions.list(workspace.name);
	// Match the serving relay's checkout before cutting titles, even if its session is on another page.
	const worktrees = await host.stateManager.listWorktrees(workspace.name).catch(() => []);
	const checkout =
		currentId === undefined
			? undefined
			: (worktrees.find((tree) => tree.sessionIds.includes(currentId)) ??
				stored.find((info) => info.id === currentId)?.placement.worktree);
	const titles = createStreamSanitizer({
		workspacePath: checkout?.path ?? workspace.path,
		remoteWorkspacePath:
			checkout?.sourceRootRelativePath === undefined
				? "/workspace"
				: `/workspace/${checkout.sourceRootRelativePath}`,
		additionalRedactedPaths: [...(checkout ? [workspace.path] : []), ...getWorktreesRootSpellings(host.agentDir)],
	});
	const title = (text: string): string => truncateScalars(titles.sanitizeText(text), SESSION_TITLE_MAX_SCALARS);
	const sessions = new Map<string, { item: SessionListItem; cwd: string }>();
	const add = (
		item: Omit<SessionListItem, "workingDirectory" | "firstMessage" | "sessionName"> & {
			firstMessage: string;
			sessionName?: string;
		},
		cwd: string,
		workingDirectory: string | undefined,
	): void => {
		sessions.set(item.sessionId, {
			item: {
				...item,
				firstMessage: title(item.firstMessage),
				...(item.sessionName === undefined ? {} : { sessionName: title(item.sessionName) }),
				...(workingDirectory === undefined ? {} : { workingDirectory }),
			},
			cwd,
		});
	};
	// A date that cannot be read counts as the epoch, as `timestamp` shows it.
	const modified = (info: WorkspaceSession): number => info.modified.getTime() || 0;
	stored.sort((left, right) => modified(right) - modified(left) || left.id.localeCompare(right.id));
	const page = cutSessionPage(stored, range);
	for (const info of page.sessions) {
		const reviewDiscussion = await getReviewDiscussionLink(info.ref);
		// Its directory relative to the root it runs in: the workspace, or the worktree checkout it is in.
		const { root, worktree } = info.placement;
		const inRoot = relativeWorkingDirectory(root, info.cwdKey) ?? undefined;
		add(
			{
				sessionId: info.id,
				...(worktree === undefined ? {} : { worktreeId: worktree.id }),
				...(reviewDiscussion ? { reviewDiscussion } : {}),
				...(info.name === undefined ? {} : { sessionName: info.name }),
				createdAt: timestamp(info.created),
				modifiedAt: timestamp(info.modified),
				messageCount: info.messageCount,
				firstMessage: info.firstMessage,
				current: info.id === currentId,
				...(info.origin === undefined ? {} : { origin: info.origin }),
				...(info.startingGitContext === undefined ? {} : { startingGitContext: info.startingGitContext }),
			},
			info.cwdKey,
			worktree === undefined ? inRoot : getRegisteredWorkingDirectoryForWorktree(worktree, inRoot),
		);
	}
	try {
		for (const worktree of worktrees) {
			for (const sessionId of worktree.sessionIds) {
				const session = sessions.get(sessionId);
				if (!session) continue;
				session.item.worktreeId = worktree.id;
				// The store records a session's cwd with its symlinks resolved: compare the checkout the same way.
				const inWorktree = relativeWorkingDirectory(canonicalizePath(worktree.path), session.cwd);
				const workingDirectory =
					inWorktree === null ? undefined : getRegisteredWorkingDirectoryForWorktree(worktree, inWorktree);
				if (workingDirectory === undefined) delete session.item.workingDirectory;
				else session.item.workingDirectory = workingDirectory;
			}
		}
	} catch {
		// Worktree attribution is best-effort; the session list stays authoritative.
	}
	try {
		for (const [sessionId, runtime] of host.listRuntimeStates?.(workspace.name) ?? []) {
			const session = sessions.get(sessionId);
			if (!session) continue;
			session.item.runtimeState = runtime.runtimeState;
			session.item.runtimeActivity = runtime.runtimeActivity;
		}
	} catch {
		// Runtime presence is best-effort.
	}
	if (authorization.workspaceGeneration !== undefined && host.getChangeContext) {
		for (const { item } of sessions.values()) {
			const changeContext = host.getChangeContext(workspace.name, authorization.workspaceGeneration, item.sessionId);
			if (changeContext) item.changeContext = projectChangeContext(changeContext);
		}
	}
	return { sessions: [...sessions.values()].map(({ item }) => item), hasMore: page.hasMore };
}

export interface RemoteIntentServicesOptions {
	/** The requesting stream, kept by a workspace unregister until it is answered. */
	readonly keep: RemoteStreamKeep;
	/** The stream ends while a preparation runs: its effects stop. */
	readonly signal?: AbortSignal;
	/**
	 * The device unregisters its own workspace: `begin` before the registry
	 * changes, so its stream is answered; `end` once it finished, when a
	 * successful unregister ends the stream after its answer.
	 */
	readonly workspaceUnregister?: { begin(): void; end(succeeded: boolean): void };
}

/** The daemon's services for one device stream. */
export function remoteIntentServices(
	host: RemoteIntentHost,
	authorization: IrohRemoteClientAuthorizationSuccess,
	scope: RemoteStreamScope,
	options: RemoteIntentServicesOptions,
): IntentServices {
	const workspaceName = authorization.workspace.name;
	const audit = (event: Omit<Parameters<IrohRemoteAuditLogger["log"]>[0], "clientNodeId" | "workspace">) =>
		logAudit(host.auditLogger, { ...event, clientNodeId: authorization.client.nodeId, workspace: workspaceName });
	const source = scope.kind === "relay" ? "remote_rpc" : `remote_workspace_${scope.kind}_stream`;

	const worktrees = (): IrohRemoteWorktreeRpcBackend => host.worktrees(authorization);
	const createWorktree: IntentWorkspaceServices["createWorktree"] = async (createOptions) => {
		const created = await worktrees().createWorktree(workspaceName, createOptions);
		if (!created.ok) {
			await audit({ type: "worktree_created", success: false, error: created.error, details: { source } });
			throw new WorkspaceIntentError(created.error);
		}
		await audit({
			type: "worktree_created",
			success: true,
			details: { worktreeId: created.worktree.id, branch: created.worktree.branch, source },
		});
		return worktreeSummary(created.worktree);
	};
	const listWorktrees: IntentWorkspaceServices["listWorktrees"] = async () => {
		const listed = await worktrees().listWorktrees(workspaceName);
		if (!listed.ok) throw new WorkspaceIntentError(listed.error);
		return listed.worktrees.map(worktreeSummary);
	};
	const removeWorktree: IntentWorkspaceServices["removeWorktree"] = async (worktreeId, force) => {
		const removed = await worktrees().removeWorktree(workspaceName, worktreeId, force);
		await audit({
			type: "worktree_removed",
			success: removed.ok,
			...(removed.ok ? {} : { error: removed.error }),
			details: {
				worktreeId,
				force,
				...(removed.ok ? { stoppedRuntimeCount: removed.stoppedRuntimeCount } : {}),
				source,
			},
		});
		if (!removed.ok) throw new WorkspaceIntentError(removed.error);
		return { stoppedRuntimeCount: removed.stoppedRuntimeCount, closedStreamCount: removed.closedStreamCount };
	};
	const unregister: IntentWorkspaceServices["unregister"] = async () => {
		options.workspaceUnregister?.begin();
		try {
			const result = await host.unregisterWorkspace(workspaceName, options.keep);
			await audit({
				type: "workspace_unregistered",
				success: true,
				details: { ...result, source },
			});
		} catch (error) {
			// The device sees a stable code; the host's audit keeps what failed.
			const failure =
				error instanceof WorkspaceIntentError ? error : new WorkspaceIntentError("workspace_unregister_failed");
			await audit({
				type: "workspace_unregistered",
				success: false,
				error: error instanceof WorkspaceIntentError ? failure.error : String(error),
				details: { source, ...(failure.details ?? {}) },
			});
			options.workspaceUnregister?.end(false);
			throw failure;
		}
		options.workspaceUnregister?.end(true);
	};
	const uploadDeviceLogs: IntentWorkspaceServices["uploadDeviceLogs"] = async (upload) => {
		try {
			const uploaded = await uploadIrohRemoteDeviceLog(upload, { workspacePath: authorization.workspace.path });
			await audit({
				type: "device_log_uploaded",
				success: true,
				details: { path: uploaded.path, byteCount: uploaded.byteCount },
			});
			return uploaded;
		} catch (error) {
			await audit({
				type: "device_log_uploaded",
				success: false,
				error: error instanceof WorkspaceIntentError ? error.error : String(error),
			});
			throw error;
		}
	};
	const current = scope.kind === "relay" ? scope.sessionId : undefined;
	const listSessions: IntentWorkspaceServices["listSessions"] = (range) =>
		listRemoteWorkspaceSessions(host, authorization, range, current);
	const resolvePrReview: IntentWorkspaceServices["resolvePrReview"] = async (request: PrReviewSourceRequest) => {
		let resolved: PrReviewResolveResponse;
		try {
			resolved = await host.prReviews(authorization, options.signal).resolvePrReview(workspaceName, request);
		} catch (error) {
			throw reviewFailure(error);
		}
		const answer: PrReviewResolveResponse = {
			workspaceName: resolved.workspaceName,
			pullRequest: pullRequestSummary(resolved.pullRequest),
		};
		if (
			!RESOLVE_RESPONSE.Check(answer) ||
			answer.workspaceName !== workspaceName ||
			(request.number !== undefined && answer.pullRequest.number !== Number(request.number))
		) {
			throw new WorkspaceIntentError("review_preparation_failed");
		}
		return answer;
	};
	const listPullRequests: IntentWorkspaceServices["listPullRequests"] = async (request: PullRequestListRequest) => {
		let answer: PullRequestListResponse;
		try {
			const listed = await host.prReviews(authorization, options.signal).listPullRequests(workspaceName, request);
			// A device learns that it may merge from the list: one that may not is offered no method.
			const offersMergeMethods =
				listed.mergeMethods !== undefined &&
				hasIrohRemoteRpcCapability(authorization.client.rpcGrant, "code_host.write.v1");
			answer = {
				workspaceName: listed.workspaceName,
				provider: listed.provider,
				codeHost: codeHostDescription(listed.codeHost),
				repository: listed.repository,
				...(listed.viewer === undefined
					? {}
					: {
							viewer: {
								login: listed.viewer.login,
								...(listed.viewer.canMerge === undefined ? {} : { canMerge: listed.viewer.canMerge }),
							},
						}),
				...(offersMergeMethods && listed.mergeMethods !== undefined
					? { mergeMethods: listed.mergeMethods.map((method) => ({ id: method.id, label: method.label })) }
					: {}),
				pullRequests: listed.pullRequests.map((item) => pullRequestListItem(item, offersMergeMethods)),
				truncated: listed.truncated,
			};
		} catch (error) {
			// The device sees a stable code; what failed stays on the host.
			throw new WorkspaceIntentError(
				error instanceof PullRequestListError ? error.code : "pull_request_list_failed",
			);
		}
		if (!LIST_RESPONSE.Check(answer) || answer.workspaceName !== workspaceName) {
			throw new WorkspaceIntentError("pull_request_list_failed");
		}
		return answer;
	};
	const listIssues: IntentWorkspaceServices["listIssues"] = async (request: IssueListRequest) => {
		let answer: IssueListResponse;
		try {
			const listed = await host.prReviews(authorization, options.signal).listIssues(workspaceName, request);
			answer = {
				workspaceName: listed.workspaceName,
				provider: listed.provider,
				codeHost: codeHostDescription(listed.codeHost),
				repository: listed.repository,
				...(listed.viewer === undefined ? {} : { viewer: { login: listed.viewer.login } }),
				issues: listed.issues.map(issueListItem),
				truncated: listed.truncated,
				...(listed.openCount === undefined ? {} : { openCount: listed.openCount }),
			};
		} catch (error) {
			// The device sees a stable code; what failed stays on the host.
			throw new WorkspaceIntentError(error instanceof IssueListError ? error.code : "issue_list_failed");
		}
		if (!ISSUES_RESPONSE.Check(answer) || answer.workspaceName !== workspaceName) {
			throw new WorkspaceIntentError("issue_list_failed");
		}
		return answer;
	};
	const listRepositories: IntentWorkspaceServices["listRepositories"] = async () => {
		let answer: RepositoryListResponse;
		try {
			const listed = await host.prReviews(authorization, options.signal).listRepositories(workspaceName);
			answer = {
				workspaceName: listed.workspaceName,
				repositories: listed.repositories.map((repository) => ({
					...(repository.workingDirectory === undefined ? {} : { workingDirectory: repository.workingDirectory }),
					provider: repository.provider,
					codeHost: codeHostDescription(repository.codeHost),
					repository: repository.repository,
					capabilities: {
						pullRequests: repository.capabilities.pullRequests,
						issues: repository.capabilities.issues,
					},
				})),
				truncated: listed.truncated,
			};
		} catch {
			// The device sees a stable code; what failed stays on the host.
			throw new WorkspaceIntentError("request_failed");
		}
		if (
			!REPOSITORIES_RESPONSE.Check(answer) ||
			answer.workspaceName !== workspaceName ||
			answer.repositories.some(
				(repository) =>
					repository.workingDirectory !== undefined && !isIrohRemoteWorkingDirectory(repository.workingDirectory),
			)
		) {
			throw new WorkspaceIntentError("request_failed");
		}
		return answer;
	};
	const preparePrReview: IntentWorkspaceServices["preparePrReview"] = async (request: PrReviewPrepareRequest) => {
		let prepared: PrReviewPrepareResponse;
		try {
			prepared = await host.prReviews(authorization, options.signal).preparePrReview(workspaceName, request);
		} catch (error) {
			throw reviewFailure(error);
		}
		const answer: PrReviewPrepareResponse = {
			workspaceName: prepared.workspaceName,
			sessionId: prepared.sessionId,
			worktreeId: prepared.worktreeId,
			...(prepared.workingDirectory === undefined ? {} : { workingDirectory: prepared.workingDirectory }),
			pullRequest: pullRequestSummary(prepared.pullRequest),
			disposition: prepared.disposition,
		};
		if (
			!PREPARE_RESPONSE.Check(answer) ||
			(answer.workingDirectory !== undefined && !isIrohRemoteWorkingDirectory(answer.workingDirectory)) ||
			answer.workspaceName !== workspaceName ||
			answer.sessionId !== request.sessionId ||
			answer.pullRequest.url !== request.expectedPullRequest.url ||
			answer.pullRequest.headRefOid !== request.expectedPullRequest.headRefOid ||
			(request.number !== undefined && answer.pullRequest.number !== Number(request.number))
		) {
			throw new WorkspaceIntentError("review_preparation_failed");
		}
		return answer;
	};
	const mergePullRequest: IntentWorkspaceServices["mergePullRequest"] = async (request: PullRequestMergeRequest) => {
		// What was asked is recorded whatever comes of it; the code host's own words stay on the host.
		const details = {
			number: Number(request.number),
			method: request.method,
			headRefOid: request.headRefOid,
			source,
		};
		let merged: PullRequestMergeResponse;
		try {
			merged = await host.prReviews(authorization, options.signal).mergePullRequest(workspaceName, request);
		} catch (error) {
			const code = error instanceof PullRequestMergeError ? error.code : "pull_request_merge_failed";
			await audit({ type: "pull_request_merged", success: false, error: code, details });
			throw new WorkspaceIntentError(code);
		}
		await audit({
			type: "pull_request_merged",
			success: true,
			details: { ...details, repository: merged.repository },
		});
		const answer: PullRequestMergeResponse = {
			workspaceName: merged.workspaceName,
			repository: merged.repository,
			number: merged.number,
			merged: true,
		};
		if (
			!MERGE_RESPONSE.Check(answer) ||
			answer.workspaceName !== workspaceName ||
			answer.number !== Number(request.number)
		) {
			// It merged; only the answer cannot be given.
			throw new WorkspaceIntentError("pull_request_merge_failed");
		}
		return answer;
	};
	const inventoryOf = host.extensionInventory?.bind(host);
	const extensionInventory: IntentWorkspaceServices["extensionInventory"] =
		inventoryOf === undefined
			? undefined
			: async (worktreeId) => {
					let inventory: ExtensionInventory;
					try {
						inventory = await inventoryOf(authorization, worktreeId, options.signal);
					} catch (error) {
						// The device sees a stable code; what failed is in the host's log.
						throw error instanceof WorkspaceIntentError
							? error
							: new WorkspaceIntentError("extension_inventory_failed");
					}
					const remote = remoteExtensionInventoryView(inventory);
					const answer: RpcExtensionInventory = {
						workspaceName,
						...(worktreeId === undefined ? {} : { worktreeId }),
						projectTrusted: remote.projectTrusted,
						extensions: [...remote.extensions],
						reviewEngines: [...remote.reviewEngines],
						...standardReviewOptions(remote.projectTrusted),
					};
					if (!INVENTORY_RESPONSE.Check(answer)) throw new WorkspaceIntentError("extension_inventory_failed");
					return answer;
				};
	const reviewSource = host.reviewSource?.bind(host);
	const listDirectories: IntentWorkspaceServices["listDirectories"] = async (path) => {
		const listed = await listWorkspaceDirectories(authorization.workspace.path, path);
		if (!listed.ok) throw new WorkspaceIntentError(listed.error);
		return {
			...(listed.currentPath === undefined ? {} : { path: listed.currentPath }),
			directories: listed.directories,
		};
	};

	const hostServices = {
		...(host.keepAwake === undefined ? {} : { keepAwake: host.keepAwake }),
		...(host.webSearchKey === undefined ? {} : { webSearchKey: host.webSearchKey }),
		...(host.hostTheme === undefined ? {} : { hostTheme: () => host.hostTheme?.() }),
		...(host.pushDelivery === undefined ? {} : { pushDelivery: () => host.pushDelivery?.() }),
	};
	switch (scope.kind) {
		case "relay":
			return {
				...hostServices,
				pushTargets: host.pushTargets(authorization),
				relayAccess: host.relayAccess(authorization),
				workspace: {
					name: workspaceName,
					unregister,
					createWorktree,
					listWorktrees,
					uploadDeviceLogs,
					listSessions,
				},
			};
		case "discovery":
			return {
				workspace: {
					name: workspaceName,
					listSessions,
					agentOptions: () => host.agentOptions(authorization).getAgentOptions(workspaceName),
					sessionContexts: async (sessionIds) => {
						const contexts = await host
							.sessionContexts(authorization)
							.getSessionContexts(workspaceName, sessionIds);
						if (!isIrohRemoteSessionContextsAnswer(sessionIds, contexts)) {
							throw new WorkspaceIntentError("request_failed");
						}
						return contexts;
					},
					resolvePrReview,
					listPullRequests,
					listIssues,
					listRepositories,
					...(reviewSource === undefined
						? {}
						: { reviewSource: (request) => reviewSource(authorization, request) }),
					...(extensionInventory === undefined ? {} : { extensionInventory }),
				},
			};
		case "management":
			return {
				workspace: {
					name: workspaceName,
					unregister,
					listDirectories,
					createWorktree,
					listWorktrees,
					removeWorktree,
					preparePrReview,
					mergePullRequest,
				},
			};
	}
}

/** Intents that start or replace conversation work. */
const WORK_INTENTS: ReadonlySet<string> = new Set([
	"prompt",
	"steer",
	"follow_up",
	"bash",
	"compact",
	"new_session",
	"switch_session",
	"fork",
	"clone",
	"plan_execute",
	"start_goal",
	"review",
	"review_rerun",
	"review_open_session",
	"review_open_findings_chat",
	"review_start_discussions",
	"review_reset_discussion",
	"open_work",
	"resume_work",
	"start_subagent",
]);

/** What an observer of a subagent conversation may still do: stop it. */
const OBSERVER_INTENTS: ReadonlySet<string> = new Set(["abort", "abort_retry", "abort_bash"]);

const DYNAMIC_INTENT = new RegExp(DYNAMIC_INTENT_PATTERN);

/** A worker's own admission of a device's intent on a conversation it hosts. */
export function admitRemoteIntent(
	intent: string,
	state: { readonly shuttingDown: boolean; readonly subagent: boolean },
): RejectionReason | undefined {
	// The phone hides the composer for subagent tabs; a stray client must not inject turns into a delegated run.
	if (state.subagent && !OBSERVER_INTENTS.has(intent)) {
		return { code: "read_only", message: "Subagent sessions are observe-only; prompt the parent agent instead." };
	}
	if (!WORK_INTENTS.has(intent) && !DYNAMIC_INTENT.test(intent)) return undefined;
	if (state.shuttingDown) {
		return { code: "host_shutdown", message: "The host is shutting down; reconnect after it restarts." };
	}
	return undefined;
}

/** The keep-awake state a device sees: never the host mechanism. */
export function toRemoteKeepAwakeStatus(status: KeepAwakeStatus): RpcKeepAwakeStatus {
	return {
		enabled: status.enabled,
		state: status.state,
		...(status.reason === undefined ? {} : { reason: status.reason }),
	};
}
