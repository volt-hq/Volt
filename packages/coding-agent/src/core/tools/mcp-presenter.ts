/** Compact MCP summaries with the technical details available on expansion. */
import { isDeepStrictEqual } from "node:util";
import {
	PRESENTATION_MAX_SERIALIZED_BYTES,
	PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES,
	type ToolPresentation,
	type UiNode,
	type UiNodeStyledText,
} from "@hansjm10/volt-protocol";
import { stripTerminalControls } from "../ui/ansi-tokens.ts";
import {
	fitPresentation,
	resultText,
	serializedBytes,
	type ToolPresenter,
	type ToolPresentInput,
} from "../ui/presentation.ts";
import {
	type Args,
	argSpan,
	ellipsize,
	isFailed,
	isRecord,
	numberArg,
	oneLine,
	presentationOf,
	stringArg,
	TITLE_TEXT_MAX_CHARS,
	textNode,
	titleOf,
	titleSpans,
	truncationOf,
	warningNode,
} from "./present-utils.ts";

/** Keep server-supplied labels and prose literal, including in styled titles. */
function literal(value: unknown, max = 120): string {
	return typeof value === "string" ? oneLine(stripTerminalControls(value), max) : "";
}

/** Expanded identifiers keep their spelling, unlike a one-line title. */
function toolId(value: unknown): string {
	return typeof value === "string" ? stripTerminalControls(value) : "";
}

function serverName(value: unknown): string {
	const id = literal(value);
	return id.toLowerCase() === "mobilebuildmcp" ? "MobileBuildMCP" : id;
}

function toolLabel(server: string, tool: string, title?: unknown) {
	// The gateway has only the server and tool IDs when a call starts. Keep custom copy scoped to that pair.
	const simulatorBuild = server === "MobileBuildMCP" && tool === "build_run_sim";
	const name = literal(title) || oneLine(tool);
	const words = name.replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2");
	return { simulatorBuild, label: simulatorBuild ? "simulator build tool" : words || "MCP tool" };
}

function toolBody(tool: string, server: string, result: Args, fullDescription = false): UiNode[] {
	const description = literal(stringArg(result, "summary", "description"), 300);
	const risk = literal(result.risk);
	const items = [];
	if (server) items.push({ key: "server", label: "Server", value: server });
	if (risk) items.push({ key: "risk", label: "Access", value: risk.charAt(0).toUpperCase() + risk.slice(1) });
	const body: UiNode[] = [];
	if (tool.length > TITLE_TEXT_MAX_CHARS) body.push({ type: "code", key: "tool", code: tool });
	else if (tool) body.push(textNode("tool", [{ text: tool, code: true, bold: true }]));
	if (fullDescription && typeof result.description === "string" && result.description !== description) {
		body.push({ type: "code", key: "description", code: stripTerminalControls(result.description) });
	} else if (description && (fullDescription || description !== "No description.")) {
		body.push(textNode("description", description, "muted"));
	}
	if (items.length) body.push({ type: "keyValue", key: "details", items });
	return body;
}

/** A configured gateway limit can exceed even the remote normalizer's input budget. */
function fitted(title: UiNodeStyledText, body: UiNode[], summary?: UiNode[]): ToolPresentation {
	const presentation = presentationOf(title, { summary, body, showsDuration: true });
	return fitPresentation(presentation, PRESENTATION_MAX_SERIALIZED_BYTES) ?? presentation;
}

function schemas(tool: unknown): UiNode[] {
	if (!isRecord(tool)) return [];
	const nodes: UiNode[] = [];
	for (const key of ["inputSchema", "outputSchema"]) {
		if (tool[key] !== undefined) nodes.push({ type: "code", key, code: `${key}: ${JSON.stringify(tool[key])}` });
	}
	return nodes;
}

/** Keep unrendered fields on expansion without repeating large schemas or entire pages. */
function remainingFields(record: Args, ...shown: string[]): string {
	const fields = Object.entries(record).filter(([key]) => !shown.includes(key));
	return fields.length ? JSON.stringify(Object.fromEntries(fields)) : "";
}

/** JSON already escapes C0. Escape the other controls before normalization can strip a name or later rows. */
function escapeJsonControls(json: string): string {
	return json.replace(
		/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,
		(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

/** Keep each entry together without repeating long tool names or resource URIs. */
function listing(entries: Args[], catalog: "tools" | "resources" | "prompts" | "servers" | "matches"): UiNode[] {
	const toolKey = catalog === "tools" ? "name" : catalog === "matches" ? "tool" : undefined;
	const overflow: string[] = [];
	const rows = entries.map((entry) => {
		const name = toolKey ? toolId(entry[toolKey]) : literal(stringArg(entry, "displayName", "name"));
		const id = toolId(entry.id ?? entry.uri);
		const lastError = stripTerminalControls(stringArg(entry, "lastError") ?? "").replace(/[\n\t]/g, " ");
		const label = [
			name,
			id !== name ? id : "",
			serverName(entry.server),
			literal(entry.status ?? entry.risk),
			lastError,
		]
			.filter(Boolean)
			.join(" · ");
		// Search already includes the response alongside its match labels.
		if (catalog === "matches") return label;
		const shown = ["displayName", "id", "uri", "server", "status", "risk", "lastError"];
		// A prompt's name is its only identifier. Keep it in the metadata if the label changed it.
		if (catalog !== "prompts" || entry.name === name) shown.push("name");
		const metadata = remainingFields(entry, ...shown);
		if (!metadata) return label;
		const extra = catalog === "prompts" ? escapeJsonControls(metadata) : metadata;
		const row = `${label} · ${extra}`;
		if (serializedBytes(row) * entries.length <= PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES) return row;
		// Fit metadata over a row's share separately so it cannot hide later entries.
		const ref = `[${overflow.length + 1}]`;
		overflow.push(`${ref} ${extra}`);
		return `${label} ${ref}`;
	});
	const body: UiNode[] = [];
	if (rows.length) body.push({ type: "code", key: "entries", code: rows.join("\n") });
	if (overflow.length) body.push({ type: "code", key: "metadata", code: overflow.join("\n") });
	return body;
}

function searchResult(input: ToolPresentInput, result: Args): ToolPresentation {
	const query = literal(input.args.query);
	if (!Array.isArray(result.matches)) return presentOutput(titleOf("Searched tools for", query), input, result);
	const matches = result.matches.filter(isRecord);
	const first = matches[0];
	const omitted = result.moreMatches === true;
	const body: UiNode[] = [];
	let title: UiNodeStyledText;
	if (first && matches.length === 1 && !omitted) {
		const server = serverName(first.server);
		const tool = toolId(first.tool);
		const { label, simulatorBuild } = toolLabel(server, tool, first.title);
		title = titleOf(simulatorBuild ? "Found" : "Found tool:", label);
		body.push(...toolBody(tool, server, first));
	} else {
		if (first) {
			const count = `${matches.length} matching ${matches.length === 1 ? "tool" : "tools"}`;
			title = titleOf("Returned", count, omitted ? " (more omitted)" : undefined);
		} else {
			title = omitted ? "Matches found, but none fit the output budget" : "No matching tools found";
		}
		if (query) body.push(textNode("query", `Search: ${query}`, "muted"));
		body.push(...listing(matches, "matches"));
	}
	const coverage = isRecord(result.coverage) ? result.coverage : {};
	const gaps: string[] = [];
	if (Array.isArray(coverage.missingServers) && coverage.missingServers.length)
		gaps.push(`Missing: ${coverage.missingServers.map(toolId).join(", ")}`);
	if (Array.isArray(coverage.staleServers) && coverage.staleServers.length)
		gaps.push(`Out of date: ${coverage.staleServers.map(toolId).join(", ")}`);
	if (gaps.length) {
		body.push({ type: "code", key: "coverage", code: gaps.join("\n") });
		body.push(warningNode("Reconnect those servers to refresh their tool catalogs."));
		if (!first && !omitted) title = "Tool search incomplete";
	}
	if (typeof result.schemaOmitted === "string") body.push(warningNode(literal(result.schemaOmitted, 240), "omitted"));
	const output = stripTerminalControls(resultText(input.result));
	if (output) {
		const raw: UiNode = { type: "code", key: "output", code: output };
		const expanded = presentationOf(title, { body: [...body, raw], showsDuration: true });
		if (serializedBytes(expanded) <= PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES) return expanded;
		// Prefer the complete response over repeating its highlights if only the response fits.
		const plain = presentationOf(title, { body: [raw], showsDuration: true });
		if (serializedBytes(plain) <= PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES) return plain;
	}
	// Fit schemas independently so a long description cannot push them off the end of the result.
	body.push(...schemas(result.selectedTool));
	if (output) body.push({ type: "code", key: "output", code: outputText(input, result).text });
	return fitted(title, body);
}

function scopedCatalog(action: unknown) {
	if (action === "list_tools") return "tools";
	if (action === "list_resources") return "resources";
	if (action === "list_prompts") return "prompts";
	return undefined;
}

/** A hook can replace details independently of the response. Compare IDs before shortening them for display. */
function matchesTarget(args: Args, result: Args): boolean {
	const action = args.action ?? "call";
	const catalog = scopedCatalog(action);
	if (!catalog && action !== "call" && action !== "describe" && action !== "get_prompt") return true;
	if (result.action !== undefined && result.action !== action) return false;
	const server = stringArg(args, "server")?.trim().toLowerCase();
	const resultServer = stringArg(result, "server")?.trim().toLowerCase();
	if (server !== undefined && result.server !== undefined && resultServer !== server) return false;
	if (catalog) return true;
	const key = action === "get_prompt" ? "prompt" : "tool";
	const name = stringArg(args, key)?.trim();
	return name === undefined || result[key] === undefined || result[key] === name;
}

/** A hook's replacement details can describe a different server or operation. */
function serverState(args: Args, result: Args): Args {
	return isRecord(result.server) &&
		(result.action === undefined || result.action === args.action) &&
		(result.server.id === undefined || result.server.id === stringArg(args, "server")?.trim().toLowerCase())
		? result.server
		: {};
}

/** Unwrap only the matching block: hooks can append or replace text, and persistence can reorder details. */
function outputBlock(
	text: string,
	input: ToolPresentInput,
	result: Args,
): { text: string; preview?: string; source?: Args } {
	if (!text.startsWith("{")) return { text };
	const action = input.args.action;
	try {
		const parsed: unknown = JSON.parse(text);
		if (!isRecord(parsed)) return { text };
		const server = action === "disconnect" ? serverState(input.args, parsed) : {};
		const closeFailed = server.status === "error";
		const content =
			stringArg(parsed, "content") ?? (closeFailed ? (stringArg(server, "lastError") ?? "") : undefined);
		// Remote sanitization rebuilds records with null prototypes, including nested records.
		const comparable = Object.getPrototypeOf(result) === null ? structuredClone(result) : result;
		if (isDeepStrictEqual(parsed, comparable)) {
			if (action === "search" && Array.isArray(parsed.matches) && isRecord(parsed.selectedTool)) {
				// The large-response view already has separate blocks for these fields.
				const { inputSchema: _inputSchema, outputSchema: _outputSchema, ...metadata } = parsed.selectedTool;
				return { text: JSON.stringify({ ...parsed, selectedTool: metadata }) };
			}
			if (action === "read_cache" && "value" in parsed) return { text: JSON.stringify(parsed.value) };
			if (action === "list_tools" && parsed.oversizedEntry === true) return { text: content ?? "" };
			return { text: content ?? text };
		}
		// Keep the failure preview and its truncation metadata together, without rewriting the final text.
		if (
			isFailed(input) &&
			typeof action === "string" &&
			parsed.action === action &&
			(parsed.isError === true || closeFailed) &&
			content !== undefined &&
			matchesTarget(input.args, parsed)
		) {
			return { text, preview: content, source: parsed };
		}
	} catch {
		// A diagnostic can start with a brace too.
	}
	return { text };
}

/** The manager joins blocks before truncating. Blank lines inside the first JSON value are not separators. */
function firstJsonBlock(text: string): string {
	if (!text.includes("\n\n")) return text;
	let depth = 0;
	let quoted = false;
	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		if (quoted && char === "\\") i++;
		else if (char === '"') quoted = !quoted;
		else if (!quoted && (char === "{" || char === "[")) depth++;
		else if (!quoted && (char === "}" || char === "]")) {
			depth--;
			if (depth === 0) return /^\s*\n\n/.test(text.slice(i + 1)) ? text.slice(0, i + 1) : text;
		}
	}
	return text;
}

/** Use prose, not a structured payload, in the collapsed preview. */
function resultMessage(value: string, truncated = false): string {
	let text = value.trim();
	while (text) {
		const structured = text.startsWith("Structured content:");
		if (structured) text = text.slice("Structured content:".length).trimStart();
		if (!text.startsWith("{") && !text.startsWith("[")) break;
		try {
			const block = firstJsonBlock(text);
			const parsed: unknown = JSON.parse(block);
			if (isRecord(parsed)) {
				const error = isRecord(parsed.error) ? parsed.error.message : parsed.error;
				const message = literal(error, 240) || literal(parsed.message, 240);
				if (message) return message;
			}
			text = text.slice(block.length).trimStart();
		} catch {
			if (structured) return "";
			if (truncated) {
				// A complete log tag can survive a later cut. Exclude JSON keys, nested values and scalar arrays.
				const line = text.split("\n", 1)[0];
				const prefix = line.slice(1).trimStart();
				if (!line.includes(line[0] === "[" ? "]" : "}") || /^["[{}\]]/.test(prefix)) return "";
				if (/^(?:true|false|null|-?\d[\d.eE+-]*)\s*(?:,|\]\s*$)/.test(prefix)) return "";
			}
			break;
		}
	}
	if (text === "(no MCP tool output)") return "";
	return oneLine(text.split("\n", 1)[0], 240);
}

/** Cache positions are zero-based; show an inclusive range and the actual continuation token. */
function cachePage(result: Args): UiNode | undefined {
	const rows = Array.isArray(result.value);
	const start = numberArg(result, rows ? "startOffset" : "startByte");
	const total = numberArg(result, rows ? "totalItems" : "totalBytes");
	const next = rows ? numberArg(result, "nextOffset") : stringArg(result, "nextCursor");
	if (start === undefined || total === undefined || (start === 0 && next === undefined)) return undefined;
	const unit = rows ? "Rows" : "Bytes";
	const range =
		start === total ? `0 ${unit.toLowerCase()} at offset ${start}` : `${unit} ${start + 1}–${next ?? total}`;
	const more = next === undefined ? "" : ` · next ${rows ? "offset" : "cursor"} ${next}`;
	return textNode("page", `${range} of ${total}${more}`, "muted");
}

/** Parse previews from the first text block, before any separately appended hook notes. */
function outputText(input: ToolPresentInput, result: Args): { first: string; text: string; source: Args } {
	const blocks: string[] = [];
	let first: string | undefined;
	let source = result;
	for (const block of input.result?.content ?? []) {
		if (block.type !== "text" || typeof block.text !== "string") continue;
		const output = outputBlock(block.text, input, result);
		const clean = stripTerminalControls(output.text);
		if (first === undefined && block.text.trim()) {
			first = output.preview === undefined ? clean : stripTerminalControls(output.preview);
			source = output.source ?? result;
		}
		blocks.push(clean);
	}
	return { first: first ?? "", text: blocks.join("\n"), source };
}

function truncationWarning(reason: string, result: Args): UiNode {
	const cacheId = isRecord(result.cache) ? literal(result.cache.id) : "";
	if (cacheId) return warningNode(`${reason} Use read_cache with cacheId ${cacheId}.`);
	return warningNode(result.cacheUnavailable === true ? `${reason} Cache unavailable.` : reason);
}

/** Keep the literal payload in a trimmable block, including compact JSON longer than a terminal line. */
function presentOutput(
	title: UiNodeStyledText,
	input: ToolPresentInput,
	result: Args,
	{ failure, callDetails }: { failure?: string; callDetails?: UiNode[] } = {},
): ToolPresentation {
	const { first, text: output, source } = outputText(input, result);
	const truncated = truncationOf(source) !== undefined;
	const message = callDetails || failure ? resultMessage(first, truncated) : "";
	const summary: UiNode[] = [];
	if (failure) summary.push(textNode("error", message || failure, "error"));
	else if (message) summary.push(textNode("message", message, "muted"));
	const body: UiNode[] = [];
	if (input.args.action === "get_prompt" && !failure) {
		const prompt = stringArg(input.args, "prompt")?.trim() ?? stringArg(result, "prompt");
		if (prompt)
			body.push({ type: "code", key: "prompt", code: `Prompt: ${escapeJsonControls(JSON.stringify(prompt))}` });
	}
	const page = input.args.action === "read_cache" && !failure ? cachePage(result) : undefined;
	if (page) {
		summary.push(page);
		if (output) body.push(page);
	}
	if (output && output !== message) {
		// Fitting keeps at least part of the first line. Start with the data, not the gateway's label.
		const code = callDetails ? output.replace(/^Structured content:\n(?=\{)/, "") : output;
		body.push({ type: "code", key: "output", code });
	} else if (callDetails?.length) body.push(...summary);
	if (callDetails) body.push(...callDetails);
	if (truncated) {
		const warning = truncationWarning("Tool output was truncated.", source);
		summary.push(warning);
		if (body.length) body.push(warning);
	}
	return fitted(title, body, summary);
}

/** The gateway call and the server's live progress item both identify the operation by server and tool. */
function presentCall(input: ToolPresentInput, result: Args, server: string, tool: string): ToolPresentation {
	const { label, simulatorBuild } = toolLabel(server, tool);
	const failed = isFailed(input);
	const done = input.state === "done";
	let title: UiNodeStyledText = label.charAt(0).toUpperCase() + label.slice(1);
	if (simulatorBuild) {
		title = done ? "Built and launched app" : "Building and launching app";
		if (failed) title = "Build failed";
	} else if (failed) {
		title = titleOf("Failed:", title);
	} else if (done && server) {
		title = titleOf(`${title} ·`, server);
	}
	if (!done) {
		// A progress label is text, not a result envelope. Spaces inside it can be significant.
		const progressText = stripTerminalControls(resultText(input.result))
			.replace(/[\n\t]/g, " ")
			.trim();
		const message = ellipsize(progressText, 240);
		const summary: UiNode[] = [];
		const details = isRecord(input.result?.details) ? input.result.details : {};
		const progress = numberArg(details, "progress");
		const total = numberArg(details, "total");
		if (progress !== undefined && progress >= 0 && total !== undefined && total > 0) {
			summary.push({
				type: "progress",
				key: "progress",
				kind: "determinate",
				value: Math.min(progress, total),
				max: total,
				...(message ? { label: message } : {}),
			});
		} else if (message) summary.push(textNode("message", message, "muted"));
		const activity: UiNodeStyledText = [{ text: server || "MCP", token: "accent" }];
		const nestedTool = input.args.action === undefined ? oneLine(tool) : "";
		if (nestedTool) activity.push({ text: `.${nestedTool}`, code: true });
		if (simulatorBuild) activity.push({ text: " · iOS Simulator", token: "muted" });
		const body = tool && nestedTool !== tool ? [...summary, ...toolBody(tool, server, result)] : [];
		return { ...fitted(title, body, summary), activity };
	}
	return presentOutput(title, input, result, {
		failure: failed ? "MCP tool call failed" : undefined,
		callDetails: toolBody(tool, server, result),
	});
}

function actionTitle(args: Args, server: string, completed: boolean, serverResult: Args): UiNodeStyledText {
	const target = server || "…";
	switch (args.action) {
		case "search":
			return titleSpans("Searching tools for", argSpan(args, "query"));
		case "describe": {
			const { label, simulatorBuild } = toolLabel(server, literal(args.tool));
			const verb = completed ? "Inspected" : "Inspecting";
			return titleOf(simulatorBuild ? verb : `${verb} tool:`, label);
		}
		case "status":
			return completed ? "Checked MCP status" : "Checking MCP status";
		case "list_servers":
			return completed ? "Listed MCP servers" : "Listing MCP servers";
		case "list_tools":
			return titleOf(completed ? "Listed tools from" : "Listing tools from", target);
		case "list_resources":
			return titleOf(completed ? "Listed resources from" : "Listing resources from", target);
		case "list_prompts":
			return titleOf(completed ? "Listed prompts from" : "Listing prompts from", target);
		case "connect":
			return titleOf(completed ? "Connected to" : "Connecting to", target);
		case "disconnect":
			return titleOf(completed ? "Disconnected from" : "Disconnecting from", target);
		case "set_enabled": {
			const enabled = completed && typeof serverResult.enabled === "boolean" ? serverResult.enabled : args.enabled;
			if (enabled === false) return titleOf(completed ? "Disabled" : "Disabling", target);
			if (enabled === true) return titleOf(completed ? "Enabled" : "Enabling", target);
			return titleOf(completed ? "Updated settings for" : "Updating settings for", target);
		}
		case "read_resource":
			return titleOf(completed ? "Read resource from" : "Reading resource from", target);
		case "get_prompt":
			return titleOf(completed ? "Loaded prompt from" : "Loading prompt from", target);
		case "read_cache":
			return completed ? "Read cached MCP output" : "Reading cached MCP output";
		default:
			return titleSpans("mcp", argSpan(args, "action"));
	}
}

export const presentMcp: ToolPresenter = (input) => {
	const { args } = input;
	const details = input.result?.details;
	const result =
		isRecord(details) && isRecord(details.result) && matchesTarget(args, details.result) ? details.result : {};
	const action = args.action;
	const server = action === "status" || action === "list_servers" ? "" : serverName(args.server ?? result.server);
	const tool = toolId(stringArg(args, "tool")?.trim() ?? result.tool);
	if (action === "call" || (action === undefined && (server || tool))) {
		if (
			input.state === "pending" &&
			[args.server, args.tool].some((value) => value !== undefined && typeof value !== "string")
		) {
			return presentationOf(titleSpans("mcp", { text: "[invalid arg]", token: "error" }), { showsDuration: true });
		}
		return presentCall(input, result, server, tool);
	}
	const serverResult = serverState(args, result);
	if (input.state === "done" && action === "disconnect" && (isFailed(input) || serverResult.status === "error")) {
		return presentOutput(titleOf("Failed to disconnect from", server), input, result, {
			failure: "MCP disconnect failed",
		});
	}
	if (action === "describe" && input.state === "done" && (isFailed(input) || result.status === "metadata_missing")) {
		const target = [toolId(args.server ?? result.server).trim(), tool].filter(Boolean).join(".");
		const label = oneLine(target);
		const targetBody: UiNode[] = target ? [{ type: "code", key: "target", code: target }] : [];
		if (isFailed(input)) {
			return presentOutput(titleOf("MCP describe failed:", label), input, result, {
				failure: "MCP request failed",
				callDetails: targetBody,
			});
		}
		const warnings = [warningNode("Connect to the server to refresh its tools.", "connect")];
		if (truncationOf(result)) warnings.push(truncationWarning("Tool output was truncated.", result));
		if (targetBody.length) targetBody.push(...warnings);
		return fitted(titleOf("Tool information unavailable for", label), targetBody, warnings);
	}
	if (isFailed(input)) {
		const operation = literal(action).replaceAll("_", " ") || "request";
		return presentOutput(`MCP ${operation} failed`, input, result, { failure: "MCP request failed" });
	}
	const title = actionTitle(args, server, input.state === "done", serverResult);
	if (input.state !== "done") return presentationOf(title, { showsDuration: true });
	if (action === "read_cache" && result.selectionRequired === true) {
		return presentationOf("MCP cache selection required", {
			summary: [warningNode(literal(result.message, 240) || "Choose a more specific JSON Pointer.")],
			showsDuration: true,
		});
	}
	if (action === "read_resource" || action === "get_prompt" || action === "read_cache") {
		return presentOutput(title, input, result);
	}
	if (action === "search") return searchResult(input, result);
	if (action === "describe") {
		const schemaNodes = schemas(result);
		// A gateway preview or a hook's replacement text may be all that remains of the description.
		if (truncationOf(result) || (!schemaNodes.length && !stringArg(result, "description", "summary", "risk"))) {
			return presentOutput(title, input, result, { callDetails: toolBody(tool, server, result) });
		}
		const body = toolBody(tool, server, result, true);
		const metadata = remainingFields(result, "server", "tool", "description", "risk", "inputSchema", "outputSchema");
		if (metadata) body.push({ type: "code", key: "metadata", code: metadata });
		return fitted(title, [...body, ...schemaNodes]);
	}
	const catalog = action === "status" || action === "list_servers" ? "servers" : scopedCatalog(action);
	if (catalog) {
		const summary = result.stale === true ? [warningNode("This tool catalog may be out of date.", "stale")] : [];
		const footer = [...summary];
		if (typeof result.nextCursor === "string") {
			footer.push({ type: "code", key: "cursor", code: `Next cursor: ${stripTerminalControls(result.nextCursor)}` });
		}
		if (truncationOf(result) || result.oversizedEntry === true) {
			const reason =
				result.oversizedEntry === true ? "Tool entry was too large to return." : "Catalog output was truncated.";
			const warning = truncationWarning(reason, result);
			const body: UiNode[] = [warning];
			const preview = outputText(input, result).text;
			if (preview) body.push({ type: "code", key: "output", code: preview });
			return fitted(title, [...body, ...footer], [warning, ...summary]);
		}
		const page = result[catalog];
		if (!Array.isArray(page)) return presentOutput(title, input, result);
		const entries = page.filter(isRecord);
		const count = numberArg(result, "total") ?? entries.length;
		const noun = count === 1 ? catalog.slice(0, -1) : catalog;
		const body = listing(entries, catalog);
		if (typeof result.metadataHash === "string") {
			body.push({
				type: "code",
				key: "metadataHash",
				code: `metadataHash: ${stripTerminalControls(result.metadataHash)}`,
			});
		}
		if (action === "status" && Array.isArray(result.diagnostics)) {
			const diagnostics: string[] = [];
			for (const entry of result.diagnostics) {
				if (!isRecord(entry)) continue;
				const message = stripTerminalControls(stringArg(entry, "message") ?? "");
				const line = [literal(entry.severity), toolId(entry.serverId), message].filter(Boolean).join(": ");
				if (!diagnostics.length) summary.push(warningNode(oneLine(line, 240)));
				const path = stripTerminalControls(stringArg(entry, "path") ?? "");
				diagnostics.push(path && !message.includes(path) ? `${line} (${path})` : line);
			}
			if (diagnostics.length) {
				body.push({ type: "code", key: "diagnostics", code: diagnostics.join("\n") });
				if (!entries.length) return fitted(title, body, summary);
			}
		}
		const heading =
			action === "status" && result.enabled === false
				? "MCP is disabled"
				: `Found ${count} ${server ? "" : "MCP "}${noun}`;
		return fitted(server ? titleOf(`${heading} from`, server) : heading, [...body, ...footer], summary);
	}
	if (
		((action === "connect" || action === "disconnect") && typeof serverResult.status !== "string") ||
		(action === "set_enabled" && typeof serverResult.enabled !== "boolean")
	) {
		return presentOutput(title, input, result);
	}
	if (action === "set_enabled" && isRecord(result.persisted)) {
		const scope = literal(result.persisted.scope);
		const path = stripTerminalControls(stringArg(result.persisted, "path") ?? "");
		if (scope && path) return fitted(title, [{ type: "code", key: "persisted", code: `Saved (${scope}): ${path}` }]);
	}
	return presentationOf(title, { showsDuration: true });
};
