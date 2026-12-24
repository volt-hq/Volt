/**
 * Queries: reads of what is not in a conversation log (RFC §6.1): catalogs,
 * content fetch by id, and bounded history pages.
 *
 * A query frame is `{type: "query", queryId, query, conversation?, params?}`;
 * the host answers `result{queryId, data}` with the query's result, or
 * `query_error{queryId, reason}`. `history` and `content` read only entries
 * the subscriber's profile projects.
 */

import { type Static, type TObject, type TSchema, Type } from "typebox";
import { RpcAgentOptionsSchema } from "./agent-options.ts";
import { LogEntryIdSchema, LogEntryOrdinalSchema, LogSessionIdSchema } from "./entries.ts";
import { RpcExtensionInventoryParamsSchema, RpcExtensionInventorySchema } from "./extension-inventory.ts";
import {
	ExtensionIdSchema,
	ExtensionRemoteCommandSchema,
	ExtensionSettingsViewSchema,
	ExtensionSummarySchema,
} from "./extensions.ts";
import { stringEnum } from "./helpers.ts";
import {
	AuthProviderSchema,
	HostWarningSettingsSchema,
	LspStatusSchema,
	RpcPersonalitySchema,
	RpcTransportSchema,
	ScopedModelSchema,
} from "./host-settings.ts";
import { EmptyInputSchema, IntentDescriptorSchema, IntentNameSchema, IntentOptionSchema } from "./intents.ts";
import {
	RpcMcpCapabilitiesResponseSchema,
	RpcMcpPromptContentResponseSchema,
	RpcMcpPromptsResponseSchema,
	RpcMcpRecentCallsResponseSchema,
	RpcMcpResourceContentResponseSchema,
	RpcMcpResourcesResponseSchema,
	RpcMcpServerResponseSchema,
	RpcMcpServersResponseSchema,
	RpcMcpToolResponseSchema,
	RpcMcpToolsResponseSchema,
} from "./mcp.ts";
import {
	RpcIssueListRequestSchema,
	RpcListIssuesResponseSchema,
	RpcListPullRequestsResponseSchema,
	RpcListRepositoriesResponseSchema,
	RpcPrReviewSourceRequestSchema,
	RpcPullRequestListRequestSchema,
	RpcResolvePrReviewResponseSchema,
	RpcReviewRefsRequestSchema,
	RpcReviewRefsResponseSchema,
} from "./pr-review.ts";
import { RpcConversationIdentifierSchema, RpcQueueModeSchema } from "./primitives.ts";
import { ProjectedEntrySchema } from "./projected.ts";
import {
	RpcReviewFileMetadataSchema,
	RpcReviewWorkflowListResponseSchema,
	RpcReviewWorkflowResultResponseSchema,
} from "./projections.ts";
import { IrohRemoteSessionIdSchema, IrohRemoteWorkingDirectorySchema } from "./remote-handshake.ts";
import { ConversationInfoSchema, ResourcesSchema, ToolSummarySchema } from "./resources.ts";
import {
	RpcListReviewDiscussionsSchema,
	RpcReviewDiscussionSchema,
	RpcReviewGeneralSchema,
} from "./review-discussions.ts";
import { RpcListReviewEnginesSchema } from "./review-engines.ts";
import {
	RpcCatalogModelSchema,
	RpcKeepAwakeStatusSchema,
	RpcListSubagentsResponseSchema,
	RpcPushDeliveryStateSchema,
	RpcSessionContextSchema,
	RpcSessionListItemSchema,
	RpcWebSearchStatusSchema,
} from "./session.ts";
import { RpcSubscriptionUsageReportSchema } from "./subscription-usage.ts";
import {
	IROH_REMOTE_TRANSCRIPT_TEXT_MAX_SCALARS,
	RPC_CONVERSATION_INPUT_MESSAGE_MAX_UTF8_BYTES,
} from "./wire-limits.ts";
import { IrohRemoteWorkspaceDirectorySchema, IrohRemoteWorktreeSummarySchema } from "./workspace.ts";

const closed = { additionalProperties: false } as const;

/** Most entries one `history` page returns. */
export const HISTORY_PAGE_MAX_ENTRIES = 200;

/** Most Unicode scalars of entry text one `content` answer carries. */
export const CONTENT_TEXT_MAX_SCALARS = IROH_REMOTE_TRANSCRIPT_TEXT_MAX_SCALARS;

/** Most items one `editor_completions` answer carries. */
export const EDITOR_COMPLETIONS_MAX_ITEMS = 50;

/** Longest completion value, label, description, or prefix, in characters. */
export const EDITOR_COMPLETION_TEXT_MAX_CHARS = 1_024;

const completionText = Type.String({ maxLength: EDITOR_COMPLETION_TEXT_MAX_CHARS });

/** One editor completion: the text that replaces the answer's `prefix`, and how to list it. */
export const EditorCompletionItemSchema = Type.Object(
	{
		value: completionText,
		label: Type.Optional(completionText),
		description: Type.Optional(completionText),
	},
	closed,
);
export type EditorCompletionItem = Static<typeof EditorCompletionItemSchema>;

/**
 * A key an extension's shortcut binds and the intent it invokes with no
 * input; a client binds it in its own keybinding table, which may override
 * it.
 */
export const IntentShortcutSchema = Type.Object(
	{ key: Type.String({ minLength: 1 }), intent: IntentNameSchema, description: Type.Optional(Type.String()) },
	closed,
);
export type IntentShortcut = Static<typeof IntentShortcutSchema>;

/** Longest `sessions` search text, in characters. */
export const SESSIONS_SEARCH_MAX_CHARS = 1_024;

const server = Type.String();
const runId = RpcConversationIdentifierSchema;

/** One query's parameter and result schemas. */
export interface QuerySchemas {
	readonly params: TObject;
	readonly result: TSchema;
}

/** Every query, keyed by name. */
export const QUERY_SCHEMAS = {
	// Intents
	/**
	 * The intents a client may invoke, the keys extensions bind to them, and
	 * the characters that start an editor token the `editor_completions` query
	 * completes.
	 */
	intents: {
		params: EmptyInputSchema,
		result: Type.Object(
			{
				intents: Type.Array(IntentDescriptorSchema),
				shortcuts: Type.Array(IntentShortcutSchema),
				completionTriggers: Type.Array(Type.String({ minLength: 1 })),
			},
			closed,
		),
	},
	intent_completions: {
		params: Type.Object(
			{ intent: IntentNameSchema, field: Type.String(), prefix: Type.Optional(Type.String()) },
			closed,
		),
		result: Type.Object({ completions: Type.Array(IntentOptionSchema) }, closed),
	},

	// Editor
	/**
	 * Completions for the editor's text at `cursor` (in Unicode scalars) from
	 * the completion providers extensions registered: `items` replace the
	 * `prefix` that ends at the cursor. No provider answers with no items.
	 */
	editor_completions: {
		params: Type.Object(
			{
				text: Type.String({ "x-volt-max-utf8-bytes": RPC_CONVERSATION_INPUT_MESSAGE_MAX_UTF8_BYTES }),
				cursor: Type.Integer({ minimum: 0 }),
			},
			closed,
		),
		result: Type.Object(
			{
				prefix: completionText,
				items: Type.Array(EditorCompletionItemSchema, { maxItems: EDITOR_COMPLETIONS_MAX_ITEMS }),
			},
			closed,
		),
	},

	// Conversation log
	/**
	 * Older projected entries, newest last: entries with ordinals before
	 * `before`, at most `limit` of them. With `branch`, only the ancestors of
	 * that entry, so a client with a bounded snapshot pages its active branch.
	 */
	history: {
		params: Type.Object(
			{
				before: LogEntryOrdinalSchema,
				limit: Type.Integer({ minimum: 1, maximum: HISTORY_PAGE_MAX_ENTRIES }),
				branch: Type.Optional(LogEntryIdSchema),
			},
			closed,
		),
		result: Type.Object(
			{
				entries: Type.Array(ProjectedEntrySchema),
				/** True when older entries remain. */
				earlier: Type.Boolean(),
			},
			closed,
		),
	},
	/**
	 * One content part of an entry in full: the text, thinking, and image
	 * blocks of its message, in order. Text comes in chunks from `offset`
	 * (in Unicode scalars).
	 */
	content: {
		params: Type.Object(
			{
				entryId: LogEntryIdSchema,
				part: Type.Optional(Type.Integer({ minimum: 0 })),
				offset: Type.Optional(Type.Integer({ minimum: 0 })),
			},
			closed,
		),
		result: Type.Object(
			{
				entryId: LogEntryIdSchema,
				part: Type.Integer({ minimum: 0 }),
				/** Content parts on the entry. */
				parts: Type.Integer({ minimum: 0 }),
				content: Type.Union([
					Type.Object(
						{
							type: Type.Literal("text"),
							text: Type.String(),
							offset: Type.Integer({ minimum: 0 }),
							/** Where the next chunk starts, or null when the text is complete. */
							nextOffset: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
							totalScalars: Type.Integer({ minimum: 0 }),
						},
						closed,
					),
					Type.Object({ type: Type.Literal("image"), mimeType: Type.String(), data: Type.String() }, closed),
				]),
			},
			closed,
		),
	},

	// Catalogs
	/** Selectable models; `cycleScope` lists the models a client's model-cycle control steps through. */
	models: {
		params: EmptyInputSchema,
		result: Type.Object(
			{
				models: Type.Array(RpcCatalogModelSchema),
				cycleScope: Type.Array(ScopedModelSchema),
				/** Why `models.json` could not be read, with its path; reaches local clients only. */
				error: Type.Optional(Type.String()),
			},
			closed,
		),
	},
	/**
	 * Stored sessions, newest first: the conversation's workspace, or with
	 * `scope: "all"` every session directory of the host. `search` keeps the
	 * sessions whose text matches it.
	 */
	sessions: {
		params: Type.Object(
			{
				limit: Type.Optional(Type.Integer({ minimum: 1 })),
				cursor: Type.Optional(Type.String({ minLength: 1 })),
				scope: Type.Optional(stringEnum(["workspace", "all"])),
				search: Type.Optional(Type.String({ minLength: 1, maxLength: SESSIONS_SEARCH_MAX_CHARS })),
			},
			closed,
		),
		result: Type.Object(
			{
				sessions: Type.Array(RpcSessionListItemSchema),
				hasMore: Type.Boolean(),
				nextCursor: Type.Union([Type.String(), Type.Null()]),
			},
			closed,
		),
	},
	/**
	 * Host settings that intents change; refetched on `changed{settings}`. The
	 * optional fields reach local clients only.
	 */
	settings: {
		params: EmptyInputSchema,
		result: Type.Object(
			{
				steeringMode: RpcQueueModeSchema,
				followUpMode: RpcQueueModeSchema,
				autoCompaction: Type.Boolean(),
				autoRetry: Type.Boolean(),
				/** The active settings profile, `""` without one: compaction intents name it as `expectedProfile`. */
				profile: Type.String(),
				/** The conversation model's compaction threshold in tokens; 0 uses the context-limit default. */
				compactionThresholdTokens: Type.Optional(Type.Integer({ minimum: 0 })),
				/** The settings profiles defined, by name. */
				profiles: Type.Optional(Type.Array(Type.String())),
				personality: Type.Optional(RpcPersonalitySchema),
				transport: Type.Optional(RpcTransportSchema),
				/** `provider/modelId`, or null when reviews use the conversation's model. */
				reviewModel: Type.Optional(Type.Union([Type.String(), Type.Null()])),
				/** `provider/modelId`, or null when reviews verify with the review model. */
				reviewVerifierModel: Type.Optional(Type.Union([Type.String(), Type.Null()])),
				/** `off`, or minutes of keepalive after work finishes (0: only while working). */
				promptCacheKeepAlive: Type.Optional(Type.Union([Type.Literal("off"), Type.Number({ minimum: 0 })])),
				imageAutoResize: Type.Optional(Type.Boolean()),
				blockImages: Type.Optional(Type.Boolean()),
				httpIdleTimeoutMs: Type.Optional(Type.Integer({ minimum: 0 })),
				enableInstallTelemetry: Type.Optional(Type.Boolean()),
				warnings: Type.Optional(HostWarningSettingsSchema),
			},
			closed,
		),
	},
	subscription_usage: { params: EmptyInputSchema, result: RpcSubscriptionUsageReportSchema },
	/** The conversation's extensions, enabled or not; refetched on `changed{extensions}`. */
	extensions: {
		params: EmptyInputSchema,
		result: Type.Object({ extensions: Type.Array(ExtensionSummarySchema) }, closed),
	},
	/** One extension's settings form and stored values; refetched on `changed{settings}`. */
	extension_settings: { params: Type.Object({ id: ExtensionIdSchema }, closed), result: ExtensionSettingsViewSchema },
	/** The commands a running extension registers, and who lets paired remote devices invoke each; local clients only. */
	extension_remote_commands: {
		params: Type.Object({ id: ExtensionIdSchema }, closed),
		result: Type.Object({ commands: Type.Array(ExtensionRemoteCommandSchema) }, closed),
	},
	/**
	 * The host's keep-awake state, when the host shares it its theme colors, and when it uses the managed push
	 * relay whether agent alerts reach phones through it; refetched on `changed{host}`.
	 */
	host_status: {
		params: EmptyInputSchema,
		result: Type.Object(
			{
				keepAwake: RpcKeepAwakeStatusSchema,
				pushDelivery: Type.Optional(RpcPushDeliveryStateSchema),
				theme: Type.Optional(
					Type.Object(
						{
							themeName: Type.String(),
							/** Resolved colors by token name, hex values only. */
							tokens: Type.Record(
								Type.String(),
								Type.String({ pattern: "^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$" }),
							),
						},
						closed,
					),
				),
			},
			closed,
		),
	},
	/** Whether the host stores a web search key; never the key. */
	web_search_status: {
		params: EmptyInputSchema,
		result: Type.Object({ webSearch: RpcWebSearchStatusSchema }, closed),
	},
	subagent_definitions: { params: EmptyInputSchema, result: RpcListSubagentsResponseSchema },
	/** The conversation's language servers, as a snapshot that starts and installs nothing. */
	"lsp.status": { params: EmptyInputSchema, result: LspStatusSchema },
	/**
	 * Save a diagnostic capture of the conversation's recent tool calls (their
	 * argument samples with credentials redacted) and name the file it wrote.
	 */
	debug_report: { params: EmptyInputSchema, result: Type.Object({ path: Type.String() }, closed) },
	/** The providers a client may sign in to, and how their requests authenticate now; never credentials. */
	"auth.providers": {
		params: EmptyInputSchema,
		result: Type.Object({ providers: Type.Array(AuthProviderSchema) }, closed),
	},
	/** Where the conversation's log lives. */
	conversation_info: { params: EmptyInputSchema, result: ConversationInfoSchema },
	/** The resources the conversation loaded and what loading them reported; refetched on `changed{resources}`. */
	resources: { params: EmptyInputSchema, result: ResourcesSchema },
	/** The conversation's tools and which are active; refetched on `changed{resources}`. */
	tools: { params: EmptyInputSchema, result: Type.Object({ tools: Type.Array(ToolSummarySchema) }, closed) },
	/**
	 * A work item's output as plain text without terminal control sequences:
	 * what running work produced so far, or what its result kept. Only the
	 * newest output is kept (`truncated` when older output was dropped; a
	 * remote client's then starts at a line). Text comes in chunks from
	 * `offset` (in Unicode scalars); output that is still growing may shift,
	 * so a client reads it again from 0.
	 */
	work_output: {
		params: Type.Object({ workId: LogEntryIdSchema, offset: Type.Optional(Type.Integer({ minimum: 0 })) }, closed),
		result: Type.Object(
			{
				workId: LogEntryIdSchema,
				text: Type.String(),
				offset: Type.Integer({ minimum: 0 }),
				/** Where the next chunk starts, or null at the end of the output. */
				nextOffset: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
				totalScalars: Type.Integer({ minimum: 0 }),
				truncated: Type.Boolean(),
				/** The work finished: its output no longer changes. */
				final: Type.Boolean(),
			},
			closed,
		),
	},

	// The connection's workspace
	/** The models and default configuration for a new conversation in the workspace. */
	agent_options: { params: EmptyInputSchema, result: RpcAgentOptionsSchema },
	/** Each session's starting git context and work context, in request order. */
	session_contexts: {
		params: Type.Object(
			{ sessionIds: Type.Array(IrohRemoteSessionIdSchema, { minItems: 1, maxItems: 64, uniqueItems: true }) },
			closed,
		),
		result: Type.Object({ contexts: Type.Array(RpcSessionContextSchema) }, closed),
	},
	worktrees: {
		params: EmptyInputSchema,
		result: Type.Object({ worktrees: Type.Array(IrohRemoteWorktreeSummarySchema) }, closed),
	},
	/** The folders under `path` (the workspace root when absent), by workspace-relative path. */
	workspace_directories: {
		params: Type.Object({ path: Type.Optional(IrohRemoteWorkingDirectorySchema) }, closed),
		result: Type.Object(
			{ path: Type.Optional(Type.String()), directories: Type.Array(IrohRemoteWorkspaceDirectorySchema) },
			closed,
		),
	},
	/** The pull request a review would target: by number, or the one for a checkout's branch. */
	pr_review: { params: RpcPrReviewSourceRequestSchema, result: RpcResolvePrReviewResponseSchema },
	/**
	 * The open pull requests of the repository a numbered `pr_review` would resolve in, newest first, with what
	 * the code host says of each; a failure's message is one of `RPC_PULL_REQUEST_LIST_ERROR_CODES`.
	 */
	pull_requests: { params: RpcPullRequestListRequestSchema, result: RpcListPullRequestsResponseSchema },
	/**
	 * The open issues of the repository `pull_requests` lists for the same source, most recently updated first; a
	 * failure's message is one of `RPC_ISSUE_LIST_ERROR_CODES`.
	 */
	issues: { params: RpcIssueListRequestSchema, result: RpcListIssuesResponseSchema },
	/**
	 * The workspace's checkouts on a registered code host: its root and its first-level folders, each repository
	 * once, from Git configuration alone. Each names a `pull_requests` and `issues` source.
	 */
	repositories: { params: EmptyInputSchema, result: RpcListRepositoriesResponseSchema },
	/**
	 * The base branches and recent commits a `review` in a checkout could name: what the intent's `base` and `ref`
	 * completions list for a conversation there, without one. `commits` is empty, as the `ref` completions are, for a
	 * client without `conversation.control.v1` or in a project the host does not trust. `truncated` means more
	 * branches exist than are listed, and says nothing of commits; any failure's message is `review_refs_failed`.
	 */
	review_refs: { params: RpcReviewRefsRequestSchema, result: RpcReviewRefsResponseSchema },
	/**
	 * What a new conversation in the workspace (or its worktree checkout `worktreeId`) would load: its
	 * extensions and the review engines they register, predicted without opening a conversation.
	 */
	extension_inventory: { params: RpcExtensionInventoryParamsSchema, result: RpcExtensionInventorySchema },

	// MCP
	"mcp.capabilities": { params: EmptyInputSchema, result: RpcMcpCapabilitiesResponseSchema },
	"mcp.servers": { params: EmptyInputSchema, result: RpcMcpServersResponseSchema },
	"mcp.server": { params: Type.Object({ server }, closed), result: RpcMcpServerResponseSchema },
	"mcp.tools": { params: Type.Object({ server }, closed), result: RpcMcpToolsResponseSchema },
	"mcp.tool": { params: Type.Object({ server, tool: Type.String() }, closed), result: RpcMcpToolResponseSchema },
	"mcp.resources": {
		params: Type.Object({ server, cursor: Type.Optional(Type.String()) }, closed),
		result: RpcMcpResourcesResponseSchema,
	},
	"mcp.resource": {
		params: Type.Object({ server, resourceUri: Type.String() }, closed),
		result: RpcMcpResourceContentResponseSchema,
	},
	"mcp.prompts": {
		params: Type.Object({ server, cursor: Type.Optional(Type.String()) }, closed),
		result: RpcMcpPromptsResponseSchema,
	},
	"mcp.prompt": {
		params: Type.Object(
			{
				server,
				prompt: Type.String(),
				arguments: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
				argumentsJson: Type.Optional(Type.String()),
			},
			closed,
		),
		result: RpcMcpPromptContentResponseSchema,
	},
	"mcp.recent_calls": {
		params: Type.Object({ server: Type.Optional(server) }, closed),
		result: RpcMcpRecentCallsResponseSchema,
	},

	// Review
	"review.discussions": {
		params: Type.Object(
			{
				runId,
				cursor: Type.Optional(Type.String({ maxLength: 32, pattern: "^[0-9]+$" })),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
			},
			closed,
		),
		result: RpcListReviewDiscussionsSchema,
	},
	/** The discussion this conversation belongs to, when it is a review discussion. */
	"review.discussion_source": {
		params: EmptyInputSchema,
		result: Type.Object({ discussion: Type.Union([RpcReviewDiscussionSchema, Type.Null()]) }, closed),
	},
	/** The review engines extensions registered that this client may start, with their options. */
	"review.engines": { params: EmptyInputSchema, result: RpcListReviewEnginesSchema },
	/** Changed files of the snapshot captured for a running or finished review. */
	"review.files": {
		params: Type.Object({ runId }, closed),
		result: Type.Object({ runId, files: RpcReviewFileMetadataSchema }, closed),
	},
	"review.general": {
		params: Type.Object({ runId }, closed),
		result: Type.Object(RpcReviewGeneralSchema.properties, {
			...closed,
			description: "A review run's general discussion session.",
		}),
	},
	"review.result": { params: Type.Object({ runId }, closed), result: RpcReviewWorkflowResultResponseSchema },
	"review.runs": {
		params: Type.Object(
			{
				cursor: Type.Optional(Type.String()),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
			},
			closed,
		),
		result: RpcReviewWorkflowListResponseSchema,
	},
} as const satisfies Record<string, QuerySchemas>;

export type QueryName = keyof typeof QUERY_SCHEMAS;

export const QUERY_NAMES = Object.keys(QUERY_SCHEMAS) as QueryName[];

export const QueryNameSchema = stringEnum(QUERY_NAMES);

export type QueryParams<K extends QueryName> = Static<(typeof QUERY_SCHEMAS)[K]["params"]>;
export type QueryResult<K extends QueryName> = Static<(typeof QUERY_SCHEMAS)[K]["result"]>;

// ============================================================================
// Query frames
// ============================================================================

/** One frame schema per query, keyed by query name: `params` is required when the query has required parameters. */
export const QUERY_FRAME_SCHEMAS: Readonly<Record<QueryName, TObject>> = (() => {
	const frames = {} as Record<QueryName, TObject>;
	for (const name of QUERY_NAMES) {
		const params: TObject = QUERY_SCHEMAS[name].params;
		frames[name] = Type.Object(
			{
				type: Type.Literal("query"),
				queryId: RpcConversationIdentifierSchema,
				query: Type.Literal(name),
				/** The conversation a conversation-scoped query reads; the host chooses when absent. */
				conversation: Type.Optional(LogSessionIdSchema),
				params: (params.required?.length ?? 0) > 0 ? params : Type.Optional(params),
			},
			closed,
		);
	}
	return frames;
})();

/** Every query frame a client may send. */
export const QueryFrameSchema = Type.Union(QUERY_NAMES.map((name): TSchema => QUERY_FRAME_SCHEMAS[name]));

export type QueryFrame = {
	[K in QueryName]: {
		type: "query";
		queryId: string;
		query: K;
		conversation?: string;
		params?: QueryParams<K>;
	};
}[QueryName];
