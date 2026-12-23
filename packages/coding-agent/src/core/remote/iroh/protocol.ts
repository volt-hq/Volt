import { Buffer } from "node:buffer";
import {
	IROH_REMOTE_HOST_HANDSHAKE_FAILURE_OUTCOMES,
	IROH_REMOTE_OUTCOMES,
	IROH_REMOTE_WORKING_DIRECTORY_MAX_CHARS,
	IROH_REMOTE_WORKING_DIRECTORY_MAX_UTF8_BYTES,
	IROH_REMOTE_WORKTREE_ID_PATTERN_SOURCE,
	type IrohRemoteHostHandshakeFailureOutcome,
	type IrohRemoteOutcome,
	type IrohRemoteRelayMode,
} from "@hansjm10/volt-protocol/remote-handshake";

export {
	IROH_REMOTE_ALPN,
	IROH_REMOTE_HANDSHAKE_TYPE,
	IROH_REMOTE_HELLO_TYPE,
	IROH_REMOTE_HOST_HANDSHAKE_FAILURE_OUTCOMES,
	IROH_REMOTE_OUTCOMES,
	type IrohRemoteHostHandshakeFailureOutcome,
	type IrohRemoteOutcome,
	type IrohRemoteRelayMode,
} from "@hansjm10/volt-protocol/remote-handshake";

export const IROH_REMOTE_HOST_STORAGE_FULL_MESSAGE =
	"Computer storage is full. Free space on the computer, then retry.";
export const IROH_REMOTE_TICKET_PREFIX = "volt+iroh://v1/";
export const IROH_REMOTE_MULTI_STREAMS_FEATURE = "multi_streams.v1";
export const IROH_REMOTE_CONVERSATION_STREAMS_FEATURE = "conversation_streams.v1";
export const IROH_REMOTE_WORKTREES_FEATURE = "worktrees.v1";
export const IROH_REMOTE_WORKING_DIRECTORIES_FEATURE = "working_directories.v1";
export const IROH_REMOTE_SESSION_RUNTIME_STATE_FEATURE = "session_runtime_state.v1";
export const IROH_REMOTE_AGENT_OPTIONS_FEATURE = "agent_options.v1";
/** The host serves the opt-in `work_directory` live value to a client whose hello names it in `accepts.liveValues`. */
export const IROH_REMOTE_WORK_DIRECTORY_FEATURE = "work_directory.v1";
export const IROH_REMOTE_HOST_FEATURES = [
	IROH_REMOTE_MULTI_STREAMS_FEATURE,
	IROH_REMOTE_CONVERSATION_STREAMS_FEATURE,
	IROH_REMOTE_WORKTREES_FEATURE,
	IROH_REMOTE_WORKING_DIRECTORIES_FEATURE,
	IROH_REMOTE_SESSION_RUNTIME_STATE_FEATURE,
	IROH_REMOTE_AGENT_OPTIONS_FEATURE,
	IROH_REMOTE_WORK_DIRECTORY_FEATURE,
] as const;

/** Daemon-managed worktree ids: lowercase slug, unique per workspace. */
export const IROH_REMOTE_WORKTREE_ID_PATTERN = new RegExp(IROH_REMOTE_WORKTREE_ID_PATTERN_SOURCE);

export function isIrohRemoteWorktreeId(value: unknown): value is string {
	return typeof value === "string" && IROH_REMOTE_WORKTREE_ID_PATTERN.test(value);
}

export function isIrohRemoteWorkingDirectory(value: unknown): value is string {
	return typeof value === "string" && getIrohRemoteWorkingDirectoryValidationError(value) === undefined;
}

export function getIrohRemoteWorkingDirectoryValidationError(value: string): string | undefined {
	if (value.length === 0) {
		return "workingDirectory must be omitted for the workspace root";
	}
	if (
		value.length > IROH_REMOTE_WORKING_DIRECTORY_MAX_CHARS ||
		Buffer.byteLength(value, "utf8") > IROH_REMOTE_WORKING_DIRECTORY_MAX_UTF8_BYTES
	) {
		return "workingDirectory exceeds maximum length";
	}
	if (value.includes("\0") || hasAsciiControlCharacter(value)) {
		return "workingDirectory must not contain control characters";
	}
	if (value.startsWith("/") || value.startsWith("//") || value.includes("\\") || /^[A-Za-z]:/.test(value)) {
		return "workingDirectory must be a relative POSIX path";
	}
	for (const segment of value.split("/")) {
		if (segment === "" || segment === "." || segment === ".." || segment.toLowerCase() === ".git") {
			return "workingDirectory must not contain empty, '.', '..', or '.git' path segments";
		}
	}
	return undefined;
}
export const DEFAULT_IROH_REMOTE_ALLOW_TOOLS =
	"read,bash,edit,write,image_gen,web_search,web_fetch,grep,find,ls,inspect,lsp,subagent,subagent_registry,mcp,jobs,run_code,worktree";
// lsp is listed because its rename/fix actions apply workspace-wide edits. image_gen can read/upload local images and write files.
// run_code is not: its scripts call only the conversation's other active tools, each call under the same grant.
// Nor is worktree: it moves where the other tools work, into a worktree of the same repository, and creates or
// removes only daemon-managed checkouts, which bash can already do with git.
export const IROH_REMOTE_UNSAFE_TOOL_NAMES = [
	"bash",
	"edit",
	"write",
	"image_gen",
	"web_search",
	"web_fetch",
	"lsp",
] as const;
const IROH_REMOTE_UNSAFE_TOOL_NAME_SET = new Set<string>(IROH_REMOTE_UNSAFE_TOOL_NAMES);
const IROH_REMOTE_OUTCOME_SET = new Set<string>(IROH_REMOTE_OUTCOMES);
const IROH_REMOTE_HOST_HANDSHAKE_FAILURE_OUTCOME_SET = new Set<string>(IROH_REMOTE_HOST_HANDSHAKE_FAILURE_OUTCOMES);

export type IrohRemoteHostFeature = (typeof IROH_REMOTE_HOST_FEATURES)[number];

export function isIrohRemoteRelayMode(value: unknown): value is IrohRemoteRelayMode {
	return value === "disabled" || value === "development" || value === "production";
}

export function isIrohRemoteRelayUrls(value: unknown): value is string[] {
	return Array.isArray(value) && value.length > 0 && value.every((url) => typeof url === "string" && url.length > 0);
}

export function isIrohRemoteOutcome(value: unknown): value is IrohRemoteOutcome {
	return typeof value === "string" && IROH_REMOTE_OUTCOME_SET.has(value);
}

export function isIrohRemoteHostHandshakeFailureOutcome(
	value: unknown,
): value is IrohRemoteHostHandshakeFailureOutcome {
	return typeof value === "string" && IROH_REMOTE_HOST_HANDSHAKE_FAILURE_OUTCOME_SET.has(value);
}

export class IrohRemoteOutcomeError extends Error {
	readonly outcome: IrohRemoteOutcome;

	constructor(outcome: IrohRemoteOutcome, message: string) {
		super(`${outcome}: ${message}`);
		this.name = "IrohRemoteOutcomeError";
		this.outcome = outcome;
	}
}

/** Recognize disk/quota exhaustion through Error.cause and AggregateError chains. */
export function isIrohRemoteHostStorageFullError(error: unknown): boolean {
	const pending: unknown[] = [error];
	const seen = new Set<unknown>();
	while (pending.length > 0) {
		const current = pending.pop();
		if ((typeof current !== "object" && typeof current !== "function") || current === null || seen.has(current)) {
			continue;
		}
		seen.add(current);
		const record = current as Record<string, unknown>;
		if (record.code === "ENOSPC" || record.code === "EDQUOT") return true;
		if (record.cause !== undefined) pending.push(record.cause);
		if (Array.isArray(record.errors)) pending.push(...record.errors);
	}
	return false;
}

export function normalizeIrohRemoteAllowTools(
	allowTools: string | undefined,
	defaultAllowTools: string = DEFAULT_IROH_REMOTE_ALLOW_TOOLS,
): string {
	const tools = parseIrohRemoteAllowToolNames(allowTools ?? defaultAllowTools);
	return tools.join(",");
}

export function parseIrohRemoteAllowTools(
	allowTools: string | undefined,
	defaultAllowTools: string = DEFAULT_IROH_REMOTE_ALLOW_TOOLS,
): string[] {
	const normalized = normalizeIrohRemoteAllowTools(allowTools, defaultAllowTools);
	return normalized.length === 0 ? [] : normalized.split(",");
}

export function usesDefaultIrohRemoteAllowTools(
	allowTools: string | undefined,
	defaultAllowTools: string = DEFAULT_IROH_REMOTE_ALLOW_TOOLS,
): boolean {
	const tools = new Set(parseIrohRemoteAllowTools(allowTools, defaultAllowTools));
	const defaultTools = new Set(parseIrohRemoteAllowToolNames(defaultAllowTools));
	return tools.size === defaultTools.size && Array.from(tools).every((tool) => defaultTools.has(tool));
}

/**
 * Reduce a grant to its persistence representation. A persisted grant never has
 * default-grant semantics: default-equivalent grants (set equality, so order,
 * duplicates, and whitespace do not matter) are represented as `undefined` and
 * resolve against the CURRENT default at use time, so new builtin tools reach
 * default-grant clients without per-record migrations. The empty string is a
 * real grant (deny-all), never collapsed to `undefined`.
 *
 * Intent is deliberately inferred, not recorded: an explicit list that equals
 * the default set becomes tracking, and a snapshot of a *previous* default
 * stays pinned (indistinguishable from an explicit grant that equaled it, so
 * freezing is the security-conservative reading; such records re-pair or reset
 * access to start tracking).
 */
export function canonicalizePersistedIrohRemoteAllowTools(
	allowTools: string | undefined,
	defaultAllowTools: string = DEFAULT_IROH_REMOTE_ALLOW_TOOLS,
): string | undefined {
	if (allowTools === undefined || usesDefaultIrohRemoteAllowTools(allowTools, defaultAllowTools)) {
		return undefined;
	}
	return uniqueIrohRemoteAllowToolNames(parseIrohRemoteAllowToolNames(allowTools)).join(",");
}

export interface IrohRemoteRuntimeToolPolicy {
	tools: string[];
	allowUnlistedExtensionTools: boolean;
	/** Tool names denied even where allowUnlistedExtensionTools would permit them. Present only when non-empty. */
	denyTools?: string[];
}

export interface ResolveIrohRemoteRuntimeToolPolicyOptions {
	/** Persisted pair-time grant. This is always the maximum authority. */
	clientAllowTools: string;
	/** Optional workspace ceiling. Missing means no additional restriction. */
	workspaceAllowTools?: string;
	/** Exact daemon ceiling. Null means unrestricted; an empty array denies every tool. */
	daemonAllowTools: readonly string[] | null;
	/** Tool names taken away from what the layers allow. Missing or empty denies nothing. */
	denyTools?: readonly string[];
	/** Default grant to resolve against; tests inject alternate defaults here. */
	defaultAllowTools?: string;
}

/**
 * Compose daemon-owned runtime policy without letting a host or workspace
 * policy widen the grant persisted for a paired client.
 *
 * Default grants permit extension tools that are not known until resource
 * loading. That wildcard applies only to non-default tool names, and survives
 * only when every present policy layer has default-grant semantics.
 *
 * Denied names are removed from the listed tools and also travel with the
 * policy: under the wildcard, an extension's tool of that name would otherwise
 * get through.
 */
export function resolveIrohRemoteRuntimeToolPolicy(
	options: ResolveIrohRemoteRuntimeToolPolicyOptions,
): IrohRemoteRuntimeToolPolicy {
	const defaultAllowTools = options.defaultAllowTools ?? DEFAULT_IROH_REMOTE_ALLOW_TOOLS;
	const defaultTools = new Set(parseIrohRemoteAllowToolNames(defaultAllowTools));
	const layers: Array<{ tools: string[]; toolSet: Set<string>; allowUnlistedExtensionTools: boolean }> = [];
	const addStringLayer = (allowTools: string): void => {
		const tools = uniqueIrohRemoteAllowToolNames(parseIrohRemoteAllowTools(allowTools, defaultAllowTools));
		layers.push({
			tools,
			toolSet: new Set(tools),
			allowUnlistedExtensionTools: usesDefaultIrohRemoteAllowTools(allowTools, defaultAllowTools),
		});
	};

	addStringLayer(options.clientAllowTools);
	if (options.workspaceAllowTools !== undefined) {
		addStringLayer(options.workspaceAllowTools);
	}
	if (options.daemonAllowTools !== null) {
		const tools = uniqueIrohRemoteAllowToolNames(options.daemonAllowTools);
		layers.push({ tools, toolSet: new Set(tools), allowUnlistedExtensionTools: false });
	}

	const candidates = uniqueIrohRemoteAllowToolNames(layers.flatMap((layer) => layer.tools));
	const denyTools = uniqueIrohRemoteAllowToolNames(options.denyTools ?? []);
	return {
		tools: candidates.filter(
			(tool) =>
				!denyTools.includes(tool) &&
				layers.every(
					(layer) => layer.toolSet.has(tool) || (layer.allowUnlistedExtensionTools && !defaultTools.has(tool)),
				),
		),
		allowUnlistedExtensionTools: layers.every((layer) => layer.allowUnlistedExtensionTools),
		...(denyTools.length === 0 ? {} : { denyTools }),
	};
}

/**
 * Return whether every tool permitted by policy is also permitted by ceiling.
 *
 * A tool the ceiling denies is outside it, even where the ceiling's wildcard
 * would accept the name. A policy with the wildcard could load any of those
 * tools from an extension, so it must itself deny every name the ceiling denies.
 */
export function isIrohRemoteRuntimeToolPolicyWithin(
	policy: IrohRemoteRuntimeToolPolicy,
	ceiling: IrohRemoteRuntimeToolPolicy,
	defaultAllowTools: string = DEFAULT_IROH_REMOTE_ALLOW_TOOLS,
): boolean {
	if (policy.allowUnlistedExtensionTools && !ceiling.allowUnlistedExtensionTools) {
		return false;
	}
	const ceilingDenyTools = ceiling.denyTools ?? [];
	if (policy.allowUnlistedExtensionTools && !ceilingDenyTools.every((tool) => policy.denyTools?.includes(tool))) {
		return false;
	}
	const defaultTools = new Set(parseIrohRemoteAllowToolNames(defaultAllowTools));
	const ceilingTools = new Set(ceiling.tools);
	return policy.tools.every(
		(tool) =>
			!ceilingDenyTools.includes(tool) &&
			(ceilingTools.has(tool) || (ceiling.allowUnlistedExtensionTools && !defaultTools.has(tool))),
	);
}

function hasAsciiControlCharacter(value: string): boolean {
	for (const char of value) {
		const code = char.charCodeAt(0);
		if (code <= 0x1f || code === 0x7f) {
			return true;
		}
	}
	return false;
}

function parseIrohRemoteAllowToolNames(allowTools: string): string[] {
	return allowTools
		.split(",")
		.map((tool) => tool.trim())
		.filter((tool) => tool.length > 0);
}

function uniqueIrohRemoteAllowToolNames(toolNames: readonly string[]): string[] {
	const tools: string[] = [];
	const seen = new Set<string>();
	for (const toolName of toolNames) {
		const tool = toolName.trim();
		if (tool.length === 0 || seen.has(tool)) {
			continue;
		}
		seen.add(tool);
		tools.push(tool);
	}
	return tools;
}

export function getIrohRemoteUnsafeAllowedTools(allowTools: string): string[] {
	const unsafeTools: string[] = [];
	const seenUnsafeTools = new Set<string>();
	for (const toolName of allowTools.split(",")) {
		const normalizedToolName = toolName.trim();
		if (!IROH_REMOTE_UNSAFE_TOOL_NAME_SET.has(normalizedToolName) || seenUnsafeTools.has(normalizedToolName)) {
			continue;
		}
		seenUnsafeTools.add(normalizedToolName);
		unsafeTools.push(normalizedToolName);
	}
	return unsafeTools;
}
