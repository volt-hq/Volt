/**
 * Intents: the one namespace of client operations (RFC §6.1). Typed commands
 * and UI action ids merge into intents named after the typed commands; UI-only
 * builtins get snake_case names; extension commands, prompt templates, and
 * skills are dynamic intents named by their id prefixes.
 *
 * An intent frame is `{type: <intent name>, intentId, conversation?,
 * expectedOrdinal?, input?}`; the host answers `accepted{ordinals}` or
 * `rejected{reason}`. Input intents (`prompt`, `steer`, `follow_up`) use the
 * durable `clientMessageId` as their `intentId`; the host deduplicates other
 * intents in a per-conversation window of {@link INTENT_OUTCOME_WINDOW}
 * outcomes. Branch-fenced intents carry `expectedOrdinal`, the client's
 * position, and are rejected `stale` once the branch switched after it.
 *
 * Structural intents (`new_session`, `switch_session`, `fork`, `clone`,
 * `import_session`, `review_open_session`, `review_open_findings_chat`, and
 * `open_work` when it moves the client) answer
 * `accepted{conversation}` when they moved the client, followed by
 * `ended{moved, target}` on its subscription; their result is present only
 * when they were cancelled.
 *
 * Frame type names are reserved: no intent is named like a frame.
 */

import type { JsonValue } from "@hansjm10/volt-ai";
import { type Static, type TObject, type TSchema, type TString, type TUnion, Type } from "typebox";
import { RpcAgentOptionsModelSelectionSchema } from "./agent-options.ts";
import { LogEntryIdSchema, LogSessionIdSchema } from "./entries.ts";
import {
	EXTENSION_SETTING_NAME_PATTERN,
	EXTENSION_SETTINGS_MAX_SERIALIZED_BYTES,
	ExtensionCommandNameSchema,
	ExtensionIdSchema,
	ExtensionSettingsScopeSchema,
	ExtensionSettingsValuesSchema,
	RESERVED_EXTENSION_IDS,
} from "./extensions.ts";
import { opaque, openStringEnum, stringEnum } from "./helpers.ts";
import { HostSettingsValuesSchema, ProviderAuthMethodSchema, ScopedModelSchema } from "./host-settings.ts";
import { RpcMcpAuthResponseSchema, RpcMcpServerResponseSchema } from "./mcp.ts";
import { RpcAgentModeSchema, RpcPlanExecutionStrategySchema } from "./planning.ts";
import {
	RpcMergePullRequestRequestSchema,
	RpcMergePullRequestResponseSchema,
	RpcPreparePrReviewResponseSchema,
	RpcPrReviewPrepareRequestSchema,
} from "./pr-review.ts";
import {
	RpcClientMessageIdSchema,
	RpcConversationIdentifierSchema,
	RpcConversationInputImagesSchema,
	RpcEpochMillisecondsSchema,
	RpcQueueModeSchema,
	RpcRegisterPushTargetArgsSchema,
	RpcSafeNonNegativeIntegerSchema,
	RpcStreamingBehaviorSchema,
	RpcThinkingLevelSchema,
} from "./primitives.ts";
import { RpcReviewAcknowledgmentResponseSchema } from "./projections.ts";
import { RemoteCapabilitiesSchema } from "./remote-access.ts";
import { IrohRemoteWorkingDirectorySchema, IrohRemoteWorktreeIdSchema } from "./remote-handshake.ts";
import { RpcResetReviewDiscussionSchema, RpcStartReviewDiscussionsSchema } from "./review-discussions.ts";
import {
	RpcKeepAwakeStatusSchema,
	RpcRegisterPushTargetResponseSchema,
	RpcRelayAccessClaimSchema,
	RpcWebSearchStatusSchema,
} from "./session.ts";
import {
	RPC_CONVERSATION_INPUT_MESSAGE_MAX_UTF8_BYTES,
	RPC_GIT_CONTEXT_REF_MAX_CHARS,
	RPC_GOAL_OBJECTIVE_MAX_CHARS,
} from "./wire-limits.ts";
import { IrohRemoteWorkspaceNameSchema, IrohRemoteWorktreeSummarySchema } from "./workspace.ts";

const closed = { additionalProperties: false } as const;

/** Outcomes of non-input intents the host remembers per conversation, so a retried intent id answers the same. */
export const INTENT_OUTCOME_WINDOW = 256;

/** Most auxiliary tools a review start names. */
export const REVIEW_TOOLS_MAX = 64;
/** Longest tool name a review start names, in characters. */
export const REVIEW_TOOL_NAME_MAX_CHARS = 128;
/** Longest shell command a review's checkout setup runs, in characters. */
export const REVIEW_SETUP_COMMAND_MAX_CHARS = 10_000;
/** Longest a review's checkout setup may run, in milliseconds. */
export const REVIEW_SETUP_TIMEOUT_MAX_MS = 3_600_000;

/** Longest intent name, in characters. */
export const INTENT_NAME_MAX_CHARS = 160;

/** Id prefixes of dynamic intents: extension commands and intents, prompt templates, and skills. */
export const DYNAMIC_INTENT_PATTERN = "^(extension\\.command|extension\\.intent|prompt\\.template|skill)\\.";

/** A dynamic intent name: a dynamic prefix followed by the host-assigned id. */
export const DynamicIntentNameSchema = Type.String({
	maxLength: INTENT_NAME_MAX_CHARS,
	pattern: "^(?:extension\\.command|extension\\.intent|prompt\\.template|skill)\\.[A-Za-z0-9_.:-]+$",
	"x-volt-expected": "be a dynamic intent name",
});

/** The name an extension gives an intent it registers: the last part of `extension.intent.<manifest id>.<name>`. */
export const EXTENSION_INTENT_NAME_PATTERN = "^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$";

/** An intent an extension registered: `extension.intent.<manifest id>.<name>`. */
export const ExtensionIntentNameSchema = Type.String({
	maxLength: INTENT_NAME_MAX_CHARS,
	pattern: `^extension\\.intent\\.(?!(?:${RESERVED_EXTENSION_IDS.join("|")})\\.)[a-z0-9][a-z0-9-]{0,63}\\.[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`,
	"x-volt-expected": "be an extension intent name",
});

/** The input of an intent that takes none. */
export const EmptyInputSchema = Type.Object({}, closed);

/** The output of a structural intent that was cancelled instead of moving the client. */
export const IntentCancelledSchema = Type.Object(
	{ cancelled: Type.Literal(true) },
	{ ...closed, description: "The intent was cancelled; the client stays where it is." },
);

/**
 * The output of `review_open_findings_chat` when the device's findings chat for the review was deleted or is out of
 * its reach: the client stays where it is. The host replaces the chat only when the device names it in `replaces`.
 */
export const ReviewFindingsChatUnavailableSchema = Type.Object(
	{ unavailable: Type.Literal(true), conversation: LogSessionIdSchema },
	{
		...closed,
		description: "The device's findings chat for the review is unavailable; the client stays where it is.",
	},
);

/** The output of an intent that started a review: its `review` work item, whose id is the review's run id. */
export const ReviewStartedSchema = Type.Object({ workId: LogEntryIdSchema }, closed);

/** The output of `bash`: the command's combined output, sanitized and possibly truncated. */
export const RpcBashResultSchema = Type.Object(
	{
		/** Combined stdout + stderr output (sanitized, possibly truncated) */
		output: Type.String(),
		/** Process exit code (absent if cancelled, or if custom operations reported none) */
		exitCode: Type.Optional(Type.Number()),
		cancelled: Type.Boolean(),
		truncated: Type.Boolean(),
		/** Path to temp file containing full output (if output exceeded truncation threshold) */
		fullOutputPath: Type.Optional(Type.String()),
	},
	closed,
);

/** Queued input a client took back: its text and images. */
export const WithdrawnInputSchema = Type.Object(
	{ text: Type.String(), images: Type.Optional(RpcConversationInputImagesSchema) },
	closed,
);
export type WithdrawnInput = Static<typeof WithdrawnInputSchema>;

/** The output of `withdraw_queued` and of `abort{withdrawQueued}`: the withdrawn input, steering first, then follow-up. */
export const WithdrawnQueueSchema = Type.Object({ messages: Type.Array(WithdrawnInputSchema) }, closed);

/** Longest preview of an ambiguous input's text, in characters. */
export const AMBIGUOUS_CLIENT_INPUT_PREVIEW_MAX_CHARS = 200;

/**
 * An input whose outcome is ambiguous, by its client message id, with the
 * start of its text; the client fold's queue holds the whole text.
 */
export const AmbiguousClientInputSchema = Type.Object(
	{
		clientMessageId: RpcClientMessageIdSchema,
		preview: Type.String({ maxLength: AMBIGUOUS_CLIENT_INPUT_PREVIEW_MAX_CHARS }),
	},
	closed,
);

/** Longest host path an intent takes, in characters. */
export const HOST_PATH_MAX_CHARS = 4_096;

/** A path on the host: absolute, or relative to the conversation's cwd. */
const hostPath = Type.String({ minLength: 1, maxLength: HOST_PATH_MAX_CHARS });

/** A Git ref a new conversation's Git context compares with: no option-like leading dash, no whitespace or controls. */
const GitBaseRefSchema = Type.String({
	minLength: 1,
	maxLength: RPC_GIT_CONTEXT_REF_MAX_CHARS,
	pattern: "^[^-\\s\\u0000-\\u001f\\u007f-\\u009f][^\\s\\u0000-\\u001f\\u007f-\\u009f]*$",
	"x-volt-expected": "be a Git ref",
});

/** The output of `compact`. */
export const RpcCompactionResultSchema = Type.Object(
	{
		summary: Type.String(),
		firstKeptEntryId: Type.String(),
		tokensBefore: Type.Number(),
		/** Estimated context tokens after rebuilding from the new compaction boundary. */
		estimatedTokensAfter: Type.Optional(Type.Number()),
		details: Type.Optional(opaque<JsonValue>("extension-specific compaction data")),
	},
	closed,
);

// ============================================================================
// Input fragments
// ============================================================================

const conversationInput = {
	message: Type.String({ "x-volt-max-utf8-bytes": RPC_CONVERSATION_INPUT_MESSAGE_MAX_UTF8_BYTES }),
	images: Type.Optional(RpcConversationInputImagesSchema),
};

const planRevision = {
	planId: Type.String(),
	expectedRevision: Type.Integer({ minimum: 0 }),
};

const reviewOptions = {
	focus: Type.Optional(
		Type.String({ title: "Focus", description: "A question or an area for the review to concentrate on." }),
	),
	/** Comma-separated repository-relative globs. */
	scope: Type.Optional(
		Type.String({
			title: "Scope",
			description: "Comma-separated repository-relative globs; empty reviews every changed file.",
		}),
	),
	effort: Type.Optional(
		stringEnum(["low", "standard", "high"], {
			title: "Effort",
			description: "How much thinking the review passes use.",
			default: "standard",
		}),
	),
	includeOptional: Type.Optional(
		Type.Boolean({
			title: "Include optional findings",
			description: "Also report P3 suggestions (on unless set to false).",
			default: true,
		}),
	),
	scopeMode: Type.Optional(
		stringEnum(["incremental", "full"], {
			title: "Scope mode",
			description:
				"Incremental reviews only what changed since the previous run of the same change; full reviews all.",
			default: "incremental",
		}),
	),
	/**
	 * Auxiliary tools of the conversation the review passes may use besides
	 * their immutable snapshot tools, such as `bash`, run in a disposable
	 * checkout of the reviewed head (local clients only).
	 */
	tools: Type.Optional(
		Type.Array(Type.String({ minLength: 1, maxLength: REVIEW_TOOL_NAME_MAX_CHARS }), {
			maxItems: REVIEW_TOOLS_MAX,
			uniqueItems: true,
		}),
	),
	/**
	 * A shell command the host runs, with the user's shell, in the root of
	 * each disposable checkout the review's auxiliary tools run in before the
	 * review uses it, such as installing dependencies: a fresh checkout has
	 * none. It runs for at most `timeoutMs` (ten minutes by default). It
	 * applies with `tools` (local clients only).
	 */
	setup: Type.Optional(
		Type.Object(
			{
				command: Type.String({ minLength: 1, maxLength: REVIEW_SETUP_COMMAND_MAX_CHARS }),
				timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: REVIEW_SETUP_TIMEOUT_MAX_MS })),
			},
			closed,
		),
	),
};

/**
 * The root keyword of an intent input schema that declares a slash command's grammar. A client that fills an intent's
 * input from text (a slash command) or from a form reads it from the descriptor's `input`; a client that sends typed
 * input, or does not know the keyword, ignores it. It never affects admission.
 */
export const INTENT_COMMAND_KEYWORD = "x-volt-command";

/**
 * How an intent's input reads as a command line: `/name <keyword> [positional] [--flag value] ...`. Every field named
 * here is a property of the input schema.
 */
export interface IntentCommandHints {
	/** A leading word that selects an enum property: its values are the words, in kebab-case (`branch-uncommitted`) or as spelled. */
	readonly keyword?: {
		/** The enum property the word sets. */
		readonly field: string;
		/** Other words for a value: word to enum value. */
		readonly aliases?: Readonly<Record<string, string>>;
		/** The property the word after the keyword sets, by enum value; used when that word is not a flag. */
		readonly positional?: Readonly<Record<string, string>>;
	};
	/** Enum properties set by a bare flag per value (`--full`) instead of `--name value`. */
	readonly flagValues?: readonly string[];
	/** String properties that hold a comma-separated list: the flag repeats, and entries are trimmed and de-duplicated. */
	readonly lists?: readonly string[];
	/** The properties offered as flags and in the options form, in order. */
	readonly form?: readonly string[];
	/** Properties offered as flags only, after the form's: a flag the options form does not show. */
	readonly flags?: readonly string[];
}

/** `/review`'s grammar: `/review branch main --effort high --scope "src/**" --full`. */
const REVIEW_COMMAND = {
	keyword: {
		field: "target",
		aliases: { unstaged: "uncommitted", working: "uncommitted" },
		positional: { branch: "base", branch_uncommitted: "base", pr: "number", commit: "ref" },
	},
	flagValues: ["scopeMode"],
	lists: ["scope"],
	form: ["focus", "scope", "effort", "includeOptional", "scopeMode"],
	flags: ["engine"],
} as const satisfies IntentCommandHints;

const runId = RpcConversationIdentifierSchema;
const server = Type.String();

// ============================================================================
// Built-in intents
// ============================================================================

/** One built-in intent's input schema and, when it returns data, its output schema. */
export interface IntentSchemas {
	readonly input: TObject;
	readonly output?: TSchema;
}

/**
 * Every built-in intent, keyed by name. The host's intent registry binds
 * each one to its definition (scope, fence, remote safety, required
 * capabilities, availability).
 */
export const INTENT_SCHEMAS = {
	// Input
	prompt: {
		input: Type.Object(
			{ ...conversationInput, streamingBehavior: Type.Optional(RpcStreamingBehaviorSchema) },
			closed,
		),
	},
	steer: { input: Type.Object(conversationInput, closed) },
	follow_up: { input: Type.Object(conversationInput, closed) },

	// Run control
	/**
	 * Stop the run. With `operation`, only that operation stops: a compaction,
	 * or a tree navigation's branch summary. With `withdrawQueued`, the queued
	 * input is taken back first instead of delivered after the stop. An active
	 * goal stops too, except with `operation: "navigation"`.
	 */
	abort: {
		input: Type.Object(
			{
				withdrawQueued: Type.Optional(Type.Boolean()),
				operation: Type.Optional(stringEnum(["compaction", "navigation"])),
			},
			closed,
		),
		/** Present with `withdrawQueued`. */
		output: WithdrawnQueueSchema,
	},
	/**
	 * Take the queued steering and follow-up input back, without stopping the
	 * run. With `clientMessageId`, only that input: the others stay queued in
	 * their order, and an id that names no input a client has waiting is
	 * rejected `unavailable`. A remote client must name one.
	 */
	withdraw_queued: {
		input: Type.Object({ clientMessageId: Type.Optional(RpcClientMessageIdSchema) }, closed),
		output: WithdrawnQueueSchema,
	},
	/**
	 * Discard an input whose outcome is ambiguous: its dispatch started and the
	 * host was lost before recording an outcome. It fails without being sent
	 * again, and the queued input it held back replays in order. `blocker`
	 * names the next ambiguous input, if one remains.
	 */
	discard_client_input: {
		input: Type.Object({ clientMessageId: RpcClientMessageIdSchema }, closed),
		output: Type.Object({ blocker: Type.Optional(AmbiguousClientInputSchema) }, closed),
	},
	abort_retry: { input: EmptyInputSchema },
	/**
	 * Run a user shell command on the host (`excludeFromContext`: the model
	 * never sees its output). Extensions' `user_bash` hooks see it first; the
	 * live `bash` value shows it until its entry commits.
	 */
	bash: {
		input: Type.Object({ command: Type.String(), excludeFromContext: Type.Optional(Type.Boolean()) }, closed),
		output: RpcBashResultSchema,
	},
	abort_bash: { input: EmptyInputSchema },
	compact: {
		input: Type.Object({ customInstructions: Type.Optional(Type.String()) }, closed),
		output: RpcCompactionResultSchema,
	},

	// Conversation settings (entries)
	/** `source: "cycle"` steps through the cycle scope, as a client's model-cycle key does; extensions see it on `model_select`. */
	set_model: {
		input: Type.Object(
			{ ...RpcAgentOptionsModelSelectionSchema.properties, source: Type.Optional(stringEnum(["set", "cycle"])) },
			closed,
		),
	},
	set_thinking_level: {
		input: Type.Object(
			{ level: RpcThinkingLevelSchema },
			{ ...closed, description: "The thinking level for the conversation's branch." },
		),
	},
	set_fast_mode: { input: Type.Object({ enabled: Type.Boolean() }, closed) },
	/** `sessionId` names another stored session of the host to rename. */
	set_session_name: {
		input: Type.Object({ name: Type.String(), sessionId: Type.Optional(LogSessionIdSchema) }, closed),
	},

	// Agent mode, plans, and goals
	set_agent_mode: { input: Type.Object({ mode: RpcAgentModeSchema }, closed) },
	plan_execute: {
		input: Type.Object({ ...planRevision, strategy: RpcPlanExecutionStrategySchema }, closed),
		output: Type.Object({ started: Type.Boolean() }, closed),
	},
	plan_change: { input: Type.Object(planRevision, closed) },
	plan_discard: { input: Type.Object(planRevision, closed) },
	/** Work on `objective`, turn after turn, until the goal ends or is stopped; without one, resume the last goal. */
	start_goal: {
		input: Type.Object(
			{
				objective: Type.Optional(
					Type.String({
						minLength: 1,
						maxLength: RPC_GOAL_OBJECTIVE_MAX_CHARS,
						"x-volt-expected": `have 1 to ${RPC_GOAL_OBJECTIVE_MAX_CHARS} characters`,
					}),
				),
			},
			closed,
		),
	},

	// Structural
	/**
	 * `cwd` starts the session in another existing directory, such as a
	 * worktree; `workspaceName` and `baseRef` name its workspace and the ref
	 * its Git context compares with.
	 */
	new_session: {
		input: Type.Object(
			{
				parentSessionId: Type.Optional(LogSessionIdSchema),
				preserveReviewRunId: Type.Optional(runId),
				replaceReviewGeneral: Type.Optional(Type.Boolean()),
				cwd: Type.Optional(hostPath),
				workspaceName: Type.Optional(IrohRemoteWorkspaceNameSchema),
				baseRef: Type.Optional(GitBaseRefSchema),
			},
			{
				...closed,
				anyOf: [{ properties: { replaceReviewGeneral: { const: false } } }, { required: ["preserveReviewRunId"] }],
			},
		),
		output: IntentCancelledSchema,
	},
	/**
	 * A session whose stored cwd is gone is rejected `unavailable`; `cwdOverride`
	 * runs it in another directory, which the store does not keep.
	 */
	switch_session: {
		input: Type.Object({ sessionId: LogSessionIdSchema, cwdOverride: Type.Optional(hostPath) }, closed),
		output: IntentCancelledSchema,
	},
	fork: {
		input: Type.Object({ entryId: LogEntryIdSchema }, closed),
		/** Not cancelled: the text of the message the fork was taken before, for the editor. */
		output: Type.Union([IntentCancelledSchema, Type.Object({ text: Type.String() }, closed)]),
	},
	clone: { input: EmptyInputSchema, output: IntentCancelledSchema },
	/**
	 * Import a JSONL session file as a new conversation. A file whose cwd is
	 * gone is rejected `unavailable`; `cwdOverride` runs it in another directory.
	 */
	import_session: {
		input: Type.Object({ path: hostPath, cwdOverride: Type.Optional(hostPath) }, closed),
		output: IntentCancelledSchema,
	},
	export_html: {
		input: Type.Object({ outputPath: Type.Optional(Type.String()) }, closed),
		output: Type.Object({ path: Type.String({ minLength: 1 }) }, closed),
	},
	/** Write the active branch as a JSONL session file. */
	export_jsonl: {
		input: Type.Object({ outputPath: Type.Optional(hostPath) }, closed),
		output: Type.Object({ path: Type.String({ minLength: 1 }) }, closed),
	},
	/**
	 * Delete a stored session of the conversation's workspace that no
	 * conversation has open. A recovery snapshot is written first; `trashed`
	 * says whether it went to the system trash.
	 */
	delete_session: {
		input: Type.Object({ sessionId: LogSessionIdSchema }, closed),
		output: Type.Object({ trashed: Type.Boolean() }, closed),
	},

	// Branches, labels, and resources
	/**
	 * Move the active branch to an entry; with `summarize`, the branch left
	 * behind is summarized first. Before a user message, the branch moves to
	 * its parent and `editorText` is its text. `aborted`: the summary was
	 * stopped (`abort{operation: "navigation"}`); `cancelled`: an extension
	 * cancelled the move.
	 */
	navigate_tree: {
		input: Type.Object(
			{
				entryId: LogEntryIdSchema,
				summarize: Type.Optional(Type.Boolean()),
				customInstructions: Type.Optional(Type.String()),
				replaceInstructions: Type.Optional(Type.Boolean()),
				label: Type.Optional(Type.String({ maxLength: 1_024 })),
			},
			closed,
		),
		output: Type.Object(
			{
				cancelled: Type.Boolean(),
				aborted: Type.Optional(Type.Boolean()),
				editorText: Type.Optional(Type.String()),
			},
			closed,
		),
	},
	/** Bookmark an entry; `null` removes its label. */
	set_label: {
		input: Type.Object(
			{
				entryId: LogEntryIdSchema,
				label: Type.Union([Type.String({ minLength: 1, maxLength: 1_024 }), Type.Null()]),
			},
			closed,
		),
	},
	/** Reload the conversation's extensions, skills, prompts, themes, and settings, while it is idle. */
	reload: { input: EmptyInputSchema },

	// Work (RFC §7): work items of the conversation, by work id
	/** Cancel open work; rejected `not_allowed` when its kind is not cancellable. */
	cancel_work: { input: Type.Object({ workId: LogEntryIdSchema }, closed) },
	/**
	 * Open the conversation work runs in or produced: a subagent's child, which
	 * the result names for the client to subscribe to, or a conversation the
	 * client moves to (`accepted{conversation}`, then `ended{moved}`).
	 */
	open_work: {
		input: Type.Object({ workId: LogEntryIdSchema }, closed),
		output: Type.Union([IntentCancelledSchema, Type.Object({ conversation: LogSessionIdSchema }, closed)]),
	},
	/** Continue suspended work: open work of a resumable kind that no executor runs since a restart. */
	resume_work: { input: Type.Object({ workId: LogEntryIdSchema }, closed) },
	/** Start a subagent: the work item that runs it and the child conversation to subscribe to. */
	start_subagent: {
		input: Type.Object(
			{
				agent: Type.String({ minLength: 1 }),
				prompt: Type.String({ "x-volt-max-utf8-bytes": RPC_CONVERSATION_INPUT_MESSAGE_MAX_UTF8_BYTES }),
			},
			closed,
		),
		output: Type.Object({ workId: LogEntryIdSchema, conversation: LogSessionIdSchema }, closed),
	},

	// Review
	/**
	 * Start a review of `target`. `base` applies to a branch review (`branch`, or `branch_uncommitted`, which also
	 * reviews the uncommitted changes), `number` and `url` to a pull request review, and `ref` (required) to a
	 * commit review; a field of another target is rejected `invalid_input`.
	 */
	review: {
		input: Type.Object(
			{
				target: stringEnum(["uncommitted", "branch", "branch_uncommitted", "pr", "commit"], {
					title: "Target",
					description: "What to review.",
				}),
				base: Type.Optional(Type.String({ title: "Base branch" })),
				number: Type.Optional(Type.String({ title: "Pull request number" })),
				/**
				 * The pull request a local client picked, by its URL, such as its
				 * current branch's (the `url` completions): the review fails unless
				 * the code host resolves the same one.
				 */
				url: Type.Optional(
					Type.String({ title: "Pull request URL", minLength: 1, maxLength: 2_000, pattern: "^https://\\S+$" }),
				),
				ref: Type.Optional(Type.String({ title: "Commit", minLength: 1 })),
				/**
				 * The review engine: `standard` (the default), the host's own pipeline, or an extension's engine by its
				 * id, `ext:<extension id>/<engine name>`. The host refuses an engine it does not have.
				 */
				engine: Type.Optional(
					Type.String({
						title: "Engine",
						description: "The review engine: standard (the default) or an extension's engine by id.",
						minLength: 1,
						maxLength: 160,
					}),
				),
				/**
				 * The engine's own options by parameter name. The host refuses a name the engine does not declare and
				 * a value that is not valid for it; an option only a local client may set is refused from a remote one.
				 */
				engineParams: Type.Optional(
					Type.Record(
						Type.String({ pattern: EXTENSION_SETTING_NAME_PATTERN }),
						Type.Union([Type.String(), Type.Boolean(), Type.Integer()]),
						{
							...closed,
							title: "Engine options",
							description: "The engine's own options, by parameter name.",
							maxProperties: 64,
							"x-volt-max-serialized-bytes": EXTENSION_SETTINGS_MAX_SERIALIZED_BYTES,
						},
					),
				),
				...reviewOptions,
			},
			{ ...closed, [INTENT_COMMAND_KEYWORD]: REVIEW_COMMAND },
		),
		output: ReviewStartedSchema,
	},
	review_rerun: {
		input: Type.Object({ runId, mode: Type.Optional(stringEnum(["incremental", "full"])) }, closed),
		output: ReviewStartedSchema,
	},
	review_open_session: {
		input: Type.Object(
			{ runId, findingIds: Type.Optional(Type.Array(RpcConversationIdentifierSchema, { maxItems: 50 })) },
			closed,
		),
		output: IntentCancelledSchema,
	},
	/**
	 * Open the paired device's one chat with all of a durable review's findings, creating it the first time. Every
	 * later call, with any intent id and after a host restart, moves the client to that same conversation without
	 * seeding it again or starting a turn. The chat belongs to the device's pairing, its workspace, and the review's
	 * canonical run; the run's General and its finding discussions stay apart from it. A chat that was deleted or is
	 * out of reach answers `{unavailable: true, conversation}`, and is replaced only when the device names it: with
	 * `replaces: conversation`, the host creates a new chat in its place, if the device's chat is still that one and
	 * still unavailable. Otherwise `replaces` changes nothing, and the intent opens the chat the device has now. The
	 * replaced chat is never deleted. Only paired devices have findings chats.
	 */
	review_open_findings_chat: {
		input: Type.Object({ runId, replaces: Type.Optional(LogSessionIdSchema) }, closed),
		output: Type.Union([IntentCancelledSchema, ReviewFindingsChatUnavailableSchema]),
	},
	review_acknowledge: { input: Type.Object({ runId }, closed), output: RpcReviewAcknowledgmentResponseSchema },
	review_record_finding_outcome: {
		input: Type.Object(
			{
				runId,
				findingId: RpcConversationIdentifierSchema,
				status: stringEnum(["accepted", "fixed", "dismissed"]),
				reason: Type.Optional(stringEnum(["false_positive", "intentional", "not_actionable", "other"])),
				note: Type.Optional(Type.String({ maxLength: 2_000 })),
			},
			closed,
		),
		output: Type.Object(
			{
				runId,
				findingId: RpcConversationIdentifierSchema,
				status: stringEnum(["accepted", "fixed", "dismissed"]),
				reason: Type.Optional(stringEnum(["false_positive", "intentional", "not_actionable", "other"])),
				note: Type.Optional(Type.String()),
				createdAt: RpcEpochMillisecondsSchema,
			},
			closed,
		),
	},
	review_publish: {
		input: Type.Object({ runId, confirmed: Type.Literal(true) }, closed),
		output: Type.Object(
			{
				reviewId: Type.Optional(Type.Integer({ minimum: 1 })),
				url: Type.Optional(Type.String()),
				inlineFindingIds: Type.Array(Type.String()),
				summaryOnlyFindingIds: Type.Array(Type.String()),
			},
			closed,
		),
	},
	review_export_feedback: {
		input: Type.Object({ path: Type.Optional(Type.String()) }, closed),
		/** `path` is present when the outcomes were written to a file. */
		output: Type.Object(
			{
				schemaVersion: Type.Literal(1),
				exportedAt: Type.String(),
				outcomes: Type.Array(Type.Record(Type.String(), Type.Unknown())),
				path: Type.Optional(Type.String()),
			},
			closed,
		),
	},
	review_start_discussions: {
		input: Type.Object(
			{
				runId,
				findingIds: Type.Array(RpcConversationIdentifierSchema, { minItems: 1, maxItems: 50, uniqueItems: true }),
				requestId: RpcConversationIdentifierSchema,
				/**
				 * What each discussion is asked. `analysis`, the default, explains the finding in a new
				 * discussion's first turn and asks nothing of an existing one. `fix` asks for an implemented and
				 * verified fix: as a new discussion's first turn, or as the next input of an existing one.
				 */
				request: Type.Optional(stringEnum(["analysis", "fix"])),
				discussionConfiguration: Type.Optional(
					Type.Object(
						{
							model: Type.Optional(RpcAgentOptionsModelSelectionSchema),
							thinkingLevel: Type.Optional(RpcThinkingLevelSchema),
						},
						closed,
					),
				),
			},
			closed,
		),
		output: RpcStartReviewDiscussionsSchema,
	},
	review_reset_discussion: {
		input: Type.Object(
			{
				discussionId: RpcConversationIdentifierSchema,
				expectedSessionId: RpcConversationIdentifierSchema,
				requestId: RpcConversationIdentifierSchema,
			},
			closed,
		),
		output: RpcResetReviewDiscussionSchema,
	},

	// Extensions (RFC §8.2), by manifest id
	/** Enable or disable an extension in a settings scope; open conversations load or unload it at once. */
	set_extension_enabled: {
		input: Type.Object(
			{ id: ExtensionIdSchema, enabled: Type.Boolean(), scope: ExtensionSettingsScopeSchema },
			closed,
		),
	},
	/** Replace an extension's settings in a scope; settings left out fall back to the other scope or the default. */
	set_extension_settings: {
		input: Type.Object(
			{ id: ExtensionIdSchema, scope: ExtensionSettingsScopeSchema, values: ExtensionSettingsValuesSchema },
			closed,
		),
	},
	/**
	 * Replace which of an extension's commands paired remote devices may invoke though it does not mark them
	 * remote-safe, in the user's global settings; local clients only.
	 */
	set_extension_remote_commands: {
		input: Type.Object(
			{ id: ExtensionIdSchema, commands: Type.Array(ExtensionCommandNameSchema, { maxItems: 200 }) },
			closed,
		),
	},

	// Host settings
	set_default_model: { input: Type.Object(RpcAgentOptionsModelSelectionSchema.properties, closed) },
	set_default_thinking_level: {
		input: Type.Object(
			{ level: RpcThinkingLevelSchema },
			{ ...closed, description: "The default thinking level for new conversations." },
		),
	},
	set_steering_mode: { input: Type.Object({ mode: RpcQueueModeSchema }, closed) },
	set_follow_up_mode: { input: Type.Object({ mode: RpcQueueModeSchema }, closed) },
	set_auto_retry: { input: Type.Object({ enabled: Type.Boolean() }, closed) },
	/**
	 * `provider`, `modelId`, and `expectedProfile` name the model and settings
	 * profile the client saw; the host rejects the change when they moved.
	 */
	set_auto_compaction: {
		input: Type.Object(
			{
				enabled: Type.Boolean(),
				provider: Type.Optional(Type.String()),
				modelId: Type.Optional(Type.String()),
				expectedProfile: Type.Optional(Type.String()),
			},
			closed,
		),
	},
	/** `tokens` 0 uses the context-limit default. */
	set_compaction_threshold: {
		input: Type.Object(
			{
				tokens: Type.Integer({ minimum: 0 }),
				provider: Type.String(),
				modelId: Type.String(),
				expectedProfile: Type.String(),
			},
			closed,
		),
	},
	set_keep_awake: { input: Type.Object({ enabled: Type.Boolean() }, closed), output: RpcKeepAwakeStatusSchema },
	/** `null` or absent removes the stored key. */
	set_web_search_key: {
		input: Type.Object({ apiKey: Type.Optional(Type.Union([Type.String(), Type.Null()])) }, closed),
		output: RpcWebSearchStatusSchema,
	},
	upload_device_logs: {
		input: Type.Object({ fileName: Type.Optional(Type.String()), content: Type.String() }, closed),
		output: Type.Object({ path: Type.String(), byteCount: Type.Integer({ minimum: 0 }) }, closed),
	},
	/** Change settings the host reads; the conversation applies them at once. */
	set_settings: { input: HostSettingsValuesSchema },
	/**
	 * Switch the settings profile, with `create` making a global one of that
	 * name first: the conversation reloads its resources and extensions, then
	 * takes the profile's model scope and default model. `warnings` say what of
	 * the profile could not apply.
	 */
	set_profile: {
		input: Type.Object(
			{ name: Type.String({ minLength: 1, maxLength: 128, pattern: "\\S" }), create: Type.Optional(Type.Boolean()) },
			closed,
		),
		output: Type.Object(
			{ profile: Type.String(), created: Type.Boolean(), warnings: Type.Array(Type.String()) },
			closed,
		),
	},
	/**
	 * The models the conversation's model-cycle control steps through, in
	 * order; none for every available model. `persist` saves them as the
	 * settings' `enabledModels`.
	 */
	set_model_scope: {
		input: Type.Object(
			{ models: Type.Array(ScopedModelSchema, { maxItems: 512 }), persist: Type.Optional(Type.Boolean()) },
			closed,
		),
	},

	// Language servers
	/** Stop every running language server, shared ones included; they start again on next use. */
	"lsp.restart": { input: EmptyInputSchema, output: Type.Object({ stopped: Type.Integer({ minimum: 0 }) }, closed) },
	/** Trace language server traffic to `path` (relative to the conversation's cwd), or stop tracing with null. */
	"lsp.set_trace": {
		input: Type.Object({ path: Type.Union([Type.String({ minLength: 1 }), Type.Null()]) }, closed),
		output: Type.Object({ traceFile: Type.Optional(Type.String()) }, closed),
	},

	// Provider credentials
	/**
	 * Sign in to a provider. The host runs the provider's login and asks only
	 * the invoking client: `provider_auth` while a sign-in page or device code
	 * waits, and `input` requests (`secret` for an API key). Not cancelled: the
	 * model the conversation selected when it had none, and what kept it from
	 * selecting one.
	 */
	"auth.login": {
		input: Type.Object({ provider: Type.String({ minLength: 1 }), method: ProviderAuthMethodSchema }, closed),
		output: Type.Union([
			IntentCancelledSchema,
			Type.Object(
				{
					model: Type.Optional(Type.Object(RpcAgentOptionsModelSelectionSchema.properties, closed)),
					warning: Type.Optional(Type.String()),
				},
				closed,
			),
		]),
	},
	/** Remove a provider's stored credentials; environment variables and `models.json` stay. */
	"auth.logout": {
		input: Type.Object({ provider: Type.String({ minLength: 1 }) }, closed),
		output: Type.Object({ removed: ProviderAuthMethodSchema }, closed),
	},

	// MCP servers
	"mcp.connect": { input: Type.Object({ server }, closed), output: RpcMcpServerResponseSchema },
	"mcp.disconnect": { input: Type.Object({ server }, closed), output: RpcMcpServerResponseSchema },
	"mcp.refresh": { input: Type.Object({ server }, closed), output: RpcMcpServerResponseSchema },
	"mcp.set_enabled": {
		input: Type.Object({ server, enabled: Type.Boolean() }, closed),
		output: RpcMcpServerResponseSchema,
	},
	"mcp.auth_start_device": { input: Type.Object({ server }, closed), output: RpcMcpAuthResponseSchema },
	"mcp.auth_start_browser": {
		input: Type.Object({ server, redirectUrl: Type.Optional(Type.String()) }, closed),
		output: RpcMcpAuthResponseSchema,
	},
	"mcp.auth_complete": {
		input: Type.Object(
			{
				server,
				redirectUrl: Type.String(),
				code: Type.String(),
				state: Type.Optional(Type.String()),
				/** The callback's `iss`: the authorization server that answered. Required when that server announces it. */
				iss: Type.Optional(Type.String()),
			},
			closed,
		),
		output: RpcMcpAuthResponseSchema,
	},
	"mcp.auth_poll": { input: Type.Object({ server }, closed), output: RpcMcpAuthResponseSchema },
	"mcp.auth_cancel": { input: Type.Object({ server }, closed), output: RpcMcpAuthResponseSchema },
	"mcp.logout": { input: Type.Object({ server }, closed), output: RpcMcpAuthResponseSchema },

	// Push targets and the connection's workspace. Workspace-scoped intents act
	// on the workspace the connection is bound to; none carries a host path.
	register_push_target: { input: RpcRegisterPushTargetArgsSchema, output: RpcRegisterPushTargetResponseSchema },
	/**
	 * Enroll the requesting device in the host's managed relay: the host creates
	 * a credential claim for that device, which the device approves at the
	 * credential service. Asking again while that claim is pending answers the
	 * same claim; asking after enrollment replaces the device's relay access.
	 */
	request_relay_access: { input: EmptyInputSchema, output: RpcRelayAccessClaimSchema },
	/** `workspaceName` confirms the workspace to unregister: the connection's own. */
	unregister_workspace: {
		input: Type.Object({ workspaceName: IrohRemoteWorkspaceNameSchema }, closed),
		output: Type.Object({ workspaceName: IrohRemoteWorkspaceNameSchema, unregistered: Type.Literal(true) }, closed),
	},
	create_worktree: {
		input: Type.Object(
			{
				worktreeName: Type.Optional(IrohRemoteWorktreeIdSchema),
				branch: Type.Optional(Type.String()),
				baseRef: Type.Optional(Type.String()),
				workingDirectory: Type.Optional(IrohRemoteWorkingDirectorySchema),
			},
			closed,
		),
		output: Type.Object({ worktree: IrohRemoteWorktreeSummarySchema }, closed),
	},
	/** `force` removes a worktree with uncommitted or unmerged work: the user's explicit destructive choice. */
	remove_worktree: {
		input: Type.Object({ worktreeId: IrohRemoteWorktreeIdSchema, force: Type.Optional(Type.Boolean()) }, closed),
		output: Type.Object(
			{
				worktreeId: IrohRemoteWorktreeIdSchema,
				removed: Type.Literal(true),
				stoppedRuntimeCount: Type.Integer({ minimum: 0 }),
				closedStreamCount: Type.Integer({ minimum: 0 }),
			},
			closed,
		),
	},
	/** Prepare an isolated worktree session for reviewing a pull request. */
	prepare_pr_review: { input: RpcPrReviewPrepareRequestSchema, output: RpcPreparePrReviewResponseSchema },
	/**
	 * Merge an open pull request through the host's code-host sign-in, only while it is on the head commit the
	 * client names; a rejection's message is one of `RPC_PULL_REQUEST_MERGE_ERROR_CODES`.
	 */
	merge_pull_request: { input: RpcMergePullRequestRequestSchema, output: RpcMergePullRequestResponseSchema },
} as const satisfies Record<string, IntentSchemas>;

export type BuiltinIntentName = keyof typeof INTENT_SCHEMAS;

export const BUILTIN_INTENT_NAMES = Object.keys(INTENT_SCHEMAS) as BuiltinIntentName[];

/** Intents whose `intentId` is the input's durable `clientMessageId`. */
export const INPUT_INTENT_NAMES = ["prompt", "steer", "follow_up"] as const satisfies readonly BuiltinIntentName[];

export type IntentInput<K extends BuiltinIntentName> = Static<(typeof INTENT_SCHEMAS)[K]["input"]>;

export type IntentOutput<K extends BuiltinIntentName> = (typeof INTENT_SCHEMAS)[K] extends {
	readonly output: infer O extends TSchema;
}
	? Static<O>
	: never;

/** A built-in intent name. */
export const BuiltinIntentNameSchema = stringEnum(BUILTIN_INTENT_NAMES);

/** The shape of a built-in intent name: dot-separated lowercase segments. */
const BUILTIN_INTENT_NAME_PATTERN = "^[a-z][a-z0-9_]*(?:\\.[a-z][a-z0-9_]*)*$";

/**
 * Any intent name: a built-in name or a dynamic one. Built-in names are a
 * pattern, not the `BuiltinIntentName` enum, so a host may add intents; a
 * client hides an intent it does not know.
 */
export const IntentNameSchema = Type.Union([
	Type.String({ maxLength: INTENT_NAME_MAX_CHARS, pattern: BUILTIN_INTENT_NAME_PATTERN }),
	DynamicIntentNameSchema,
]);
export type IntentName = BuiltinIntentName | (string & {});

/** Arguments to an extension command, prompt template, or skill. */
export const DynamicIntentInputSchema = Type.Object(
	{
		/** The raw argument text after the command name. */
		arguments: Type.Optional(Type.String()),
		/** How the resulting prompt is delivered while the agent is busy. */
		streamingBehavior: Type.Optional(RpcStreamingBehaviorSchema),
	},
	closed,
);

// ============================================================================
// Intent frames
// ============================================================================

/** An intent frame: `input` is required when the intent's input has required fields. */
function intentFrameSchema(type: TSchema, input: TObject, intentId: TString): TObject {
	return Type.Object(
		{
			type,
			intentId,
			/** The conversation the intent targets; the host chooses when absent. */
			conversation: Type.Optional(LogSessionIdSchema),
			/** The client's position, for branch-fenced intents. */
			expectedOrdinal: Type.Optional(RpcSafeNonNegativeIntegerSchema),
			input: (input.required?.length ?? 0) > 0 ? input : Type.Optional(input),
		},
		closed,
	);
}

/** One frame schema per built-in intent, keyed by intent name. */
export const INTENT_FRAME_SCHEMAS: Readonly<Record<BuiltinIntentName, TObject>> = (() => {
	const inputIntents: readonly string[] = INPUT_INTENT_NAMES;
	const frames = {} as Record<BuiltinIntentName, TObject>;
	for (const name of BUILTIN_INTENT_NAMES) {
		const intentId = inputIntents.includes(name) ? RpcClientMessageIdSchema : RpcConversationIdentifierSchema;
		frames[name] = intentFrameSchema(Type.Literal(name), INTENT_SCHEMAS[name].input, intentId);
	}
	return frames;
})();

/** The frame of an extension command, prompt template, or skill: a dynamic intent that sends a prompt. */
export const DynamicIntentFrameSchema = intentFrameSchema(
	Type.String({
		maxLength: INTENT_NAME_MAX_CHARS,
		pattern: "^(?:extension\\.command|prompt\\.template|skill)\\.[A-Za-z0-9_.:-]+$",
		"x-volt-expected": "be the name of an extension command, prompt template, or skill",
	}),
	DynamicIntentInputSchema,
	RpcConversationIdentifierSchema,
);

/**
 * The input of an extension intent: a JSON object the host validates against
 * the input schema the extension registered, which its descriptor carries.
 */
export const ExtensionIntentInputSchema = Type.Record(Type.String(), Type.Unknown());

/** The frame of an intent an extension registered. */
export const ExtensionIntentFrameSchema = Type.Object(
	{
		type: ExtensionIntentNameSchema,
		intentId: RpcConversationIdentifierSchema,
		conversation: Type.Optional(LogSessionIdSchema),
		expectedOrdinal: Type.Optional(RpcSafeNonNegativeIntegerSchema),
		input: Type.Optional(ExtensionIntentInputSchema),
	},
	closed,
);

/** Every intent frame a client may send. */
export const IntentFrameSchema: TUnion<TSchema[]> = Type.Union([
	...BUILTIN_INTENT_NAMES.map((name): TSchema => INTENT_FRAME_SCHEMAS[name]),
	DynamicIntentFrameSchema,
	ExtensionIntentFrameSchema,
]);

export interface IntentFrameEnvelope {
	intentId: string;
	conversation?: string;
	expectedOrdinal?: number;
}

export type IntentFrame =
	| {
			[K in BuiltinIntentName]: IntentFrameEnvelope & { type: K; input?: IntentInput<K> };
	  }[BuiltinIntentName]
	| (IntentFrameEnvelope & { type: string; input?: Static<typeof DynamicIntentInputSchema> })
	| (IntentFrameEnvelope & { type: string; input?: Static<typeof ExtensionIntentInputSchema> });

// ============================================================================
// Descriptors
// ============================================================================

/**
 * Where an intent comes from: built in, or an extension command, prompt
 * template, skill, or package. Open: a client hides an intent whose source it
 * does not know.
 */
export const IntentSourceSchema = openStringEnum(["builtin", "extension", "prompt", "skill", "package"]);

/** One choice for an intent's state or an input completion. */
export const IntentOptionSchema = Type.Object(
	{
		value: Type.String(),
		label: Type.Optional(Type.String()),
		description: Type.Optional(Type.String()),
	},
	closed,
);
export type IntentOption = Static<typeof IntentOptionSchema>;

/** The current value an intent sets, such as a toggle's state or a picker's selection. */
export const IntentStateValueSchema = Type.Object(
	{
		type: openStringEnum(["boolean", "string", "enum", "integer"]),
		value: Type.Union([Type.String(), Type.Number(), Type.Boolean(), Type.Null()]),
		label: Type.Optional(Type.String()),
		options: Type.Optional(Type.Array(IntentOptionSchema)),
	},
	closed,
);
export type IntentStateValue = Static<typeof IntentStateValueSchema>;

/** How a client may present an intent. Clients ignore kinds they do not know. */
export const IntentPresentationSchema = Type.Object(
	{
		kind: openStringEnum(["card", "button", "toggle", "picker", "palette", "detail", "hidden"]),
		group: Type.Optional(Type.String()),
		priority: Type.Optional(Type.Number()),
		icon: Type.Optional(Type.String()),
	},
	closed,
);
export type IntentPresentation = Static<typeof IntentPresentationSchema>;

/** The slash command that invokes an intent in a text client. */
export const IntentSlashAliasSchema = Type.Object(
	{ name: Type.String(), example: Type.Optional(Type.String()) },
	closed,
);
export type IntentSlashAlias = Static<typeof IntentSlashAliasSchema>;

/** How a client groups an intent. Open: a client hides an intent whose category it does not know. */
export const IntentCategorySchema = openStringEnum([
	"session",
	"model",
	"context",
	"review",
	"mcp",
	"host",
	"extension",
	"prompt",
	"skill",
	"advanced",
]);

/** `conversation` intents act on one conversation; `host` intents on the host. */
export const IntentScopeSchema = stringEnum(["conversation", "host"]);

/**
 * `branch` intents depend on the branch the client saw: the host rejects them
 * `stale` when the branch switched after their `expectedOrdinal`.
 */
export const IntentFenceSchema = stringEnum(["none", "branch"]);

/** While the conversation is busy: `reject` it, `run` it at once, or `queue` its prompt. */
export const IntentWhileBusySchema = stringEnum(["reject", "run", "queue"]);

/**
 * What a client knows about one intent: its definition without the host's
 * implementation, plus its availability and state for the queried
 * conversation. The live `intents` value updates availability and state.
 */
export const IntentDescriptorSchema = Type.Object(
	{
		name: IntentNameSchema,
		label: Type.String(),
		description: Type.Optional(Type.String()),
		category: IntentCategorySchema,
		source: IntentSourceSchema,
		sourceLabel: Type.Optional(Type.String()),
		scope: IntentScopeSchema,
		input: opaque<Record<string, unknown>>("JSON Schema of the intent's input"),
		output: Type.Optional(opaque<Record<string, unknown>>("JSON Schema of the intent's result")),
		fence: IntentFenceSchema,
		/** Whether remote profiles may invoke it at all. */
		remote: stringEnum(["safe", "unsafe"]),
		/** The remote capabilities an invocation needs. */
		requires: RemoteCapabilitiesSchema,
		whileBusy: IntentWhileBusySchema,
		/** Present when a client confirms with the user before sending. */
		confirm: Type.Optional(
			Type.Object({ message: Type.Optional(Type.String()), destructive: Type.Optional(Type.Boolean()) }, closed),
		),
		presentation: Type.Optional(IntentPresentationSchema),
		slash: Type.Optional(IntentSlashAliasSchema),
		/** Input fields the `intent_completions` query completes. */
		completions: Type.Optional(Type.Array(Type.String())),
		enabled: Type.Boolean(),
		reason: Type.Optional(Type.String()),
		state: Type.Optional(IntentStateValueSchema),
	},
	closed,
);
export type IntentDescriptor = Static<typeof IntentDescriptorSchema>;

/** One intent's current availability and state, as the live `intents` value carries it. */
export const IntentAvailabilitySchema = Type.Object(
	{
		name: IntentNameSchema,
		enabled: Type.Boolean(),
		reason: Type.Optional(Type.String()),
		state: Type.Optional(IntentStateValueSchema),
	},
	closed,
);
export type IntentAvailability = Static<typeof IntentAvailabilitySchema>;
