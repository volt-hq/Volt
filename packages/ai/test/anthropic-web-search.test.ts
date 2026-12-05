import type { ContentBlock } from "@anthropic-ai/sdk/resources/messages.js";
import { describe, expect, it } from "vitest";
import { searchAnthropicWeb } from "../src/providers/anthropic.ts";
import { extractAnthropicSearchSources } from "../src/providers/anthropic-web-search.ts";

const url = "https://example.test/release";
const citation = {
	type: "web_search_result_location" as const,
	url,
	title: "Release",
	cited_text: "Version 3",
	encrypted_index: "opaque",
};
const resultBlock = {
	type: "web_search_tool_result",
	tool_use_id: "srvtoolu_1",
	caller: { type: "direct" },
	content: [{ type: "web_search_result", url, title: "Release", page_age: "today", encrypted_content: "opaque" }],
} satisfies ContentBlock;

describe("Anthropic web search sources", () => {
	it.each([true, false])("extracts result URLs and citations with stream=%s", async (stream) => {
		const message = {
			id: "msg_1",
			type: "message",
			role: "assistant",
			model: "test",
			content: [],
			stop_reason: null,
			usage: { input_tokens: 4, output_tokens: 0 },
		};
		const events = [
			{ type: "message_start", message },
			{ type: "content_block_start", index: 0, content_block: resultBlock },
			{ type: "content_block_stop", index: 0 },
			{ type: "content_block_start", index: 1, content_block: { type: "text", text: "", citations: [] } },
			{ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Release info" } },
			{ type: "content_block_delta", index: 1, delta: { type: "citations_delta", citation } },
			{ type: "content_block_stop", index: 1 },
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } },
			{ type: "message_stop" },
		];
		const sources = await searchAnthropicWeb(
			{ query: "Release?", domains: ["example.test"] },
			{
				subscriptionToken: "sk-ant-oat-synthetic",
				stream,
				fetch: async (input, init) => {
					expect(new URL(String(input)).origin).toBe("https://api.anthropic.com");
					expect(new Headers(init?.headers).get("authorization")).toBe("Bearer sk-ant-oat-synthetic");
					expect(JSON.parse(String(init?.body))).toMatchObject({
						stream,
						model: "claude-haiku-4-5",
						tools: [{ type: "web_search_20250305", max_uses: 1, allowed_domains: ["example.test"] }],
					});
					return stream
						? new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
								headers: { "content-type": "text/event-stream" },
							})
						: Response.json({
								...message,
								content: [resultBlock, { type: "text", text: "Release info", citations: [citation] }],
							});
				},
			},
		);
		expect(sources).toEqual([{ url, title: "Release", publishedAt: "today", snippet: "Version 3" }]);
	});
	it("does not authorize URLs in prose or treat provider errors as empty results", () => {
		expect(() => extractAnthropicSearchSources({ content: [{ type: "text", text: url, citations: null }] })).toThrow(
			/no web search result/,
		);
		expect(() =>
			extractAnthropicSearchSources({
				content: [{ ...resultBlock, content: { type: "web_search_tool_result_error", error_code: "unavailable" } }],
			}),
		).toThrow(/unavailable/);
		expect(extractAnthropicSearchSources({ content: [{ ...resultBlock, content: [] }] })).toEqual([]);
	});
});
