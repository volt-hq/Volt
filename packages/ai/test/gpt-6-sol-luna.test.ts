import { describe, expect, it } from "vitest";
import { getModel } from "../src/models.ts";
import type { SimpleStreamOptions } from "../src/types.ts";
import { streamSimple } from "./test-client.ts";

const models = [
	{ id: "gpt-6-sol", name: "GPT-6 Sol" },
	{ id: "gpt-6-luna", name: "GPT-6 Luna" },
] as const;

interface ResponsesPayload {
	reasoning?: { effort?: string };
	prompt_cache_options?: { mode?: string; ttl?: string };
	prompt_cache_retention?: string;
}

describe.each(models)("$name request payload", ({ id }) => {
	it.each([
		{ reasoning: undefined, effort: "none" },
		{ reasoning: "minimal", effort: "low" },
		{ reasoning: "xhigh", effort: "xhigh" },
		{ reasoning: "max", effort: "max" },
	] satisfies { reasoning: SimpleStreamOptions["reasoning"]; effort: string }[])(
		"sends effort=$effort and falls back from long retention to the default 30-minute cache",
		async ({ reasoning, effort }) => {
			let captured: ResponsesPayload | undefined;
			await streamSimple(
				{ ...getModel("openai", id), baseUrl: "http://127.0.0.1:9" },
				{ messages: [{ role: "user", content: "Hello", timestamp: 0 }] },
				{
					apiKey: "fake-key",
					env: {},
					reasoning,
					cacheRetention: "long",
					onPayload: (payload) => {
						captured = payload as ResponsesPayload;
						throw new Error("payload captured");
					},
				},
			).result();
			expect(captured).toBeDefined();
			expect(captured?.reasoning?.effort).toBe(effort);
			expect(captured?.prompt_cache_options).toBeUndefined();
			expect(captured?.prompt_cache_retention).toBeUndefined();
		},
	);
});
