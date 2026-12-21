/** The transcript shows the work, not the MCP gateway envelope. The original result stays available as full output. */
import type { ToolPresentation, UiNode, UiNodeStyledText } from "@hansjm10/volt-protocol";
import { stripTerminalControls } from "../ui/ansi-tokens.ts";
import { resultText, type ToolPresenter, type ToolPresentInput } from "../ui/presentation.ts";
import {
	type Args,
	argSpan,
	isFailed,
	isRecord,
	numberArg,
	oneLine,
	presentationOf,
	stringArg,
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

function serverName(value: unknown): string {
	const id = literal(value);
	return id.toLowerCase() === "mobilebuildmcp" ? "MobileBuildMCP" : id;
}

function toolLabel(server: string, tool: string, title?: unknown) {
	// The gateway has only the server and tool IDs when a call starts. Keep custom copy scoped to that pair.
	const simulatorBuild = server === "MobileBuildMCP" && tool === "build_run_sim";
	const name = literal(title) || tool;
	const words = name.replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2");
	return { simulatorBuild, label: simulatorBuild ? "simulator build tool" : words || "MCP tool" };
}

function toolBody(tool: string, server: string, result: Args): UiNode[] {
	const description = literal(stringArg(result, "summary", "description"), 300);
	const risk = literal(result.risk);
	const items = [];
	if (server) items.push({ key: "server", label: "Server", value: server });
	if (risk) items.push({ key: "risk", label: "Access", value: risk.charAt(0).toUpperCase() + risk.slice(1) });
	const body: UiNode[] = [];
	if (tool) body.push(textNode("tool", [{ text: tool, code: true, bold: true }]));
	if (description && description !== "No description.") body.push(textNode("description", description, "muted"));
	if (items.length) body.push({ type: "keyValue", key: "details", items });
	return body;
}

/** A short page even for a large catalog: the remote presentation has a 16 KB budget. */
function listing(entries: Args[]): UiNode[] {
	const shown = entries.slice(0, 8);
	const rows = shown.map((entry, index) => {
		const name = literal(stringArg(entry, "tool", "displayName", "name", "uri", "id"));
		const detail = [serverName(entry.server), literal(entry.status ?? entry.risk)].filter(Boolean).join(" · ");
		return textNode(`entry:${index}`, [
			{ text: name },
			...(detail ? [{ text: ` · ${detail}`, token: "muted" as const }] : []),
		]);
	});
	if (entries.length > shown.length) rows.push(textNode("more", `… ${entries.length - shown.length} more`, "muted"));
	return rows;
}

function searchResult(result: Args, query: string): ToolPresentation {
	if (!Array.isArray(result.matches))
		return presentationOf(titleOf("Searched tools for", query), { showsDuration: true });
	const matches = result.matches.filter(isRecord);
	const first = matches[0];
	const body: UiNode[] = [];
	let title: UiNodeStyledText;
	if (first && matches.length === 1 && result.moreMatches !== true) {
		const server = serverName(first.server);
		const tool = literal(first.tool);
		const { label, simulatorBuild } = toolLabel(server, tool, first.title);
		title = titleOf(simulatorBuild ? "Found" : "Found tool:", label);
		body.push(...toolBody(tool, server, first));
	} else {
		title = first ? titleOf("Found", `${matches.length} matching tools`) : "No matching tools found";
		if (result.moreMatches === true) title = "Found matching tools";
		if (query) body.push(textNode("query", `Search: ${query}`, "muted"));
		body.push(...listing(matches));
	}
	const coverage = isRecord(result.coverage) ? result.coverage : {};
	if ([coverage.missingServers, coverage.staleServers].some((servers) => Array.isArray(servers) && servers.length)) {
		body.push(
			warningNode("Some tool catalogs were missing or out of date. Reconnect those servers to refresh them."),
		);
		if (!first) title = "Tool search incomplete";
	}
	return presentationOf(title, { body, showsDuration: true });
}

/** Use prose, not a structured payload, a cache reference, or the gateway's JSON wrapper. */
function resultMessage(value: string): string {
	const text = stripTerminalControls(value)
		.trim()
		.replace(/^Structured content:\s*/, "");
	if (text.startsWith("{") || text.startsWith("[")) {
		try {
			const parsed: unknown = JSON.parse(text);
			if (!isRecord(parsed)) return "";
			if (isRecord(parsed.error)) return literal(parsed.error.message, 240);
			return literal(stringArg(parsed, "error", "message"), 240);
		} catch {
			// Truncated JSON is not a helpful preview either.
			return "";
		}
	}
	if (text === "(no MCP tool output)") return "";
	return oneLine(text.split("\n", 1)[0], 240);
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
	const message = resultMessage(stringArg(result, "content") ?? resultText(input.result));
	const summary: UiNode[] = [];
	if (!done) {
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
		if (simulatorBuild) activity.push({ text: " · iOS Simulator", token: "muted" });
		return { ...presentationOf(title, { summary, showsDuration: true }), activity };
	}
	if (failed) summary.push(textNode("error", message || "MCP tool call failed", "error"));
	else if (message) summary.push(textNode("message", message, "muted"));
	if (truncationOf(result)) summary.push(warningNode("Tool output was truncated."));
	return presentationOf(title, {
		summary,
		body: input.args.action === "call" ? [...summary, ...toolBody(tool, server, result)] : [],
		showsDuration: true,
	});
}

function actionTitle(args: Args, server: string, completed: boolean): UiNodeStyledText {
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
		case "set_enabled":
			if (args.enabled === false) return titleOf(completed ? "Disabled" : "Disabling", target);
			return titleOf(completed ? "Enabled" : "Enabling", target);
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
	const result = isRecord(details) && isRecord(details.result) ? details.result : {};
	const server = serverName(args.server ?? result.server);
	const tool = literal(args.tool ?? result.tool);
	const action = args.action;
	if (action === "call" || (action === undefined && (server || tool))) {
		if (
			input.state === "pending" &&
			[args.server, args.tool].some((value) => value !== undefined && typeof value !== "string")
		) {
			return presentationOf(titleSpans("mcp", { text: "[invalid arg]", token: "error" }), { showsDuration: true });
		}
		return presentCall(input, result, server, tool);
	}
	if (isFailed(input)) {
		const error = resultMessage(stringArg(result, "content") ?? resultText(input.result));
		const operation = literal(action).replaceAll("_", " ") || "request";
		return presentationOf(`MCP ${operation} failed`, {
			summary: [textNode("error", error || "MCP request failed", "error")],
			showsDuration: true,
		});
	}
	const title = actionTitle(args, server, input.state === "done");
	if (input.state !== "done") return presentationOf(title, { showsDuration: true });
	if (action === "search") return searchResult(result, literal(args.query));
	if (action === "describe") {
		if (result.status === "metadata_missing") {
			return presentationOf(titleOf("Tool information unavailable for", server), {
				summary: [warningNode("Connect to the server to refresh its tools.")],
				showsDuration: true,
			});
		}
		return presentationOf(title, { body: toolBody(tool, server, result), showsDuration: true });
	}
	const catalog =
		action === "status" ? "servers" : literal(action).match(/^list_(tools|servers|resources|prompts)$/)?.[1];
	const page = catalog && result[catalog];
	if (catalog && Array.isArray(page)) {
		const entries = page.filter(isRecord);
		const count = numberArg(result, "total") ?? entries.length;
		const noun = count === 1 ? catalog.slice(0, -1) : catalog;
		const body = listing(entries);
		if (result.stale === true) body.push(warningNode("This tool catalog may be out of date."));
		const heading =
			action === "status" && result.enabled === false
				? "MCP is disabled"
				: `Found ${count} ${server ? "" : "MCP "}${noun}`;
		return presentationOf(server ? titleOf(`${heading} from`, server) : heading, { body, showsDuration: true });
	}
	return presentationOf(title, { showsDuration: true });
};
