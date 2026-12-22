import { Check } from "typebox/value";
import { describe, expect, it } from "vitest";
import {
	callResultLabel,
	type McpResultSummary,
	McpResultSummarySchema,
	summarizeMcpError,
	summarizeMcpResult,
	withMcpBounds,
} from "../src/core/mcp/result-summary.ts";
import type { McpGatewayInput } from "../src/core/mcp/types.ts";

function summarize(action: McpGatewayInput["action"], result: Record<string, unknown>): McpResultSummary {
	const summary = summarizeMcpResult(action, { action, ...result });
	expect(Check(McpResultSummarySchema, summary)).toBe(true);
	return summary;
}

describe("MCP result summaries", () => {
	const metadataHash = "sha256:1";
	const match = { server: "docs", tool: "read_note", title: "Read note", summary: "Reads a note.", risk: "read" };

	it("identifies the single match a search returned, and counts matches otherwise", () => {
		expect(summarize("search", { matches: [match] })).toEqual({
			count: 1,
			match: { server: "docs", tool: "read_note", title: "Read note" },
			risk: "read",
		});
		expect(summarize("search", { matches: [match, match] })).toEqual({ count: 2 });
		expect(summarize("search", { matches: [match], moreMatches: true })).toEqual({ count: 1, more: true });
		expect(summarize("search", { matches: [] })).toEqual({ count: 0 });
	});

	it("reports what a search could not cover or return", () => {
		const coverage = { searchedServers: ["docs"], missingServers: ["archive"], staleServers: ["wiki"] };
		expect(summarize("search", { matches: [], coverage })).toEqual({
			count: 0,
			incomplete: true,
			label: "Reconnect to search servers with missing or outdated tool catalogs: archive, wiki.",
		});
		expect(summarize("search", { matches: [match], schemaOmitted: "Use describe." })).toMatchObject({
			incomplete: true,
			label: "Use describe.",
		});
	});

	it("counts a whole tool catalog, but only the page of catalogs without a total", () => {
		expect(summarize("list_tools", { tools: [{}], total: 42, metadataHash, nextCursor: "next" })).toEqual({
			count: 42,
			more: true,
		});
		expect(summarize("list_resources", { resources: [{}, {}], nextCursor: "next" })).toEqual({
			count: 2,
			more: true,
		});
		expect(summarize("list_prompts", { prompts: [{}] })).toEqual({ count: 1 });
		expect(summarize("list_servers", { servers: [{}, {}] })).toEqual({ count: 2 });
	});

	it("reports a missing or stale catalog, and an entry too large to return with where it was stored", () => {
		expect(summarize("list_tools", { tools: [], total: 0, stale: true })).toEqual({
			incomplete: true,
			label: "This server's tool catalog is unavailable. Connect to the server to load it.",
		});
		expect(summarize("list_tools", { tools: [], total: 0, stale: true, metadataHash })).toEqual({
			count: 0,
			incomplete: true,
			label: "This tool catalog may be out of date.",
		});
		expect(
			summarize("list_tools", {
				tools: [],
				total: 1,
				stale: false,
				metadataHash,
				oversizedEntry: true,
				cache: { id: "mcpout_1" },
			}),
		).toEqual({
			count: 1,
			incomplete: true,
			label: "Tool entry was too large to return.",
			truncated: { cacheId: "mcpout_1" },
		});
	});

	it("reports the first status diagnostic and whether MCP is enabled", () => {
		const diagnostics = [
			{ severity: "error", serverId: "docs", message: "Missing command" },
			{ severity: "warning", message: "Ignored project config" },
		];
		expect(summarize("status", { enabled: false, servers: [], diagnostics })).toEqual({
			count: 0,
			enabled: false,
			incomplete: true,
			label: "error: docs: Missing command",
		});
		expect(summarize("status", { enabled: true, servers: [{}], diagnostics: [] })).toEqual({
			count: 1,
			enabled: true,
		});
	});

	it("keeps a tool's access, or says that its information is unavailable", () => {
		expect(summarize("describe", { tool: "read_note", risk: "read" })).toEqual({ risk: "read" });
		expect(summarize("call", { tool: "read_note", risk: "destructive" })).toEqual({ risk: "destructive" });
		expect(summarize("describe", { status: "metadata_missing", message: "No cached metadata" })).toEqual({
			incomplete: true,
			label: "Connect to the server to refresh its tools.",
		});
	});

	it("reports the setting and close error a server action resulted in", () => {
		const server = { id: "docs", status: "ready", enabled: false, lastError: "An earlier failure" };
		expect(summarize("set_enabled", { server })).toEqual({ enabled: false });
		expect(summarize("connect", { server })).toEqual({});
		// A server keeps its last error, so only its status says whether this close failed.
		expect(summarize("disconnect", { server })).toEqual({});
		expect(
			summarize("disconnect", { server: { ...server, status: "error", lastError: "\n Close failed\nstack" } }),
		).toEqual({ label: "Close failed" });
	});

	it("says when a cache read needs a narrower selection, or has more once bounded", () => {
		expect(summarize("read_cache", { selectionRequired: true, message: "Choose a pointer." })).toEqual({
			incomplete: true,
			label: "Choose a pointer.",
		});
		expect(withMcpBounds({}, { action: "read_cache", content: "a", nextCursor: "1" })).toEqual({ more: true });
		expect(withMcpBounds({}, { action: "read_cache", value: [1], nextOffset: 1 })).toEqual({ more: true });
		expect(withMcpBounds({}, { action: "read_cache", content: "a" })).toEqual({});
	});

	it("takes an error's first visible line, cut without splitting a character", () => {
		expect(summarizeMcpError("\u001b[31m\u001b[0m\n  Connection refused\n    at connect")).toEqual({
			label: "Connection refused",
		});
		expect(summarizeMcpError(" \n")).toEqual({});
		const { label } = summarizeMcpError("😀".repeat(200));
		expect(label).toHaveLength(239);
		expect(label).toMatch(/^(?:😀)+…$/u);
	});

	it.each([
		{ says: "[ERROR] No simulator selected", texts: ["[ERROR] No simulator selected\nTry again"] },
		{ says: "[1/3] Compiling", texts: ["[1/3] Compiling"] },
		{ says: "No simulator selected", texts: ['{"items":[]}', "[1,2]", "\nNo simulator selected"] },
		{ says: "Build failed", texts: ['{"error":"Build failed","message":"Other"}', "Later prose"] },
		{ says: "Build failed", texts: ['{\n\n"error":{"code":1,"message":"Build failed"}}'] },
		{ says: "No device", texts: ['{"error":"  ","message":"No device"}'] },
		{ says: "No device", texts: ['{"error":{"code":404},"message":"No device"}'] },
		{ says: "No device", texts: ['{"error":"\\u001b[31m\\u001b[0m","message":"No device"}'] },
		{ says: "42", texts: ["42"] },
		{ says: undefined, texts: ['{"items":[]}', "[]", " "] },
	])("takes $says from a call's content blocks", ({ says, texts }) => {
		const content = texts.map((text) => ({ type: "text" as const, text }));
		expect(callResultLabel({ content })).toBe(says);
		// Structured content speaks last.
		expect(callResultLabel({ content, structuredContent: { message: "Structured" } })).toBe(says ?? "Structured");
	});

	it("takes a call's label from structured content alone, and none from other blocks", () => {
		expect(callResultLabel({ content: [], structuredContent: { error: { message: "Denied" } } })).toBe("Denied");
		expect(callResultLabel({ content: [], structuredContent: { rows: [] } })).toBeUndefined();
		expect(callResultLabel({ content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] })).toBeUndefined();
	});

	it("adds truncation and where the full output is, when it was stored", () => {
		const truncation = { truncated: true };
		expect(withMcpBounds({ risk: "read" }, { content: "a" })).toEqual({ risk: "read" });
		expect(withMcpBounds({ risk: "read" }, { truncation, cache: { id: "mcpout_1" } })).toEqual({
			risk: "read",
			truncated: { cacheId: "mcpout_1" },
		});
		expect(withMcpBounds({}, { truncation, cacheUnavailable: true })).toEqual({ truncated: {} });
	});
});
