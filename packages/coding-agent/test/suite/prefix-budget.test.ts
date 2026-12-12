import { type Context, fauxAssistantMessage } from "@hansjm10/volt-ai";
import { expect, it } from "vitest";
import { prefixOverhead } from "../../src/core/session/provider-policy.ts";
import { createTestResourceLoader } from "../utilities.ts";
import { createHarness, type HarnessOptions } from "./harness.ts";

async function capture(options: HarnessOptions) {
	const h = await createHarness({ api: "openai-responses", ...options });
	try {
		const frames: Context[] = [];
		h.setResponses([
			(ctx) => {
				frames.push(ctx);
				return fauxAssistantMessage("ok");
			},
		]);
		await h.session.prompt("hello");
		expect(frames).toHaveLength(1);
		return frames[0]!;
	} finally {
		await h.cleanup();
	}
}

it("bounds the extra initial Build tokens and declines when the stable catalog cannot fit", async () => {
	const frame = await capture({
		resourceLoader: createTestResourceLoader(),
		settings: { codeMode: { enabled: true } },
	});
	expect(frame.providerPrefix).toBeDefined();
	const extra = prefixOverhead(frame, frame.providerPrefix);
	expect(extra).toBeGreaterThan(0);
	expect(extra).toBeLessThanOrEqual(4096);
	const small = await capture({
		models: [{ id: "small", contextWindow: 8192 }],
		settings: { compaction: { enabled: false, reserveTokens: 4096 } },
	});
	expect(small.providerPrefix).toBeUndefined();
	expect(small.tools?.some((t) => t.name === "update_plan")).toBe(false);
});

it("does not bypass transformed context, payload handlers or a prompt override", async () => {
	for (const handler of ["context", "before_agent_start", "before_provider_request"]) {
		const frame = await capture({
			extensionFactories: [
				(volt) => {
					if (handler === "context") volt.on("context", async ({ messages }) => ({ messages }));
					else if (handler === "before_agent_start")
						volt.on("before_agent_start", async () => ({ systemPrompt: "override" }));
					else volt.on("before_provider_request", async ({ payload }) => payload);
				},
			],
		});
		expect(frame.providerPrefix).toBeUndefined();
		if (handler === "before_agent_start") expect(frame.systemPrompt).toBe("override");
	}
});
