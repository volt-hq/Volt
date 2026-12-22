import type { ImageContent, TextContent } from "@hansjm10/volt-ai";
import {
	PRESENTATION_MAX_SERIALIZED_BYTES,
	PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES,
	type ToolPresentation,
	type UiNode,
} from "@hansjm10/volt-protocol";
import { describe, expect, it } from "vitest";
import { lspOperationMetadata, lspResult } from "../src/core/lsp/outcome.ts";
import { summarizeMcpResult, withMcpBounds } from "../src/core/mcp/result-summary.ts";
import type { McpGatewayInput } from "../src/core/mcp/types.ts";
import { createFindToolDefinition } from "../src/core/tools/find.ts";
import { createGrepToolDefinition } from "../src/core/tools/grep.ts";
import { createInspectionToolDefinition } from "../src/core/tools/inspect.ts";
import { createLsToolDefinition } from "../src/core/tools/ls.ts";
import { createLspToolDefinition } from "../src/core/tools/lsp.ts";
import { BUILTIN_TOOL_PRESENTERS } from "../src/core/tools/presenters.ts";
import {
	presentFind,
	presentGrep,
	presentInspect,
	presentLs,
	presentLsp,
	presentMcp,
	presentRequestUserInput,
	presentWebFetch,
	presentWebSearch,
} from "../src/core/tools/query-presenters.ts";
import { createRequestUserInputToolDefinition } from "../src/core/tools/request-user-input.ts";
import { createWebFetchToolDefinition } from "../src/core/tools/web-fetch.ts";
import { createWebSearchToolDefinition } from "../src/core/tools/web-search.ts";
import {
	genericToolPresentation,
	HOST_UI_POLICY,
	presentToolCall,
	type ToolPresenter,
	type ToolPresentInput,
} from "../src/core/ui/presentation.ts";

const CWD = "/workspace";

function done(
	args: Record<string, unknown>,
	text: string,
	details?: unknown,
	isError = false,
	extra: (TextContent | ImageContent)[] = [],
): ToolPresentInput {
	return {
		args,
		argsComplete: true,
		state: "done",
		result: {
			content: [{ type: "text", text }, ...extra],
			...(details === undefined ? {} : { details }),
			isError,
			partial: false,
		},
		cwd: CWD,
	};
}

function pending(args: Record<string, unknown> = {}, argsComplete = false): ToolPresentInput {
	return { args, argsComplete, state: "pending", cwd: CWD };
}

function running(args: Record<string, unknown>, text = "", details?: unknown): ToolPresentInput {
	return {
		args,
		argsComplete: true,
		state: "running",
		result: {
			content: text ? [{ type: "text", text }] : [],
			...(details === undefined ? {} : { details }),
			isError: false,
			partial: true,
		},
		cwd: CWD,
	};
}

/** The presentation clients receive: the presenter's, normalized and fitted. */
function presented(
	name: string,
	present: ToolPresenter,
	input: ToolPresentInput,
	maxBytes = PRESENTATION_MAX_SERIALIZED_BYTES,
): ToolPresentation {
	const presentation = presentToolCall({ present, policy: HOST_UI_POLICY }, name, input, maxBytes);
	// The presenter's own output, never the generic fallback.
	expect(presentation).not.toEqual(genericToolPresentation(name, input, maxBytes));
	return presentation;
}

function plain(text: ToolPresentation["title"] | undefined): string {
	if (text === undefined) return "";
	return typeof text === "string" ? text : text.map((span) => span.text).join("");
}

/** Every text a tree shows, flattened. */
function texts(nodes: readonly UiNode[] | undefined): string {
	const out: string[] = [];
	const visit = (node: UiNode): void => {
		switch (node.type) {
			case "text":
				out.push(plain(node.text));
				break;
			case "markdown":
				out.push(node.markdown);
				break;
			case "terminal":
				out.push(...node.lines.map((line) => plain(line)));
				if (node.omittedLines) out.push(`[${node.omittedLines} omitted]`);
				break;
			case "code":
				out.push(node.code);
				break;
			case "list":
				node.items.forEach(visit);
				break;
			case "keyValue":
				for (const item of node.items) out.push(`${plain(item.label)}: ${plain(item.value)}`);
				break;
			case "table":
				for (const row of node.rows) out.push(row.cells.map((cell) => plain(cell)).join(" | "));
				break;
			case "card":
				out.push(plain(node.title));
				for (const section of node.sections ?? []) section.children.forEach(visit);
				break;
			case "progress":
				if (node.kind === "determinate") out.push(`${plain(node.label)} ${node.value}/${node.max ?? 1}`);
				break;
			default:
				break;
		}
	};
	nodes?.forEach(visit);
	return out.join("\n");
}

function find<T extends UiNode["type"]>(
	nodes: readonly UiNode[] | undefined,
	type: T,
): Extract<UiNode, { type: T }> | undefined {
	return nodes?.find((node): node is Extract<UiNode, { type: T }> => node.type === type);
}

describe("built-in query tool presenters", () => {
	it("register on their tool definitions and in the built-in set", () => {
		expect(createGrepToolDefinition(CWD).present).toBe(presentGrep);
		expect(createFindToolDefinition(CWD).present).toBe(presentFind);
		expect(createLsToolDefinition(CWD).present).toBe(presentLs);
		expect(createLspToolDefinition(CWD).present).toBe(presentLsp);
		expect(createInspectionToolDefinition(CWD).present).toBe(presentInspect);
		expect(createWebSearchToolDefinition(CWD).present).toBe(presentWebSearch);
		expect(createWebFetchToolDefinition(CWD).present).toBe(presentWebFetch);
		expect(createRequestUserInputToolDefinition().present).toBe(presentRequestUserInput);
		for (const [name, present] of [
			["grep", presentGrep],
			["find", presentFind],
			["ls", presentLs],
			["lsp", presentLsp],
			["inspect", presentInspect],
			["web_search", presentWebSearch],
			["web_fetch", presentWebFetch],
			["mcp", presentMcp],
			["request_user_input", presentRequestUserInput],
		] as const) {
			expect(BUILTIN_TOOL_PRESENTERS.get(name)).toBe(present);
		}
	});

	it("title calls whose arguments are streaming, missing, or of the wrong type", () => {
		expect(plain(presented("grep", presentGrep, pending()).title)).toBe("grep … in .");
		expect(plain(presented("grep", presentGrep, pending({ pattern: 3, path: ["x"] })).title)).toBe(
			"grep [invalid arg] in [invalid arg]",
		);
		expect(plain(presented("find", presentFind, pending({ pattern: "*.ts" })).title)).toBe("find *.ts in .");
		expect(plain(presented("ls", presentLs, pending()).title)).toBe("ls .");
		expect(plain(presented("lsp", presentLsp, pending()).title)).toBe("lsp …");
		expect(plain(presented("inspect", presentInspect, pending()).title)).toBe("inspect …");
		expect(plain(presented("web_search", presentWebSearch, pending()).title)).toBe("web_search …");
		expect(plain(presented("web_fetch", presentWebFetch, pending({ url: 1 })).title)).toBe("web_fetch [invalid arg]");
		expect(plain(presented("mcp", presentMcp, pending()).title)).toBe("mcp …");
		expect(plain(presented("request_user_input", presentRequestUserInput, pending()).title)).toBe("ask user");
	});

	it("keep paths as the call spells them", () => {
		const home = "/home/someone/project/src";
		const grep = presented("grep", presentGrep, pending({ pattern: "x", path: home }));
		expect(plain(grep.title)).toContain(home);
		expect(plain(grep.title)).not.toContain("~");
		expect(plain(presented("ls", presentLs, pending({ path: home })).title)).toContain(home);
	});

	describe("grep", () => {
		const args = { pattern: "TODO", path: "src", glob: "*.ts", limit: 50 };

		it("shows the pattern, scope, the match count, and the first lines collapsed", () => {
			const lines = Array.from({ length: 20 }, (_, index) => `src/a.ts:${index + 1}: TODO ${index}`);
			const presentation = presented("grep", presentGrep, done(args, lines.join("\n")));
			expect(plain(presentation.title)).toBe("grep /TODO/ in src (*.ts) limit 50");
			expect(presentation.showsDuration).toBe(true);
			expect(texts(presentation.summary)).toContain("20 matches");
			expect(find(presentation.summary, "terminal")?.lines).toHaveLength(15);
			expect(texts(presentation.summary)).toContain("… 5 more lines");
			expect(find(presentation.body, "terminal")?.lines).toHaveLength(20);
		});

		it("counts only match lines, leaves no body for short output, and warns about limits", () => {
			const text = [
				"src/a.ts-1- before",
				"src/a.ts:2: TODO",
				"src/a.ts-3- after",
				"",
				"[50 matches limit reached. Use limit=100 for more, or refine pattern. 50.0KB limit reached]",
			].join("\n");
			const presentation = presented(
				"grep",
				presentGrep,
				done(args, text, { matchLimitReached: 50, truncation: { truncated: true, maxBytes: 51200 } }),
			);
			const summary = texts(presentation.summary);
			expect(summary).toContain("1 match (limit reached)");
			expect(summary).toContain("[Truncated: 50 matches limit, 50.0KB limit]");
			expect(summary).not.toContain("refine pattern");
			expect(presentation.body).toBeUndefined();
		});

		it("shows no matches, and failures in the error token", () => {
			expect(texts(presented("grep", presentGrep, done(args, "No matches found")).summary)).toBe("No matches found");
			const failed = presented("grep", presentGrep, done(args, "Path not found: src", undefined, true));
			const terminal = find(failed.summary, "terminal");
			expect(terminal?.lines).toEqual([[{ text: "Path not found: src", token: "error" }]]);
		});

		it("turns ANSI output into tokens", () => {
			const presentation = presented("grep", presentGrep, done(args, "src/a.ts:1: \u001b[31mred\u001b[0m"));
			expect(JSON.stringify(presentation)).not.toContain("\u001b");
			expect(JSON.stringify(find(presentation.summary, "terminal"))).toContain('"token":"error"');
		});

		it("fits oversized output by trimming its lines, not by falling back", () => {
			// grep bounds its own output to 50 KB; the remote bound is 16 KB.
			const lines = Array.from({ length: 600 }, (_, index) => `src/file.ts:${index}: ${"x".repeat(60)}`);
			const input = done(args, lines.join("\n"));
			const local = presented("grep", presentGrep, input);
			expect(find(local.body, "terminal")?.lines).toHaveLength(600);
			const remote = presented("grep", presentGrep, input, PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES);
			expect(JSON.stringify(remote).length).toBeLessThanOrEqual(PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES);
			expect(plain(remote.title)).toContain("/TODO/");
			expect(find(remote.body, "terminal")?.omittedLines).toBeGreaterThan(0);
			expect(texts(remote.summary)).toContain("600 matches");
		});
	});

	describe("find and ls", () => {
		it("lists found paths with their count, every path expanded", () => {
			const paths = Array.from({ length: 25 }, (_, index) => `src/file-${index}.ts`);
			const presentation = presented(
				"find",
				presentFind,
				done({ pattern: "*.ts", path: "src", limit: 25 }, `${paths.join("\n")}\n\n[25 results limit reached]`, {
					resultLimitReached: 25,
				}),
			);
			expect(plain(presentation.title)).toBe("find *.ts in src (limit 25)");
			expect(texts(presentation.summary)).toContain("25 files (limit reached)");
			const list = find(presentation.summary, "list");
			expect(list?.items).toHaveLength(20);
			expect(texts(presentation.summary)).toContain("… 5 more lines");
			expect(texts(presentation.summary)).toContain("[Truncated: 25 results limit]");
			expect(find(presentation.body, "terminal")?.lines).toEqual(paths);
		});

		it("shows when find found nothing", () => {
			const presentation = presented(
				"find",
				presentFind,
				done({ pattern: "*.zz" }, "No files found matching pattern"),
			);
			expect(texts(presentation.summary)).toBe("No files found matching pattern");
		});

		it("shows directory entries as terminal lines, the first twenty collapsed", () => {
			const entries = Array.from({ length: 30 }, (_, index) => `entry-${index}`);
			const presentation = presented(
				"ls",
				presentLs,
				done(
					{ path: "src", limit: 30 },
					`${entries.join("\n")}\n\n[30 entries limit reached. Use limit=60 for more]`,
					{
						entryLimitReached: 30,
					},
				),
			);
			expect(plain(presentation.title)).toBe("ls src (limit 30)");
			expect(find(presentation.summary, "terminal")?.lines).toHaveLength(20);
			expect(texts(presentation.summary)).toContain("[Truncated: 30 entries limit]");
			expect(find(presentation.body, "terminal")?.lines).toEqual(entries);
			expect(texts(presented("ls", presentLs, done({}, "(empty directory)")).summary)).toBe("(empty directory)");
		});
	});

	describe("lsp", () => {
		function lspDone(
			args: Record<string, unknown>,
			outcome: Parameters<typeof lspResult>[0],
			text: string,
			evidence: Parameters<typeof lspResult>[2] = {},
			isError = false,
		): ToolPresentInput {
			const result = lspResult(outcome, text, evidence);
			const action = typeof args.action === "string" ? args.action : "status";
			return done(
				args,
				result.text,
				{ action, lsp: lspOperationMetadata(result, "explicit", action, performance.now()) },
				isError,
			);
		}

		it("titles the action, path and line, symbol, rename, and fix title", () => {
			expect(
				plain(
					presented(
						"lsp",
						presentLsp,
						pending({ action: "rename", path: "src/a.ts", line: 4, symbol: "foo", newName: "bar" }),
					).title,
				),
			).toBe("lsp rename src/a.ts:4 foo -> bar");
			expect(
				plain(
					presented("lsp", presentLsp, pending({ action: "fix", path: "src/a.ts", title: "Add import" })).title,
				),
			).toBe('lsp fix src/a.ts "Add import"');
		});

		it("shows diagnostics as a table with severity tokens", () => {
			const text = [
				"src/a.ts(3,5): error: Cannot find name 'x'. [typescript 2304]",
				"src/a.ts(9,1): warning: Unused variable [eslint no-unused-vars]",
				"src/a.ts(10,2): hint: Prefer const",
				"... and 2 more",
			].join("\n");
			const presentation = presented(
				"lsp",
				presentLsp,
				lspDone({ action: "diagnostics", path: "src/a.ts" }, "success", text, {
					freshness: "fresh",
					source: "pull",
					diagnosticCount: 5,
				}),
			);
			const table = find(presentation.summary, "table");
			expect(table?.columns.map((column) => column.header)).toEqual(["Location", "Severity", "Message"]);
			expect(table?.rows.map((row) => row.cells)).toEqual([
				["src/a.ts:3:5", [{ text: "error", token: "error" }], "Cannot find name 'x'. [typescript 2304]"],
				["src/a.ts:9:1", [{ text: "warning", token: "warning" }], "Unused variable [eslint no-unused-vars]"],
				["src/a.ts:10:2", [{ text: "hint", token: "muted" }], "Prefer const"],
			]);
			expect(texts(presentation.summary)).toContain("... and 2 more");
			expect(texts(presentation.summary)).not.toContain("Diagnostics:");
		});

		it("collapses long diagnostics tables to ten rows", () => {
			const text = Array.from(
				{ length: 14 },
				(_, index) => `src/a.ts(${index + 1},1): error: problem ${index}`,
			).join("\n");
			const presentation = presented(
				"lsp",
				presentLsp,
				lspDone({ action: "diagnostics", path: "src/a.ts" }, "success", text),
			);
			expect(find(presentation.summary, "table")?.rows).toHaveLength(10);
			expect(texts(presentation.summary)).toContain("… 4 more diagnostics");
			expect(find(presentation.body, "table")?.rows).toHaveLength(14);
		});

		it("warns about diagnostics that are not fresh, shows status output, and failures", () => {
			// Ported from the LSP tool card checks: uncertainty, idle status, and failure.
			const degraded = presented(
				"lsp",
				presentLsp,
				lspDone({ action: "diagnostics", path: "src/main.ts" }, "empty", "No diagnostics reported.", {
					source: "push",
					freshness: "unverified",
				}),
			);
			expect(texts(degraded.summary)).toContain("Diagnostics: unverified (push)");
			expect(degraded.summary?.[0]).toMatchObject({ type: "text", token: "warning" });
			expect(texts(degraded.summary)).toContain("No diagnostics reported.");

			const idle = presented("lsp", presentLsp, lspDone({ action: "status" }, "empty", "typescript: idle"));
			expect(texts(idle.summary)).toBe("typescript: idle");

			const failed = presented(
				"lsp",
				presentLsp,
				lspDone(
					{ action: "diagnostics", path: "src/main.ts" },
					"unavailable",
					"TypeScript 6.0.2 is incompatible; native LSP requires >=7.",
					{},
					true,
				),
			);
			expect(find(failed.summary, "terminal")?.lines).toEqual([
				[{ text: "TypeScript 6.0.2 is incompatible; native LSP requires >=7.", token: "error" }],
			]);
		});
	});

	describe("inspect", () => {
		it("titles the resolved command, or the operation while it does not resolve", () => {
			expect(
				plain(
					presented("inspect", presentInspect, pending({ operation: "git.log", args: ["--oneline", "-5"] }, true))
						.title,
				),
			).toMatch(/^inspect git log .*--oneline -5$/);
			expect(plain(presented("inspect", presentInspect, pending({ operation: "git.log", args: [1] })).title)).toBe(
				"inspect git.log",
			);
		});

		it("shows output collapsed to ten lines, with the truncation and full output path", () => {
			const lines = Array.from({ length: 12 }, (_, index) => `commit ${index}`);
			const text = `${lines.join("\n")}\n\n[Showing 12 of 4000 lines (50.0KB limit). Full output: /tmp/volt-inspect.log]`;
			const presentation = presented(
				"inspect",
				presentInspect,
				done({ operation: "git.log" }, text, {
					command: "git log",
					truncation: { truncated: true, outputLines: 12, totalLines: 4000, maxBytes: 51200 },
					fullOutputPath: "/tmp/volt-inspect.log",
				}),
			);
			expect(presentation.showsDuration).toBe(true);
			expect(find(presentation.summary, "terminal")?.lines).toHaveLength(10);
			expect(find(presentation.body, "terminal")?.lines).toEqual(lines);
			expect(texts(presentation.summary)).toContain(
				"[Truncated: showing 12 of 4000 lines (50.0KB limit). Full output: /tmp/volt-inspect.log]",
			);
		});
	});

	describe("web_search", () => {
		const results = Array.from({ length: 7 }, (_, index) => ({
			title: `Result ${index}`,
			url: `https://example.com/${index}`,
			snippet: `Snippet ${index}`,
			...(index === 0 ? { publishedAt: "2026-01-01", source: "Example News" } : {}),
		}));

		it("shows the query and scope, a count and titles collapsed, and a card per result expanded", () => {
			const args = { query: "volt rewrite", domains: ["example.com"], recencyDays: 7, limit: 7 };
			const presentation = presented(
				"web_search",
				presentWebSearch,
				done(args, "Web search results (brave)\n...", {
					query: "volt rewrite",
					submittedQuery: "volt rewrite 2026",
					provider: "brave",
					results,
					resultLimitReached: 7,
				}),
			);
			expect(plain(presentation.title)).toBe("web_search volt rewrite (example.com) last 7 days limit 7");
			expect(texts(presentation.summary)).toContain("7 results (brave)");
			expect(find(presentation.summary, "list")?.items).toHaveLength(5);
			expect(texts(presentation.summary)).toContain("… 2 more results");
			expect(texts(presentation.summary)).toContain("[Truncated: 7 results limit]");
			const cards = presentation.body?.filter((node) => node.type === "card") ?? [];
			expect(cards).toHaveLength(7);
			expect(texts([cards[0] as UiNode])).toBe(
				["[1] Result 0", "https://example.com/0", "Snippet 0", "Published 2026-01-01 · Example News"].join("\n"),
			);
			expect(texts(presentation.body)).toContain("Submitted query: volt rewrite 2026");
		});

		it("falls back to the provider's text without structured results", () => {
			const presentation = presented(
				"web_search",
				presentWebSearch,
				done({ query: "x" }, "Web search results (openai)\nQuery: x\n\nSome prose answer", {
					query: "x",
					provider: "openai",
					results: [],
				}),
			);
			expect(texts(presentation.summary)).toContain("Some prose answer");
		});
	});

	describe("web_fetch", () => {
		it("shows the page's details, its first lines collapsed, and its text as literal lines expanded", () => {
			const content = Array.from({ length: 30 }, (_, index) => `Paragraph ${index}`).join("\n");
			const text = `Fetched: https://example.com/page\nTitle: Example\n\n${content}\n\n[20.0KB limit reached]\n\n[Download truncated at 1.0MB]`;
			const presentation = presented(
				"web_fetch",
				presentWebFetch,
				done({ url: "https://example.com/p" }, text, {
					url: "https://example.com/page",
					requestedUrl: "https://example.com/p",
					title: "Example",
					contentType: "text/html",
					truncation: { truncated: true, truncatedBy: "bytes", maxBytes: 20_480 },
					downloadTruncation: { maxBytes: 1_048_576 },
				}),
			);
			expect(plain(presentation.title)).toBe("web_fetch https://example.com/p");
			const page = find(presentation.summary, "keyValue");
			expect(page?.items.map((item) => item.label)).toEqual(["URL", "Requested", "Title", "Content type"]);
			const summary = find(presentation.summary, "terminal");
			expect(summary?.lines).toHaveLength(16);
			expect(summary?.lines[0]).toBe("Paragraph 0");
			expect(texts(presentation.summary)).toContain("[Truncated: 20.0KB limit]");
			expect(texts(presentation.summary)).toContain("[Download truncated: 1.0MB limit]");
			// Fetched text is untrusted: it shows as it is, never as Markdown.
			expect(find(presentation.body, "markdown")).toBeUndefined();
			expect(find(presentation.body, "terminal")?.lines).toEqual(content.split("\n"));
		});

		it("keeps a large page within the bound by trimming its oldest lines", () => {
			const content = Array.from(
				{ length: 2_000 },
				(_, index) => `Line ${index} [link](https://example.com) ${"y".repeat(20)}`,
			).join("\n");
			const presentation = presented(
				"web_fetch",
				presentWebFetch,
				done({ url: "https://example.com" }, `Fetched: https://example.com\n\n${content}`, {
					url: "https://example.com",
				}),
			);
			expect(find(presentation.body, "markdown")).toBeUndefined();
			expect(find(presentation.body, "terminal")?.omittedLines).toBeGreaterThan(0);
		});
	});

	// That the expanded card holds the whole result, and where each part comes from: mcp-presenter.test.ts.
	describe("mcp", () => {
		const build = { server: "mobilebuildmcp", tool: "build_run_sim" };
		const call = { action: "call" as const, ...build };
		const metadataHash = "sha256:1";
		const match = { ...build, title: build.tool, summary: "Build and launch on iOS Simulator.", risk: "write" };

		/** The card of a result with `fields`, and the facts the gateway records about it. */
		function gateway(
			args: Record<string, unknown> & { action: McpGatewayInput["action"] },
			fields: Record<string, unknown>,
			options: { label?: string; isError?: boolean } = {},
		): ToolPresentation {
			const { label, isError } = options;
			const result = { action: args.action, ...fields };
			const summary = withMcpBounds(
				{ ...summarizeMcpResult(args.action, result), ...(label === undefined ? {} : { label }) },
				result,
			);
			return presented("mcp", presentMcp, done(args, JSON.stringify(result), { result, summary }, isError));
		}

		it("handles streaming and malformed arguments", () => {
			for (const [args, title] of [
				[{ action: "search", query: "notes" }, "Searching tools for notes"],
				[{ action: "search" }, "Searching tools for …"],
				[{ action: "list_tools" }, "Listing tools from …"],
				[{ action: "call", server: 5 }, "mcp [invalid arg]"],
				[{ action: 5 }, "mcp [invalid arg]"],
				[{}, "mcp …"],
			] as const) {
				expect(plain(presented("mcp", presentMcp, pending(args)).title)).toBe(title);
			}
		});

		it.each([
			[{ action: "status" }, { servers: [{}, {}] }, "Checking MCP status", "Found 2 MCP servers"],
			[{ action: "status" }, { enabled: false, servers: [] }, "Checking MCP status", "MCP is disabled"],
			[{ action: "list_servers" }, { servers: [{}] }, "Listing MCP servers", "Found 1 MCP server"],
			[{ action: "describe", tool: "readNote" }, {}, "Inspecting tool: read Note", "Inspected tool: read Note"],
			[{ action: "describe", ...build }, {}, "Inspecting simulator build tool", "Inspected simulator build tool"],
			[
				{ action: "list_tools" },
				{ tools: [{}], total: 42, metadataHash },
				"Listing tools from docs",
				"Found 42 tools from docs",
			],
			[
				{ action: "list_resources" },
				{ resources: [{}], nextCursor: "next" },
				"Listing resources from docs",
				"Found 1 resource from docs (more available)",
			],
			[{ action: "list_prompts" }, { prompts: [] }, "Listing prompts from docs", "Found 0 prompts from docs"],
			[{ action: "connect" }, {}, "Connecting to docs", "Connected to docs"],
			[{ action: "disconnect" }, {}, "Disconnecting from docs", "Disconnected from docs"],
			[{ action: "read_resource" }, {}, "Reading resource from docs", "Read resource from docs"],
			[{ action: "get_prompt" }, {}, "Loading prompt from docs", "Loaded prompt from docs"],
			[{ action: "read_cache" }, {}, "Reading cached MCP output", "Read cached MCP output"],
			[
				{ action: "read_cache" },
				{ nextCursor: "7" },
				"Reading cached MCP output",
				"Read cached MCP output (more available)",
			],
			[{ action: "call", tool: "read_note" }, {}, "Read note", "Read note · docs"],
			[call, {}, "Building and launching app", "Built and launched app"],
		] as const)("titles %j with %j in one line", (action, result, live, finished) => {
			// A server given to an action that lists every server is not part of its title.
			const args = { server: "docs", ...action };
			expect(plain(presented("mcp", presentMcp, running(args)).title)).toBe(live);
			const card = gateway(args, result);
			expect(plain(card.title)).toBe(finished);
			expect(card.summary).toBeUndefined();
			expect(card.showsDuration).toBe(true);
		});

		it("says what a search found, and leads its expansion with a single match", () => {
			const search = { action: "search", query: "build" } as const;
			const found = gateway(search, { matches: [match] });
			expect(plain(found.title)).toBe("Found simulator build tool");
			expect(found.summary).toBeUndefined();
			expect(texts(found.body)).toMatch(
				/^Search: build\nServer: mobilebuildmcp\nTool: build_run_sim\nAccess: Write\n\{/,
			);
			const other = { ...match, server: "docs", title: "Read note" };
			expect(plain(gateway(search, { matches: [other] }).title)).toBe("Found tool: Read note");
			for (const [result, title] of [
				[{ matches: [match, other] }, "Returned 2 matching tools"],
				[{ matches: [match], moreMatches: true }, "Returned 1 matching tool (more omitted)"],
				[{ matches: [], moreMatches: true }, "Matches found, but none fit the output budget"],
				[{ matches: [] }, "No matching tools found"],
				[{ matches: [], coverage: { missingServers: ["docs"] } }, "Tool search incomplete"],
			] as const) {
				expect(plain(gateway(search, result).title)).toBe(title);
			}
		});

		it("announces the direction of set_enabled only once known, then the setting it resulted in", () => {
			const args = { action: "set_enabled", server: "docs" } as const;
			for (const input of [pending(args), running({ ...args, enabled: "false" })]) {
				expect(plain(presented("mcp", presentMcp, input).title)).toBe("Updating settings for docs");
			}
			expect(plain(presented("mcp", presentMcp, running({ ...args, enabled: false })).title)).toBe("Disabling docs");
			const disabled = gateway({ ...args, enabled: "false" }, { server: { enabled: false } });
			expect(plain(disabled.title)).toBe("Disabled docs");
			expect(plain(gateway(args, { server: { enabled: true } }).title)).toBe("Enabled docs");
		});

		it("shows a call's line collapsed, and its access and output expanded", () => {
			const content = "iPhone 17 Pro · iOS 26.5\nBuild log";
			const card = gateway(call, { content, risk: "write" }, { label: "iPhone 17 Pro · iOS 26.5" });
			expect(card.summary).toEqual([
				{ type: "text", key: "message", text: "iPhone 17 Pro · iOS 26.5", token: "muted" },
			]);
			expect(card.activity).toBeUndefined();
			expect(texts(card.body)).toContain(`Access: Write\n${content}`);
		});

		it.each([
			[call, "Build failed"],
			[{ action: "call", server: "docs", tool: "read_note" }, "Failed: Read note"],
			[{ action: "describe", server: "docs", tool: "read_note" }, "MCP describe failed: docs.read_note"],
			[{ action: "disconnect", server: "docs" }, "Failed to disconnect from docs"],
			[{ action: "list_tools", server: "docs" }, "MCP list tools failed"],
		] as const)("shows the failure of %j inline", (args, title) => {
			const card = gateway(args, { content: "Connection lost\nstack" }, { label: "Connection lost", isError: true });
			expect(plain(card.title)).toBe(title);
			expect(card.summary).toEqual([{ type: "text", key: "error", text: "Connection lost", token: "error" }]);
			expect(texts(card.body)).toContain("Connection lost\nstack");
		});

		it.each([
			[
				{ action: "describe", server: "docs", tool: "read_note" },
				{ status: "metadata_missing" },
				"Tool information unavailable for docs.read_note",
				"Connect to the server to refresh its tools.",
			],
			[
				{ action: "list_tools", server: "docs" },
				{ tools: [], total: 0, stale: true, metadataHash },
				"Found 0 tools from docs",
				"This tool catalog may be out of date.",
			],
			[
				{ action: "list_tools", server: "docs" },
				{ tools: [], total: 0, stale: true },
				"Tool list unavailable for docs",
				"This server's tool catalog is unavailable. Connect to the server to load it.",
			],
			[
				{ action: "status" },
				{ enabled: false, servers: [], diagnostics: [{ severity: "error", message: "Invalid config" }] },
				"Checked MCP status",
				"error: Invalid config",
			],
			[
				{ action: "read_cache" },
				{ selectionRequired: true, message: "Choose a more specific JSON Pointer." },
				"MCP cache selection required",
				"Choose a more specific JSON Pointer.",
			],
		] as const)("warns that %j came back incomplete, collapsed and expanded", (args, result, title, warning) => {
			const card = gateway(args, result);
			expect(plain(card.title)).toBe(title);
			const node = { type: "text", key: "warning", text: warning, token: "warning" };
			expect(card.summary).toEqual([node]);
			expect(card.body).toContainEqual(node);
		});

		it("says where truncated output is, collapsed and expanded", () => {
			const truncation = { truncated: true };
			for (const [stored, where] of [
				[{ cache: { id: "mcpout_1" } }, "Use read_cache with cacheId mcpout_1."],
				[{ cacheUnavailable: true }, "Cache unavailable."],
			] as const) {
				const card = gateway(call, { content: "Part", truncation, ...stored }, { label: "Part" });
				const warning = `Tool output was truncated. ${where}`;
				expect(texts(card.summary)).toBe(`Part\n${warning}`);
				expect(texts(card.body)).toContain(warning);
			}
		});

		it("shows a running call's progress, and its message without a total", () => {
			const live = presented("mcp", presentMcp, running(call, "[1/3] Compiling", { progress: 1, total: 3 }));
			expect(plain(live.activity)).toBe("MobileBuildMCP · iOS Simulator");
			expect(find(live.summary, "progress")).toMatchObject({
				kind: "determinate",
				value: 1,
				max: 3,
				label: "[1/3] Compiling",
			});
			const unknown = presented("mcp", presentMcp, running(call, "{step} working", { progress: 4 }));
			expect(texts(unknown.summary)).toBe("{step} working");
		});

		it.each(['{"phase":"Compiling"}', "[1]", '{"message":"still  running"}'])(
			"treats progress %s as literal text",
			(message) => {
				const live = presented("mcp", presentMcp, running(call, `\u001b[32m${message}\u001b[0m`));
				expect(texts(live.summary)).toBe(message);
			},
		);

		it.each(["read_note", "read-note", `read_${"x".repeat(120)}_note`])(
			"names tool %s exactly while it runs, under a title of bounded length",
			(tool) => {
				for (const args of [
					{ action: "call", server: "notes", tool },
					{ server: "notes", tool },
				]) {
					for (const input of [pending(args, true), running(args, "Looking up")]) {
						const live = presented("mcp", presentMcp, input);
						expect(plain(live.title).length).toBeLessThanOrEqual(120);
						expect(texts(live.body)).toContain(`Tool: ${tool}`);
					}
				}
			},
		);

		it("names a nested call's tool beside its server, and keeps what it last reported when it ends", () => {
			const args = { server: "notes", tool: "read-note" };
			expect(plain(presented("mcp", presentMcp, running(args)).activity)).toBe("notes.read-note");
			const ended = presented("mcp", presentMcp, done(args, "page 3"));
			expect(plain(ended.title)).toBe("Read note · notes");
			expect(ended.activity).toBeUndefined();
			expect(texts(ended.summary)).toBe("page 3");
			const failed = presented("mcp", presentMcp, done(args, "", undefined, true));
			expect(failed.summary).toMatchObject([{ text: "MCP tool call failed", token: "error" }]);
		});

		it("never splits a supplementary character in progress", () => {
			const whole = `${"x".repeat(238)}\u{1d11e}`;
			for (const [message, expected] of [
				[whole, whole],
				[`${whole}!`, `${"x".repeat(238)}…`],
			]) {
				const live = presented("mcp", presentMcp, running(call, message, { progress: 1, total: 3 }));
				expect(find(live.summary, "progress")).toMatchObject({ label: expected });
				expect(texts(presented("mcp", presentMcp, running(call, message)).summary)).toBe(expected);
			}
		});
	});

	describe("request_user_input", () => {
		const args = {
			questions: [
				{ id: "scope", header: "Scope", question: "Which clients should this cover?", options: [] },
				{ id: "store", header: "Storage\u001b[31m", question: "Where?", options: [] },
			],
		};

		it("titles the question headers as plain text", () => {
			const presentation = presented("request_user_input", presentRequestUserInput, pending(args, true));
			expect(plain(presentation.title)).toBe("ask user · Scope · Storage");
			expect(presentation.activity).toBe("Waiting to run");
			expect(presented("request_user_input", presentRequestUserInput, running(args)).activity).toBe(
				"Waiting for answers",
			);
		});

		it("shows answers as key-value pairs, each under its full question expanded", () => {
			const presentation = presented(
				"request_user_input",
				presentRequestUserInput,
				done(args, '{"status":"answered"}', {
					questions: args.questions,
					status: "answered",
					answers: { scope: { answers: ["CLI first (Recommended)", "note"] } },
				}),
			);
			expect(texts(presentation.summary)).toBe(
				"Scope: CLI first (Recommended) · note\nStorage: Skipped · no answer",
			);
			expect(texts(presentation.summary)).not.toContain('"answers"');
			expect(texts(presentation.body)).toContain("Which clients should this cover?");
			expect(presentation.showsDuration).toBeUndefined();
		});

		it("shows cancelled and unavailable requests and errors", () => {
			const cancelled = done(args, "{}", { questions: args.questions, status: "cancelled", answers: {} });
			expect(texts(presented("request_user_input", presentRequestUserInput, cancelled).summary)).toBe(
				"Cancelled · turn stopped",
			);
			const unavailable = done(args, "{}", { questions: args.questions, status: "unavailable", answers: {} });
			expect(texts(presented("request_user_input", presentRequestUserInput, unavailable).summary)).toBe(
				"Question UI unavailable · no answers",
			);
			const failed = presented(
				"request_user_input",
				presentRequestUserInput,
				done(args, "Question ids must be unique within a request.", undefined, true),
			);
			expect(failed.summary?.[0]).toMatchObject({
				token: "error",
				text: "Question ids must be unique within a request.",
			});
		});
	});
});
