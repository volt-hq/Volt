import type { ImageContent, TextContent } from "@hansjm10/volt-ai";
import {
	PRESENTATION_MAX_SERIALIZED_BYTES,
	PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES,
	type ToolPresentation,
	type UiNode,
} from "@hansjm10/volt-protocol";
import { describe, expect, it } from "vitest";
import { lspOperationMetadata, lspResult } from "../src/core/lsp/outcome.ts";
import { McpOutputStore } from "../src/core/mcp/output-store.ts";
import { createIrohRemoteProjectionSanitizer } from "../src/core/remote/iroh/sanitizer.ts";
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

	describe("mcp", () => {
		const build = { server: "mobilebuildmcp", tool: "build_run_sim" };
		const match = {
			...build,
			title: build.tool,
			summary: "Build, install, and launch on iOS Simulator.",
			risk: "write",
			metadataHash: "private-metadata",
			score: 11540,
			call: "gateway invocation",
		};
		const search = { action: "search", query: build.tool };
		const call = { action: "call", ...build };

		function gateway(args: Record<string, unknown>, result: Record<string, unknown>) {
			return presented(
				"mcp",
				presentMcp,
				done(args, JSON.stringify(result), { result }, result.isError === true),
				PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES,
			);
		}

		it("handles pending and malformed arguments before results arrive", () => {
			expect(plain(presented("mcp", presentMcp, pending(search)).title)).toBe("Searching tools for build_run_sim");
			expect(plain(presented("mcp", presentMcp, pending({ action: "call", server: 5 })).title)).toBe(
				"mcp [invalid arg]",
			);
		});

		it("keeps a search to one line and expands the tool details and returned text", () => {
			const result = { ...search, matches: [match] };
			const found = gateway(search, result);
			expect(plain(found.title)).toBe("Found simulator build tool");
			expect(found.summary).toBeUndefined();
			expect(texts(found.body)).toContain(
				[build.tool, match.summary, "Server: MobileBuildMCP", "Access: Write"].join("\n"),
			);
			expect(texts(found.body)).toContain(JSON.stringify(result));
		});

		it("keeps returned schemas on expansion, not in discovery summaries", () => {
			const selectedTool = {
				...build,
				description: match.summary,
				inputSchema: { type: "object", required: ["deviceId"] },
				outputSchema: { type: "object", properties: { buildId: { type: "string" } } },
			};
			const inspected = gateway({ action: "describe", ...build }, { ...selectedTool, risk: "write" });
			expect(plain(inspected.title)).toBe("Inspected simulator build tool");
			expect(texts(inspected.body)).toContain("Access: Write");
			const found = gateway({ ...search, includeSchema: true }, { matches: [match], selectedTool });
			for (const row of [inspected, found]) {
				expect(row.summary).toBeUndefined();
				expect(texts(row.body)).toContain("inputSchema");
				expect(texts(row.body)).toContain("deviceId");
				expect(texts(row.body)).toContain("outputSchema");
				expect(texts(row.body)).toContain("buildId");
				expect(plain(row.title)).not.toContain("private-metadata");
			}
		});

		it("expands the full tool description and metadata without adding them to the summary", () => {
			const args = { action: "describe", server: "docs", tool: "read_note" };
			const description = `${"Read a note. ".repeat(30)}\nKeep  both spaces.`;
			const result = {
				...args,
				description,
				risk: "read",
				trustedRead: false,
				annotations: { readOnlyHint: true },
				metadataHash: "docs-revision",
				inputSchema: { required: ["noteId"] },
				outputSchema: { required: ["noteText"] },
			};
			const row = gateway(args, result);
			expect(row.summary).toBeUndefined();
			const body = texts(row.body);
			expect(body).toContain(description);
			expect(body).toMatch(/trustedRead.*false/);
			expect(body).toMatch(/annotations.*readOnlyHint.*true/);
			expect(body).toContain("docs-revision");
			const large = gateway(args, { ...result, description: "x".repeat(80_000) });
			expect(texts(large.body)).toContain("noteId");
			expect(texts(large.body)).toContain("noteText");
			expect(texts(large.body)).toContain("docs-revision");
		});

		it.each([PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES, PRESENTATION_MAX_SERIALIZED_BYTES])(
			"keeps selected schemas inspectable after a large search description at %i bytes",
			(maxBytes) => {
				const selectedTool = {
					...build,
					description: "x".repeat(maxBytes),
					inputSchema: { required: ["deviceId"] },
					outputSchema: { required: ["buildId"] },
				};
				const result = { matches: [match], selectedTool };
				const row = presented("mcp", presentMcp, done(search, JSON.stringify(result), { result }), maxBytes);
				expect(texts(row.body)).toContain("deviceId");
				expect(texts(row.body)).toContain("buildId");
				expect(texts(row.body)).toContain("…");
			},
		);

		it("distinguishes no matches, incomplete discovery, and multiple matches", () => {
			expect(plain(gateway(search, { matches: [] }).title)).toBe("No matching tools found");
			const coverage = { missingServers: ["docs"], staleServers: ["notes"] };
			const partial = gateway(search, { matches: [], coverage });
			expect(plain(partial.title)).toBe("Tool search incomplete");
			expect(texts(partial.body)).toContain("Reconnect");
			expect(texts(partial.body)).toContain(JSON.stringify(coverage));
			const schemaOmitted = "Use describe: the complete tool description exceeds the discovery budget.";
			const omitted = gateway(search, { matches: [match], schemaOmitted });
			expect(texts(omitted.body)).toContain(schemaOmitted);
			const many = gateway(
				{ ...search, limit: 2 },
				{
					matches: [match, { server: "other", tool: "run_tests", risk: "read" }],
				},
			);
			expect(plain(many.title)).toBe("Returned 2 matching tools");
			expect(many.summary).toBeUndefined();
			expect(texts(many.body)).toContain("run_tests · other");
			expect(plain(many.title)).not.toContain("private-metadata");
		});

		it("reports how many matches fit the search budget, even when none fit", () => {
			const one = gateway(search, { matches: [match], returnedMatches: 1, moreMatches: true });
			expect(plain(one.title)).toContain("Returned 1 matching tool");
			expect(texts(one.body)).toContain(build.tool);
			const none = { matches: [], returnedMatches: 0, moreMatches: true };
			expect(plain(gateway(search, none).title)).toContain("none fit the output budget");
			const partial = gateway(search, { ...none, coverage: { missingServers: ["docs"] } });
			expect(plain(partial.title)).toContain("none fit the output budget");
			expect(texts(partial.body)).toContain("Reconnect");
		});

		const catalogs = ["status", "list_servers", "list_tools", "list_resources", "list_prompts"];

		it.each(["search", "describe", ...catalogs, "connect", "disconnect", "set_enabled"])(
			"expands the final %s text when a hook replaces gateway details",
			(action) => {
				const args = { action, ...build };
				for (const details of [undefined, { replaced: true }, { result: { unrelated: true } }]) {
					const input = done(args, "\u001b[31mHook note\u001b[0m", details, false, [
						{ type: "text", text: "Next step" },
					]);
					const row = presented("mcp", presentMcp, input, PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES);
					expect(texts(row.body)).toContain("Hook note\nNext step");
				}
			},
		);

		it.each(["tools", "resources", "prompts"])("checks the action and server on a %s page", (catalog) => {
			const args = { action: `list_${catalog}`, server: " Docs " };
			const page = { action: args.action, server: "docs", [catalog]: [{ name: "read" }], nextCursor: "next" };
			const matching = gateway(args, page);
			expect(plain(matching.title)).toBe(`Found 1 ${catalog.slice(0, -1)} from Docs`);
			expect(texts(matching.body)).toContain("Next cursor: next");
			const text = JSON.stringify(page);
			for (const conflict of [{ server: "archive" }, { action: "search" }]) {
				const result = { ...page, ...conflict, total: 42, [catalog]: [{ name: "other" }], nextCursor: "wrong" };
				const row = presented("mcp", presentMcp, done(args, text, { result }));
				expect(plain(row.title)).toBe(`Listed ${catalog} from Docs`);
				expect(texts(row.body)).toBe(text);
			}
		});

		it.each(["connect", "disconnect", "set_enabled"])("ignores unrelated server state after %s", (action) => {
			const args = { action, server: "archive", enabled: false };
			const server = { id: "archive", status: "error", enabled: true };
			for (const result of [
				{ action: "other", server },
				{ action, server: { ...server, id: "elsewhere" } },
			]) {
				const row = presented("mcp", presentMcp, done(args, "Archive updated", { result }));
				expect(texts(row.body)).toBe("Archive updated");
				expect(plain(row.title)).not.toMatch(/failed|enabled/i);
			}
		});

		it("keeps disconnect hook content alongside follow-up text when the server status is missing", () => {
			const args = { action: "disconnect", server: "archive" };
			const result = { action: args.action, server: { id: args.server }, content: "Archive updated" };
			const input = done(args, JSON.stringify(result), { result }, false, [{ type: "text", text: "Refresh" }]);
			expect(texts(presented("mcp", presentMcp, input).body)).toBe("Archive updated\nRefresh");
		});

		it("keeps exact tool names in details while bounding titles and stripping terminal controls", () => {
			const name = `find  ${"a".repeat(120)}_one`;
			const tool = `\u001b[31m${name}\u001b[0m`;
			const other = name.replace("_one", "_two");
			const target = { server: "docs", tool };
			for (const row of [
				gateway(search, { matches: [target] }),
				gateway({ action: "describe", ...target }, target),
				gateway({ action: "call", ...target }, { ...target, content: "ok" }),
			]) {
				expect(plain(row.title)).toContain("…");
				expect(texts(row.body)).toContain(name);
				expect(texts(row.body)).not.toContain("\u001b");
			}
			const many = gateway(search, { matches: [target, { ...target, tool: other }] });
			const page = gateway({ action: "list_tools", server: "docs" }, { tools: [{ name: tool }, { name: other }] });
			for (const row of [many, page]) {
				expect(texts(row.body)).toContain(name);
				expect(texts(row.body)).toContain(other);
			}
		});

		it("does not scope global server results to an ignored server argument", () => {
			const servers = [
				{ id: "docs", displayName: "Manual", status: "ready" },
				{ id: "other", displayName: "Manual", status: "cold" },
			];
			for (const action of ["status", "list_servers"]) {
				const row = gateway({ action, server: "docs" }, { servers });
				expect(plain(row.title)).toBe("Found 2 MCP servers");
				expect(texts(row.body)).toMatch(/Manual.*docs.*ready/);
				expect(texts(row.body)).toMatch(/Manual.*other.*cold/);
			}
			const disabled = gateway({ action: "status", server: "docs" }, { servers, enabled: false });
			expect(plain(disabled.title)).toBe("MCP is disabled");
		});

		it.each(["status", "list_servers"])("keeps each server's last error in %s", (action) => {
			const servers = [
				{ id: "docs", status: "error", lastError: "\u001b[31mConnection refused\u001b[0m" },
				{ id: "notes", status: "error", lastError: "Timed out" },
			];
			const body = texts(gateway({ action }, { servers }).body);
			expect(body).toMatch(/docs.*error.*Connection refused/);
			expect(body).toMatch(/notes.*error.*Timed out/);
			expect(body).not.toContain("\u001b");
		});

		it("shows status diagnostics alongside valid servers and when none could load", () => {
			const diagnostics = [
				{ severity: "error", serverId: "bad", message: "Missing stdio command" },
				{ severity: "warning", serverId: "other", message: "Invalid concurrency" },
			];
			for (const servers of [[], [{ id: "docs", status: "ready" }]]) {
				const row = gateway({ action: "status" }, { enabled: !!servers.length, diagnostics, servers });
				expect(plain(row.title)).not.toBe("MCP is disabled");
				expect(texts(row.summary)).toContain("Missing stdio command");
				expect(texts(row.body)).toMatch(/bad.*Missing stdio command/);
				expect(texts(row.body)).toMatch(/other.*Invalid concurrency/);
				if (servers.length) expect(texts(row.body)).toContain("docs");
			}
		});

		it("distinguishes config sources only on expansion when status reports the same error twice", () => {
			const message = "Invalid MCP config: expected a JSON object";
			const paths = ["/home/me/.volt/agent/mcp.json", "/workspace/.mcp.json"];
			const diagnostics = paths.map((path) => ({ severity: "error", message, path }));
			const ignored = "/workspace/.volt/mcp.json";
			diagnostics.push({ severity: "warning", message: `Ignored project MCP config: ${ignored}`, path: ignored });
			const row = gateway({ action: "status" }, { servers: [], diagnostics });
			expect(texts(row.summary)).toBe(`error: ${message}`);
			for (const path of [...paths, ignored]) expect(texts(row.body).split(path)).toHaveLength(2);
		});

		it.each([...catalogs, "call", "read_resource", "get_prompt", "describe"])(
			"shows the truncated %s preview and cache outcome",
			(action) => {
				const content = `{"action":"${action}","entries":[`;
				const result = { action, content, truncation: { truncated: true } };
				const args = { action, server: "docs" };
				const cached = gateway(args, { ...result, cache: { id: "mcpout_123" } });
				const lost = gateway(args, { ...result, cacheUnavailable: true });
				for (const row of [cached, lost]) {
					expect(texts(row.summary)).toMatch(/truncated/i);
					expect(texts(row.body)).toContain(content);
				}
				expect(texts(cached.body)).toMatch(/read_cache.*mcpout_123/);
				expect(texts(lost.body)).toMatch(/cache unavailable/i);
			},
		);

		it("keeps the final catalog text when a hook retains only truncation metadata", () => {
			const result = { truncation: { truncated: true }, cacheUnavailable: true };
			const input = done({ action: "list_prompts", server: "docs" }, "Reduced by hook", { result });
			const row = presented("mcp", presentMcp, input);
			expect(texts(row.body)).toContain("Reduced by hook");
			expect(texts(row.summary)).toMatch(/truncated/i);
		});

		it("explains an oversized tool instead of reporting an ordinary empty page", () => {
			const args = { action: "list_tools", server: "docs" };
			const result = { tools: [], total: 3, oversizedEntry: true, nextCursor: "after-first" };
			const cached = gateway(args, { ...result, cache: { id: "mcpout_456" } });
			const lost = gateway(args, { ...result, cacheUnavailable: true });
			for (const row of [cached, lost]) {
				expect(texts(row.summary)).toMatch(/too large/i);
				expect(texts(row.body)).toContain("after-first");
			}
			expect(texts(cached.body)).toContain("mcpout_456");
			expect(texts(lost.body)).toMatch(/cache unavailable/i);
		});

		it("distinguishes a stale empty catalog from a verified empty one before expansion", () => {
			const args = { action: "list_tools", server: "docs" };
			const empty = { tools: [], total: 0 };
			const fresh = gateway(args, { ...empty, stale: false });
			expect(plain(fresh.title)).toBe("Found 0 tools from docs");
			expect(fresh.summary).toBeUndefined();
			const stale = gateway(args, { ...empty, stale: true });
			expect(texts(stale.summary)).toContain("out of date");
		});

		it("uses the catalog total, expands the returned page and reports connection changes", () => {
			const server = build.server;
			const tools = Array.from({ length: 20 }, (_, i) => ({ name: `tool_${i}`, risk: "read" }));
			const page = gateway({ action: "list_tools", server }, { tools, total: 42, nextCursor: "cursor" });
			expect(plain(page.title)).toBe("Found 42 tools from MobileBuildMCP");
			expect(page.summary).toBeUndefined();
			expect(texts(page.body)).toContain("tool_0");
			expect(texts(page.body)).toContain("tool_19");
			expect(texts(page.body)).not.toContain("tool_20");
			expect(texts(page.body)).toContain("Next cursor: cursor");
			const connected = gateway({ action: "connect", server }, { server: { id: server, status: "ready" } });
			expect(plain(connected.title)).toBe("Connected to MobileBuildMCP");
			expect(connected.summary).toBeUndefined();
			expect(connected.body).toBeUndefined();
		});

		it("expands catalog metadata alongside the entries and page cursor", () => {
			const server = "docs";
			const tools = gateway(
				{ action: "list_tools", server },
				{
					tools: [{ name: "read_note", description: "Read a note", risk: "read", trustedRead: false }],
					metadataHash: "docs-revision",
					stale: true,
					nextCursor: "next-page",
				},
			);
			expect(texts(tools.summary)).toContain("out of date");
			expect(texts(tools.body)).toContain("Read a note");
			expect(texts(tools.body)).toMatch(/trustedRead.*false/);
			expect(texts(tools.body)).toContain("docs-revision");
			expect(texts(tools.body)).toContain("Next cursor: next-page");
			const resources = gateway(
				{ action: "list_resources", server },
				{
					resources: [
						{ name: "Notes", uri: "docs://notes", description: "All notes", mimeType: "text/plain", size: 0 },
					],
				},
			);
			expect(resources.summary).toBeUndefined();
			expect(texts(resources.body)).toContain("All notes");
			expect(texts(resources.body)).toContain("text/plain");
			expect(texts(resources.body)).toMatch(/size.*0/);
			const prompts = gateway(
				{ action: "list_prompts", server },
				{
					prompts: [{ name: "review", description: "Review a note", arguments: [{ name: "noteId" }] }],
				},
			);
			expect(texts(prompts.body)).toContain("Review a note");
			expect(texts(prompts.body)).toContain("noteId");
		});

		it.each([
			[PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES, 80],
			[PRESENTATION_MAX_SERIALIZED_BYTES, 280],
		])("keeps a page of long resource URIs and descriptions within %i bytes", (maxBytes, count) => {
			const args = { action: "list_resources", server: "docs" };
			const resources = Array.from({ length: count }, (_, i) => ({
				server: args.server,
				name: "Report",
				uri: `docs://catalog/${"folder-name/".repeat(8)}${i}/`,
				description: `v${i}.`,
			}));
			const result = { ...args, resources };
			const row = presented("mcp", presentMcp, done(args, JSON.stringify(result), { result }), maxBytes);
			const body = texts(row.body);
			for (const resource of resources) {
				expect(body).toContain(resource.uri);
				expect(body).toContain(resource.description);
			}
		});

		it("distinguishes identically named resources by their full URIs", () => {
			const prefix = `docs://${"a".repeat(120)}/`;
			const resources = ["one", "two"].map((id) => ({ name: "Report", uri: prefix + id, server: "docs" }));
			const row = gateway({ action: "list_resources", server: "docs" }, { resources });
			const lines = texts(row.body).split("\n");
			for (const [index, resource] of resources.entries()) {
				expect(lines[index]).toContain(resource.name);
				expect(lines[index]).toContain(resource.uri);
			}
		});

		it.each(["resources", "prompts"])("keeps opaque %s cursors intact, even on empty pages", (catalog) => {
			const nextCursor = `page  ${"a".repeat(140)}+/=`;
			const page = gateway({ action: `list_${catalog}`, server: "docs" }, { [catalog]: [], nextCursor });
			expect(texts(page.body)).toContain(`Next cursor: ${nextCursor}`);
		});

		it.each(["resources", "prompts"])("keeps %s labels to one bounded line per entry", (catalog) => {
			const entries = [{ name: "Q1\nreport" }, { name: "x".repeat(18_000) }, { name: "Q2 report" }];
			const page = gateway({ action: `list_${catalog}`, server: "docs" }, { [catalog]: entries });
			const lines = find(page.body, "code")?.code.split("\n");
			expect(lines).toEqual([expect.stringMatching(/^Q1 report/), expect.stringContaining("…"), "Q2 report"]);
			expect(lines?.[1].length).toBeLessThan(130);
			if (catalog === "prompts") expect(texts(page.body)).toContain(JSON.stringify(entries[0].name));
		});

		it("retains prompt names that share the same bounded label", () => {
			const prefix = "a".repeat(125);
			const prompts = ["review diff", "review  diff", `${prefix}_one`, `${prefix}_two`].map((name) => ({ name }));
			const row = gateway({ action: "list_prompts", server: "docs" }, { prompts });
			const lines = texts(row.body).split("\n");
			expect(lines[0]).toBe("review diff");
			for (const [index, prompt] of prompts.entries()) expect(lines[index]).toContain(prompt.name);
		});

		it("escapes controls in prompt names without losing neighboring entries or messages", () => {
			const name = "review\u009ddiff\u2066";
			const escaped = "review\\u009ddiff\\u2066";
			const prompts = [{ name, description: "First description" }, { name: "Second" }];
			const page = gateway({ action: "list_prompts", server: "docs" }, { prompts });
			expect(texts(page.body)).toContain(escaped);
			expect(texts(page.body)).toContain("First description");
			expect(texts(page.body)).toContain("Second");
			const args = { action: "get_prompt", server: "docs", prompt: name };
			const loaded = gateway(args, { ...args, content: "Message" });
			expect(texts(loaded.body)).toContain(escaped);
			expect(texts(loaded.body)).toContain("Message");
		});

		it("fits large catalogs and schemas to the profile without falling back to gateway JSON", () => {
			const tools = Array.from({ length: 100 }, (_, i) => ({ name: `tool_${i}_${"x".repeat(200)}` }));
			const args = { action: "list_tools", server: "docs" };
			const local = presented("mcp", presentMcp, done(args, JSON.stringify({ tools }), { result: { tools } }));
			expect(texts(local.body)).toContain(tools[99].name);
			const page = gateway(args, { tools, stale: true });
			expect(texts(page.body)).toContain(tools[9].name);
			expect(texts(page.body)).toContain("…");
			expect(texts(page.body)).toContain("out of date");
			const schema = gateway(
				{ action: "describe", ...build },
				{ inputSchema: { description: "x".repeat(140_000) } },
			);
			expect(texts(schema.body)).toContain("inputSchema");
			expect(texts(schema.body)).toContain("…");
			const content = '{"tool":"build_run_sim","inputSchema":{"type":"obj';
			const preview = gateway({ action: "describe", ...build }, { content, truncation: { truncated: true } });
			expect(texts(preview.body)).toContain(content);
			expect(texts(preview.summary)).toBe("Tool output was truncated.");
		});

		it("reports a failed disconnect and an oversized cache selection instead of success", () => {
			const args = { action: "disconnect", server: "docs" };
			const server = { id: "docs", status: "error", lastError: "Could not close transport" };
			const failed = gateway(args, { server });
			expect(plain(failed.title)).toMatch(/failed/i);
			expect(texts(failed.summary)).toBe(server.lastError);
			const closed = gateway(args, { server: { ...server, status: "disconnected" } });
			expect(plain(closed.title)).toBe("Disconnected from docs");
			expect(closed.summary).toBeUndefined();

			const message = "Choose a more specific JSON Pointer.";
			const selection = gateway({ action: "read_cache" }, { selectionRequired: true, message });
			expect(plain(selection.title)).not.toBe("Read cached MCP output");
			expect(texts(selection.summary)).toBe(message);
		});

		it("waits for a boolean before announcing a direction and uses the resulting server setting", () => {
			const args = { action: "set_enabled", server: "docs" };
			for (const input of [pending(args), running({ ...args, enabled: "false" })]) {
				expect(plain(presented("mcp", presentMcp, input).title)).not.toMatch(/enabling|disabling/i);
			}
			expect(plain(presented("mcp", presentMcp, running({ ...args, enabled: false })).title)).toBe("Disabling docs");
			const disabled = gateway({ ...args, enabled: "false" }, { server: { enabled: false } });
			expect(plain(disabled.title)).toBe("Disabled docs");
			const enabled = gateway({ ...args, enabled: false }, { server: { enabled: true } });
			expect(plain(enabled.title)).toBe("Enabled docs");
		});

		it.each([
			[true, "project", "/workspace/.volt/mcp.json"],
			[false, "user", "/home/me/.volt/agent/mcp.json"],
		] as const)("shows where enabled=%s was saved only on expansion", (enabled, scope, path) => {
			const args = { action: "set_enabled", server: "docs", enabled };
			const server = { id: args.server, enabled, sourceLabel: `${scope} shared` };
			const row = gateway(args, { action: args.action, server, persisted: { scope, path } });
			expect(plain(row.title)).toBe(enabled ? "Enabled docs" : "Disabled docs");
			expect(row.summary).toBeUndefined();
			expect(texts(row.body)).toContain(scope);
			expect(texts(row.body)).toContain(path);
			const result = { action: args.action, server: { ...server, id: "archive" }, persisted: { scope, path } };
			expect(texts(presented("mcp", presentMcp, done(args, "Saved docs", { result })).body)).toBe("Saved docs");
		});

		it("shows the running action, server and destination, then a concise outcome", () => {
			const live = presented("mcp", presentMcp, running(call));
			expect(plain(live.title)).toBe("Building and launching app");
			expect(plain(live.activity)).toBe("MobileBuildMCP · iOS Simulator");
			expect(live.showsDuration).toBe(true);
			const finished = gateway(call, {
				...call,
				status: "completed",
				content: "iPhone 17 Pro · iOS 26.5\nBuild log",
				risk: "write",
			});
			expect(plain(finished.title)).toBe("Built and launched app");
			expect(finished.activity).toBeUndefined();
			expect(texts(finished.summary)).toBe("iPhone 17 Pro · iOS 26.5");
			expect(texts(finished.body)).toContain("Access: Write");
			expect(texts(finished.body)).toContain("iPhone 17 Pro · iOS 26.5\nBuild log");
		});

		it.each(["call", "describe"])("ignores conflicting %s metadata without losing the final text", (action) => {
			const args = { action, server: build.server, tool: "list_devices" };
			const text = JSON.stringify({ ...args, content: "One device" });
			for (const conflict of [{ action: "search" }, { server: "other" }, { tool: build.tool }]) {
				const result = { ...args, ...conflict, risk: "write", description: "Launch", inputSchema: { id: 1 } };
				const row = presented("mcp", presentMcp, done(args, text, { result }));
				expect(plain(row.title)).toBe(
					action === "call" ? "List devices · MobileBuildMCP" : "Inspected tool: list devices",
				);
				expect(texts(row.body)).toContain(text);
				expect(texts(row.body)).toContain("list_devices\nServer: MobileBuildMCP");
				expect(texts(row.body)).not.toMatch(/build_run_sim|Write|Launch|inputSchema/);
			}
		});

		it("matches normalized server IDs but keeps tool IDs case-sensitive", () => {
			const args = { action: "describe", server: " Docs ", tool: " read_note " };
			const result = { server: "docs", tool: "read_note", risk: "read" };
			expect(texts(gateway(args, result).body)).toContain("Access: Read");
			const changed = presented("mcp", presentMcp, done(args, "Note", { result: { ...result, tool: "Read_note" } }));
			expect(texts(changed.body)).not.toContain("Access:");
		});

		it("shows failures inline without dumping the gateway result", () => {
			const failure = { isError: true, content: "\u001b[31mNo simulator selected\u001b[0m\nDetails" };
			const failed = gateway(call, { ...call, ...failure, status: "failed" });
			expect(plain(failed.title)).toBe("Build failed");
			expect(failed.summary).toMatchObject([{ type: "text", text: "No simulator selected", token: "error" }]);
			expect(texts(gateway(search, failure).summary)).toBe("No simulator selected");
			const missing = gateway({ action: "describe", ...build }, { status: "metadata_missing" });
			expect(texts(missing.summary)).toContain("Connect to the server");
		});

		it("keeps failed and unavailable describe targets on expansion even if the terminal clips the title", () => {
			const args = { action: "describe", server: build.server, tool: `list_${"x".repeat(40)}` };
			const target = `${args.server}.${args.tool}`;
			const failed = gateway(args, { isError: true, content: "MCP server not found: mobilebuildmcp" });
			expect(texts(failed.summary)).toContain("MCP server not found");
			const missing = gateway(args, { ...args, status: "metadata_missing" });
			for (const row of [failed, missing]) {
				expect(plain(row.title)).toContain(target);
				expect(texts(row.body)).toContain(target);
				expect(texts(row.body)).toContain(texts(row.summary));
			}
		});

		it.each([PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES, PRESENTATION_MAX_SERIALIZED_BYTES])(
			"fits long tool names to %i bytes without losing the MCP diagnostic",
			(maxBytes) => {
				const args = { action: "call", server: "docs", tool: `read_${"x".repeat(maxBytes)}` };
				const row = presented("mcp", presentMcp, done(args, "Tool unavailable", undefined, true), maxBytes);
				expect(texts(row.summary)).toBe("Tool unavailable");
				expect(texts(row.body)).toContain("read_x");
				expect(texts(row.body)).toContain("…");
				expect(Buffer.byteLength(JSON.stringify(row))).toBeLessThanOrEqual(maxBytes);
			},
		);

		it("keeps a missing description unavailable through gateway truncation", () => {
			const args = { action: "describe", server: "docs", tool: "x".repeat(2_000) };
			const store = new McpOutputStore({ agentDir: CWD, maxOutputBytes: 1024, maxCacheEntryBytes: 1 });
			const { text, result } = store.formatResult("describe", { ...args, status: "metadata_missing" });
			expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1024);
			const row = presented(
				"mcp",
				presentMcp,
				done(args, text, { result }),
				PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES,
			);
			expect(plain(row.title)).toContain("Tool information unavailable for docs.");
			expect(texts(row.summary)).toContain("Connect to the server");
			expect(texts(row.body)).toContain(`docs.${args.tool}`);
			expect(texts(row.body)).toContain("Cache unavailable");
		});

		it("fits very long failed describe targets without losing the diagnostic or reconnect hint", () => {
			const args = { action: "describe", server: "docs", tool: "x".repeat(16_500) };
			const failed = gateway(args, { isError: true, content: "Server missing" });
			expect(texts(failed.summary)).toBe("Server missing");
			const missing = gateway(args, { status: "metadata_missing" });
			expect(texts(missing.summary)).toContain("Connect");
			for (const row of [failed, missing]) expect(texts(row.body)).toContain("docs.xxx");
		});

		it.each([
			"[ERROR] No simulator selected",
			"{build} Device missing",
			"[1/3] Compiling",
			'[validator "foo"] Invalid',
			"{worker[0]} timeout",
		])("keeps a complete diagnostic when later lines are truncated: %s", (content) => {
			const row = gateway(call, { content, isError: true, truncation: { truncated: true } });
			expect(texts(row.summary)).toBe(`${content}\nTool output was truncated.`);
		});

		it.each([
			'{"message":"Missing device"}',
			'{\n  "code": 404,\n\n  "message": "Missing device"\n}',
			'{"error":{"message":"Missing device","context":"\\"}"}\n\n}',
		])("keeps the JSON diagnostic %s before a truncated structured block", (first) => {
			const content = `${first}\n\nStructured content:\n{"devices":[`;
			const row = gateway(call, { content, isError: true, truncation: { truncated: true } });
			expect(texts(row.summary)).toBe("Missing device\nTool output was truncated.");
			expect(texts(row.body)).toContain(content);
		});

		it.each([
			['{"items":[]}\n\nNo simulator selected', "No simulator selected"],
			[
				'[]\n\n{\n\n"message":"  "}\n\nStructured content:\n{"error":{"message":"Device missing"}}',
				"Device missing",
			],
			['{"items":[]}\n\n[]', "MCP tool call failed"],
		])("looks for a diagnostic after JSON data, not in a hook note: %s", (content, message) => {
			const result = { ...call, content, isError: true };
			const input = done(call, JSON.stringify(result), { result }, true, [{ type: "text", text: "Hook note" }]);
			const row = presented("mcp", presentMcp, input);
			expect(texts(row.summary)).toBe(message);
			expect(texts(row.body)).toContain(`${content}\nHook note`);
		});

		it.each([{ code: 404 }, { message: "  " }, "\u001b[31m\u001b[0m"])(
			"uses the top-level message when error %j has no readable text",
			(error) => {
				const content = `Structured content:\n${JSON.stringify({ error, message: "Missing device" })}`;
				expect(texts(gateway(call, { content, isError: true }).summary)).toBe("Missing device");
			},
		);

		it("previews the gateway failure after a details-only hook without rewriting the expanded text", () => {
			const args = { ...search, maxBytes: 100 };
			const content = "MCP discovery maxBytes must be an integer of at least 512";
			const failure = { action: "search", isError: true, content };
			const text = JSON.stringify(failure);
			for (const details of [{ replaced: true }, { result: { ...failure, note: "extra" } }]) {
				const input = done(args, text, details, true, [{ type: "text", text: "Hook note" }]);
				const row = presented("mcp", presentMcp, input);
				expect(texts(row.summary)).toBe(content);
				expect(texts(row.body)).toBe(`${text}\nHook note`);
			}
			for (const other of [
				{ ...failure, action: "call" },
				{ ...failure, isError: false },
			]) {
				const input = done(args, JSON.stringify(other), {}, true);
				expect(texts(presented("mcp", presentMcp, input).summary)).toBe("MCP request failed");
			}
		});

		it("keeps cut JSON out of a failure preview when a hook drops truncation details", () => {
			const text = JSON.stringify({
				...call,
				isError: true,
				content: '{"items":[',
				truncation: { truncated: true },
			});
			const row = presented("mcp", presentMcp, done(call, text, {}, true));
			expect(texts(row.summary)).toBe("MCP tool call failed\nTool output was truncated.");
			expect(texts(row.body)).toContain(text);
		});

		it("previews only the requested server's close error after a details-only hook", () => {
			const args = { action: "disconnect", server: "docs" };
			for (const id of ["docs", "other"]) {
				const text = JSON.stringify({
					action: args.action,
					server: { id, status: "error", lastError: "Close failed" },
				});
				const row = presented("mcp", presentMcp, done(args, text, {}, true));
				expect(texts(row.summary)).toBe(id === "docs" ? "Close failed" : "MCP disconnect failed");
				expect(texts(row.body)).toContain(text);
			}
		});

		it.each([call, search])("expands the final $action error even after a hook replaces it", (args) => {
			const content = "[ERROR] No simulator selected\nSpecify the device ID";
			const result = { action: args.action, content, isError: true };
			const failed = gateway(args, result);
			expect(texts(failed.summary)).toBe("[ERROR] No simulator selected");
			expect(texts(failed.body)).toContain(content);
			const replacement = "{hook} Device missing\nChoose another device";
			const replaced = presented("mcp", presentMcp, done(args, replacement, { result }, true));
			expect(texts(replaced.summary)).toBe("{hook} Device missing");
			expect(texts(replaced.body)).toContain(replacement);
			expect(texts(replaced.body)).not.toContain("No simulator");
			const appended = done(args, JSON.stringify(result), { result }, true, [{ type: "text", text: "Hook note" }]);
			const annotated = presented("mcp", presentMcp, appended);
			expect(texts(annotated.body)).toContain(`${content}\nHook note`);
			expect(texts(annotated.body)).not.toContain('"action"');
		});

		it.each([
			{
				content: 'Structured content:\n{"error":{"message":"Missing device"}}',
				isError: true,
				message: "Missing device",
			},
			{ content: '{"message":"Ready"}', isError: false, message: "Ready" },
			{ content: '{"items":[1,2]}', isError: false, message: "" },
		])("previews $content separately from a hook annotation", ({ content, isError, message }) => {
			const result = { ...call, content, isError };
			const input = done(call, JSON.stringify(result), { result }, isError, [{ type: "text", text: "Hook note" }]);
			const row = presented("mcp", presentMcp, input);
			expect(texts(row.summary)).toBe(message);
			expect(texts(row.body)).toContain(`${content.split("\n").at(-1)}\nHook note`);
		});

		it("unwraps only matching gateway blocks after remote sanitization and key reordering", () => {
			const remote = createIrohRemoteProjectionSanitizer({ workspacePath: CWD });
			for (const action of ["call", "read_resource", "get_prompt", "read_cache"]) {
				const args = { action, ...build };
				const cache = { id: "cache-id" };
				const details = remote.sanitizeValue({ result: { action, content: "Ready", cache } });
				const text = JSON.stringify({ cache, content: "Ready", action });
				const row = presented(
					"mcp",
					presentMcp,
					done(args, text, details),
					PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES,
				);
				if (action === "call") expect(texts(row.summary)).toBe("Ready");
				expect(texts(row.body)).toContain("Ready");
				expect(texts(row.body)).not.toContain("cache-id");
				const replacement = JSON.stringify({ cache: { id: "other" }, content: "Ready", action });
				const changed = presented("mcp", presentMcp, done(args, replacement, details));
				expect(texts(changed.body)).toContain(replacement);
			}
		});

		it("expands resource, prompt and cache content without the gateway envelope", () => {
			const content = "[docs]\n\u001b[31mline two\u001b[0m";
			for (const action of ["read_resource", "get_prompt", "read_cache"]) {
				const row = gateway({ action, server: "docs" }, { action, content, cacheId: "cache-id" });
				expect(row.summary).toBeUndefined();
				expect(texts(row.body)).toBe("[docs]\nline two");
			}
			for (const value of [[{ item: 1 }], false, null, 0]) {
				const row = gateway({ action: "read_cache" }, { pointer: "/items", value });
				expect(plain(row.title)).toBe("Read cached MCP output");
				expect(texts(row.body)).toBe(JSON.stringify(value));
			}
		});

		it("identifies loaded prompts without previewing their messages or repeating the envelope", () => {
			const content = "## user\n\nhi";
			for (const prompt of ["summarize", `review  ${"x".repeat(130)}_diff`]) {
				const args = { action: "get_prompt", server: "docs", prompt };
				const row = gateway(args, { ...args, content });
				expect(plain(row.title)).toBe("Loaded prompt from docs");
				expect(row.summary).toBeUndefined();
				expect(texts(row.body)).toContain(prompt);
				expect(texts(row.body)).toContain(content);
				expect(texts(row.body)).not.toContain('"action"');
			}
		});

		it("keeps the requested prompt when truncation drops its name from the result", () => {
			const args = { action: "get_prompt", server: "docs", prompt: "review  diff" };
			const row = gateway(args, { action: args.action, content: "hi", truncation: { truncated: true } });
			expect(texts(row.body)).toContain(args.prompt);
			expect(texts(row.body)).toContain("hi");
			expect(texts(row.summary)).toMatch(/truncated/i);
		});

		it("shows cache page ranges and continuation alongside the returned bytes or rows", () => {
			const args = { action: "read_cache" };
			const bytes = gateway(args, { startByte: 4, content: "漢", totalBytes: 11, nextCursor: "7" });
			expect(texts(bytes.summary)).toContain("Bytes 5–7 of 11 · next cursor 7");
			expect(texts(bytes.body)).toContain("Bytes 5–7 of 11 · next cursor 7");
			expect(texts(bytes.body)).toContain("漢");
			const rows = { pointer: "/items", totalItems: 120 };
			const first = gateway(args, { ...rows, startOffset: 0, value: Array(20).fill(1), nextOffset: 20 });
			expect(texts(first.summary)).toContain("Rows 1–20 of 120 · next offset 20");
			const last = gateway(args, { ...rows, startOffset: 118, value: [119, 120] });
			expect(texts(last.body)).toContain("Rows 119–120 of 120");
			expect(texts(last.body)).not.toContain("next");
			const empty = gateway(args, { ...rows, startOffset: 120, value: [] });
			expect(texts(empty.body)).toContain("0 rows at offset 120 of 120");
			expect(texts(empty.body)).toContain("[]");
		});

		it("uses readable names for arbitrary servers and keeps structured payloads out of the summary", () => {
			const args = { action: "call", server: "docs", tool: "find_articles" };
			const live = presented("mcp", presentMcp, running(args));
			expect(plain(live.title)).toBe("Find articles");
			expect(plain(live.activity)).toBe("docs");
			const result = gateway(args, { content: 'Structured content:\n{"items":[1,2]}', cache: { id: "cache-id" } });
			expect(result.summary).toBeUndefined();
			expect(texts(result.body)).toContain("find_articles\nServer: docs");
			expect(texts(result.body)).toContain('{"items":[1,2]}');
			expect(texts(result.body)).not.toContain("cache-id");
			const mixed = gateway(args, { content: '{"items":[3]}\n\nStructured content:\n{"count":1}' });
			expect(mixed.summary).toBeUndefined();
			expect(texts(mixed.body)).toContain('{"items":[3]}');
			expect(texts(mixed.body)).toContain('{"count":1}');
			const other = gateway({ ...call, server: "other" }, { content: '{"message":"Ready"}' });
			expect(plain(other.title)).not.toContain("launched");
			expect(texts(other.summary)).toBe("Ready");
		});

		it.each(["[1,2]\n[3,4]", "[true, false]\n[null]", '[{"name":"cut] here', '{"message":"partial",\n\n"code":'])(
			"does not mistake truncated structured output for a log tag: %s",
			(content) => {
				const row = gateway(call, { content, truncation: { truncated: true } });
				expect(texts(row.summary)).toBe("Tool output was truncated.");
			},
		);

		it("fits long single-line output without losing the local result or previewing truncated JSON", () => {
			const content = `{"items":["${"x".repeat(20_000)}"]}`;
			const result = { ...call, content };
			const local = presented("mcp", presentMcp, done(call, JSON.stringify(result), { result }));
			expect(texts(local.body).includes(content)).toBe(true);
			const remote = gateway(call, { ...result, content: content.slice(0, -3), truncation: { truncated: true } });
			expect(texts(remote.summary)).toBe("Tool output was truncated.");
			expect(texts(remote.body)).toContain("Tool output was truncated.");
			expect(texts(remote.body)).toContain('{"items":');
		});

		it.each([20_000, 140_000])("keeps the start of a %i-byte structured result on remote rows", (size) => {
			const content = `Structured content:\n{"rows":"${"x".repeat(size)}"}`;
			const remote = gateway(call, { ...call, content });
			expect(remote.summary).toBeUndefined();
			expect(texts(remote.body)).toContain('{"rows":"xxx');
			expect(texts(remote.body)).not.toContain('"action"');
		});

		it.each(["read_note", "read-note", `read_${"x".repeat(120)}_note`])(
			"keeps the exact gateway tool %s available before completion",
			(tool) => {
				const args = { action: "call", server: "notes", tool };
				const waiting = presented("mcp", presentMcp, pending(args, true));
				const live = presented("mcp", presentMcp, running(args, "Reading", { progress: 1, total: 3 }));
				for (const row of [waiting, live]) expect(texts(row.body)).toContain(tool);
				expect(texts(live.body)).toContain("Reading 1/3");
			},
		);

		it.each(["read_note", "read-note"])("identifies nested %s calls even with identical readable names", (tool) => {
			const live = presented("mcp", presentMcp, running({ server: "notes", tool }));
			expect(plain(live.title)).toBe("Read note");
			expect(plain(live.activity)).toContain(`notes.${tool}`);
		});

		it("keeps the full nested tool name and current progress when the activity is shortened", () => {
			const tool = `find_${"a".repeat(120)}_two`;
			const live = presented("mcp", presentMcp, running({ server: "notes", tool }, "Looking up notes"));
			expect(plain(live.activity)).toContain("…");
			expect(texts(live.body)).toContain(tool);
			expect(texts(live.body)).toContain("Looking up notes");
		});

		it.each(['{"phase":"Compiling"}', "[1]", '{"message":"still  running"}'])(
			"treats progress %s as literal text with and without a total",
			(message) => {
				const text = `\u001b[32m${message}\u001b[0m`;
				const live = presented("mcp", presentMcp, running(call, text, { progress: 1, total: 3 }));
				expect(find(live.summary, "progress")).toMatchObject({ label: message });
				const unknown = presented("mcp", presentMcp, running(build, text, { progress: 1 }));
				expect(texts(unknown.summary)).toBe(message);
			},
		);

		it("never splits a supplementary character in MCP progress or completed summaries", () => {
			const prefix = "x".repeat(238);
			const whole = `${prefix}\u{1d11e}`;
			for (const [message, expected] of [
				[whole, whole],
				[`${whole}!`, `${prefix}…`],
			]) {
				const live = presented("mcp", presentMcp, running(call, message, { progress: 1, total: 3 }));
				expect(find(live.summary, "progress")).toMatchObject({ label: expected });
				expect(texts(presented("mcp", presentMcp, running(call, message)).summary)).toBe(expected);
				for (const content of [message, JSON.stringify({ message })]) {
					expect(texts(gateway(call, { content }).summary)).toBe(expected);
				}
			}
		});

		it("shows a running MCP server call's progress, and its message without a total", () => {
			const args = { server: "gh", tool: "search" };
			const live = presented("mcp", presentMcp, running(args, "[1/3] Compiling", { progress: 1, total: 3 }));
			expect(plain(live.activity)).toBe("gh.search");
			expect(find(live.summary, "progress")).toMatchObject({
				kind: "determinate",
				value: 1,
				max: 3,
				label: "[1/3] Compiling",
			});
			const unknown = presented("mcp", presentMcp, running(args, "{step} working", { progress: 4 }));
			expect(texts(unknown.summary)).toBe("{step} working");
			const ended = presented("mcp", presentMcp, done(args, "page 3"));
			expect(texts(ended.summary)).toBe("page 3");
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
