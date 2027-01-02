import { describe, expect, it } from "vitest";
import { getModel } from "../src/models.ts";
import type { SimpleStreamOptions } from "../src/types.ts";
import { streamSimple } from "./test-client.ts";

interface ResponsesPayload {
	reasoning?: { effort?: string };
}

describe("GPT-6.1 Sol reasoning payload", () => {
	it.each([
		{ reasoning: undefined, effort: undefined },
		{ reasoning: "minimal", effort: "low" },
		{ reasoning: "xhigh", effort: "xhigh" },
		{ reasoning: "max", effort: "max" },
	] satisfies { reasoning: SimpleStreamOptions["reasoning"]; effort: string | undefined }[])(
		"sends effort=$effort and never the rejected none effort",
		async ({ reasoning, effort }) => {
			let captured: ResponsesPayload | undefined;
			await streamSimple(
				{ ...getModel("openai", "gpt-6.1-sol"), baseUrl: "http://127.0.0.1:9" },
				{ messages: [{ role: "user", content: "Hello", timestamp: 0 }] },
				{
					apiKey: "fake-key",
					env: {},
					reasoning,
					onPayload: (payload) => {
						captured = payload as ResponsesPayload;
						throw new Error("payload captured");
					},
				},
			).result();
			expect(captured).toBeDefined();
			expect(captured?.reasoning?.effort).toBe(effort);
		},
	);
});
