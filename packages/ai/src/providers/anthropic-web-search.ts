import type { Message } from "@anthropic-ai/sdk/resources/messages.js";

interface SearchSource {
	url: string;
	title: string;
	snippet?: string;
	publishedAt?: string;
}

/** Accept either a JSON Messages response or the SDK stream's assembled finalMessage().
 * Only provider result/citation records grant a source URL, never assistant prose.
 */
export function extractAnthropicSearchSources(message: Pick<Message, "content">): SearchSource[] {
	const sources = new Map<string, SearchSource>();
	let sawResults = false;
	for (const block of message.content) {
		if (block.type !== "web_search_tool_result") continue;
		if (!Array.isArray(block.content)) throw new Error(`Anthropic web search: ${block.content.error_code}`);
		sawResults = true;
		for (const { url, title, page_age } of block.content) {
			if (!sources.has(url))
				sources.set(url, { url, title: title || url, ...(page_age && { publishedAt: page_age }) });
		}
	}
	for (const block of message.content) {
		if (block.type !== "text") continue;
		for (const citation of block.citations ?? []) {
			if (citation.type !== "web_search_result_location") continue;
			const { url, title, cited_text } = citation;
			const source = sources.get(url) ?? { url, title: title || url };
			if (cited_text) source.snippet = source.snippet ? `${source.snippet}\n${cited_text}` : cited_text;
			sources.set(url, source);
		}
	}
	if (!sawResults && sources.size === 0) throw new Error("Anthropic returned no web search result block or citation");
	return [...sources.values()];
}
