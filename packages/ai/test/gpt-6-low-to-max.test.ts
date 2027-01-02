import { describe, expect, it } from "vitest";
import { getModel } from "../src/models.ts";
import type { Api, Model, SimpleStreamOptions } from "../src/types.ts";
import { streamSimple } from "./test-client.ts";

const ids = ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol"] as const;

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

describe.each(ids)("%s", (id) => {
	it.each([
		{ reasoning: undefined, effort: undefined },
		{ reasoning: "minimal", effort: "low" },
		{ reasoning: "xhigh", effort: "xhigh" },
		{ reasoning: "max", effort: "max" },
	] satisfies { reasoning: SimpleStreamOptions["reasoning"]; effort: string | undefined }[])(
		"sends effort=$effort and never the rejected none effort",
		async ({ reasoning, effort }) => {
			for (const model of [getModel("openai", id), getModel("openrouter", `openai/${id}`)] as Model<Api>[]) {
				expect((await captureReasoning(model, reasoning))?.effort, model.provider).toBe(effort);
			}
		},
	);
});
