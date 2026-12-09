import { describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import { builtInProviders, setBedrockProviderLoader } from "../src/providers/register-builtins.ts";
import type { AssistantMessageEvent, Model } from "../src/types.ts";

async function* reply(text: string): AsyncIterable<AssistantMessageEvent> {
	yield { type: "done", seq: 0, reason: "stop", message: fauxAssistantMessage(text) };
}

const model: Model<"bedrock-converse-stream"> = {
	id: "test",
	name: "test",
	api: "bedrock-converse-stream",
	provider: "amazon-bedrock",
	baseUrl: "https://unused.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1024,
	maxTokens: 128,
};

function bedrock() {
	const provider = builtInProviders().find((candidate) => candidate.api === "bedrock-converse-stream");
	if (!provider) throw new Error("no built-in Bedrock provider");
	return provider;
}

describe("setBedrockProviderLoader", () => {
	it("loads the provider on its first request, once, and streams through it", async () => {
		const streamSimpleBedrock = vi.fn(() => reply("simple"));
		const streamBedrock = vi.fn(() => reply("full"));
		const load = vi.fn(async () => ({ streamBedrock, streamSimpleBedrock }));

		setBedrockProviderLoader(load);
		expect(load).not.toHaveBeenCalled();

		const simple = await bedrock().streamSimple(model, { messages: [] }).result();
		const full = await bedrock().stream(model, { messages: [] }).result();

		expect(simple.content).toEqual([{ type: "text", text: "simple" }]);
		expect(full.content).toEqual([{ type: "text", text: "full" }]);
		expect(load).toHaveBeenCalledTimes(1);
		expect(streamSimpleBedrock).toHaveBeenCalledTimes(1);
		expect(streamBedrock).toHaveBeenCalledTimes(1);
	});

	it("uses a loader registered later instead of a module already loaded", async () => {
		setBedrockProviderLoader(async () => ({
			streamBedrock: () => reply("first"),
			streamSimpleBedrock: () => reply("first"),
		}));
		expect((await bedrock().streamSimple(model, { messages: [] }).result()).content).toEqual([
			{ type: "text", text: "first" },
		]);

		setBedrockProviderLoader(async () => ({
			streamBedrock: () => reply("second"),
			streamSimpleBedrock: () => reply("second"),
		}));
		expect((await bedrock().streamSimple(model, { messages: [] }).result()).content).toEqual([
			{ type: "text", text: "second" },
		]);
	});
});
