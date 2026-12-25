import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import { getModel } from "../src/models.ts";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import { streamOpenAIResponses } from "../src/providers/openai-responses.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type { Context } from "../src/types.ts";

const read = { name: "read", description: "read", parameters: Type.Object({}) };
const write = { ...read, name: "write" };
const model = { ...getModel("openai", "gpt-6.3-astra"), id: "unmeasured", baseUrl: "https://mock.invalid/v1" };
const context: Context = {
	systemPrompt: "final prompt",
	tools: [],
	messages: [{ role: "user", content: "hi", timestamp: 0 }],
	providerPrefix: {
		systemPrompt: "base",
		tools: [read, write],
		controls: [{ before: 1, instructions: "finish", active: [] }],
	},
};

afterEach(() => {
	vi.unstubAllGlobals();
	cleanupSessionResources();
});

const rejected = {
	error: {
		type: "invalid_request_error",
		code: "unsupported_value",
		param: "tool_choice",
		message: "allowed_tools not supported",
	},
};
const plan: Context = {
	...context,
	tools: [read],
	providerPrefix: { ...context.providerPrefix!, controls: [{ before: 1, active: ["read"], instructions: "plan" }] },
};
it("puts the opening guidance before user inputs but never moves a later policy across a reply", async () => {
	const inputs: unknown[][] = [];
	vi.stubGlobal("fetch", async (_: unknown, init: RequestInit) => {
		inputs.push(JSON.parse(String(init.body)).input);
		return new Response(null, { status: 400 });
	});
	for (const history of [plan.messages, [...plan.messages, fauxAssistantMessage("done")]]) {
		const messages = [...history, ...plan.messages];
		const controls = [{ ...plan.providerPrefix!.controls[0], before: messages.length }];
		const ctx = { ...plan, messages, providerPrefix: { ...plan.providerPrefix!, controls } };
		await streamOpenAIResponses(model, ctx, { apiKey: "mock" }).result();
	}
	const base = { role: "developer", content: "base" };
	const guidance = { role: "developer", content: "plan" };
	const user = { role: "user" };
	expect(inputs[0]).toMatchObject([base, guidance, user, user]);
	expect(inputs[1]).toMatchObject([base, user, { role: "assistant" }, user, guidance]);
});

it("rebuilds once and remembers only this route, session and model until cleanup", async () => {
	const bodies: Record<string, unknown>[] = [];
	const onPayload = vi.fn();
	vi.stubGlobal("fetch", async (_: unknown, init: RequestInit) => {
		bodies.push(JSON.parse(String(init.body)));
		return Response.json(rejected, { status: 400 });
	});
	const options = { apiKey: "mock", sessionId: "one", onPayload, maxRetries: 4 };
	await streamOpenAIResponses(model, plan, options).result();
	expect(onPayload).toHaveBeenCalledTimes(2);
	expect(bodies[0].tools).toHaveLength(2);
	expect(bodies[1].tools).toHaveLength(1);
	expect(bodies[1].input).toMatchObject([{ content: "final prompt" }, { role: "user" }]);
	expect(bodies[1].tool_choice).toBeUndefined();
	await streamOpenAIResponses(model, plan, options).result();
	expect(bodies).toHaveLength(3);
	expect(bodies[2]).toEqual(bodies[1]);
	for (const [id, baseUrl, sessionId] of [
		["another", model.baseUrl, "one"],
		[model.id, "https://other.invalid", "one"],
		[model.id, model.baseUrl, "two"],
	]) {
		await streamOpenAIResponses({ ...model, id, baseUrl }, plan, { ...options, sessionId, maxRetries: 0 }).result();
	}
	cleanupSessionResources("one");
	await streamOpenAIResponses(model, plan, { ...options, maxRetries: 0 }).result();
	expect(bodies.slice(3).map((b) => b.tools)).toEqual(Array(4).fill(bodies[0].tools));
});

it.each(["generic", "timeout", "wrong-status", "wrong-field", "abort", "accepted", "revoked"])(
	"never resends after %s",
	async (kind) => {
		const controller = new AbortController();
		let current = true;
		const send = vi.fn(async () => {
			if (kind === "abort") controller.abort();
			if (kind === "timeout") throw new DOMException("allowed_tools unsupported", "TimeoutError");
			if (kind === "accepted")
				return new Response(
					'data: {"type":"error","code":"unsupported_value","message":"allowed_tools not supported"}\n\n',
					{ headers: { "Content-Type": "text/event-stream" } },
				);
			if (kind === "generic")
				return Response.json(
					{ error: { type: "invalid_request_error", message: "invalid tools" } },
					{ status: 400 },
				);
			if (kind === "wrong-field")
				return Response.json({ error: { code: "unsupported_parameter", param: "temperature" } }, { status: 400 });
			return Response.json(rejected, { status: kind === "wrong-status" ? 403 : 400 });
		});
		vi.stubGlobal("fetch", send);
		await streamOpenAIResponses(model, plan, {
			apiKey: "mock",
			signal: controller.signal,
			onProviderPrefixRejected: () => () => current,
			onPayload: () => {
				if (kind === "revoked" && send.mock.calls.length) current = false;
			},
		}).result();
		expect(send).toHaveBeenCalledTimes(1);
	},
);

it.each(["short", "none"] as const)(
	"renders no-tool Responses on an unmeasured model (cache: %s)",
	async (cacheRetention) => {
		const bodies: Record<string, unknown>[] = [];
		vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
			bodies.push(JSON.parse(String(init.body)));
			return new Response(null, { status: 400 });
		});
		await streamOpenAIResponses(model, context, { apiKey: "test", sessionId: "s", cacheRetention }).result();
		expect(bodies).toHaveLength(1);
		if (cacheRetention === "none") {
			expect(bodies[0].tools).toBeUndefined();
			expect(bodies[0].input).toMatchObject([{ role: "developer", content: "final prompt" }, { role: "user" }]);
		} else {
			expect(bodies[0].tools).toHaveLength(2);
			expect(bodies[0].tool_choice).toBe("none");
			expect(bodies[0].input).toMatchObject([
				{ role: "developer", content: "base" },
				{ role: "user" },
				{ role: "developer", content: "finish" },
			]);
		}
	},
);
