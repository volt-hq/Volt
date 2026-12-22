/**
 * What a gateway result's collapsed card says, recorded in the tool result's
 * `details.summary` where the result is made. The presenter reads it instead
 * of recovering the same facts from the text the model gets, which is joined,
 * bounded, and possibly rewritten by hooks. The model never sees it.
 */
import { isDeepStrictEqual } from "node:util";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { omitUndefined } from "../../utils/json.ts";
import { ellipsize, isRecord } from "../tools/present-utils.ts";
import { stripTerminalControls } from "../ui/ansi-tokens.ts";
import { MCP_DIRECT_TOOL_PREFIX } from "./config.ts";
import type { McpGatewayInput, McpSearchMatch } from "./types.ts";

const LABEL_MAX_CHARS = 240;
const closed = { additionalProperties: false } as const;

export const McpResultSummarySchema = Type.Object(
	{
		/**
		 * The one line a collapsed card shows. The only text cut here: the remote sanitizer drops a host path a cut
		 * left half of only from a field named `label` or `description`.
		 */
		label: Type.Optional(Type.String()),
		/** The action returned without everything it was asked for; `label` says what is missing. */
		incomplete: Type.Optional(Type.Literal(true)),
		/**
		 * Matches returned, servers, or catalog entries: all a `list_tools` catalog has, or those on the page. None when
		 * there is no catalog to count.
		 */
		count: Type.Optional(Type.Integer({ minimum: 0 })),
		/** Matches were omitted, or another page follows. */
		more: Type.Optional(Type.Literal(true)),
		/** The match, when a search returned exactly one and dropped none to fit its budget. Its limit may hide others. */
		match: Type.Optional(Type.Object({ server: Type.String(), tool: Type.String(), title: Type.String() }, closed)),
		/** The access of the called or described tool, or of `match`. */
		risk: Type.Optional(
			Type.Union([
				Type.Literal("read"),
				Type.Literal("write"),
				Type.Literal("destructive"),
				Type.Literal("unknown"),
			]),
		),
		/** Whether the server is enabled after `set_enabled`, or MCP itself for `status`. */
		enabled: Type.Optional(Type.Boolean()),
		/** The gateway bounded the output, and where the rest is when it could be stored. */
		truncated: Type.Optional(Type.Object({ cacheId: Type.Optional(Type.String()) }, closed)),
	},
	closed,
);

export type McpResultSummary = Static<typeof McpResultSummarySchema>;

/** The summary `details` hold, all of it or none: a hook may have replaced it, and older results have none. */
export function recordedMcpSummary(details: unknown): McpResultSummary | undefined {
	return isRecord(details) && Check(McpResultSummarySchema, details.summary) ? details.summary : undefined;
}

/** The server tool a direct tool's result names, if it does: one that ran it does. */
export function recordedMcpTarget(details: unknown): { server: string; tool: string } | undefined {
	return isRecord(details) && typeof details.server === "string" && typeof details.tool === "string"
		? { server: details.server, tool: details.tool }
		: undefined;
}

/** The first line of `text` that shows something. */
function labelOf(text: unknown): string | undefined {
	if (typeof text !== "string") return undefined;
	const line = stripTerminalControls(text)
		.split("\n")
		.find((candidate) => candidate.trim() !== "");
	return line === undefined ? undefined : ellipsize(line.trim(), LABEL_MAX_CHARS);
}

/** What a JSON object says in words, if it says anything. */
function messageOf(value: unknown): string | undefined {
	if (!isRecord(value)) return undefined;
	const nested = isRecord(value.error) ? value.error.message : undefined;
	return labelOf(value.error) ?? labelOf(nested) ?? labelOf(value.message);
}

/**
 * The line a tool call's result shows collapsed: the first its content blocks, then its structured content, have to
 * say. Data is not something to say: a JSON object counts only for its error or message, and an array not at all.
 */
export function callResultLabel(result: CallToolResult): string | undefined {
	for (const block of result.content) {
		if (block.type !== "text") continue;
		let data: unknown;
		try {
			data = JSON.parse(block.text);
		} catch {
			// Prose, including lines that start with a bracket, such as `[1/3] Compiling`.
		}
		const label = typeof data === "object" && data !== null ? messageOf(data) : labelOf(block.text);
		if (label !== undefined) return label;
	}
	return messageOf(result.structuredContent);
}

function list(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

/** The facts of `action`'s result as the manager returned it, before the gateway bounds it. */
export function summarizeMcpResult(action: McpGatewayInput["action"], result: unknown): McpResultSummary {
	if (!isRecord(result)) return {};
	const summary: McpResultSummary = {};
	// Why the result is less than what was asked for.
	const gaps: unknown[] = [];
	const count = (entries: unknown, more = result.nextCursor !== undefined): void => {
		summary.count = list(entries).length;
		if (more) summary.more = true;
	};
	const server = isRecord(result.server) ? result.server : {};
	switch (action) {
		case "search": {
			const matches = list(result.matches) as McpSearchMatch[];
			count(matches, result.moreMatches === true);
			if (matches.length === 1 && !summary.more) {
				const { server, tool, title, risk } = matches[0];
				summary.match = { server, tool, title };
				summary.risk = risk;
			}
			const coverage = isRecord(result.coverage) ? result.coverage : {};
			const unsearched = [...list(coverage.missingServers), ...list(coverage.staleServers)];
			if (unsearched.length > 0) {
				gaps.push(`Reconnect to search servers with missing or outdated tool catalogs: ${unsearched.join(", ")}.`);
			}
			gaps.push(result.schemaOmitted);
			break;
		}
		case "describe":
			if (result.status === "metadata_missing") gaps.push("Connect to the server to refresh its tools.");
			else summary.risk = result.risk as McpResultSummary["risk"];
			break;
		case "call":
			summary.risk = result.risk as McpResultSummary["risk"];
			break;
		case "status": {
			count(result.servers);
			if (typeof result.enabled === "boolean") summary.enabled = result.enabled;
			const diagnostic = list(result.diagnostics)[0];
			if (isRecord(diagnostic)) {
				gaps.push([diagnostic.severity, diagnostic.serverId, diagnostic.message].filter(Boolean).join(": "));
			}
			break;
		}
		case "list_servers":
			count(result.servers);
			break;
		case "list_tools":
			// Only a loaded catalog has a hash. Without one, the server's tools are unknown, not none.
			if (result.metadataHash === undefined) {
				gaps.push("This server's tool catalog is unavailable. Connect to the server to load it.");
				break;
			}
			count(result.tools);
			if (typeof result.total === "number") summary.count = result.total;
			if (result.oversizedEntry === true) {
				gaps.push("Tool entry was too large to return.");
				summary.truncated = cacheOf(result);
			}
			if (result.stale === true) gaps.push("This tool catalog may be out of date.");
			break;
		case "list_resources":
			count(result.resources);
			break;
		case "list_prompts":
			count(result.prompts);
			break;
		case "disconnect":
			if (server.status === "error") summary.label = labelOf(server.lastError);
			break;
		case "set_enabled":
			if (typeof server.enabled === "boolean") summary.enabled = server.enabled;
			break;
		case "read_cache":
			if (result.selectionRequired === true) gaps.push(result.message);
			break;
		default:
			break;
	}
	const missing = labelOf(gaps.filter(Boolean).join(" "));
	if (missing !== undefined) {
		summary.label = missing;
		summary.incomplete = true;
	}
	// Tool results are JSON data, which has no undefined.
	return omitUndefined(summary);
}

/** The summary of an action that threw. */
export function summarizeMcpError(message: string): McpResultSummary {
	const label = labelOf(message);
	return label === undefined ? {} : { label };
}

/**
 * Whether the MCP card can show the summary in `details` of a result of `toolName`. A tool an extension owns can have a
 * card of its own, but its results outlive it: once it is gone, they present as the host's tool of that name would, a
 * direct tool's only when they name their target.
 */
function showsMcpSummary(toolName: string, extensionOwned: boolean, details: unknown): boolean {
	if (recordedMcpSummary(details) === undefined) return false;
	if (toolName === "mcp") return true;
	return toolName.startsWith(MCP_DIRECT_TOOL_PREFIX) && (!extensionOwned || recordedMcpTarget(details) !== undefined);
}

/**
 * `after`, what an extension hook made of a tool's result `before`, without a summary that no longer tells what the
 * result says. The summary quotes the original, so once a hook changed the text and left the summary, an MCP card could
 * show what the hook removed. Details no MCP card shows are the tool's own, and stay as they are.
 */
export function withoutStaleMcpSummary<T extends { readonly content: unknown; readonly details?: unknown }>(
	tool: { readonly name: string; readonly extensionOwned: boolean },
	before: { readonly content: unknown; readonly details?: unknown },
	after: T,
): T {
	if (!isRecord(before.details) || !isRecord(after.details)) return after;
	if (!showsMcpSummary(tool.name, tool.extensionOwned, after.details)) return after;
	if (isDeepStrictEqual(before.content, after.content)) return after;
	if (!isDeepStrictEqual(before.details.summary, after.details.summary)) return after;
	const { summary: _stale, ...details } = after.details;
	return { ...after, details };
}

function cacheOf(result: Record<string, unknown>): { cacheId?: string } {
	return isRecord(result.cache) && typeof result.cache.id === "string" ? { cacheId: result.cache.id } : {};
}

/** `summary` with what the result leaves out once `formatGatewayResult` bounded it. */
export function withMcpBounds(summary: McpResultSummary, formatted: unknown): McpResultSummary {
	if (!isRecord(formatted)) return summary;
	const bounded = { ...summary };
	// Bounding shortens a cached page and moves its cursor, instead of truncating it.
	if (formatted.action === "read_cache" && (formatted.nextCursor ?? formatted.nextOffset) !== undefined) {
		bounded.more = true;
	}
	if (isRecord(formatted.truncation) && formatted.truncation.truncated === true)
		bounded.truncated = cacheOf(formatted);
	return bounded;
}
