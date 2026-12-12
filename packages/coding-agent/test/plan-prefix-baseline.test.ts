import { createHash } from "node:crypto";
import { type Context, fauxAssistantMessage, getModel } from "@hansjm10/volt-ai";
import { expect, it, vi } from "vitest";
import { streamAnthropic } from "../../ai/src/providers/anthropic.ts";
import {
	closeOpenAICodexWebSocketSessions,
	streamOpenAICodexResponses,
} from "../../ai/src/providers/openai-codex-responses.ts";
import { streamOpenAIResponses } from "../../ai/src/providers/openai-responses.ts";
import { createHarness } from "./suite/harness.ts";
import { createTestResourceLoader } from "./utilities.ts";

async function verifyHttpFrames(frames: Context[]) {
	const claude: {
		system: unknown;
		tools: { name: string; defer_loading?: boolean }[];
		messages: { role: string; content: { type: string; tool: { name: string } }[] }[];
	}[] = [];
	const responses: { input: unknown[]; tools: unknown[]; tool_choice: { tools: { name: string }[] } }[] = [];
	vi.stubGlobal("fetch", async (_: unknown, init: RequestInit) => {
		const body = JSON.parse(String(init.body));
		if (body.messages) claude.push(body);
		else responses.push(body);
		return new Response(null, { status: 400 });
	});
	for (const frame of frames) {
		await streamAnthropic(getModel("anthropic", "claude-opus-5-5"), frame, { apiKey: "mock" }).result();
		await streamOpenAIResponses({ ...getModel("openai", "gpt-6.3-astra"), id: "unmeasured" }, frame, {
			apiKey: "mock",
		}).result();
	}
	for (const [i, frame] of frames.entries()) {
		const expected = frame.tools!.map((tool) => tool.name);
		const body = claude[i]!;
		expect(body.tools).toEqual(claude[0]!.tools);
		expect(body.system).toEqual(claude[0]!.system);
		const active = new Set(body.tools.filter((tool) => !tool.defer_loading).map((tool) => tool.name));
		for (const message of body.messages) {
			if (message.role !== "system") continue;
			for (const block of message.content) {
				if (block.type === "tool_addition") active.add(block.tool.name);
				if (block.type === "tool_removal") active.delete(block.tool.name);
			}
		}
		expect(active).toEqual(new Set(expected));
		expect(responses[i]!.tool_choice.tools.map((t) => t.name)).toEqual(expected);
		expect(responses[i]!.tools).toEqual(responses[0]!.tools);
		if (i) expect(responses[i]!.input.slice(0, responses[i - 1]!.input.length)).toEqual(responses[i - 1]!.input);
	}
}

it.each(["active-only", "default"])(
	"checks %s request changes independently of cache usage and transport",
	async (arm) => {
		const h = await createHarness({
			api: "openai-codex-responses",
			models: [{ id: "gpt-6.3-astra" }],
			resourceLoader: createTestResourceLoader(),
		});
		const { session } = h;
		const frames: Context[] = [];
		const capture = async () => {
			h.setResponses([
				(context) => {
					frames.push(
						arm === "default"
							? context
							: { systemPrompt: context.systemPrompt, tools: context.tools, messages: context.messages },
					);
					return fauxAssistantMessage("ok");
				},
			]);
			await session.prompt("next");
		};
		try {
			await capture();
			await capture();
			await session.setAgentMode("plan");
			await capture();
			const draft = await session.updatePlan({ title: "Test", summary: "Check", steps: [{ text: "Verify" }] });
			await capture();
			await session.submitPlan({
				planId: draft.id,
				expectedRevision: draft.revision,
				title: "Test",
				summary: "Check",
			});
			const ready = session.planningState.plan!;
			await session.activatePlan(ready.id, ready.revision, {
				id: "run",
				approvedRevision: ready.revision,
				strategy: "retain_context",
				sourceSessionId: session.sessionId,
				targetSessionId: session.sessionId,
			});
			await capture();
			for (const status of ["in_progress", "completed"] as const) {
				const active = session.planningState.plan!;
				await session.updatePlanProgress({
					planId: active.id,
					expectedRevision: active.revision,
					updates: [{ id: active.steps[0]!.id, status }],
				});
				await capture();
			}
			expect(frames).toHaveLength(7);
			if (arm === "default") await verifyHttpFrames(frames);
			const dispatch: string[] = [];
			vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("unexpected HTTP")));
			vi.stubGlobal(
				"WebSocket",
				class extends EventTarget {
					readyState = 1;
					constructor() {
						super();
						queueMicrotask(() => this.dispatchEvent(new Event("open")));
					}
					close() {
						this.readyState = 3;
					}
					send(data: string) {
						dispatch.push(JSON.parse(data).previous_response_id ? "delta" : "full");
						const id = `resp_${dispatch.length}`;
						const item = { id: `msg_${dispatch.length}`, type: "message", role: "assistant" };
						const events = [
							{ type: "response.created", response: { id } },
							{ type: "response.output_item.added", item: { ...item, content: [] } },
							{
								type: "response.output_item.done",
								item: { ...item, status: "completed", content: [{ type: "output_text", text: "ok" }] },
							},
							{
								type: "response.completed",
								response: {
									id,
									status: "completed",
									usage: { input_tokens: 100, output_tokens: 1, input_tokens_details: { cached_tokens: 50 } },
								},
							},
						];
						queueMicrotask(() => {
							for (const event of events)
								this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
						});
					}
				},
			);
			const hashes: { tools: string; leading: string; active: string[] }[] = [];
			const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
			const replies: Context["messages"] = [];
			for (const frame of frames) {
				let index = 0;
				const messages = frame.messages.map((m) => (m.role === "assistant" ? replies[index++]! : m));
				const reply = await streamOpenAICodexResponses(
					getModel("openai-codex", "gpt-6.3-astra"),
					{ ...frame, messages },
					{
						apiKey: `test.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64")}.test`,
						sessionId: session.sessionId,
						transport: "websocket-cached",
						onPayload(payload) {
							const body = JSON.parse(JSON.stringify(payload));
							hashes.push({
								tools: digest(body.tools),
								leading: digest(body.input[0]),
								active: (body.tool_choice.tools ?? body.tools).map((t: { name: string }) => t.name),
							});
						},
					},
				).result();
				expect(reply.stopReason, reply.error?.message).toBe("stop");
				expect([reply.usage.input + reply.usage.cacheRead, reply.usage.cacheRead]).toEqual([100, 50]);
				replies.push(reply);
			}
			for (const [i, frame] of frames.entries()) {
				expect(hashes[i]!.active).toEqual(frame.tools!.map((t) => t.name));
				if (arm === "default")
					expect(
						frame.providerPrefix?.controls.slice(0, frames[i - 1]?.providerPrefix?.controls.length ?? 0),
					).toEqual(frames[i - 1]?.providerPrefix?.controls ?? []);
			}
			expect(hashes[0]!.active).toContain("bash");
			expect(hashes[2]!.active).toContain("update_plan");
			expect(hashes[4]!.active).toContain("update_plan_progress");
			for (const i of [1, 3, 5]) expect(hashes[i]).toEqual(hashes[i - 1]);
			for (const i of [2, 4, 6]) {
				expect(hashes[i]!.tools === hashes[i - 1]!.tools).toBe(arm === "default");
				expect(hashes[i]!.leading === hashes[i - 1]!.leading).toBe(arm === "default");
			}
			expect(dispatch).toEqual(["full", "delta", "full", "delta", "full", "delta", "full"]);
		} finally {
			closeOpenAICodexWebSocketSessions(session.sessionId);
			vi.unstubAllGlobals();
			await h.cleanup();
		}
	},
);
