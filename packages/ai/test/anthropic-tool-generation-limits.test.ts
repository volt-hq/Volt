import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it, vi } from "vitest";
import { getModel } from "../src/models.ts";
import { streamAnthropic } from "../src/providers/anthropic.ts";

describe("Anthropic tool generation limit cancellation", () => {
	it.each(["silent", "oversize-native", "whitespace"] as const)(
		"cancels a %s SSE body and preserves the limit failure",
		async (kind) => {
			const limit = {
				silent: "maxDurationMs",
				"oversize-native": "maxBytes",
				whitespace: "maxStructuralWhitespaceBytes",
			}[kind];
			const cancel = vi.fn();
			const input = kind === "oversize-native" ? { text: "private-input".repeat(100) } : {};
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					const events: { type: string; [key: string]: unknown }[] = [
						{ type: "message_start", message: { id: "msg", usage: { input_tokens: 1, output_tokens: 0 } } },
						{
							type: "content_block_start",
							index: 0,
							content_block: { type: "tool_use", id: "call", name: "edit", input },
						},
					];
					if (kind === "whitespace") {
						events.push({
							type: "content_block_delta",
							index: 0,
							delta: { type: "input_json_delta", partial_json: " ".repeat(2049) },
						});
					}
					for (const event of events) {
						controller.enqueue(
							new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`),
						);
					}
				},
				cancel,
			});
			let requestSignal: AbortSignal | undefined;
			const client = {
				messages: {
					create: (_params: unknown, options: { signal?: AbortSignal }) => {
						requestSignal = options.signal;
						return { asResponse: async () => new Response(body) };
					},
				},
			} as unknown as Anthropic;
			const stream = streamAnthropic(
				getModel("anthropic", "claude-haiku-4-5"),
				{ messages: [] },
				{
					client,
					toolArgumentLimits:
						kind === "whitespace" ? { maxDurationMs: 1000 } : { maxBytes: 32, maxDurationMs: 30 },
				},
			);
			const result = await stream.result();
			await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
			expect(requestSignal?.aborted).toBe(true);
			expect(result).toMatchObject({
				stopReason: "error",
				diagnostics: [
					expect.objectContaining({
						type: "tool_argument_generation_limit",
						details: expect.objectContaining({ limit }),
					}),
				],
			});
			expect(JSON.stringify(result)).not.toContain("private-input");
		},
	);
});
