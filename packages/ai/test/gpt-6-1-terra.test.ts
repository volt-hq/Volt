import { describe, expect, it } from "vitest";
import { getModel } from "../src/models.ts";
import type { Api, Model, SimpleStreamOptions } from "../src/types.ts";
import { streamSimple } from "./test-client.ts";

interface ReasoningPayload {
	reasoning?: { effort?: string };
}

async function captureReasoning(
	model: Model<Api>,
	reasoning: SimpleStreamOptions["reasoning"],
): Promise<ReasoningPayload["reasoning"]> {
	let captured: ReasoningPayload | undefined;
	await streamSimple(
		{ ...model, baseUrl: "http://127.0.0.1:9" },
		{ messages: [{ role: "user", content: "Hello", timestamp: 0 }] },
		{
			apiKey: "fake-key",
			env: {},
			reasoning,
			onPayload: (payload) => {
				captured = payload as ReasoningPayload;
				throw new Error("payload captured");
			},
		},
	).result();
	if (!captured) throw new Error("Expected payload capture before network request");
	return captured.reasoning;
}

describe("GPT-6.1 Terra reasoning payload", () => {
	it.each([
		{ reasoning: undefined, effort: "none" },
		{ reasoning: "minimal", effort: "low" },
		{ reasoning: "xhigh", effort: "xhigh" },
		{ reasoning: "max", effort: "max" },
	] satisfies { reasoning: SimpleStreamOptions["reasoning"]; effort: string }[])(
		"sends effort=$effort and never the unsupported minimal effort",
		async ({ reasoning, effort }) => {
			for (const model of [getModel("openai", "gpt-6.1-terra"), getModel("openrouter", "openai/gpt-6.1-terra")]) {
				expect((await captureReasoning(model as Model<Api>, reasoning))?.effort, model.provider).toBe(effort);
			}
		},
	);
});
