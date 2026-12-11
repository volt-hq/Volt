import { describe, expect, it } from "vitest";
import { getModel } from "../src/models.ts";
import type { Api, Model, SimpleStreamOptions } from "../src/types.ts";
import { streamSimple } from "./test-client.ts";

interface ThinkingConfigPayload {
	includeThoughts?: boolean;
	thinkingLevel?: string;
	thinkingBudget?: number;
	prefixMismatchBehavior?: string;
}

type Reasoning = SimpleStreamOptions["reasoning"];

/** The thinkingConfig a provider would send. Nothing reaches the network: the payload hook aborts the request. */
async function captureThinkingConfig(
	model: Model<Api>,
	reasoning: Reasoning,
): Promise<ThinkingConfigPayload | undefined> {
	let captured: { config?: { thinkingConfig?: ThinkingConfigPayload } } | undefined;
	await streamSimple(
		{ ...model, baseUrl: "http://127.0.0.1:9" },
		{ messages: [{ role: "user", content: "Hello", timestamp: 0 }] },
		{
			apiKey: "fake-key",
			env: {},
			reasoning,
			onPayload: (payload) => {
				captured = payload as { config?: { thinkingConfig?: ThinkingConfigPayload } };
				throw new Error("payload captured");
			},
		},
	).result();
	if (!captured) throw new Error("Expected payload capture before network request");
	return captured.config?.thinkingConfig;
}

/** The same model metadata addressed through each Google API, under any model id. */
function googleModels(id: string): { direct: Model<Api>; vertex: Model<Api> } {
	const base = getModel("google", "gemini-3.5-flash");
	const direct = { ...base, id, name: id } as Model<Api>;
	return { direct, vertex: { ...direct, api: "google-vertex", provider: "google-vertex" } as Model<Api> };
}

const REASONING_LEVELS: readonly Reasoning[] = [undefined, "minimal", "low", "medium", "high"];

// Issue #1263: the two providers each had their own copy of this logic, and the copies drifted.
describe("Google and Vertex thinking configuration", () => {
	it.each([
		"gemini-2.5-pro",
		"gemini-2.5-flash",
		"gemini-2.5-flash-lite",
		"gemini-3.1-pro-preview",
		"gemini-3.5-flash",
		"gemini-3.1-flash-lite",
		"gemini-flash-latest",
		"gemma-4-31b-it",
	])("sends the same thinkingConfig for %s through both APIs", async (id) => {
		const { direct, vertex } = googleModels(id);
		for (const reasoning of REASONING_LEVELS) {
			expect(await captureThinkingConfig(vertex, reasoning), `reasoning ${String(reasoning)}`).toEqual(
				await captureThinkingConfig(direct, reasoning),
			);
		}
	});

	it("uses the Flash-Lite minimum budget for Gemini 2.5 Flash-Lite on Vertex", async () => {
		const { vertex } = googleModels("gemini-2.5-flash-lite");

		expect(await captureThinkingConfig(vertex, "minimal")).toEqual({ includeThoughts: true, thinkingBudget: 512 });
	});

	it("differs for Gemini 4 only in the Vertex prefix-mismatch field", async () => {
		const { direct, vertex } = googleModels("gemini-4-hydrogen");
		for (const reasoning of REASONING_LEVELS) {
			const fromDirect = await captureThinkingConfig(direct, reasoning);
			expect(fromDirect?.prefixMismatchBehavior).toBeUndefined();
			expect(await captureThinkingConfig(vertex, reasoning)).toEqual({
				...fromDirect,
				prefixMismatchBehavior: "DROP",
			});
		}
	});
});
