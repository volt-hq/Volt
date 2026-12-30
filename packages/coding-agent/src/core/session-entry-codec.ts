import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@hansjm10/volt-agent-core";
import type { AssistantMessage, ImageContent, TextContent } from "@hansjm10/volt-ai";
import { AssistantMessageSchema } from "@hansjm10/volt-ai/schemas";
import {
	LOG_ENTRY_ENVELOPE_KEYS,
	LOG_ENTRY_ID_MAX_CHARS,
	type LogEntryType,
	type WorkCheckpointEntryPayload,
	type WorkStartedEntryPayload,
} from "@hansjm10/volt-protocol/entries";
import { RpcGitContextSchema } from "@hansjm10/volt-protocol/git-context";
import {
	RPC_CLIENT_MESSAGE_ID_MAX_CHARS,
	RPC_CLIENT_MESSAGE_ID_PATTERN_SOURCE,
	RPC_CONVERSATION_INPUT_IMAGE_DATA_MAX_UTF8_BYTES,
	RPC_CONVERSATION_INPUT_IMAGE_MIME_TYPE_MAX_UTF8_BYTES,
	RPC_CONVERSATION_INPUT_IMAGES_MAX_UTF8_BYTES,
	RPC_CONVERSATION_INPUT_MAX_IMAGES,
	RPC_CONVERSATION_INPUT_MAX_SERIALIZED_BYTES,
	RPC_CONVERSATION_INPUT_MESSAGE_MAX_UTF8_BYTES,
	RPC_RUNTIME_QUEUE_ENTRY_ID_PREFIX,
} from "@hansjm10/volt-protocol/wire-limits";
import { type WorkEntryPayload, workPayloadBoundsError } from "@hansjm10/volt-protocol/work";
import { Check } from "typebox/value";
import { cloneCanonicalData } from "./canonical-data.ts";
import { findCodeHostIdentity } from "./code-host/identity.ts";
import { parsePlanningState } from "./planning.ts";
import { REVIEW_DISCUSSION_CONTEXT_MAX_BYTES, SESSION_ENTRY_TYPES } from "./session-entry-types.ts";
import type {
	ClientInputCommand,
	ClientInputPayload,
	ClientInputQueuedPayload,
	ClientInputState,
	SessionEntry,
	SessionReference,
	SessionSnapshotHeader,
} from "./session-manager.ts";

export const SESSION_ID_MAX_CHARACTERS = LOG_ENTRY_ID_MAX_CHARS;
const ENTRY_ID_MAX_CHARACTERS = LOG_ENTRY_ID_MAX_CHARS;
const SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const CLIENT_INPUT_ID_PATTERN = new RegExp(`^${RPC_CLIENT_MESSAGE_ID_PATTERN_SOURCE}$`);
export const CLIENT_INPUT_ERROR_MAX_SCALARS = 2_000;

/** Stored entries are flat: the envelope fields beside the payload fields, without `visibility`. */
interface StoredEntryKeys {
	readonly required: readonly string[];
	readonly optional: readonly string[];
}

const ENVELOPE_KEYS: ReadonlySet<string> = new Set(LOG_ENTRY_ENVELOPE_KEYS);

/** The payload fields of a registered entry type, plus any envelope extension fields (`clientMessageId`). */
function storedEntryKeys(definition: LogEntryType): StoredEntryKeys {
	const payloadRequired: readonly string[] = definition.payload.required ?? [];
	const envelopeRequired: readonly string[] = definition.schema.required ?? [];
	const extensions = Object.keys(definition.schema.properties).filter((key) => !ENVELOPE_KEYS.has(key));
	return {
		required: [...payloadRequired, ...extensions.filter((key) => envelopeRequired.includes(key))],
		optional: [
			...Object.keys(definition.payload.properties).filter((key) => !payloadRequired.includes(key)),
			...extensions.filter((key) => !envelopeRequired.includes(key)),
		],
	};
}

const STORED_ENTRY_KEYS: ReadonlyMap<string, StoredEntryKeys> = new Map(
	Object.values(SESSION_ENTRY_TYPES).map((definition) => [definition.type, storedEntryKeys(definition)]),
);
const HOST_ONLY_ENTRY_TYPES: ReadonlySet<string> = new Set(
	Object.values(SESSION_ENTRY_TYPES)
		.filter((definition) => definition.visibility === "host")
		.map((definition) => definition.type),
);
const THINKING_LEVEL_SCHEMA = SESSION_ENTRY_TYPES.thinking_level_change.payload.properties.thinkingLevel;

interface StoredSessionEntryEnvelope {
	readonly id: string;
	readonly parentId: string | null;
	readonly type: string;
	readonly timestamp: string;
	readonly ordinal: number;
	readonly isHostOnly: boolean;
	readonly payload: unknown;
}

export interface SessionEntryEnvelope {
	readonly id: string;
	readonly parentId: string | null;
	readonly type: SessionEntry["type"];
	readonly timestamp: string;
	readonly ordinal: number;
	readonly isHostOnly: boolean;
}

function fail(path: string, reason: string): never {
	throw new TypeError(`Invalid session entry at ${path}: ${reason}`);
}

function record(value: unknown, path: string): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		fail(path, "expected an object");
	}
	return value as Record<string, unknown>;
}

function exactKeys(
	value: Record<string, unknown>,
	path: string,
	required: readonly string[],
	optional: readonly string[] = [],
): void {
	const allowed = new Set([...required, ...optional]);
	for (const key of Object.keys(value)) {
		if (!allowed.has(key)) fail(`${path}.${key}`, "unknown property");
	}
	for (const key of required) {
		if (!Object.hasOwn(value, key)) fail(`${path}.${key}`, "missing property");
	}
}

function stringValue(value: unknown, path: string): string {
	if (typeof value !== "string") fail(path, "expected a string");
	return value;
}

function stringArray(value: unknown, path: string): void {
	if (!Array.isArray(value)) fail(path, "expected an array");
	for (const [index, item] of value.entries()) stringValue(item, `${path}[${index}]`);
}

function nonEmptyString(value: unknown, path: string): string {
	const result = stringValue(value, path);
	if (result.length === 0) fail(path, "must not be empty");
	if (result.includes("\0")) fail(path, "must not contain NUL");
	return result;
}

function idValue(value: unknown, path: string): string {
	const result = nonEmptyString(value, path);
	if (result.length > ENTRY_ID_MAX_CHARACTERS) {
		fail(path, `must contain at most ${ENTRY_ID_MAX_CHARACTERS} characters`);
	}
	return result;
}

function booleanValue(value: unknown, path: string): boolean {
	if (typeof value !== "boolean") fail(path, "expected a boolean");
	return value;
}

function finiteNumber(value: unknown, path: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) fail(path, "expected a finite number");
	return value;
}

function nonNegativeFiniteNumber(value: unknown, path: string): number {
	const result = finiteNumber(value, path);
	if (result < 0) fail(path, "must not be negative");
	return result;
}

function positiveSafeInteger(value: unknown, path: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
		fail(path, "expected a positive safe integer");
	}
	return value;
}

function nonNegativeSafeInteger(value: unknown, path: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		fail(path, "expected a non-negative safe integer");
	}
	return value;
}

function canonicalTimestamp(value: unknown, path: string): string {
	const result = stringValue(value, path);
	const parsed = new Date(result);
	if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== result) {
		fail(path, "expected a canonical ISO-8601 UTC timestamp");
	}
	return result;
}

function messageTimestamp(value: unknown, path: string): number {
	const result = finiteNumber(value, path);
	if (!Number.isFinite(new Date(result).getTime())) {
		throw new Error("Session message timestamp must be representable as a Date");
	}
	return result;
}

function validateTextContent(value: unknown, path: string): asserts value is TextContent {
	const content = record(value, path);
	exactKeys(content, path, ["type", "text"], ["textSignature"]);
	if (content.type !== "text") fail(`${path}.type`, "expected text");
	stringValue(content.text, `${path}.text`);
	if (content.textSignature !== undefined) stringValue(content.textSignature, `${path}.textSignature`);
}

function validateImageContent(value: unknown, path: string): asserts value is ImageContent {
	const content = record(value, path);
	exactKeys(content, path, ["type", "data", "mimeType"]);
	if (content.type !== "image") fail(`${path}.type`, "expected image");
	stringValue(content.data, `${path}.data`);
	nonEmptyString(content.mimeType, `${path}.mimeType`);
}

function validateUserContent(value: unknown, path: string): void {
	if (typeof value === "string") return;
	if (!Array.isArray(value)) fail(path, "expected a string or content array");
	for (const [index, content] of value.entries()) {
		const item = record(content, `${path}[${index}]`);
		if (item.type === "text") validateTextContent(item, `${path}[${index}]`);
		else if (item.type === "image") validateImageContent(item, `${path}[${index}]`);
		else fail(`${path}[${index}].type`, "unsupported user content type");
	}
}

function validateAgentMessage(value: unknown, path: string): asserts value is AgentMessage {
	const message = record(value, path);
	const role = stringValue(message.role, `${path}.role`);
	if (role === "user") {
		exactKeys(message, path, ["role", "content", "timestamp"]);
		validateUserContent(message.content, `${path}.content`);
		messageTimestamp(message.timestamp, `${path}.timestamp`);
		return;
	}
	if (role === "assistant") {
		if (!Check(AssistantMessageSchema, message)) fail(path, "invalid assistant message");
		const assistant = message as unknown as AssistantMessage;
		nonEmptyString(assistant.api, `${path}.api`);
		nonEmptyString(assistant.provider, `${path}.provider`);
		nonEmptyString(assistant.model, `${path}.model`);
		for (const [index, content] of assistant.content.entries()) {
			if (content.type !== "toolCall") continue;
			idValue(content.id, `${path}.content[${index}].id`);
			nonEmptyString(content.name, `${path}.content[${index}].name`);
		}
		messageTimestamp(assistant.timestamp, `${path}.timestamp`);
		return;
	}
	if (role === "toolResult") {
		exactKeys(
			message,
			path,
			["role", "toolCallId", "toolName", "content", "isError", "timestamp"],
			["details", "durationMs"],
		);
		idValue(message.toolCallId, `${path}.toolCallId`);
		nonEmptyString(message.toolName, `${path}.toolName`);
		if (!Array.isArray(message.content)) fail(`${path}.content`, "expected a content array");
		for (const [index, content] of message.content.entries()) {
			const item = record(content, `${path}.content[${index}]`);
			if (item.type === "text") validateTextContent(item, `${path}.content[${index}]`);
			else if (item.type === "image") validateImageContent(item, `${path}.content[${index}]`);
			else fail(`${path}.content[${index}].type`, "unsupported tool result content type");
		}
		booleanValue(message.isError, `${path}.isError`);
		messageTimestamp(message.timestamp, `${path}.timestamp`);
		if (message.durationMs !== undefined) nonNegativeSafeInteger(message.durationMs, `${path}.durationMs`);
		return;
	}
	if (role === "bashExecution") {
		exactKeys(
			message,
			path,
			["role", "command", "output", "cancelled", "truncated", "timestamp"],
			["exitCode", "fullOutputPath", "durationMs", "excludeFromContext"],
		);
		stringValue(message.command, `${path}.command`);
		stringValue(message.output, `${path}.output`);
		if (message.exitCode !== undefined) finiteNumber(message.exitCode, `${path}.exitCode`);
		booleanValue(message.cancelled, `${path}.cancelled`);
		booleanValue(message.truncated, `${path}.truncated`);
		if (message.fullOutputPath !== undefined) stringValue(message.fullOutputPath, `${path}.fullOutputPath`);
		if (message.durationMs !== undefined) nonNegativeSafeInteger(message.durationMs, `${path}.durationMs`);
		if (message.excludeFromContext !== undefined) {
			booleanValue(message.excludeFromContext, `${path}.excludeFromContext`);
		}
		messageTimestamp(message.timestamp, `${path}.timestamp`);
		return;
	}
	if (role === "custom") {
		exactKeys(message, path, ["role", "customType", "content", "display", "timestamp"], ["details"]);
		nonEmptyString(message.customType, `${path}.customType`);
		validateUserContent(message.content, `${path}.content`);
		booleanValue(message.display, `${path}.display`);
		messageTimestamp(message.timestamp, `${path}.timestamp`);
		return;
	}
	fail(`${path}.role`, `unsupported canonical message role ${JSON.stringify(role)}`);
}

function validateSessionReference(value: unknown, path: string): asserts value is SessionReference {
	const reference = record(value, path);
	exactKeys(reference, path, ["sessionDirectory", "storeId", "sessionId", "sessionGeneration"]);
	nonEmptyString(reference.sessionDirectory, `${path}.sessionDirectory`);
	idValue(reference.storeId, `${path}.storeId`);
	assertValidSessionIdValue(reference.sessionId, `${path}.sessionId`);
	idValue(reference.sessionGeneration, `${path}.sessionGeneration`);
}

function validatePrReviewPlacement(value: unknown): void {
	const path = "$.placement";
	const placement = record(value, path);
	exactKeys(
		placement,
		path,
		[
			"workspaceName",
			"workspaceGeneration",
			"worktreeId",
			"cwd",
			"sourceCwd",
			"commonDirectory",
			"pullRequest",
			"repositoryId",
			"headRepositoryId",
			"remote",
		],
		["sourceRootRelativePath"],
	);
	for (const key of ["workspaceName", "worktreeId", "repositoryId", "headRepositoryId", "remote"]) {
		const text = nonEmptyString(placement[key], `${path}.${key}`);
		if (text.length > 4096 || /[\r\n]/.test(text)) fail(`${path}.${key}`, "invalid identity");
	}
	positiveSafeInteger(placement.workspaceGeneration, `${path}.workspaceGeneration`);
	for (const key of ["cwd", "sourceCwd", "commonDirectory"]) {
		const text = nonEmptyString(placement[key], `${path}.${key}`);
		if (!isAbsolute(text) || text.length > 32768) fail(`${path}.${key}`, "expected an absolute host path");
	}
	if (placement.sourceRootRelativePath !== undefined) {
		const text = nonEmptyString(placement.sourceRootRelativePath, `${path}.sourceRootRelativePath`);
		if (isAbsolute(text) || text.split(/[\\/]/).some((part) => !part || part === "." || part === "..")) {
			fail(`${path}.sourceRootRelativePath`, "expected a repository-relative directory");
		}
	}
	const pr = record(placement.pullRequest, `${path}.pullRequest`);
	exactKeys(pr, `${path}.pullRequest`, [
		"provider",
		"url",
		"number",
		"title",
		"repository",
		"headRefName",
		"headRefOid",
	]);
	const provider = typeof pr.provider === "string" ? findCodeHostIdentity(pr.provider) : undefined;
	if (!provider) fail(`${path}.pullRequest.provider`, "unsupported provider");
	const number = positiveSafeInteger(pr.number, `${path}.pullRequest.number`);
	if (number > 2147483647) fail(`${path}.pullRequest.number`, "PR number exceeds limit");
	for (const key of ["url", "title", "repository", "headRefName", "headRefOid"]) {
		const text = nonEmptyString(pr[key], `${path}.pullRequest.${key}`);
		if (text.length > 4096 || /[\u0000-\u001f\u007f]/.test(text))
			fail(`${path}.pullRequest.${key}`, "invalid or oversized text");
	}
	if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(pr.headRefOid as string))
		fail(`${path}.pullRequest.headRefOid`, "invalid Git object id");
	if (
		!provider.isCanonicalPullRequestCheckout(
			{
				provider: provider.id,
				url: pr.url as string,
				number,
				title: pr.title as string,
				repository: pr.repository as string,
				headRefName: pr.headRefName as string,
				headRefOid: pr.headRefOid as string,
			},
			placement.repositoryId as string,
			placement.headRepositoryId as string,
		)
	)
		fail(`${path}.pullRequest`, "inconsistent canonical repository identity");
}

/** A work entry's payload against its schema and the byte bounds JSON Schema cannot express. */
function validateWorkEntry(entry: Record<string, unknown>, type: WorkEntryPayload["type"]): void {
	const { type: _type, id: _id, parentId: _parentId, timestamp: _timestamp, ordinal: _ordinal, ...payload } = entry;
	if (!Check(SESSION_ENTRY_TYPES[type].payload, payload)) fail("$", `invalid ${type} payload`);
	const bounds = workPayloadBoundsError({ type, payload } as WorkEntryPayload);
	if (bounds !== undefined) fail("$", bounds);
	// A child's locator names the conversation the work runs in.
	const child =
		type === "work_started" || type === "work_checkpoint"
			? (payload as WorkStartedEntryPayload | WorkCheckpointEntryPayload).child
			: undefined;
	if (child?.ref !== undefined && child.ref.sessionId !== child.conversation) {
		fail("$.child.ref.sessionId", "must match child.conversation");
	}
}

type ReviewEntryType =
	| "review_general"
	| "review_alias"
	| "review_discussion"
	| "review_discussion_reset"
	| "review_discussion_link";

/** A review record's payload against its schema, and the bounds and identities JSON Schema cannot express. */
function validateReviewEntry(
	entry: Record<string, unknown>,
	type: ReviewEntryType,
	mode: "admission" | "persisted",
): void {
	const { type: _type, id: _id, parentId: _parentId, timestamp: _timestamp, ordinal: _ordinal, ...fields } = entry;
	if (!Check(SESSION_ENTRY_TYPES[type].payload, fields)) fail("$", `invalid ${type} payload`);
	const payload: Record<string, unknown> = entry;
	for (const key of ["source", "general", "child"]) {
		const identity = payload[key] as { sessionId: unknown } | undefined;
		if (identity !== undefined) assertValidSessionIdValue(identity.sessionId, `$.${key}.sessionId`);
	}
	if (payload.kickoffClientMessageId !== undefined) {
		assertClientMessageIdValue(payload.kickoffClientMessageId, "$.kickoffClientMessageId");
	}
	if (
		payload.contextSnapshot !== undefined &&
		Buffer.byteLength(JSON.stringify(payload.contextSnapshot), "utf8") > REVIEW_DISCUSSION_CONTEXT_MAX_BYTES
	) {
		fail("$.contextSnapshot", `exceeds ${REVIEW_DISCUSSION_CONTEXT_MAX_BYTES} bytes`);
	}
	if (type === "review_discussion_link") {
		// A discussion's link is the first entry of its child's log.
		if (entry.parentId !== null) fail("$.parentId", "a discussion link must be a root entry");
		if (mode === "persisted" && entry.ordinal !== 1) fail("$.ordinal", "a discussion link must be the first entry");
	}
}

function baseKeys(mode: "admission" | "persisted"): string[] {
	return mode === "persisted"
		? ["type", "id", "parentId", "timestamp", "ordinal"]
		: ["type", "id", "parentId", "timestamp"];
}

function validateEntryBase(entry: Record<string, unknown>, mode: "admission" | "persisted"): void {
	idValue(entry.id, "$.id");
	if (entry.parentId !== null) idValue(entry.parentId, "$.parentId");
	canonicalTimestamp(entry.timestamp, "$.timestamp");
	if (mode === "persisted") positiveSafeInteger(entry.ordinal, "$.ordinal");
}

function parseSessionEntry(
	value: unknown,
	mode: "admission" | "persisted",
	description = "Session entry",
): SessionEntry {
	const canonical = cloneCanonicalData(value, description);
	const entry = record(canonical, "$");
	const type = nonEmptyString(entry.type, "$.type");
	const base = baseKeys(mode);
	const optionalOrdinal = mode === "admission" ? ["ordinal"] : [];
	if (mode === "admission" && Object.hasOwn(entry, "ordinal")) {
		fail("$.ordinal", "must be assigned by SessionManager");
	}
	const keys = STORED_ENTRY_KEYS.get(type);
	if (!keys) fail("$.type", `unsupported entry type ${JSON.stringify(type)}`);
	exactKeys(entry, "$", [...base, ...keys.required], [...optionalOrdinal, ...keys.optional]);

	switch (type) {
		case "message":
			validateAgentMessage(entry.message, "$.message");
			if (entry.clientMessageId !== undefined) {
				assertClientMessageIdValue(entry.clientMessageId, "$.clientMessageId");
				if (entry.message.role !== "user")
					fail("$.clientMessageId", "only user messages have a client input identity");
			}
			if (entry.startsRun !== undefined && entry.startsRun !== true)
				fail("$.startsRun", "must be true when present");
			break;
		case "client_input_receipt": {
			assertClientMessageIdValue(entry.clientMessageId, "$.clientMessageId");
			const command = parseClientInputCommand(entry.command, "$.command");
			const input = normalizeClientInputPayload(command, entry.input);
			if (!isDeepStrictEqual(input, entry.input)) fail("$.input", "is not in canonical client input form");
			if (entry.semanticDigest !== digestClientInputPayload(command, input)) {
				fail("$.semanticDigest", "does not match the canonical client input");
			}
			if (entry.origin !== undefined && entry.origin !== "host") fail("$.origin", "invalid client input origin");
			break;
		}
		case "client_input_queued":
			idValue(entry.receiptId, "$.receiptId");
			assertClientMessageIdValue(entry.clientMessageId, "$.clientMessageId");
			if (!isDeepStrictEqual(normalizeClientInputQueuedPayload(entry.queuedInput), entry.queuedInput)) {
				fail("$.queuedInput", "is not in canonical queued input form");
			}
			break;
		case "client_input_state":
			idValue(entry.receiptId, "$.receiptId");
			assertClientMessageIdValue(entry.clientMessageId, "$.clientMessageId");
			if (!isClientInputState(entry.state)) fail("$.state", "invalid client input state");
			if (entry.error !== undefined) {
				const error = stringValue(entry.error, "$.error");
				if (entry.state !== "failed" || Array.from(error).length > CLIENT_INPUT_ERROR_MAX_SCALARS) {
					fail("$.error", "invalid client input error");
				}
			}
			if (entry.withdrawalId !== undefined) {
				idValue(entry.withdrawalId, "$.withdrawalId");
				if (entry.state !== "withdrawn") fail("$.withdrawalId", "only a withdrawn client input has one");
			}
			break;
		case "thinking_level_change":
			if (!Check(THINKING_LEVEL_SCHEMA, entry.thinkingLevel)) {
				throw new Error(`Thinking level entry ${String(entry.id)} has an invalid thinking level`);
			}
			break;
		case "fast_mode_change":
			if (typeof entry.enabled !== "boolean") {
				throw new Error(`Fast mode entry ${String(entry.id)} has an invalid enabled state`);
			}
			break;
		case "model_change":
			nonEmptyString(entry.provider, "$.provider");
			nonEmptyString(entry.modelId, "$.modelId");
			break;
		case "planning_state_change": {
			const planning = parsePlanningState(entry.planning);
			if (!isDeepStrictEqual(planning, entry.planning)) fail("$.planning", "is not in canonical planning form");
			break;
		}
		case "compaction":
			stringValue(entry.summary, "$.summary");
			idValue(entry.firstKeptEntryId, "$.firstKeptEntryId");
			nonNegativeFiniteNumber(entry.tokensBefore, "$.tokensBefore");
			if (entry.fromHook !== undefined) booleanValue(entry.fromHook, "$.fromHook");
			break;
		case "branch_summary":
			idValue(entry.fromId, "$.fromId");
			stringValue(entry.summary, "$.summary");
			stringArray(entry.readFiles, "$.readFiles");
			stringArray(entry.modifiedFiles, "$.modifiedFiles");
			if (entry.fromHook !== undefined) booleanValue(entry.fromHook, "$.fromHook");
			break;
		case "custom":
			nonEmptyString(entry.customType, "$.customType");
			break;
		case "custom_message":
			nonEmptyString(entry.customType, "$.customType");
			validateUserContent(entry.content, "$.content");
			booleanValue(entry.display, "$.display");
			if (entry.startsRun !== undefined && entry.startsRun !== true)
				fail("$.startsRun", "must be true when present");
			break;
		case "label":
			idValue(entry.targetId, "$.targetId");
			if (entry.label !== undefined) stringValue(entry.label, "$.label");
			break;
		case "session_info":
			if (entry.name !== undefined) stringValue(entry.name, "$.name");
			break;
		case "session_start_git_context":
			if (entry.gitContext !== null && !Check(RpcGitContextSchema, entry.gitContext)) {
				fail("$.gitContext", "invalid starting Git context");
			}
			break;
		case "pr_review_binding":
			validatePrReviewPlacement(entry.placement);
			break;
		case "leaf":
			if (entry.targetId !== null) idValue(entry.targetId, "$.targetId");
			break;
		case "forked_from":
			// Lineage is the first entry of its log: a root at ordinal 1.
			assertValidSessionIdValue(entry.sessionId, "$.sessionId");
			if (entry.entryId !== null) idValue(entry.entryId, "$.entryId");
			if (entry.parentId !== null) fail("$.parentId", "lineage must be a root entry");
			if (mode === "persisted" && entry.ordinal !== 1) fail("$.ordinal", "lineage must be the first entry");
			break;
		case "work_started":
		case "work_checkpoint":
		case "work_finished":
			validateWorkEntry(entry, type);
			break;
		case "review_general":
		case "review_alias":
		case "review_discussion":
		case "review_discussion_reset":
		case "review_discussion_link":
			validateReviewEntry(entry, type, mode);
			break;
		default:
			fail("$.type", `unsupported entry type ${JSON.stringify(type)}`);
	}
	validateEntryBase(entry, mode);
	return canonical as unknown as SessionEntry;
}

export function parseSessionEntryForAdmission(value: unknown, description?: string): SessionEntry {
	return parseSessionEntry(value, "admission", description);
}

export function parsePersistedSessionEntry(value: unknown): SessionEntry & { ordinal: number } {
	return parseSessionEntry(value, "persisted") as SessionEntry & { ordinal: number };
}

export function isHostOnlySessionEntryType(type: string): boolean {
	return HOST_ONLY_ENTRY_TYPES.has(type);
}

export function sessionEntryEnvelope(entry: SessionEntry & { ordinal: number }): SessionEntryEnvelope {
	return {
		id: entry.id,
		parentId: entry.parentId,
		type: entry.type,
		timestamp: entry.timestamp,
		ordinal: entry.ordinal,
		isHostOnly: isHostOnlySessionEntryType(entry.type),
	};
}

export function decodeStoredSessionEntry(stored: StoredSessionEntryEnvelope): SessionEntry & { ordinal: number } {
	const entry = parsePersistedSessionEntry(stored.payload);
	const expected = sessionEntryEnvelope(entry);
	if (
		stored.id !== expected.id ||
		stored.parentId !== expected.parentId ||
		stored.type !== expected.type ||
		stored.timestamp !== expected.timestamp ||
		stored.ordinal !== expected.ordinal ||
		stored.isHostOnly !== expected.isHostOnly
	) {
		throw new Error(`Stored session entry ${JSON.stringify(stored.id)} does not match its canonical payload`);
	}
	return entry;
}

/** Entries by id, as reference validation reads them. */
export type SessionEntryIndex = Pick<ReadonlyMap<string, SessionEntry>, "get" | "has">;

function validateEntryReferences(entry: SessionEntry & { ordinal: number }, byId: SessionEntryIndex): void {
	if (byId.has(entry.id)) throw new Error(`Session entry ${entry.id} has a duplicate identity`);
	if (entry.parentId !== null && !byId.has(entry.parentId)) {
		throw new Error(`Session entry ${entry.id} has an invalid or forward parent`);
	}
	if (entry.type === "compaction") {
		let currentId = entry.parentId;
		while (currentId !== null && currentId !== entry.firstKeptEntryId) {
			currentId = byId.get(currentId)?.parentId ?? null;
		}
		if (currentId !== entry.firstKeptEntryId) {
			throw new Error(`Compaction entry ${entry.id} has an invalid first-kept boundary`);
		}
	}
	if (entry.type === "leaf" || entry.type === "label") {
		const targetId = entry.targetId;
		if (targetId !== null) {
			const target = byId.get(targetId);
			if (!target || isHostOnlySessionEntryType(target.type)) {
				throw new Error(
					`${entry.type === "leaf" ? "Leaf" : "Label"} entry ${entry.id} targets an invalid conversation entry`,
				);
			}
		}
	}
	if (entry.type === "branch_summary" && entry.fromId !== (entry.parentId ?? "root")) {
		throw new Error(`Branch summary entry ${entry.id} has an invalid source`);
	}
}

export interface ClientInputSequenceRecord {
	readonly receiptId: string;
	readonly clientMessageId: string;
	readonly command: ClientInputCommand;
	readonly origin?: "host";
	readonly semanticDigest: string;
	readonly input: ClientInputPayload;
	queuedEntryId?: string;
	queuedInput?: ClientInputQueuedPayload;
	state: ClientInputState;
	error?: string;
	canonicalEntryId?: string;
}

export interface ClientInputSequenceSeed {
	readonly receiptId: string;
	readonly clientMessageId: string;
	readonly command: ClientInputCommand;
	readonly origin?: "host";
	readonly semanticDigest: string;
	readonly input: unknown;
	readonly queuedEntryId?: string;
	readonly queuedInput?: unknown;
	readonly state: ClientInputState;
	readonly error?: string;
	readonly canonicalEntryId?: string;
}

export interface ClientInputSequenceValidator {
	apply(entry: SessionEntry): void;
	get(clientMessageId: string): ClientInputSequenceRecord | undefined;
}

function expectedQueuedDelivery(record: ClientInputSequenceRecord): "steer" | "follow_up" | undefined {
	if (record.command === "steer") return "steer";
	if (record.command === "follow_up") return "follow_up";
	if (record.input.streamingBehavior === "steer") return "steer";
	if (record.input.streamingBehavior === "followUp") return "follow_up";
	return undefined;
}

function validateClientInputSequenceEntry(entry: SessionEntry, records: Map<string, ClientInputSequenceRecord>): void {
	if (entry.type === "client_input_receipt") {
		const input = normalizeClientInputPayload(entry.command, entry.input);
		const existing = records.get(entry.clientMessageId);
		if (existing) {
			throw new Error(`Client input id ${JSON.stringify(entry.clientMessageId)} has duplicate durable receipts`);
		}
		records.set(entry.clientMessageId, {
			receiptId: entry.id,
			clientMessageId: entry.clientMessageId,
			command: entry.command,
			...(entry.origin === undefined ? {} : { origin: entry.origin }),
			semanticDigest: entry.semanticDigest,
			input,
			state: "accepted",
		});
		return;
	}
	if (entry.type === "client_input_queued") {
		const record = records.get(entry.clientMessageId);
		if (!record || record.receiptId !== entry.receiptId) {
			throw new Error(`Queued client input ${entry.id} has no matching receipt`);
		}
		if (record.state !== "accepted" && record.state !== "started") {
			throw new Error(`Queued client input ${entry.id} was persisted after dispatch started`);
		}
		const queuedInput = normalizeClientInputQueuedPayload(entry.queuedInput);
		if (queuedInput.delivery !== expectedQueuedDelivery(record)) {
			throw new Error(`Queued client input ${entry.id} conflicts with its requested delivery`);
		}
		if (queuedInput.messages !== undefined && record.origin !== "host") {
			throw new Error(`Queued client input ${entry.id} queues messages, which only a host input may`);
		}
		if (record.queuedInput) {
			throw new Error(`Client input id ${JSON.stringify(entry.clientMessageId)} has duplicate queued entries`);
		}
		record.queuedEntryId = entry.id;
		record.queuedInput = queuedInput;
		record.state = "accepted";
		record.error = undefined;
		return;
	}
	if (entry.type === "client_input_state") {
		const record = records.get(entry.clientMessageId);
		if (!record || record.receiptId !== entry.receiptId) {
			throw new Error(`Client input state ${entry.id} has no matching receipt`);
		}
		if (isTerminalClientInputState(record.state)) {
			throw new Error(`Client input state ${entry.id} follows a terminal state`);
		}
		if (entry.state === "started" && record.state !== "accepted") {
			throw new Error(`Client input state ${entry.id} repeats the started boundary`);
		}
		if (entry.state === "accepted" && record.state !== "started") {
			throw new Error(`Client input state ${entry.id} cannot roll back from ${record.state}`);
		}
		if (entry.state === "withdrawn" && record.state !== "accepted") {
			throw new Error(`Client input state ${entry.id} withdraws an input whose dispatch started`);
		}
		record.state = entry.state;
		record.error = entry.state === "failed" ? entry.error : undefined;
		return;
	}
	if (entry.type !== "message" || entry.clientMessageId === undefined) {
		return;
	}
	const record = records.get(entry.clientMessageId);
	if (!record || record.state !== "started") {
		throw new Error(`Canonical client input ${JSON.stringify(entry.clientMessageId)} requires a started receipt`);
	}
	record.state = "completed";
	record.error = undefined;
	record.canonicalEntryId = entry.id;
}

export function createClientInputSequenceValidator(
	seeds: readonly ClientInputSequenceSeed[] = [],
): ClientInputSequenceValidator {
	const records = new Map<string, ClientInputSequenceRecord>();
	for (const seed of seeds) {
		assertClientMessageIdValue(seed.clientMessageId, "clientInput.clientMessageId");
		idValue(seed.receiptId, "clientInput.receiptId");
		const command = parseClientInputCommand(seed.command, "clientInput.command");
		const input = normalizeClientInputPayload(command, seed.input);
		if (seed.semanticDigest !== digestClientInputPayload(command, input)) {
			throw new Error(`Client input ${JSON.stringify(seed.clientMessageId)} has a mismatched semantic digest`);
		}
		if (records.has(seed.clientMessageId)) {
			throw new Error(`Client input ${JSON.stringify(seed.clientMessageId)} has duplicate state`);
		}
		if (!isClientInputState(seed.state)) {
			throw new Error(`Client input ${JSON.stringify(seed.clientMessageId)} has invalid state`);
		}
		if (seed.origin !== undefined && seed.origin !== "host") {
			throw new Error(`Client input ${JSON.stringify(seed.clientMessageId)} has an invalid origin`);
		}
		const queuedInput =
			seed.queuedInput === undefined ? undefined : normalizeClientInputQueuedPayload(seed.queuedInput);
		const record: ClientInputSequenceRecord = {
			receiptId: seed.receiptId,
			clientMessageId: seed.clientMessageId,
			command,
			...(seed.origin === undefined ? {} : { origin: seed.origin }),
			semanticDigest: seed.semanticDigest,
			input,
			state: seed.state,
			...(seed.queuedEntryId === undefined ? {} : { queuedEntryId: seed.queuedEntryId }),
			...(queuedInput === undefined ? {} : { queuedInput }),
			...(seed.error === undefined ? {} : { error: seed.error }),
			...(seed.canonicalEntryId === undefined ? {} : { canonicalEntryId: seed.canonicalEntryId }),
		};
		if ((record.queuedEntryId === undefined) !== (record.queuedInput === undefined)) {
			throw new Error(`Client input ${JSON.stringify(seed.clientMessageId)} has incomplete queued state`);
		}
		if (record.queuedInput && record.queuedInput.delivery !== expectedQueuedDelivery(record)) {
			throw new Error(`Client input ${JSON.stringify(seed.clientMessageId)} has conflicting queued state`);
		}
		if (record.queuedInput?.messages !== undefined && record.origin !== "host") {
			throw new Error(
				`Client input ${JSON.stringify(seed.clientMessageId)} queues messages, which only a host input may`,
			);
		}
		if (
			(record.state !== "failed" && record.error !== undefined) ||
			(record.error !== undefined && Array.from(record.error).length > CLIENT_INPUT_ERROR_MAX_SCALARS)
		) {
			throw new Error(`Client input ${JSON.stringify(seed.clientMessageId)} has invalid terminal state`);
		}
		if (record.queuedEntryId !== undefined) idValue(record.queuedEntryId, "clientInput.queuedEntryId");
		if (record.canonicalEntryId !== undefined) idValue(record.canonicalEntryId, "clientInput.canonicalEntryId");
		records.set(seed.clientMessageId, record);
	}
	return {
		apply(entry) {
			validateClientInputSequenceEntry(entry, records);
		},
		get(clientMessageId) {
			return records.get(clientMessageId);
		},
	};
}

export function validatePersistedSessionEntrySequence(
	values: readonly unknown[],
	options: { snapshot?: boolean } = {},
): Array<SessionEntry & { ordinal: number }> {
	const entries: Array<SessionEntry & { ordinal: number }> = [];
	const byId = new Map<string, SessionEntry>();
	const clientInputs = createClientInputSequenceValidator();
	let sawStartingGitContext = false;
	let sawPrReviewBinding = false;
	for (const [index, value] of values.entries()) {
		const entry = parsePersistedSessionEntry(value);
		if (entry.ordinal !== index + 1) {
			throw new Error(`Session entry ${entry.id} has a non-contiguous ordinal`);
		}
		validateEntryReferences(entry, byId);
		clientInputs.apply(entry);
		if (entry.type === "session_start_git_context") {
			if (sawStartingGitContext) throw new Error("Session contains more than one starting Git context entry");
			sawStartingGitContext = true;
		}
		if (entry.type === "pr_review_binding") {
			if (sawPrReviewBinding) throw new Error("Session contains more than one PR review binding entry");
			sawPrReviewBinding = true;
		}
		if (options.snapshot && isHostOnlySessionEntryType(entry.type) && entry.type !== "leaf") {
			throw new Error(`Session snapshot contains unsupported host-only entry: ${entry.type}`);
		}
		if (options.snapshot && entry.type === "message" && entry.clientMessageId !== undefined) {
			throw new Error("Session snapshot contains a transport-owned client message identity");
		}
		if (options.snapshot && entry.type === "leaf" && index !== values.length - 1) {
			throw new Error("Session snapshot leaf must be the final entry");
		}
		entries.push(entry);
		byId.set(entry.id, entry);
	}
	if (options.snapshot) {
		const leafCount = entries.filter((entry) => entry.type === "leaf").length;
		if (leafCount !== 1) throw new Error("Session snapshot must contain exactly one final leaf entry");
	}
	return entries;
}

export function validateSessionEntryAdmissionReferences(
	entry: SessionEntry,
	byId: SessionEntryIndex,
	nextOrdinal: number,
): void {
	validateEntryReferences({ ...entry, ordinal: nextOrdinal }, byId);
}

export function parseSessionSnapshotHeader(
	value: unknown,
	expectedVersion: number,
	expectedSnapshotVersion: number,
): SessionSnapshotHeader {
	const canonical = cloneCanonicalData(value, "Session snapshot header");
	const header = record(canonical, "$header");
	exactKeys(
		header,
		"$header",
		["type", "version", "snapshotVersion", "id", "timestamp", "cwd"],
		["parentSessionDirectory", "parentStoreId", "parentSessionId", "parentSessionGeneration", "origin"],
	);
	if (header.type !== "session") fail("$header.type", "expected session");
	if (header.version !== expectedVersion) fail("$header.version", `expected ${expectedVersion}`);
	if (header.snapshotVersion !== expectedSnapshotVersion) {
		fail("$header.snapshotVersion", `expected ${expectedSnapshotVersion}`);
	}
	assertValidSessionIdValue(header.id, "$header.id");
	canonicalTimestamp(header.timestamp, "$header.timestamp");
	nonEmptyString(header.cwd, "$header.cwd");
	if (header.origin !== undefined && header.origin !== "subagent") fail("$header.origin", "invalid origin");
	const parentKeys = [
		"parentSessionDirectory",
		"parentStoreId",
		"parentSessionId",
		"parentSessionGeneration",
	] as const;
	const parentCount = parentKeys.filter((key) => Object.hasOwn(header, key)).length;
	if (parentCount !== 0 && parentCount !== parentKeys.length) {
		fail("$header", "parent reference must be complete");
	}
	if (parentCount > 0) {
		nonEmptyString(header.parentSessionDirectory, "$header.parentSessionDirectory");
		idValue(header.parentStoreId, "$header.parentStoreId");
		assertValidSessionIdValue(header.parentSessionId, "$header.parentSessionId");
		idValue(header.parentSessionGeneration, "$header.parentSessionGeneration");
	}
	return canonical as unknown as SessionSnapshotHeader;
}

export function isValidSessionId(value: unknown): value is string {
	return typeof value === "string" && value.length <= SESSION_ID_MAX_CHARACTERS && SESSION_ID_PATTERN.test(value);
}

function assertValidSessionIdValue(value: unknown, path: string): asserts value is string {
	if (!isValidSessionId(value)) fail(path, "invalid session identity");
}

export function parseSessionReference(value: unknown, description = "Session reference"): SessionReference {
	const canonical = cloneCanonicalData(value, description);
	validateSessionReference(canonical, "$reference");
	return canonical as unknown as SessionReference;
}

export function isValidClientMessageId(value: unknown): value is string {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value.length > RPC_CLIENT_MESSAGE_ID_MAX_CHARS ||
		value.startsWith(RPC_RUNTIME_QUEUE_ENTRY_ID_PREFIX)
	) {
		return false;
	}
	return value.match(CLIENT_INPUT_ID_PATTERN)?.[0] === value;
}

function assertClientMessageIdValue(value: unknown, path: string): asserts value is string {
	if (!isValidClientMessageId(value)) fail(path, "invalid client input identity");
}

function normalizeClientInputImages(value: unknown): ImageContent[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new Error("Client input images must be an array");
	if (value.length > RPC_CONVERSATION_INPUT_MAX_IMAGES) {
		throw new Error(`Client input images exceed the ${RPC_CONVERSATION_INPUT_MAX_IMAGES}-image limit`);
	}

	let aggregateBytes = 0;
	return value.map((candidate, index) => {
		const image = record(candidate, `clientInput.images[${index}]`);
		exactKeys(image, `clientInput.images[${index}]`, ["type", "mimeType", "data"]);
		if (image.type !== "image" || typeof image.mimeType !== "string" || typeof image.data !== "string") {
			throw new Error(`Client input image ${index} is invalid`);
		}
		nonEmptyString(image.mimeType, `clientInput.images[${index}].mimeType`);
		const mimeTypeBytes = Buffer.byteLength(image.mimeType, "utf8");
		if (mimeTypeBytes > RPC_CONVERSATION_INPUT_IMAGE_MIME_TYPE_MAX_UTF8_BYTES) {
			throw new Error(
				`Client input image ${index} MIME type exceeds the ${RPC_CONVERSATION_INPUT_IMAGE_MIME_TYPE_MAX_UTF8_BYTES}-byte UTF-8 limit`,
			);
		}
		const dataBytes = Buffer.byteLength(image.data, "utf8");
		if (dataBytes > RPC_CONVERSATION_INPUT_IMAGE_DATA_MAX_UTF8_BYTES) {
			throw new Error(
				`Client input image ${index} data exceeds the ${RPC_CONVERSATION_INPUT_IMAGE_DATA_MAX_UTF8_BYTES}-byte UTF-8 limit`,
			);
		}
		aggregateBytes += mimeTypeBytes + dataBytes;
		if (aggregateBytes > RPC_CONVERSATION_INPUT_IMAGES_MAX_UTF8_BYTES) {
			throw new Error(
				`Client input images exceed the ${RPC_CONVERSATION_INPUT_IMAGES_MAX_UTF8_BYTES}-byte UTF-8 limit`,
			);
		}
		return { type: "image", mimeType: image.mimeType, data: image.data };
	});
}

function normalizeClientInputContent(message: unknown, images: unknown): { message: string; images: ImageContent[] } {
	if (typeof message !== "string") throw new Error("Client input message must be a string");
	if (Buffer.byteLength(message, "utf8") > RPC_CONVERSATION_INPUT_MESSAGE_MAX_UTF8_BYTES) {
		throw new Error(
			`Client input message exceeds the ${RPC_CONVERSATION_INPUT_MESSAGE_MAX_UTF8_BYTES}-byte UTF-8 limit`,
		);
	}
	const normalizedImages = normalizeClientInputImages(images);
	if (
		Buffer.byteLength(JSON.stringify({ message, images: normalizedImages }), "utf8") >
		RPC_CONVERSATION_INPUT_MAX_SERIALIZED_BYTES
	) {
		throw new Error(`Client input exceeds the ${RPC_CONVERSATION_INPUT_MAX_SERIALIZED_BYTES}-byte serialized limit`);
	}
	return { message, images: normalizedImages };
}

function isClientInputState(value: unknown): value is ClientInputState {
	return (
		value === "accepted" ||
		value === "started" ||
		value === "completed" ||
		value === "failed" ||
		value === "withdrawn"
	);
}

/** Completed, failed, and withdrawn inputs never change state again. */
export function isTerminalClientInputState(state: ClientInputState): boolean {
	return state === "completed" || state === "failed" || state === "withdrawn";
}

function parseClientInputCommand(value: unknown, path: string): ClientInputCommand {
	if (value === "prompt" || value === "steer" || value === "follow_up") return value;
	return fail(path, "invalid client input command");
}

export function normalizeClientInputPayload(command: ClientInputCommand, value: unknown): ClientInputPayload {
	const canonical = cloneCanonicalData(value, "Client input receipt payload");
	const input = record(canonical, "clientInput");
	exactKeys(input, "clientInput", ["message"], ["images", "streamingBehavior"]);
	const content = normalizeClientInputContent(input.message, input.images);
	const streamingBehavior = input.streamingBehavior;
	if (streamingBehavior !== undefined && streamingBehavior !== "steer" && streamingBehavior !== "followUp") {
		throw new Error("Client input streaming behavior is invalid");
	}
	if (command !== "prompt" && streamingBehavior !== undefined) {
		throw new Error("Only prompt inputs may specify streaming behavior");
	}
	return { ...content, ...(streamingBehavior === undefined ? {} : { streamingBehavior }) };
}

export function normalizeClientInputQueuedPayload(value: unknown): ClientInputQueuedPayload {
	const canonical = cloneCanonicalData(value, "Queued client input payload");
	const input = record(canonical, "queuedInput");
	exactKeys(input, "queuedInput", ["delivery", "message"], ["images", "messages", "wake"]);
	if (input.delivery !== "steer" && input.delivery !== "follow_up") {
		throw new Error("Client input queued delivery is invalid");
	}
	const queued: ClientInputQueuedPayload = {
		delivery: input.delivery,
		...normalizeClientInputContent(input.message, input.images),
	};
	if (input.messages === undefined) {
		if (input.wake !== undefined) throw new Error("Only queued host messages may be quiet");
		return queued;
	}
	// A host input queues the messages it delivers, validated like message entries.
	if (!Array.isArray(input.messages) || input.messages.length === 0) {
		throw new Error("Client input queued messages must be a non-empty array");
	}
	for (const [index, message] of input.messages.entries()) {
		validateAgentMessage(message, `queuedInput.messages[${index}]`);
	}
	// Quiet host input (a `message` work notice) never starts a turn.
	if (input.wake !== undefined && input.wake !== false) throw new Error("Client input queued wake is invalid");
	return {
		...queued,
		messages: input.messages as NonNullable<ClientInputQueuedPayload["messages"]>,
		...(input.wake === false ? { wake: false as const } : {}),
	};
}

export function digestClientInputPayload(command: ClientInputCommand, input: ClientInputPayload): string {
	return createHash("sha256")
		.update(JSON.stringify({ command, ...input }))
		.digest("hex");
}

export function boundClientInputError(error: string): string {
	const scalars = Array.from(error);
	return scalars.length <= CLIENT_INPUT_ERROR_MAX_SCALARS
		? error
		: `${scalars.slice(0, CLIENT_INPUT_ERROR_MAX_SCALARS - 1).join("")}…`;
}
