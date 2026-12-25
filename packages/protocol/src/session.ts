/**
 * Session catalog, run-state, model, subagent, and host-status schemas: the
 * shapes the `sessions`, `models`, `session_contexts`, `subagent_definitions`,
 * and `host_status` queries, the live `phase` and `prompt_cache` values, and
 * the host intents return.
 */

import type { Api, Model } from "@hansjm10/volt-ai";
import { ModelSchema } from "@hansjm10/volt-ai/schemas";
import { type Static, Type } from "typebox";
import { RpcGitContextSchema } from "./git-context.ts";
import { opaque, stringEnum } from "./helpers.ts";
import { RpcEpochMillisecondsSchema, RpcThinkingLevelSchema } from "./primitives.ts";
import { IrohRemoteWorktreeIdSchema } from "./remote-handshake.ts";
import { RpcReviewDiscussionLinkSchema } from "./review-discussions.ts";
import {
	RPC_CHANGE_BRANCH_MAX_CHARS,
	RPC_CHANGE_ID_MAX_CHARS,
	RPC_CHANGE_PROVIDER_MAX_CHARS,
	RPC_CHANGE_PULL_REQUEST_TITLE_MAX_CHARS,
	RPC_CHANGE_REPOSITORY_MAX_CHARS,
} from "./wire-limits.ts";
import { IrohRemoteWorkspaceNameSchema } from "./workspace.ts";

export const RpcSessionChangePullRequestSchema = Type.Object(
	{
		provider: Type.String({ minLength: 1, maxLength: RPC_CHANGE_PROVIDER_MAX_CHARS }),
		number: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
		title: Type.String({ maxLength: RPC_CHANGE_PULL_REQUEST_TITLE_MAX_CHARS }),
		status: stringEnum(["open", "draft", "merged", "closed"]),
		stale: Type.Boolean(),
	},
	{ additionalProperties: false },
);

const rpcSessionChangeBaseProperties = {
	changeId: Type.String({ minLength: 1, maxLength: RPC_CHANGE_ID_MAX_CHARS }),
	repository: Type.String({ minLength: 1, maxLength: RPC_CHANGE_REPOSITORY_MAX_CHARS }),
	branch: Type.String({ minLength: 1, maxLength: RPC_CHANGE_BRANCH_MAX_CHARS }),
};

/** Sanitized provider-neutral change association exposed only through session lists. */
export const RpcSessionChangeContextSchema = Type.Union([
	Type.Object(
		{
			...rpcSessionChangeBaseProperties,
			resolutionState: Type.Literal("resolved"),
			pullRequest: RpcSessionChangePullRequestSchema,
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			...rpcSessionChangeBaseProperties,
			resolutionState: stringEnum(["none", "ambiguous", "unavailable"]),
		},
		{ additionalProperties: false },
	),
]);
export type RpcSessionChangeContext = Static<typeof RpcSessionChangeContextSchema>;

/**
 * The conversation worker hosting a session, as `session_contexts` reports it:
 * the `runtimeState` and `runtimeActivity` of the session's `sessions` entry.
 */
export const RpcSessionRuntimeSchema = Type.Object(
	{
		/** `attached` while a client's stream of the session is open or its worker is starting; `detached` otherwise. */
		state: stringEnum(["attached", "detached"]),
		/** `running` while the worker last reported the session active; `idle` otherwise, including while it starts. */
		activity: stringEnum(["running", "idle"]),
	},
	{ additionalProperties: false },
);
export type RpcSessionRuntime = Static<typeof RpcSessionRuntimeSchema>;

const checkoutName = Type.String({
	maxLength: RPC_CHANGE_REPOSITORY_MAX_CHARS,
	pattern: String.raw`^[^/\\\u0000-\u001f\u007f]{1,${RPC_CHANGE_REPOSITORY_MAX_CHARS}}$`,
});

/** Display name of the checkout root, plus the host's worktree id for managed checkouts. */
export const RpcSessionWorktreeSchema = Type.Object(
	{ name: checkoutName, id: Type.Optional(IrohRemoteWorktreeIdSchema) },
	{ additionalProperties: false },
);

/** The worker's current checkout, independent of the starting snapshot and historical change. */
export const RpcSessionCheckoutContextSchema = Type.Object(
	{
		workspaceName: IrohRemoteWorkspaceNameSchema,
		repository: checkoutName,
		worktree: RpcSessionWorktreeSchema,
		/** Null for detached HEAD. An unborn branch has a name but cannot match a PR. */
		branch: Type.Union([
			Type.String({
				maxLength: RPC_CHANGE_BRANCH_MAX_CHARS,
				pattern: String.raw`^(?!/)[^:\\\u0000-\u001f\u007f]{1,${RPC_CHANGE_BRANCH_MAX_CHARS}}$`,
			}),
			Type.Null(),
		]),
		/** Only a confirmed match for this checkout and HEAD, never a previous association. */
		pullRequest: Type.Union([
			Type.Object(
				{
					number: RpcSessionChangePullRequestSchema.properties.number,
					status: RpcSessionChangePullRequestSchema.properties.status,
				},
				{ additionalProperties: false },
			),
			Type.Null(),
		]),
	},
	{ additionalProperties: false },
);
export type RpcSessionCheckoutContext = Static<typeof RpcSessionCheckoutContextSchema>;

export const RpcSessionContextSchema = Type.Object(
	{
		sessionId: Type.String({ minLength: 1, maxLength: 128 }),
		startingGitContext: Type.Union([RpcGitContextSchema, Type.Null()]),
		changeContext: Type.Union([RpcSessionChangeContextSchema, Type.Null()]),
		/** Null when no worker currently observes a Git checkout for this session. */
		checkoutContext: Type.Union([RpcSessionCheckoutContextSchema, Type.Null()]),
		/** The worker hosting the session (daemon hosts only); null when none hosts it, so nothing runs in it. */
		runtime: Type.Union([RpcSessionRuntimeSchema, Type.Null()]),
	},
	{ additionalProperties: false },
);

export const RpcSessionListItemSchema = Type.Object(
	{
		reviewDiscussion: Type.Optional(RpcReviewDiscussionLinkSchema),
		sessionId: Type.String(),
		sessionName: Type.Optional(Type.String()),
		createdAt: Type.String(),
		modifiedAt: Type.String(),
		messageCount: Type.Number(),
		firstMessage: Type.String(),
		current: Type.Boolean(),
		/** "subagent" when this session was created for a delegated subagent run. */
		origin: Type.Optional(Type.Literal("subagent")),
		/** First host-observed path-free Git state for this session. */
		startingGitContext: Type.Optional(Type.Union([RpcGitContextSchema, Type.Null()])),
		/** Daemon-owned change association, when one has been observed. */
		changeContext: Type.Optional(RpcSessionChangeContextSchema),
		/**
		 * Whether a conversation worker hosts the session now (daemon hosts only):
		 * `attached` while a client's stream of it is open or its worker is
		 * starting, `detached` while it runs with none; absent when no worker hosts it.
		 */
		runtimeState: Type.Optional(stringEnum(["attached", "detached"])),
		/**
		 * Whether the session runs now (daemon hosts only; present exactly when
		 * `runtimeState` is): `running` while its worker last reported it active
		 * (a turn or other operation holds it, work runs, or an operation holds
		 * it open: the check that stops a detached conversation's retention
		 * timer), `idle` otherwise, including while its worker or top-level
		 * conversation is still starting and has not reported it active.
		 */
		runtimeActivity: Type.Optional(stringEnum(["running", "idle"])),
		/** The daemon-managed worktree the session is bound to. */
		worktreeId: Type.Optional(Type.String()),
		/** The session's working directory relative to its workspace or worktree root; absent at the root. */
		workingDirectory: Type.Optional(Type.String()),
		/** The session's absolute working directory; local clients only. */
		cwd: Type.Optional(Type.String()),
		/** The session the session was started from; local clients only. */
		parentSessionId: Type.Optional(Type.String()),
		/** The session directory the session is stored in; local clients only. */
		sessionDir: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);
export type RpcSessionListItem = Static<typeof RpcSessionListItemSchema>;

export const RpcActiveAgentRunSchema = Type.Object(
	{
		/** Logical operation start in Unix epoch milliseconds; retained through automatic recovery until settlement. */
		startedAt: RpcEpochMillisecondsSchema,
	},
	{ additionalProperties: false },
);

export const RpcActiveCompactionSchema = Type.Object(
	{
		reason: stringEnum(["manual", "threshold", "overflow"]),
		/** Unix epoch milliseconds when the active compaction started. */
		startedAt: RpcEpochMillisecondsSchema,
	},
	{ additionalProperties: false },
);

export const RpcActiveRetrySchema = Type.Object(
	{
		attempt: Type.Number(),
		maxAttempts: Type.Number(),
		/** Unix epoch milliseconds when the attempt starts, after its backoff. */
		retryAt: Type.Optional(RpcEpochMillisecondsSchema),
		/** What failed the attempt before it. */
		error: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);

/**
 * Documented prompt-cache retention for the current model's reusable prefix.
 * Clients compare `expiresAt` with their clock; no event fires at expiry.
 */
export const RpcPromptCacheStatusSchema = Type.Union([
	Type.Object(
		{
			kind: Type.Literal("retained"),
			/** Unix epoch milliseconds when the latest request or cache refresh with the current model started. */
			lastRequestAt: RpcEpochMillisecondsSchema,
			/** Unix epoch milliseconds when the documented retention window lapses; absent when the provider publishes none. */
			expiresAt: Type.Optional(RpcEpochMillisecondsSchema),
			/** Unix epoch milliseconds until which the host keeps refreshing the idle cache; absent unless idle keepalive applies. */
			keepAliveUntil: Type.Optional(RpcEpochMillisecondsSchema),
		},
		{ additionalProperties: false },
	),
	/** Earlier requests used other models, so the next request starts uncached. */
	Type.Object({ kind: Type.Literal("model_changed") }, { additionalProperties: false }),
]);
export type RpcPromptCacheStatus = Static<typeof RpcPromptCacheStatusSchema>;

/**
 * volt-ai model metadata with `compat` opaque: provider tuning that clients never interpret. `cost` has the
 * base prices alone: clients have no use for its long-context tiers.
 */
export const RpcModelSchema = Type.Object(
	{
		...ModelSchema.properties,
		cost: Type.Omit(ModelSchema.properties.cost, ["tiers"], { additionalProperties: false }),
		compat: Type.Optional(
			opaque<NonNullable<Model<Api>["compat"]>>("provider compatibility tuning; clients never interpret this"),
		),
	},
	{ additionalProperties: false },
);

/** A model as reported to clients with host-owned selectable capabilities. */
export const RpcCatalogModelSchema = Type.Object(
	{
		...RpcModelSchema.properties,
		availableThinkingLevels: Type.Array(RpcThinkingLevelSchema),
		supportsFastMode: Type.Boolean(),
		/** How the host authenticates the model's provider: a subscription's OAuth login, or an API key. */
		auth: Type.Optional(stringEnum(["oauth", "api_key"])),
	},
	{ additionalProperties: false },
);
export type RpcCatalogModel = Static<typeof RpcCatalogModelSchema>;

// ============================================================================
// Subagents
// ============================================================================

export const RpcSubagentDefinitionSourceSchema = stringEnum(["built-in", "user", "project"]);

export const RpcSubagentSourceInfoSchema = Type.Object(
	{
		source: Type.String(),
		scope: stringEnum(["user", "project", "temporary"]),
		origin: stringEnum(["package", "top-level"]),
	},
	{ additionalProperties: false },
);

export const RpcSubagentDefinitionSchema = Type.Object(
	{
		name: Type.String(),
		description: Type.String(),
		source: RpcSubagentDefinitionSourceSchema,
		sourceInfo: RpcSubagentSourceInfoSchema,
		tools: Type.Optional(Type.Array(Type.String())),
		excludedTools: Type.Optional(Type.Array(Type.String())),
		allowedSubagents: Type.Optional(Type.Array(Type.String())),
		maxSubagentDepth: Type.Optional(Type.Number()),
		maxChildAgents: Type.Optional(Type.Number()),
		model: Type.Optional(Type.String()),
		thinking: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);
export type RpcSubagentDefinition = Static<typeof RpcSubagentDefinitionSchema>;

export const RpcListSubagentsResponseSchema = Type.Object(
	{ subagents: Type.Array(RpcSubagentDefinitionSchema) },
	{ additionalProperties: false },
);
export type RpcListSubagentsResponse = Static<typeof RpcListSubagentsResponseSchema>;

// ============================================================================
// Push registration responses
// ============================================================================

export const RpcRegisterPushTargetResponseSchema = Type.Object(
	{
		status: Type.Literal("registered"),
		pushTargetId: Type.String(),
	},
	{ additionalProperties: false },
);
export type RpcRegisterPushTargetResponse = Static<typeof RpcRegisterPushTargetResponseSchema>;

// ============================================================================
// Managed relay access
// ============================================================================

/**
 * A managed relay credential claim the host created for the requesting
 * device. The device approves `claimId` at the credential service
 * `serviceUrl` before `expiresAt`; the host then admits that device's
 * endpoint to the managed relay.
 */
export const RpcRelayAccessClaimSchema = Type.Object(
	{
		claimId: Type.String({ pattern: "^[A-Za-z0-9_-]{24}$" }),
		serviceUrl: Type.String({ minLength: 1 }),
		expiresAt: RpcEpochMillisecondsSchema,
	},
	{ additionalProperties: false },
);
export type RpcRelayAccessClaim = Static<typeof RpcRelayAccessClaimSchema>;

// ============================================================================
// Host status
// ============================================================================

/**
 * Host keep-awake (prevent sleep) state as reported to phones. Deliberately
 * omits the host-local mechanism (caffeinate etc.); `reason` is generic wording
 * present only when degraded.
 */
export const RpcKeepAwakeStatusSchema = Type.Object(
	{
		enabled: Type.Boolean(),
		state: stringEnum(["disabled", "active", "degraded"]),
		reason: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);
export type RpcKeepAwakeStatus = Static<typeof RpcKeepAwakeStatusSchema>;

/**
 * Host web-search key state as reported to phones. Deliberately omits the key
 * itself; only whether one is stored.
 */
export const RpcWebSearchStatusSchema = Type.Object({ configured: Type.Boolean() }, { additionalProperties: false });
export type RpcWebSearchStatus = Static<typeof RpcWebSearchStatusSchema>;

/**
 * Whether the host's agent alerts reach phones through the managed push relay,
 * which accepts only the host's managed relay token: `active` while the host
 * holds an unexpired token, `subscription_inactive` while the credential broker
 * reports the host's subscription inactive, and `unavailable` otherwise.
 */
export const RpcPushDeliveryStateSchema = stringEnum(["active", "subscription_inactive", "unavailable"]);
export type RpcPushDeliveryState = Static<typeof RpcPushDeliveryStateSchema>;
