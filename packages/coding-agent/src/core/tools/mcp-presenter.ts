/**
 * How a call of the MCP gateway or of an MCP direct tool looks. Each part of
 * the card has one source, so sources that disagree, such as after a
 * `tool_result` hook, need no reconciling:
 *
 * - the action and its target: the call's arguments, or the server tool a
 *   direct tool calls;
 * - success or failure: the final result's `isError`;
 * - counts and the collapsed line: `details.summary`, which the tool records
 *   (../mcp/result-summary.ts). Without a valid one, the title says only what
 *   the call was, and a failure is told in its own words;
 * - the expanded body: the final result text, complete. A client may have no
 *   other view of it (the terminal has none), so nothing is picked from it
 *   or left out: only the presentation's size bound cuts it.
 */

import {
	PRESENTATION_MAX_SERIALIZED_BYTES,
	type ToolPresentation,
	type UiNode,
	type UiNodeStyledText,
} from "@hansjm10/volt-protocol";
import { Check } from "typebox/value";
import { type McpResultSummary, McpResultSummarySchema } from "../mcp/result-summary.ts";
import { stripTerminalControls } from "../ui/ansi-tokens.ts";
import {
	fitPresentation,
	GENERIC_ARGS_MAX_CHARS,
	type HostToolPresenter,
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
	textNode,
	titleOf,
	titleSpans,
	warningNode,
} from "./present-utils.ts";

const MESSAGE_MAX_CHARS = 240;

/** Text from a server or the model as one plain line. */
function literal(value: unknown, max?: number): string {
	return typeof value === "string" ? oneLine(stripTerminalControls(value), max) : "";
}

function capitalized(text: string): string {
	return text.charAt(0).toUpperCase() + text.slice(1);
}

function serverName(value: unknown): string {
	const id = literal(value);
	return id.toLowerCase() === "mobilebuildmcp" ? "MobileBuildMCP" : id;
}

/**
 * A tool's readable name. The simulator build has its own wording, only on the server it is known from. Padding in an
 * argument is ignored, as the gateway ignores it.
 */
function toolLabel(server: string, tool: unknown, title?: unknown): { simulatorBuild: boolean; label: string } {
	if (server === "MobileBuildMCP" && literal(tool) === "build_run_sim") {
		return { simulatorBuild: true, label: "simulator build tool" };
	}
	const words = (literal(title) || literal(tool)).replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2");
	return { simulatorBuild: false, label: words || "MCP tool" };
}

// ============================================================================
// The expanded body
// ============================================================================

function escaped(control: string): string {
	return `\\u${control.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

/** JSON escapes C0 itself. Escape the other controls too, or normalization strips them and what they introduce. */
function escapeControls(json: string): string {
	return json.replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, escaped);
}

/** What starts a control string (OSC, DCS, SOS, PM or APC), such as a window title or a link: an escape or C1 control. */
const CONTROL_STRING_START = /(\u001b(?=[\]PX^_])|[\u0090\u0098\u009d-\u009f])/;

/**
 * Output text without its colors and other controls. A control string carries text, and all that follows when it has
 * no end, which stripping would drop unmarked: its start is written out instead, so that text stays.
 */
function readableText(text: string): string {
	const parts = text.split(CONTROL_STRING_START);
	return parts.map((part, index) => (index % 2 === 0 ? stripTerminalControls(part) : escaped(part))).join("");
}

/** An identifier as it is, or as a JSON string when it would not show as it is. */
function exact(value: string): string {
	const json = escapeControls(JSON.stringify(value));
	return value !== "" && value.trim() === value && json === `"${value}"` ? value : json;
}

const TARGET_FIELDS = [
	["query", "Search"],
	["server", "Server"],
	["tool", "Tool"],
	["resourceUri", "Resource"],
	["prompt", "Prompt"],
	["cacheId", "Cache"],
	["pointer", "Pointer"],
] as const;

/**
 * What the call is about, spelled exactly, in a node that can be cut to fit, and the start of the arguments it may
 * show: long ones leave the result its room.
 */
function targetNodes(args: Args, shownArgs: Args): UiNode[] {
	const lines = TARGET_FIELDS.flatMap(([key, label]) => {
		const value = args[key];
		return typeof value === "string" ? [`${label}: ${exact(value)}`] : [];
	});
	const nodes: UiNode[] = lines.length === 0 ? [] : [{ type: "code", key: "target", code: lines.join("\n") }];
	if (Object.keys(shownArgs).length > 0) {
		const code = ellipsize(escapeControls(JSON.stringify(shownArgs, null, 2)), GENERIC_ARGS_MAX_CHARS);
		nodes.push(textNode("arguments-label", "Arguments", "muted"));
		nodes.push({ type: "code", key: "arguments", language: "json", code });
	}
	return nodes;
}

function textBlocks(input: ToolPresentInput): string[] {
	return (input.result?.content ?? []).flatMap((block) => (block.type === "text" ? [block.text] : []));
}

/** `text` as a JSON object, when writing it out again gives the same text: nothing is lost by reformatting it. */
function losslessObject(text: string): Record<string, unknown> | undefined {
	if (!text.startsWith("{")) return undefined;
	try {
		const value: unknown = JSON.parse(text);
		return isRecord(value) && JSON.stringify(value) === text ? value : undefined;
	} catch {
		return undefined;
	}
}

/** One block of the result text: a gateway result as its `content`, readable, and all its other fields; else as it is. */
function outputNodes(text: string, index: number, indent: number | undefined): UiNode[] {
	const suffix = index === 0 ? "" : `:${index}`;
	const object = losslessObject(text);
	if (object === undefined) {
		return text === "" ? [] : [{ type: "code", key: `output${suffix}`, code: readableText(text) }];
	}
	const { content, ...fields } = object;
	const output = typeof content === "string" ? readableText(content) : "";
	// Content that shows nothing on its own stays with the fields, where it is visible.
	const readable = output.trim() !== "";
	const rest = readable ? fields : object;
	const nodes: UiNode[] = readable ? [{ type: "code", key: `output${suffix}`, code: output }] : [];
	if (!readable || Object.keys(rest).length > 0) {
		const code = escapeControls(JSON.stringify(rest, null, indent));
		nodes.push({ type: "code", key: `fields${suffix}`, language: "json", code });
	}
	return nodes;
}

/**
 * A finished call's card: its target, what is worth reading first, then the whole result. Expanding a card replaces
 * the collapsed lines, so the warnings among them are repeated here.
 */
function finishedCard(
	title: UiNodeStyledText,
	input: ToolPresentInput,
	target: Args,
	facts: McpResultSummary | undefined,
	shownArgs: Args,
): ToolPresentation {
	const lead = targetNodes(target, shownArgs);
	if (facts?.risk) {
		lead.push({ type: "keyValue", key: "access", items: [{ label: "Access", value: capitalized(facts.risk) }] });
	}
	lead.push(...warningNodes(input, facts));
	const card = (indent?: number): ToolPresentation =>
		presentationOf(title, {
			summary: collapsedNodes(input, facts),
			body: [...lead, ...textBlocks(input).flatMap((text, index) => outputNodes(text, index, indent))],
			showsDuration: true,
		});
	const indented = card(2);
	if (serializedBytes(indented) <= PRESENTATION_MAX_SERIALIZED_BYTES) return indented;
	// Fitted here too: with a raised output limit, a result can exceed what the normalizer reads at all.
	const compact = card();
	return fitPresentation(compact, PRESENTATION_MAX_SERIALIZED_BYTES) ?? compact;
}

// ============================================================================
// Titles and the collapsed line
// ============================================================================

/** The facts the gateway recorded, all or none: a hook may have replaced them, and older results have none. */
function recordedFacts(input: ToolPresentInput): McpResultSummary | undefined {
	const details = input.result?.details;
	return isRecord(details) && Check(McpResultSummarySchema, details.summary) ? details.summary : undefined;
}

/**
 * The first line of a failure the gateway recorded nothing about: the agent loop's, for a call that was blocked,
 * cancelled or invalid, or a hook's. A gateway result without facts is data, which has no such line.
 */
function unrecordedFailure(input: ToolPresentInput): string {
	const blocks = textBlocks(input).map((block) => stripTerminalControls(block).trim());
	const text = blocks.find((block) => block !== "") ?? "";
	try {
		if (typeof JSON.parse(text) === "object") return "";
	} catch {
		// Words, including those that start with a bracket.
	}
	return text.split("\n", 1)[0];
}

/** The line a finished call shows collapsed, and what its result lacks. */
function collapsedNodes(input: ToolPresentInput, facts: McpResultSummary | undefined): UiNode[] {
	const failure = facts === undefined && isFailed(input) ? unrecordedFailure(input) : undefined;
	const label = literal(facts?.label ?? failure, MESSAGE_MAX_CHARS);
	const warnings = warningNodes(input, facts);
	if (isFailed(input)) {
		const generic = input.args.action === "call" ? "MCP tool call failed" : "MCP request failed";
		return [textNode("error", label || generic, "error"), ...warnings];
	}
	return label && !facts?.incomplete ? [textNode("message", label, "muted"), ...warnings] : warnings;
}

/** What the result lacks, and how to get it. A failed call's label is its error instead. */
function warningNodes(input: ToolPresentInput, facts: McpResultSummary | undefined): UiNode[] {
	const nodes: UiNode[] = [];
	const label = literal(facts?.label, MESSAGE_MAX_CHARS);
	if (label && facts?.incomplete && !isFailed(input)) nodes.push(warningNode(label));
	if (facts?.truncated) {
		const cacheId = literal(facts.truncated.cacheId);
		const rest = cacheId ? `Use read_cache with cacheId ${cacheId}.` : "Cache unavailable.";
		nodes.push(warningNode(`Tool output was truncated. ${rest}`, "truncated"));
	}
	return nodes;
}

function searchTitle(args: Args, facts: McpResultSummary | undefined): UiNodeStyledText {
	if (facts?.count === undefined) return titleSpans("Searched tools for", argSpan(args, "query"));
	if (facts.match) {
		const { simulatorBuild, label } = toolLabel(serverName(facts.match.server), facts.match.tool, facts.match.title);
		return titleOf(simulatorBuild ? "Found" : "Found tool:", label);
	}
	if (facts.count > 0) {
		const matches = `${facts.count} matching ${facts.count === 1 ? "tool" : "tools"}`;
		return titleOf("Returned", matches, facts.more ? " (more omitted)" : undefined);
	}
	if (facts.more) return "Matches found, but none fit the output budget";
	return facts.incomplete ? "Tool search incomplete" : "No matching tools found";
}

function listTitle(noun: string, server: string, done: boolean, facts: McpResultSummary | undefined) {
	const target = server || "…";
	if (facts?.incomplete && facts.count === undefined)
		return titleOf(`${capitalized(noun)} list unavailable for`, target);
	if (!done || facts?.count === undefined) {
		return titleOf(`${done ? "Listed" : "Listing"} ${noun}s from`, target);
	}
	// A tool catalog's count is its total; the others count the page.
	const more = facts.more && noun !== "tool" ? " (more available)" : undefined;
	return titleOf(`Found ${facts.count} ${noun}${facts.count === 1 ? "" : "s"} from`, target, more);
}

function serversTitle(fallback: string, facts: McpResultSummary | undefined): string {
	if (facts?.count === undefined || (facts.count === 0 && facts.incomplete)) return fallback;
	if (facts.enabled === false) return "MCP is disabled";
	return `Found ${facts.count} MCP ${facts.count === 1 ? "server" : "servers"}`;
}

function actionTitle(args: Args, server: string, done: boolean, facts: McpResultSummary | undefined): UiNodeStyledText {
	const target = server || "…";
	switch (args.action) {
		case "search":
			return done ? searchTitle(args, facts) : titleSpans("Searching tools for", argSpan(args, "query"));
		case "describe": {
			if (facts?.incomplete) return titleOf("Tool information unavailable for", toolTarget(args));
			const { simulatorBuild, label } = toolLabel(server, args.tool);
			const verb = done ? "Inspected" : "Inspecting";
			return titleOf(simulatorBuild ? verb : `${verb} tool:`, label);
		}
		case "status":
			return done ? serversTitle("Checked MCP status", facts) : "Checking MCP status";
		case "list_servers":
			return done ? serversTitle("Listed MCP servers", facts) : "Listing MCP servers";
		case "list_tools":
			return listTitle("tool", server, done, facts);
		case "list_resources":
			return listTitle("resource", server, done, facts);
		case "list_prompts":
			return listTitle("prompt", server, done, facts);
		case "connect":
			return titleOf(done ? "Connected to" : "Connecting to", target);
		case "disconnect":
			return titleOf(done ? "Disconnected from" : "Disconnecting from", target);
		case "set_enabled": {
			// The arguments may still stream, or have been converted: the server's own setting says what happened.
			const enabled = facts?.enabled ?? args.enabled;
			if (enabled === false) return titleOf(done ? "Disabled" : "Disabling", target);
			if (enabled === true) return titleOf(done ? "Enabled" : "Enabling", target);
			return titleOf(done ? "Updated settings for" : "Updating settings for", target);
		}
		case "read_resource":
			return titleOf(done ? "Read resource from" : "Reading resource from", target);
		case "get_prompt":
			return titleOf(done ? "Loaded prompt from" : "Loading prompt from", target);
		case "read_cache":
			if (facts?.incomplete) return "MCP cache selection required";
			if (!done) return "Reading cached MCP output";
			return facts?.more ? "Read cached MCP output (more available)" : "Read cached MCP output";
		default:
			return titleSpans("mcp", argSpan(args, "action"));
	}
}

function toolTarget(args: Args): string | undefined {
	return [literal(args.server), literal(args.tool)].filter(Boolean).join(".") || undefined;
}

function failureTitle(args: Args, server: string): UiNodeStyledText {
	if (args.action === "disconnect") return titleOf("Failed to disconnect from", server || "…");
	if (args.action === "describe") return titleOf("MCP describe failed:", toolTarget(args));
	return `MCP ${literal(args.action).replaceAll("_", " ") || "request"} failed`;
}

// ============================================================================
// Tool calls
// ============================================================================

function callTitle(input: ToolPresentInput, server: string): UiNodeStyledText {
	const { simulatorBuild, label } = toolLabel(server, input.args.tool);
	const done = input.state === "done";
	if (simulatorBuild) {
		if (isFailed(input)) return "Build failed";
		return done ? "Built and launched app" : "Building and launching app";
	}
	const name = capitalized(label);
	if (isFailed(input)) return titleOf("Failed:", name);
	return done && server ? titleOf(`${name} ·`, server) : name;
}

/**
 * A call as its server reports on it, and exactly which tool it is: a gateway call while it runs, or a call nested in
 * another tool's, which has no gateway result even when it ends.
 */
function serverCall(
	input: ToolPresentInput,
	title: UiNodeStyledText,
	server: string,
	shownArgs: Args,
): ToolPresentation {
	const { args } = input;
	// Progress is text, not a result: spaces and brackets in it can matter.
	const progressText = stripTerminalControls(resultText(input.result)).replace(/[\n\t]/g, " ");
	const message = ellipsize(progressText.trim(), MESSAGE_MAX_CHARS);
	const details = isRecord(input.result?.details) ? input.result.details : {};
	const progress = numberArg(details, "progress");
	const total = numberArg(details, "total");
	const summary: UiNode[] = [];
	if (isFailed(input)) summary.push(textNode("error", message || "MCP tool call failed", "error"));
	else if (progress !== undefined && progress >= 0 && total !== undefined && total > 0) {
		summary.push({
			type: "progress",
			key: "progress",
			kind: "determinate",
			value: Math.min(progress, total),
			max: total,
			...(message ? { label: message } : {}),
		});
	} else if (message) summary.push(textNode("message", message, "muted"));
	const body = [...summary, ...targetNodes(args, shownArgs)];
	const card = presentationOf(title, { summary, body, showsDuration: true });
	if (input.state === "done") return card;
	const activity: UiNodeStyledText = [{ text: server || "MCP", token: "accent" }];
	// A nested call has no gateway row to name its tool.
	const nestedTool = args.action === undefined ? literal(args.tool) : "";
	if (nestedTool) activity.push({ text: `.${nestedTool}`, code: true });
	if (toolLabel(server, args.tool).simulatorBuild) activity.push({ text: " · iOS Simulator", token: "muted" });
	return { ...card, activity };
}

function presentCall(input: ToolPresentInput, shownArgs: Args): ToolPresentation {
	const { args } = input;
	const done = input.state === "done";
	// These list every server, whatever server the call names.
	const global = args.action === "status" || args.action === "list_servers";
	const server = global ? "" : serverName(args.server);
	const nested = args.action === undefined && (args.server !== undefined || args.tool !== undefined);
	if (nested || (args.action === "call" && !done)) {
		if ([args.server, args.tool].some((value) => value !== undefined && typeof value !== "string")) {
			return presentationOf(titleSpans("mcp", { text: "[invalid arg]", token: "error" }), { showsDuration: true });
		}
		return serverCall(input, callTitle(input, server), server, shownArgs);
	}
	if (!done) return presentationOf(actionTitle(args, server, false, undefined), { showsDuration: true });
	const facts = recordedFacts(input);
	const target = global ? { ...args, server: undefined } : args;
	if (args.action === "call") return finishedCard(callTitle(input, server), input, target, facts, shownArgs);
	if (isFailed(input)) return finishedCard(failureTitle(args, server), input, target, facts, shownArgs);
	// A search that returned one match is about that match.
	const match = facts?.match ? { server: facts.match.server, tool: facts.match.tool } : {};
	return finishedCard(actionTitle(args, server, true, facts), input, { ...target, ...match }, facts, shownArgs);
}

/**
 * mcp: what the gateway did, in a line, and the whole result on expansion. A
 * server call running inside another tool's call (`{server, tool}` without an
 * action) presents as a call too.
 */
export const presentMcp: ToolPresenter = (input) => presentCall(input, {});

/** The server tool a direct tool's result names, if it does: one that ran it does. */
function recordedTarget(input: ToolPresentInput): { server: string; tool: string } | undefined {
	const details = input.result?.details;
	if (isRecord(details) && typeof details.server === "string" && typeof details.tool === "string") {
		return { server: details.server, tool: details.tool };
	}
	return undefined;
}

/**
 * A direct tool: the gateway's card for a call of the server tool, with the call's arguments, which are that tool's own.
 * The result says what it called, because server tools with similar names can have had the same direct tool's name. A
 * call without such a result is one of `registered`; for a tool that no longer is, it throws and presents generically.
 */
export function presentMcpTool(registered?: { readonly server: string; readonly tool: string }): HostToolPresenter {
	return (input) => {
		const target = recordedTarget(input) ?? registered;
		if (target === undefined) throw new Error("The result names no MCP tool");
		const { server, tool } = target;
		return presentCall({ ...input, args: { action: "call", server, tool } }, input.shownArgs ?? {});
	};
}
