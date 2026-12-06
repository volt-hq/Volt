/**
 * Protocol frames (RFC §6.1, §6.2): the closed set of JSON lines a client and
 * a host exchange, the same over stdio, loopback, the daemon relay, and Iroh.
 *
 * A connection opens with `hello` and `welcome`. A client subscribes to a
 * conversation from a position (`after`: the newest ordinal it holds) or from
 * a snapshot, and receives `snapshot`, `entry`, `head`, and `live` frames on
 * that subscription until `ended`. Its position is the newest ordinal it saw;
 * `head` advances it over entries the profile hides. Resuming with
 * `subscribe{after: P, sessionGeneration: G}` sends the visible entries after P,
 * a `head` when needed, then `live{reset: true}`. A different log generation,
 * a position past the head, or a gap beyond the profile's replay bound answers
 * with a snapshot at the current ordinal instead.
 *
 * Intents answer `accepted` or `rejected`; queries answer `result` or
 * `query_error`. `changed` tells clients to refetch a catalog. `fatal` ends the
 * connection.
 */

import { type Static, type TSchema, Type } from "typebox";
import { ClientSnapshotSchema } from "./client-fold.ts";
import { LogEntryIdSchema, LogEntryOrdinalSchema, LogSessionIdSchema } from "./entries.ts";
import { opaque, openStringEnum, stringEnum } from "./helpers.ts";
import {
	DYNAMIC_INTENT_PATTERN,
	INTENT_NAME_MAX_CHARS,
	INTENT_OUTCOME_WINDOW,
	type IntentFrame,
	IntentFrameSchema,
} from "./intents.ts";
import {
	EXTENSION_STATUS_MAX_SERIALIZED_BYTES,
	EXTENSION_TITLE_MAX_CHARS,
	HOST_REQUEST_KINDS,
	HostResponseSchema,
	LIVE_EXTENSION_NAME_MAX_CHARS,
	LIVE_KEY_ID_MAX_CHARS,
	type LiveItem,
	LiveItemSchema,
	OPT_IN_LIVE_VALUE_KINDS,
} from "./live.ts";
import { RpcConversationIdentifierSchema, RpcSafeNonNegativeIntegerSchema } from "./primitives.ts";
import { ProjectedEntrySchema } from "./projected.ts";
import {
	CONTENT_TEXT_MAX_SCALARS,
	EDITOR_COMPLETION_TEXT_MAX_CHARS,
	EDITOR_COMPLETIONS_MAX_ITEMS,
	HISTORY_PAGE_MAX_ENTRIES,
	type QueryFrame,
	QueryFrameSchema,
} from "./queries.ts";
import { RemoteCapabilitySchema } from "./remote-access.ts";
import { RPC_RETRY_AFTER_MS_MAX } from "./wire-limits.ts";

const closed = { additionalProperties: false } as const;

/** The protocol version `hello` and `welcome` carry. */
export const PROTOCOL_VERSION = 1;

/** Connection, subscription, intent, query, and host-request identifiers. */
const id = RpcConversationIdentifierSchema;
/** A client position: the newest ordinal covered, 0 before the first entry. */
const position = RpcSafeNonNegativeIntegerSchema;

/** `local` serves full fidelity in-process and over stdio; `remote` serves paired devices. */
export const ProfileNameSchema = stringEnum(["local", "remote"]);

const peerSchema = Type.Object({ name: Type.String({ minLength: 1 }), version: Type.String() }, closed);

// ============================================================================
// Outcomes
// ============================================================================

/**
 * Why the host rejected an intent.
 * - `invalid_input`: the frame or input failed its schema or a host check.
 * - `unknown_intent`: no such intent, or not on this host.
 * - `not_allowed`: the profile may not invoke it; `requiredCapability` names a missing grant.
 * - `unavailable`: the intent is disabled in this state.
 * - `stale`: the branch switched after `expectedOrdinal`; `ordinal` is the switch.
 * - `busy`: the conversation is busy and the intent does not queue.
 * - `conflict`: the intent id was used for different input.
 * - `locked`: another host holds the conversation.
 * - `ended`: the conversation ended.
 * - `read_only`: the subscription observes only.
 * - `failed`: the intent ran and failed.
 * - `host_shutdown`: the host is shutting down.
 *
 * Open: a host may add codes, and a client treats a code it does not know as `failed`.
 */
const REJECTION_CODES = [
	"invalid_input",
	"unknown_intent",
	"not_allowed",
	"unavailable",
	"stale",
	"busy",
	"conflict",
	"locked",
	"ended",
	"read_only",
	"failed",
	"host_shutdown",
] as const;
/** A rejection code this protocol version defines: the codes a host sends. */
export type KnownRejectionCode = (typeof REJECTION_CODES)[number];
export const RejectionCodeSchema = openStringEnum(REJECTION_CODES);
export type RejectionCode = Static<typeof RejectionCodeSchema>;

const outcomeHints = {
	requiredCapability: Type.Optional(RemoteCapabilitySchema),
	/** A backoff hint before retrying. */
	retryAfterMs: Type.Optional(Type.Integer({ minimum: 0, maximum: RPC_RETRY_AFTER_MS_MAX })),
};

export const RejectionReasonSchema = Type.Object(
	{ code: RejectionCodeSchema, message: Type.String(), ordinal: Type.Optional(position), ...outcomeHints },
	closed,
);
export type RejectionReason = Static<typeof RejectionReasonSchema>;

/**
 * Why a query failed; the codes mean what the matching rejection codes mean.
 * Open: a client treats a code it does not know as `failed`.
 */
const QUERY_ERROR_CODES = [
	"invalid_input",
	"unknown_query",
	"not_allowed",
	"unavailable",
	"failed",
	"host_shutdown",
] as const;
/** A query error code this protocol version defines: the codes a host sends. */
export type KnownQueryErrorCode = (typeof QUERY_ERROR_CODES)[number];
export const QueryErrorCodeSchema = openStringEnum(QUERY_ERROR_CODES);
export type QueryErrorCode = Static<typeof QueryErrorCodeSchema>;

export const QueryErrorReasonSchema = Type.Object(
	{ code: QueryErrorCodeSchema, message: Type.String(), ...outcomeHints },
	closed,
);

/**
 * The catalogs a `changed` frame invalidates. `host` is the host's own status:
 * the `host_status` and `web_search_status` queries; `resources` the
 * conversation's resources and tools (`resources`, `tools`).
 *
 * Open: a client ignores a catalog it does not know.
 */
const CATALOG_NAMES = ["models", "intents", "sessions", "mcp", "extensions", "settings", "host", "resources"] as const;
/** A catalog this protocol version defines: the catalogs a host invalidates. */
export type KnownCatalogName = (typeof CATALOG_NAMES)[number];
export const CatalogNameSchema = openStringEnum(CATALOG_NAMES);

/**
 * Why the host ended a connection.
 * - `invalid_frame`: a frame failed its schema.
 * - `frame_too_large`: a frame exceeded the line limit.
 * - `protocol_mismatch`: `hello` named another protocol version.
 * - `revoked`: the client's grant was revoked.
 * - `workspace_unregistered`: the connection's workspace was unregistered.
 * - `host_shutdown`: the host is shutting down.
 *
 * Open: the connection ends whatever the code, and a client reports a code it
 * does not know as a generic failure.
 */
const FATAL_CODES = [
	"invalid_frame",
	"frame_too_large",
	"protocol_mismatch",
	"revoked",
	"workspace_unregistered",
	"host_shutdown",
] as const;
/** A fatal code this protocol version defines: the codes a host sends. */
export type KnownFatalCode = (typeof FATAL_CODES)[number];
export const FatalCodeSchema = openStringEnum(FATAL_CODES);
export type FatalCode = Static<typeof FatalCodeSchema>;

// ============================================================================
// Client frames
// ============================================================================

/** Longest host request kind a `hello` may name, in characters. */
const HELLO_HOST_REQUEST_KIND_MAX_CHARS = 64;
/** Most host request kinds a `hello` may name. */
const HELLO_HOST_REQUESTS_MAX_ITEMS = 64;
/** Longest opt-in live value kind a `hello` may name, in characters. */
const HELLO_LIVE_VALUE_KIND_MAX_CHARS = 64;
/** Most opt-in live value kinds a `hello` may name. */
const HELLO_LIVE_VALUES_MAX_ITEMS = 64;

export const HelloFrameSchema = Type.Object(
	{
		type: Type.Literal("hello"),
		protocol: Type.Literal(PROTOCOL_VERSION),
		client: peerSchema,
		/**
		 * The host request kinds this client can answer; it receives only those.
		 * A host ignores kinds it does not know, so a newer client may name kinds
		 * an older host lacks.
		 */
		accepts: Type.Object(
			{
				hostRequests: Type.Array(
					openStringEnum(HOST_REQUEST_KINDS, { minLength: 1, maxLength: HELLO_HOST_REQUEST_KIND_MAX_CHARS }),
					{ uniqueItems: true, maxItems: HELLO_HOST_REQUESTS_MAX_ITEMS },
				),
				/**
				 * The opt-in live values (`OPT_IN_LIVE_VALUE_KINDS`) this client wants;
				 * a remote client receives only those it names. A host ignores kinds
				 * it does not know.
				 */
				liveValues: Type.Optional(
					Type.Array(
						openStringEnum(OPT_IN_LIVE_VALUE_KINDS, { minLength: 1, maxLength: HELLO_LIVE_VALUE_KIND_MAX_CHARS }),
						{ uniqueItems: true, maxItems: HELLO_LIVE_VALUES_MAX_ITEMS },
					),
				),
			},
			closed,
		),
	},
	closed,
);

const subscriptionFields = {
	type: Type.Literal("subscribe"),
	subscriptionId: id,
	conversation: LogSessionIdSchema,
	/** Whether to receive the live lane; default true. */
	live: Type.Optional(Type.Boolean()),
};

/** Numeric positions belong to one log generation, never to a session ID alone. */
export const SubscribeFrameSchema = Type.Union([
	Type.Object({ ...subscriptionFields, after: Type.Literal("snapshot") }, closed),
	Type.Object({ ...subscriptionFields, after: position, sessionGeneration: LogEntryIdSchema }, closed),
]);

export const UnsubscribeFrameSchema = Type.Object({ type: Type.Literal("unsubscribe"), subscriptionId: id }, closed);

export const HostResponseFrameSchema = Type.Object(
	{ type: Type.Literal("host_response"), requestId: id, response: HostResponseSchema },
	closed,
);

/** The fixed client frames; intent and query frames are keyed by intent and query name. */
export const CLIENT_FRAME_SCHEMAS = {
	hello: HelloFrameSchema,
	subscribe: SubscribeFrameSchema,
	unsubscribe: UnsubscribeFrameSchema,
	host_response: HostResponseFrameSchema,
} as const;

// ============================================================================
// Host frames
// ============================================================================

export const WelcomeFrameSchema = Type.Object(
	{
		type: Type.Literal("welcome"),
		protocol: Type.Literal(PROTOCOL_VERSION),
		connectionId: id,
		profile: ProfileNameSchema,
		server: peerSchema,
		/** The conversation the host attached the connection to, when it has one: subscribe to it. */
		conversation: Type.Optional(LogSessionIdSchema),
	},
	closed,
);

/** The client fold at `ordinal`; entries after it follow. */
export const SnapshotFrameSchema = Type.Object(
	{
		type: Type.Literal("snapshot"),
		subscriptionId: id,
		conversation: LogSessionIdSchema,
		sessionGeneration: LogEntryIdSchema,
		ordinal: position,
		state: ClientSnapshotSchema,
	},
	closed,
);

export const EntryFrameSchema = Type.Object(
	{ type: Type.Literal("entry"), subscriptionId: id, entry: ProjectedEntrySchema },
	closed,
);

/** The log advanced to `ordinal` over entries the profile hides. */
export const HeadFrameSchema = Type.Object(
	{ type: Type.Literal("head"), subscriptionId: id, ordinal: LogEntryOrdinalSchema },
	closed,
);

export const LiveFrameSchema = Type.Object(
	{
		type: Type.Literal("live"),
		subscriptionId: id,
		/** The ordinal the frame's streaming items build on. */
		basedOn: position,
		/** 1 for the first frame after a reset, then consecutive. */
		seq: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
		/** Replace the client's live state with this frame's items. */
		reset: Type.Optional(Type.Boolean()),
		items: Type.Array(LiveItemSchema),
	},
	closed,
);

/**
 * A subscription ended. `moved`: an intent moved the client to `target`;
 * subscribe there. `lost`: the conversation stopped (its log was lost).
 */
export const EndedFrameSchema = Type.Union([
	Type.Object(
		{ type: Type.Literal("ended"), subscriptionId: id, reason: Type.Literal("moved"), target: LogSessionIdSchema },
		closed,
	),
	Type.Object(
		{
			type: Type.Literal("ended"),
			subscriptionId: id,
			reason: stringEnum(["unsubscribed", "closed", "lost", "shutdown"]),
		},
		closed,
	),
]);

export const AcceptedFrameSchema = Type.Object(
	{
		type: Type.Literal("accepted"),
		intentId: id,
		/** The ordinals of the entries the intent committed, possibly none. */
		ordinals: Type.Array(LogEntryOrdinalSchema),
		/** The conversation a structural intent moved the client to. */
		conversation: Type.Optional(LogSessionIdSchema),
		result: Type.Optional(opaque<unknown>("the accepted intent's IntentOutput")),
	},
	closed,
);

export const RejectedFrameSchema = Type.Object(
	{ type: Type.Literal("rejected"), intentId: id, reason: RejectionReasonSchema },
	closed,
);

export const ResultFrameSchema = Type.Object(
	{ type: Type.Literal("result"), queryId: id, data: opaque<unknown>("the answered query's QueryResult") },
	closed,
);

export const QueryErrorFrameSchema = Type.Object(
	{ type: Type.Literal("query_error"), queryId: id, reason: QueryErrorReasonSchema },
	closed,
);

export const ChangedFrameSchema = Type.Object({ type: Type.Literal("changed"), catalog: CatalogNameSchema }, closed);

/** The host ends the connection after this frame. */
export const FatalFrameSchema = Type.Object(
	{ type: Type.Literal("fatal"), code: FatalCodeSchema, message: Type.Optional(Type.String()) },
	closed,
);

export const HOST_FRAME_SCHEMAS = {
	welcome: WelcomeFrameSchema,
	snapshot: SnapshotFrameSchema,
	entry: EntryFrameSchema,
	head: HeadFrameSchema,
	live: LiveFrameSchema,
	ended: EndedFrameSchema,
	accepted: AcceptedFrameSchema,
	rejected: RejectedFrameSchema,
	result: ResultFrameSchema,
	query_error: QueryErrorFrameSchema,
	changed: ChangedFrameSchema,
	fatal: FatalFrameSchema,
} as const;

// ============================================================================
// Unions
// ============================================================================

/** Every frame type name. No intent may be named like one. */
export const RESERVED_FRAME_TYPES = [...Object.keys(CLIENT_FRAME_SCHEMAS), "query", ...Object.keys(HOST_FRAME_SCHEMAS)];

/** Everything a client may write: the fixed frames, intents, and queries. */
export const ClientFrameSchema = Type.Union([
	...Object.values(CLIENT_FRAME_SCHEMAS).map((schema): TSchema => schema),
	IntentFrameSchema,
	QueryFrameSchema,
]);

export type ClientFrame =
	| Static<(typeof CLIENT_FRAME_SCHEMAS)[keyof typeof CLIENT_FRAME_SCHEMAS]>
	| IntentFrame
	| QueryFrame;

/** Everything a host may write. */
export const HostFrameSchema = Type.Union([
	WelcomeFrameSchema,
	SnapshotFrameSchema,
	EntryFrameSchema,
	HeadFrameSchema,
	LiveFrameSchema,
	EndedFrameSchema,
	AcceptedFrameSchema,
	RejectedFrameSchema,
	ResultFrameSchema,
	QueryErrorFrameSchema,
	ChangedFrameSchema,
	FatalFrameSchema,
]);

export type HostFrame = WithLiveItems<Static<typeof HostFrameSchema>>;
/** A live frame carries {@link LiveItem}s, whose streaming assistant items are read-only. */
type WithLiveItems<T> = T extends { type: "live" } ? Omit<T, "items"> & { items: LiveItem[] } : T;

// ============================================================================
// Limits block
// ============================================================================

/** The protocol's contract constants, exported into the artifact's `x-volt-limits`. */
export const PROTOCOL_LIMITS = {
	version: PROTOCOL_VERSION,
	reservedFrameTypes: RESERVED_FRAME_TYPES,
	dynamicIntentPattern: DYNAMIC_INTENT_PATTERN,
	intentNameMaxChars: INTENT_NAME_MAX_CHARS,
	intentOutcomeWindow: INTENT_OUTCOME_WINDOW,
	historyPageMaxEntries: HISTORY_PAGE_MAX_ENTRIES,
	contentTextMaxScalars: CONTENT_TEXT_MAX_SCALARS,
	editorCompletionsMaxItems: EDITOR_COMPLETIONS_MAX_ITEMS,
	editorCompletionTextMaxChars: EDITOR_COMPLETION_TEXT_MAX_CHARS,
	liveKeyIdMaxChars: LIVE_KEY_ID_MAX_CHARS,
	liveExtensionNameMaxChars: LIVE_EXTENSION_NAME_MAX_CHARS,
	extensionStatusMaxSerializedBytes: EXTENSION_STATUS_MAX_SERIALIZED_BYTES,
	extensionTitleMaxChars: EXTENSION_TITLE_MAX_CHARS,
} as const;
