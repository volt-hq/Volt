/**
 * Projected entries: the log entries a subscription streams (RFC §6.1).
 *
 * A profile projects each committed core entry to at most one
 * {@link ProjectedEntry}: `{ordinal, id, parentId, type, timestamp, payload?,
 * view?}`. The ordinal is the entry's log ordinal; entries a profile hides
 * leave gaps. `parentId` names the nearest ancestor the profile projects, so a
 * client's tree never points at a hidden entry. Product entry types are host
 * records and are never projected; an entry's visibility follows from its core
 * type.
 *
 * `payload` is the entry's payload as the profile redacts it; the local
 * profile sends it whole. `view` is the transcript item of a message-like
 * entry (messages, custom messages, compactions, branch summaries); the remote
 * profile sends message-like entries as `view` only.
 */

import { StopReasonSchema } from "@hansjm10/volt-ai/schemas";
import {
	type Static,
	type TLiteral,
	type TNull,
	type TObject,
	type TOptional,
	type TSchema,
	type TUnion,
	type TUnsafe,
	Type,
} from "typebox";
import {
	CORE_LOG_ENTRY_TYPES,
	type CoreLogEntryTypeName,
	LogEntryIdSchema,
	LogEntryOrdinalSchema,
	LogEntryTimestampSchema,
	LogMessageSchema,
} from "./entries.ts";
import { stringEnum } from "./helpers.ts";
import { MessagePresentationSchema, ToolPresentationSchema } from "./presentation.ts";
import { RpcClientMessageIdSchema, RpcSafeNonNegativeIntegerSchema } from "./primitives.ts";

const closed = { additionalProperties: false } as const;

// ============================================================================
// Transcript item
// ============================================================================

/** Final image metadata follows the result's image blocks in order. Bytes stay in those blocks. */
export const FINAL_IMAGE_COUNT_MAX = 5;
export const FINAL_IMAGE_CAPTION_MAX = 256;
export const FinalImageSchema = Type.Object(
	{
		caption: Type.Optional(
			Type.String({
				description: "Short, single-line caption for this image",
				maxLength: FINAL_IMAGE_CAPTION_MAX,
				// Bound Unicode scalars even in validators that count grapheme clusters for maxLength.
				pattern: `^[^\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029\\ud800-\\udfff]{0,${FINAL_IMAGE_CAPTION_MAX}}$`,
			}),
		),
	},
	closed,
);
export const FinalImagesSchema = Type.Array(FinalImageSchema, { minItems: 1, maxItems: FINAL_IMAGE_COUNT_MAX });

/** One text or thinking block of an assistant transcript item, bounded by the profile. */
export const TranscriptAssistantPartSchema = Type.Union([
	Type.Object({ type: Type.Literal("text"), text: Type.String(), truncated: Type.Boolean() }, closed),
	Type.Object(
		{
			type: Type.Literal("thinking"),
			text: Type.String(),
			truncated: Type.Optional(Type.Boolean()),
			redacted: Type.Optional(Type.Boolean()),
		},
		closed,
	),
]);

/**
 * The transcript view of a message-like entry: one shape for every profile.
 * Text is bounded per entry by the profile; `truncated` says the full text is
 * available through the `content` query. A tool item's `text` is its
 * presentation's title and how the call ended; its result's content is
 * fetched with the `content` query. An assistant item's `parts` are its text
 * and thinking blocks, which clients render; its `text` is a plain summary:
 * the text blocks joined by a blank line, without thinking.
 *
 * `presentation` is how the entry looks as `UiNode` data, computed from the
 * presenters the host has registered when the entry is projected (RFC §4.3):
 * every tool item has a `ToolPresentation` (the generic one for a tool
 * without a presenter); a custom message whose type has a message presenter
 * has a `MessagePresentation`. Clients render tool calls from it alone. It is
 * bounded by the profile. On the remote profile it is presented from the
 * redacted entry and shows what its presenter shows of the call (a written
 * file, an edit's diff), without image data; the generic presentation shows
 * no arguments there.
 */
export const TranscriptItemSchema = Type.Object(
	{
		role: stringEnum(["user", "assistant", "system", "tool"]),
		text: Type.String(),
		truncated: Type.Boolean(),
		/** Stable submitting-client identity of a client-submitted user message. */
		clientMessageId: Type.Optional(RpcClientMessageIdSchema),
		/** Image blocks on the message; fetched with the `content` query. */
		imageCount: Type.Optional(Type.Integer({ minimum: 0 })),
		/** Keep this result with the final reply. One record per image, in content-query order. */
		finalImages: Type.Optional(FinalImagesSchema),
		toolCallId: Type.Optional(Type.String()),
		toolName: Type.Optional(Type.String()),
		status: Type.Optional(stringEnum(["completed", "failed"])),
		/** A tool item's run time in milliseconds, when the host timed the call. */
		durationMs: Type.Optional(RpcSafeNonNegativeIntegerSchema),
		parts: Type.Optional(Type.Array(TranscriptAssistantPartSchema)),
		stopReason: Type.Optional(StopReasonSchema),
		/** A tool item's `ToolPresentation`, or a presented custom message's `MessagePresentation`. */
		presentation: Type.Optional(Type.Union([ToolPresentationSchema, MessagePresentationSchema])),
		/**
		 * Marks the first item a transcript profile shows of a run: the message that started it, or the next message
		 * shown when that one stays on the host. The local profile sends the mark in the starting entry's payload.
		 */
		startsRun: CORE_LOG_ENTRY_TYPES.message.schema.properties.startsRun,
	},
	closed,
);
export type TranscriptItem = Static<typeof TranscriptItemSchema>;

// ============================================================================
// Projected payloads and entries
// ============================================================================

/** A projected message entry carries the submitting client's identity, and whether it started a run, in its payload. */
export const ProjectedMessagePayloadSchema = Type.Object(
	{
		message: LogMessageSchema,
		clientMessageId: Type.Optional(RpcClientMessageIdSchema),
		startsRun: CORE_LOG_ENTRY_TYPES.message.schema.properties.startsRun,
	},
	closed,
);

/** A projected custom message entry carries whether it started a run in its payload. */
export const ProjectedCustomMessagePayloadSchema = Type.Object(
	{
		...CORE_LOG_ENTRY_TYPES.custom_message.payload.properties,
		startsRun: CORE_LOG_ENTRY_TYPES.custom_message.schema.properties.startsRun,
	},
	closed,
);

const { withdrawalId: _withdrawalId, ...projectedInputState } =
	CORE_LOG_ENTRY_TYPES.client_input_state.payload.properties;

/** A projected input state leaves out which request withdrew the input: only that request's client knows its id. */
export const ProjectedClientInputStatePayloadSchema = Type.Object(projectedInputState, closed);

const parentIdSchema = Type.Union([LogEntryIdSchema, Type.Null()]);

type ProjectedEnvelope<K extends string, P extends TSchema> = {
	ordinal: typeof LogEntryOrdinalSchema;
	id: typeof LogEntryIdSchema;
	parentId: TUnion<[typeof LogEntryIdSchema, TNull]>;
	type: TLiteral<K>;
	timestamp: typeof LogEntryTimestampSchema;
	payload: TOptional<P>;
};

type ProjectedViewEnvelope<K extends string, P extends TSchema> = ProjectedEnvelope<K, P> & {
	view: TOptional<typeof TranscriptItemSchema>;
};

/** One projected entry type: its payload schema and closed entry schema. */
export interface ProjectedEntryType<
	K extends string = string,
	P extends TSchema = TSchema,
	S extends TObject = TObject,
> {
	readonly type: K;
	readonly payload: P;
	readonly schema: S;
}

function envelope<K extends string, P extends TSchema>(type: K, payload: P) {
	return {
		ordinal: LogEntryOrdinalSchema,
		id: LogEntryIdSchema,
		parentId: parentIdSchema,
		type: Type.Literal(type),
		timestamp: LogEntryTimestampSchema,
		payload: Type.Optional(payload),
	};
}

/**
 * A projected entry type without a transcript view. The return type is
 * declared explicitly so `Static` keeps the per-type payload (see
 * `defineLogEntryType`).
 */
function projectedEntryType<K extends string, P extends TSchema>(
	type: K,
	payload: P,
): ProjectedEntryType<K, P, TObject<ProjectedEnvelope<K, P>>> {
	const schema = Type.Object(envelope(type, payload), closed) as TObject<ProjectedEnvelope<K, P>>;
	return { type, payload, schema };
}

// Shared by every message-like entry type: `Type.Optional` deep-clones the transcript item schema, so once.
const OptionalTranscriptItemSchema = Type.Optional(TranscriptItemSchema);

/** A message-like projected entry type: it may carry a transcript view. */
function projectedViewEntryType<K extends string, P extends TSchema>(
	type: K,
	payload: P,
): ProjectedEntryType<K, P, TObject<ProjectedViewEnvelope<K, P>>> {
	const schema = Type.Object({ ...envelope(type, payload), view: OptionalTranscriptItemSchema }, closed) as TObject<
		ProjectedViewEnvelope<K, P>
	>;
	return { type, payload, schema };
}

const core = CORE_LOG_ENTRY_TYPES;

/** Every projected entry type, keyed by core entry type. */
export const PROJECTED_ENTRY_TYPES = {
	message: projectedViewEntryType("message", ProjectedMessagePayloadSchema),
	client_input_receipt: projectedEntryType("client_input_receipt", core.client_input_receipt.payload),
	client_input_queued: projectedEntryType("client_input_queued", core.client_input_queued.payload),
	client_input_state: projectedEntryType("client_input_state", ProjectedClientInputStatePayloadSchema),
	thinking_level_change: projectedEntryType("thinking_level_change", core.thinking_level_change.payload),
	fast_mode_change: projectedEntryType("fast_mode_change", core.fast_mode_change.payload),
	model_change: projectedEntryType("model_change", core.model_change.payload),
	planning_state_change: projectedEntryType("planning_state_change", core.planning_state_change.payload),
	compaction: projectedViewEntryType("compaction", core.compaction.payload),
	branch_summary: projectedViewEntryType("branch_summary", core.branch_summary.payload),
	custom: projectedEntryType("custom", core.custom.payload),
	custom_message: projectedViewEntryType("custom_message", ProjectedCustomMessagePayloadSchema),
	label: projectedEntryType("label", core.label.payload),
	session_info: projectedEntryType("session_info", core.session_info.payload),
	leaf: projectedEntryType("leaf", core.leaf.payload),
	forked_from: projectedEntryType("forked_from", core.forked_from.payload),
	work_started: projectedEntryType("work_started", core.work_started.payload),
	work_checkpoint: projectedEntryType("work_checkpoint", core.work_checkpoint.payload),
	work_finished: projectedEntryType("work_finished", core.work_finished.payload),
} as const satisfies { [K in CoreLogEntryTypeName]: ProjectedEntryType<K> };

export type ProjectedEntryTypeName = keyof typeof PROJECTED_ENTRY_TYPES;

export type ProjectedEntry = {
	[K in ProjectedEntryTypeName]: Static<(typeof PROJECTED_ENTRY_TYPES)[K]["schema"]>;
}[ProjectedEntryTypeName];

/**
 * Any projected entry. Typed with `TUnsafe` for its precise static type; not built with `Type.Unsafe`, which
 * deep-clones the whole union only to add a marker that just type-level `Extends` reads.
 */
export const ProjectedEntrySchema = Type.Union(
	Object.values(PROJECTED_ENTRY_TYPES).map((definition): TSchema => definition.schema),
) as TSchema as TUnsafe<ProjectedEntry>;

/** Whether entries of a type are conversation nodes (`public`) that move the leaf when appended. */
export function isPublicProjectedEntryType(type: ProjectedEntryTypeName): boolean {
	return CORE_LOG_ENTRY_TYPES[type].visibility === "public";
}
