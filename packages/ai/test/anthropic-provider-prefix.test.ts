import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import { getModel } from "../src/models.ts";
import { refreshPromptCacheAnthropic, streamAnthropic, streamSimpleAnthropic } from "../src/providers/anthropic.ts";
import { supportsInlineTools } from "../src/providers/anthropic-capabilities.ts";
import { fauxAssistantMessage, fauxToolCall } from "../src/providers/faux.ts";
import type { Context, ToolResultMessage } from "../src/types.ts";

const model = { ...getModel("anthropic", "claude-opus-5-5"), id: "claude-opus-5-5-20261201" };
const tools = ["read", "write"].map((name) => ({ name, description: name, parameters: Type.Object({}) }));
const results: ToolResultMessage[] = ["one", "two"].map((toolCallId) => ({
	role: "toolResult",
	toolName: "read",
	toolCallId,
	content: [{ type: "text", text: "result" }],
	timestamp: 1,
	isError: false,
}));
const context: Context = {
	systemPrompt: "active",
	tools: [],
	messages: [
		{ role: "user", content: "go", thinkingLevel: "medium", timestamp: 0 },
		fauxAssistantMessage(results.map((r) => fauxToolCall("read", {}, { id: r.toolCallId }))),
		...results,
		fauxAssistantMessage("done"),
		{ role: "user", content: "finish", thinkingLevel: "high", timestamp: 2 },
	],
	providerPrefix: {
		systemPrompt: "base",
		tools,
		controls: [
			{ before: 1, instructions: "plan", active: ["read"] },
			{ before: 4, instructions: "build", active: ["read", "write"] },
			{ before: 6, instructions: "finish", active: [] },
		],
	},
};
function capture() {
	const bodies: Record<string, unknown>[] = [];
	const betas: string[] = [];
	vi.stubGlobal("fetch", async (_: unknown, init: RequestInit) => {
		bodies.push(JSON.parse(String(init.body)));
		betas.push(new Headers(init.headers).get("anthropic-beta") ?? "");
		return Response.json({ usage: { input_tokens: 42, output_tokens: 0 } });
	});
	return { bodies, betas };
}
afterEach(() => vi.unstubAllGlobals());

it.each(["sk-ant-oat-mock", "mock"])(
	"keeps Claude's initial catalog and replays the exact policy on refresh (%s)",
	async (apiKey) => {
		const { bodies, betas } = capture();
		const options = { apiKey, reasoning: "high" as const, headers: { "Anthropic-Beta": "custom" } };
		await streamSimpleAnthropic(model, context, options).result();
		await refreshPromptCacheAnthropic(model, context, options);
		expect(bodies).toHaveLength(2);
		expect(bodies[1]).toEqual({ ...bodies[0], stream: false, max_tokens: 0 });
		expect(betas[1]).toBe(betas[0]);
		expect(betas[0].split(",")).toEqual(
			expect.arrayContaining(["custom", "inline-tools-2026-09-15", "mid-conversation-output-config-2026-07-01"]),
		);
		const oauth = apiKey !== "mock";
		if (oauth) expect(betas[0]).toContain("oauth-");
		const read = oauth ? "Read" : "read";
		const write = oauth ? "Write" : "write";
		const cache_control = { type: "ephemeral" };
		expect(bodies[0].system).toEqual([
			...(oauth ? [{ type: "text", text: expect.any(String), cache_control }] : []),
			{ type: "text", text: "base" },
			{ type: "text", text: "plan", cache_control },
		]);
		expect(bodies[0]).toMatchObject({
			thinking: { type: "adaptive" },
			output_config: { effort: "medium" },
			tools: [
				{ name: read, cache_control: { type: "ephemeral" } },
				{ name: write, defer_loading: true },
			],
			messages: [
				{ role: "user" },
				{ role: "assistant" },
				{ role: "user", content: [{ type: "tool_result" }, { type: "tool_result" }] },
				{
					role: "system",
					content: [{ text: "build" }, { type: "tool_addition", tool: { type: "tool_reference", name: write } }],
				},
				{ role: "assistant" },
				{ role: "system", output_config: { effort: "high" } },
				{ role: "user" },
				{
					role: "system",
					content: [
						{ text: "finish" },
						{ type: "tool_removal", tool: { name: read } },
						{ type: "tool_removal", tool: { name: write } },
					],
				},
			],
		});
		expect(bodies[0].tools).not.toHaveProperty("1.cache_control");
	},
);

it("caches the opening policy before the first user without adding a breakpoint", async () => {
	const { bodies } = capture();
	const prefix = context.providerPrefix!;
	const initial: Context = {
		...context,
		tools: [tools[0]],
		messages: context.messages.slice(0, 1),
		providerPrefix: { ...prefix, controls: [prefix.controls[0]] },
	};
	const options = { apiKey: "mock", cacheRetention: "long" as const };
	await streamAnthropic(model, initial, options).result();
	await streamAnthropic(model, context, options).result();
	const cache_control = { type: "ephemeral", ttl: "1h" };
	expect(bodies[0].system).toEqual([
		{ type: "text", text: "base" },
		{ type: "text", text: "plan", cache_control },
	]);
	expect(bodies[0].messages).toMatchObject([{ role: "user", content: [{ text: "go", cache_control }] }]);
	expect(bodies[1].system).toEqual(bodies[0].system);
});

it("keeps an initial tool withdrawal after the user when no tools are active", async () => {
	const { bodies } = capture();
	await streamAnthropic(
		model,
		{
			...context,
			messages: context.messages.slice(0, 1),
			providerPrefix: { ...context.providerPrefix!, controls: [{ before: 1, active: [], instructions: "finish" }] },
		},
		{ apiKey: "mock" },
	).result();
	expect(bodies[0].system).toMatchObject([{ text: "base" }]);
	expect(bodies[0].messages).toMatchObject([
		{ role: "user" },
		{ role: "system", content: [{ text: "finish" }, { type: "tool_removal", tool: { name: "read" } }] },
	]);
});

it("rebuilds the Claude client without inline headers and without deferred definitions", async () => {
	const betas: string[] = [];
	const bodies: Record<string, unknown>[] = [];
	vi.stubGlobal("fetch", async (_: unknown, init: RequestInit) => {
		betas.push(new Headers(init.headers).get("anthropic-beta") ?? "");
		bodies.push(JSON.parse(String(init.body)));
		return Response.json(
			{
				type: "error",
				error: { type: "invalid_request_error", message: "Unsupported beta inline-tools-2026-09-15" },
			},
			{ status: 400 },
		);
	});
	await streamSimpleAnthropic(model, context, { apiKey: "mock", reasoning: "high" }).result();
	expect(bodies).toHaveLength(2);
	expect(betas[0]).toContain("inline-tools");
	expect(betas[1]).not.toContain("inline-tools");
	expect(betas[1]).toContain("mid-conversation-output-config");
	expect(bodies[1].system).toMatchObject([{ text: "active" }]);
	expect(bodies[1].tools).toBeUndefined();
});

it("does not infer capability from a compatible API or another model family", () => {
	for (const name of [
		"opus-4-8",
		"opus-5",
		"opus-5-5",
		"opus-5-6",
		"sonnet-5-5",
		"sonnet-5-6",
		"haiku-5-5",
		"fable-5",
		"mythos-5-1",
		"mythos-5-2",
	])
		expect(supportsInlineTools(`claude-${name}-20260920`)).toBe(true);
	for (const name of ["claude-sonnet-5", "claude-opus-4-7", "claude-opus-5-7", "fake-claude-opus-5", "sonnet-5-5"])
		expect(supportsInlineTools(name)).toBe(false);
});
it("falls back as a unit on forced choices, incompatible models, empty anchors and incomplete result groups", async () => {
	const { bodies, betas } = capture();
	const opts = { apiKey: "mock" };
	await streamAnthropic(model, context, { ...opts, toolChoice: "none" }).result();
	await streamAnthropic({ ...model, id: "claude-sonnet-5" }, context, opts).result();
	await streamAnthropic(
		model,
		{ ...context, messages: [{ role: "user", content: "  ", timestamp: 0 }, ...context.messages.slice(1)] },
		opts,
	).result();
	await streamAnthropic(
		model,
		{
			...context,
			messages: context.messages.slice(0, 3),
			providerPrefix: {
				...context.providerPrefix!,
				controls: [context.providerPrefix!.controls[0], { before: 3, instructions: "stop", active: [] }],
			},
		},
		opts,
	).result();
	expect(bodies).toHaveLength(4);
	for (const body of bodies) {
		expect(body.system).toMatchObject([{ text: "active" }]);
		expect(body.tools).toBeUndefined();
	}
	expect(betas.join()).not.toContain("inline-tools");
});
