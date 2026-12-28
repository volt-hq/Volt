import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getModel } from "../src/models.ts";
import {
	closeOpenAICodexWebSocketSessions,
	getOpenAICodexWebSocketDebugStats,
	resetOpenAICodexWebSocketDebugStats,
	streamOpenAICodexResponses,
	streamSimpleOpenAICodexResponses,
} from "../src/providers/openai-codex-responses.ts";
import type { Context, Model } from "../src/types.ts";

const originalAgentDir = process.env.VOLT_CODING_AGENT_DIR;

afterEach(() => {
	closeOpenAICodexWebSocketSessions();
	vi.unstubAllGlobals();
	if (originalAgentDir === undefined) {
		delete process.env.VOLT_CODING_AGENT_DIR;
	} else {
		process.env.VOLT_CODING_AGENT_DIR = originalAgentDir;
	}
	resetOpenAICodexWebSocketDebugStats();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function mockToken(): string {
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
		"utf8",
	).toString("base64");
	return `aaa.${payload}.bbb`;
}

function buildSSEPayload({
	status,
	includeDone = false,
}: {
	status: "completed" | "incomplete";
	includeDone?: boolean;
}): string {
	const terminalType = status === "incomplete" ? "response.incomplete" : "response.completed";
	const events = [
		`data: ${JSON.stringify({
			type: "response.output_item.added",
			item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
		})}`,
		`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
		`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello" })}`,
		`data: ${JSON.stringify({
			type: "response.output_item.done",
			item: {
				type: "message",
				id: "msg_1",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "Hello" }],
			},
		})}`,
		`data: ${JSON.stringify({
			type: terminalType,
			response: {
				status,
				incomplete_details: status === "incomplete" ? { reason: "max_output_tokens" } : null,
				usage: {
					input_tokens: 5,
					output_tokens: 3,
					total_tokens: 8,
					input_tokens_details: { cached_tokens: 0 },
				},
			},
		})}`,
	];

	if (includeDone) {
		events.push("data: [DONE]");
	}

	return `${events.join("\n\n")}\n\n`;
}

describe("openai-codex streaming", () => {
	it("streams SSE responses into AssistantMessageEventStream", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "volt-codex-stream-"));
		process.env.VOLT_CODING_AGENT_DIR = tempDir;

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toString("base64");
		const token = `aaa.${payload}.bbb`;

		const sse = `${[
			`data: ${JSON.stringify({
				type: "response.output_item.added",
				item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
			})}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello" })}`,
			`data: ${JSON.stringify({
				type: "response.output_item.done",
				item: {
					type: "message",
					id: "msg_1",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "Hello" }],
				},
			})}`,
			`data: ${JSON.stringify({
				type: "response.completed",
				response: {
					status: "completed",
					usage: {
						input_tokens: 5,
						output_tokens: 3,
						total_tokens: 8,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			})}`,
		].join("\n\n")}\n\n`;

		const encoder = new TextEncoder();
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(sse));
				controller.close();
			},
		});

		const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://api.github.com/repos/openai/codex/releases/latest") {
				return new Response(JSON.stringify({ tag_name: "rust-v0.0.0" }), { status: 200 });
			}
			if (url.startsWith("https://raw.githubusercontent.com/openai/codex/")) {
				return new Response("PROMPT", { status: 200, headers: { etag: '"etag"' } });
			}
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				const headers = init?.headers instanceof Headers ? init.headers : undefined;
				expect(headers?.get("Authorization")).toBe(`Bearer ${token}`);
				expect(headers?.get("chatgpt-account-id")).toBe("acc_test");
				expect(headers?.get("OpenAI-Beta")).toBe("responses=experimental");
				expect(headers?.get("originator")).toBe("volt");
				expect(headers?.get("accept")).toBe("text/event-stream");
				expect(headers?.has("x-api-key")).toBe(false);
				return new Response(stream, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});

		vi.stubGlobal("fetch", fetchMock);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		const context: Context = {
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};

		const streamResult = streamOpenAICodexResponses(model, context, { apiKey: token, transport: "sse" });
		let sawTextDelta = false;
		let sawDone = false;

		for await (const event of streamResult) {
			if (event.type === "text_delta") {
				sawTextDelta = true;
			}
			if (event.type === "done") {
				sawDone = true;
				expect(event.message.content.find((c) => c.type === "text")?.text).toBe("Hello");
			}
		}

		expect(sawTextDelta).toBe(true);
		expect(sawDone).toBe(true);
	});

	it("completes after response.completed even when the SSE body stays open", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "volt-codex-stream-"));
		process.env.VOLT_CODING_AGENT_DIR = tempDir;
		const token = mockToken();
		const encoder = new TextEncoder();
		const sse = buildSSEPayload({ status: "completed", includeDone: true });

		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(sse));
			},
		});

		const fetchMock = vi.fn(async (input: string | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://api.github.com/repos/openai/codex/releases/latest") {
				return new Response(JSON.stringify({ tag_name: "rust-v0.0.0" }), { status: 200 });
			}
			if (url.startsWith("https://raw.githubusercontent.com/openai/codex/")) {
				return new Response("PROMPT", { status: 200, headers: { etag: '"etag"' } });
			}
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				return new Response(stream, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});
		vi.stubGlobal("fetch", fetchMock);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		const context: Context = {
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};

		const result = await Promise.race([
			streamOpenAICodexResponses(model, context, { apiKey: token, transport: "sse" }).result(),
			new Promise<never>((_, reject) => {
				setTimeout(() => reject(new Error("Timed out waiting for completed SSE stream")), 1000);
			}),
		]);

		expect(result.content.find((c) => c.type === "text")?.text).toBe("Hello");
		expect(result.stopReason).toBe("stop");
	});

	it("maps response.incomplete to stopReason length even when the SSE body stays open", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "volt-codex-stream-"));
		process.env.VOLT_CODING_AGENT_DIR = tempDir;
		const token = mockToken();
		const encoder = new TextEncoder();
		const sse = buildSSEPayload({ status: "incomplete" });

		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(sse));
			},
		});

		const fetchMock = vi.fn(async (input: string | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://api.github.com/repos/openai/codex/releases/latest") {
				return new Response(JSON.stringify({ tag_name: "rust-v0.0.0" }), { status: 200 });
			}
			if (url.startsWith("https://raw.githubusercontent.com/openai/codex/")) {
				return new Response("PROMPT", { status: 200, headers: { etag: '"etag"' } });
			}
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				return new Response(stream, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});
		vi.stubGlobal("fetch", fetchMock);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		const context: Context = {
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};

		const result = await Promise.race([
			streamOpenAICodexResponses(model, context, { apiKey: token, transport: "sse" }).result(),
			new Promise<never>((_, reject) => {
				setTimeout(() => reject(new Error("Timed out waiting for incomplete SSE stream")), 1000);
			}),
		]);

		expect(result.content.find((c) => c.type === "text")?.text).toBe("Hello");
		expect(result.stopReason).toBe("length");
	});

	it("aborts SSE fetch when response headers do not arrive", async () => {
		vi.useFakeTimers();
		const token = mockToken();

		const fetchMock = vi.fn((input: string | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url !== "https://chatgpt.com/backend-api/codex/responses") {
				throw new Error(`Unexpected URL: ${url}`);
			}

			const signal = init?.signal;
			if (!signal) {
				throw new Error("Expected SSE fetch to receive an abort signal");
			}

			return new Promise<Response>((_, reject) => {
				const onAbort = () => {
					const reason = signal.reason;
					reject(reason instanceof Error ? reason : new Error("SSE fetch aborted"));
				};
				if (signal.aborted) {
					onAbort();
					return;
				}
				signal.addEventListener("abort", onAbort, { once: true });
			});
		});
		vi.stubGlobal("fetch", fetchMock);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context: Context = {
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};

		const resultPromise = streamOpenAICodexResponses(model, context, {
			apiKey: token,
			transport: "sse",
		}).result();
		let settled = false;
		const observedResultPromise = resultPromise.then((result) => {
			settled = true;
			return result;
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(10_000);
		expect(settled).toBe(false);

		await vi.advanceTimersByTimeAsync(10_000);
		const result = await observedResultPromise;
		expect(result.stopReason).toBe("error");
		expect(result.error?.message).toBe("Codex SSE response headers timed out after 20000ms");
	});

	it("aborts SSE body reads after response headers arrive", async () => {
		const token = mockToken();
		const encoder = new TextEncoder();
		const timers: ReturnType<typeof setTimeout>[] = [];
		let cancelled = false;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				const enqueue = (chunk: string) => {
					if (!cancelled) controller.enqueue(encoder.encode(chunk));
				};
				enqueue(
					`${[
						`data: ${JSON.stringify({
							type: "response.output_item.added",
							item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
						})}`,
						`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
						`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "one" })}`,
					].join("\n\n")}\n\n`,
				);
				timers.push(
					setTimeout(() => {
						enqueue(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "two" })}\n\n`);
					}, 10),
				);
				timers.push(
					setTimeout(() => {
						if (cancelled) return;
						enqueue(
							`${[
								`data: ${JSON.stringify({
									type: "response.output_item.done",
									item: {
										type: "message",
										id: "msg_1",
										role: "assistant",
										status: "completed",
										content: [{ type: "output_text", text: "onetwo" }],
									},
								})}`,
								`data: ${JSON.stringify({
									type: "response.completed",
									response: {
										status: "completed",
										usage: {
											input_tokens: 5,
											output_tokens: 3,
											total_tokens: 8,
											input_tokens_details: { cached_tokens: 0 },
										},
									},
								})}`,
							].join("\n\n")}\n\n`,
						);
						controller.close();
					}, 20),
				);
			},
			cancel() {
				cancelled = true;
				for (const timer of timers) clearTimeout(timer);
			},
		});

		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })),
		);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context: Context = {
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};
		const controller = new AbortController();
		const events: string[] = [];

		const resultStream = streamOpenAICodexResponses(model, context, {
			apiKey: token,
			transport: "sse",
			signal: controller.signal,
		});
		for await (const event of resultStream) {
			events.push(event.type === "text_delta" ? `text_delta:${event.delta}` : event.type);
			if (event.type === "text_delta" && event.delta === "one") {
				controller.abort();
			}
		}

		const result = await resultStream.result();
		expect(result.stopReason).toBe("aborted");
		expect(result.error?.message).toBe("Request was aborted");
		expect(events).toContain("text_delta:one");
		expect(events).not.toContain("text_delta:two");
		expect(cancelled).toBe(true);
	});

	it("sets session-id/x-client-request-id headers and prompt_cache_key when sessionId is provided", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "volt-codex-stream-"));
		process.env.VOLT_CODING_AGENT_DIR = tempDir;

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toString("base64");
		const token = `aaa.${payload}.bbb`;

		const sse = `${[
			`data: ${JSON.stringify({
				type: "response.output_item.added",
				item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
			})}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello" })}`,
			`data: ${JSON.stringify({
				type: "response.output_item.done",
				item: {
					type: "message",
					id: "msg_1",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "Hello" }],
				},
			})}`,
			`data: ${JSON.stringify({
				type: "response.completed",
				response: {
					status: "completed",
					usage: {
						input_tokens: 5,
						output_tokens: 3,
						total_tokens: 8,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			})}`,
		].join("\n\n")}\n\n`;

		const encoder = new TextEncoder();
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(sse));
				controller.close();
			},
		});

		const sessionId = "test-session-123";
		const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://api.github.com/repos/openai/codex/releases/latest") {
				return new Response(JSON.stringify({ tag_name: "rust-v0.0.0" }), { status: 200 });
			}
			if (url.startsWith("https://raw.githubusercontent.com/openai/codex/")) {
				return new Response("PROMPT", { status: 200, headers: { etag: '"etag"' } });
			}
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				const headers = init?.headers instanceof Headers ? init.headers : undefined;
				// Verify sessionId is set in headers
				expect(headers?.get("session-id")).toBe(sessionId);
				expect(headers?.has("session_id")).toBe(false);
				expect(headers?.get("x-client-request-id")).toBe(sessionId);

				// Verify sessionId is set in request body as prompt_cache_key
				const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
				expect(body?.prompt_cache_key).toBe(sessionId);

				return new Response(stream, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});

		vi.stubGlobal("fetch", fetchMock);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		const context: Context = {
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};

		model.promptCache = { modes: ["implicit"], retention: { short: {} } };
		const streamResult = streamOpenAICodexResponses(model, context, { apiKey: token, sessionId, transport: "sse" });
		await streamResult.result();
	});

	it.each(["Follow the project conventions.", "", undefined])(
		"puts the system prompt (%s) in the cacheable Codex input over SSE",
		async (systemPrompt) => {
			const fetchMock = vi.fn(
				async (_url: string, _init: RequestInit) =>
					new Response(buildSSEPayload({ status: "completed" }), { status: 200 }),
			);
			vi.stubGlobal("fetch", fetchMock);
			const result = await streamOpenAICodexResponses(
				getModel("openai-codex", "gpt-6.3-astra"),
				{ systemPrompt, messages: [{ role: "user", content: "Say hello", timestamp: 1 }] },
				{ apiKey: mockToken(), transport: "sse", sessionId: "cache-test" },
			).result();

			expect(result.stopReason).toBe("stop");
			const body = JSON.parse(String(fetchMock.mock.calls[0][1].body)) as Record<string, unknown>;
			expect(body).not.toHaveProperty("instructions");
			expect(body.prompt_cache_key).toBe("cache-test");
			expect(body.input).toEqual([
				{
					role: "developer",
					content: [{ type: "input_text", text: systemPrompt || "You are a helpful assistant." }],
				},
				{ role: "user", content: [{ type: "input_text", text: "Say hello" }] },
			]);
		},
	);

	it("clamps prompt_cache_key to OpenAI's 64-character limit", async () => {
		const token = mockToken();
		const sessionId = "x".repeat(67);
		let capturedPayload: { prompt_cache_key?: string } | undefined;
		const encoder = new TextEncoder();
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								controller.enqueue(encoder.encode(buildSSEPayload({ status: "completed" })));
								controller.close();
							},
						}),
						{ status: 200, headers: { "content-type": "text/event-stream" } },
					),
			),
		);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context: Context = {
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};

		model.promptCache = { modes: ["implicit"], retention: { short: {} } };
		await streamOpenAICodexResponses(model, context, {
			apiKey: token,
			transport: "sse",
			sessionId,
			onPayload: (payload) => {
				capturedPayload = payload as { prompt_cache_key?: string };
			},
		}).result();

		expect(capturedPayload?.prompt_cache_key).toBe("x".repeat(64));
	});

	it("omits Codex cache affinity when retention is none", async () => {
		const token = mockToken();
		let capturedPayload: { prompt_cache_key?: string } | undefined;
		let capturedHeaders: Headers | undefined;
		const encoder = new TextEncoder();
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: string | URL, init?: RequestInit) => {
				capturedHeaders = init?.headers instanceof Headers ? init.headers : undefined;
				return new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(encoder.encode(buildSSEPayload({ status: "completed" })));
							controller.close();
						},
					}),
					{ status: 200, headers: { "content-type": "text/event-stream" } },
				);
			}),
		);

		await streamOpenAICodexResponses(
			getModel("openai-codex", "gpt-6.1-sol"),
			{
				systemPrompt: "You are a helpful assistant.",
				messages: [{ role: "user", content: "Say hello", timestamp: 1 }],
			},
			{
				apiKey: token,
				transport: "sse",
				sessionId: "one-shot",
				cacheRetention: "none",
				onPayload: (payload) => {
					capturedPayload = payload as { prompt_cache_key?: string };
				},
			},
		).result();

		expect(capturedPayload?.prompt_cache_key).toBeUndefined();
		expect(capturedHeaders?.has("session-id")).toBe(false);
		expect(capturedHeaders?.has("x-client-request-id")).toBe(false);
	});

	it.each(["xhigh", "max"] as const)(
		"preserves GPT-5.6 %s reasoning effort from simple options",
		async (reasoningLevel) => {
			const tempDir = mkdtempSync(join(tmpdir(), "volt-codex-stream-"));
			process.env.VOLT_CODING_AGENT_DIR = tempDir;
			const token = mockToken();
			const sse = buildSSEPayload({ status: "completed" });
			const encoder = new TextEncoder();
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(encoder.encode(sse));
					controller.close();
				},
			});
			let requestedReasoning: unknown;

			const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input.toString();
				if (url === "https://api.github.com/repos/openai/codex/releases/latest") {
					return new Response(JSON.stringify({ tag_name: "rust-v0.0.0" }), { status: 200 });
				}
				if (url.startsWith("https://raw.githubusercontent.com/openai/codex/")) {
					return new Response("PROMPT", { status: 200, headers: { etag: '"etag"' } });
				}
				if (url === "https://chatgpt.com/backend-api/codex/responses") {
					const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
					requestedReasoning = body?.reasoning;
					return new Response(stream, {
						status: 200,
						headers: { "content-type": "text/event-stream" },
					});
				}
				return new Response("not found", { status: 404 });
			});
			vi.stubGlobal("fetch", fetchMock);

			const model: Model<"openai-codex-responses"> = {
				id: "gpt-5.6-sol",
				name: "GPT-5.6 Sol",
				api: "openai-codex-responses",
				provider: "openai-codex",
				baseUrl: "https://chatgpt.com/backend-api",
				reasoning: true,
				thinkingLevelMap: { xhigh: "xhigh", max: "max" },
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 400000,
				maxTokens: 128000,
			};
			const context: Context = {
				systemPrompt: "You are a helpful assistant.",
				messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
			};

			await streamSimpleOpenAICodexResponses(model, context, {
				apiKey: token,
				reasoning: reasoningLevel,
				transport: "sse",
			}).result();

			expect(requestedReasoning).toEqual({ effort: reasoningLevel, summary: "auto" });
		},
	);

	it.each(["gpt-5.3-codex", "gpt-5.4", "gpt-5.5"])("clamps %s minimal reasoning effort to low", async (modelId) => {
		const tempDir = mkdtempSync(join(tmpdir(), "volt-codex-stream-"));
		process.env.VOLT_CODING_AGENT_DIR = tempDir;

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toString("base64");
		const token = `aaa.${payload}.bbb`;

		const sse = `${[
			`data: ${JSON.stringify({
				type: "response.output_item.added",
				item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
			})}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello" })}`,
			`data: ${JSON.stringify({
				type: "response.output_item.done",
				item: {
					type: "message",
					id: "msg_1",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "Hello" }],
				},
			})}`,
			`data: ${JSON.stringify({
				type: "response.completed",
				response: {
					status: "completed",
					usage: {
						input_tokens: 5,
						output_tokens: 3,
						total_tokens: 8,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			})}`,
		].join("\n\n")}\n\n`;

		let requestedReasoning: unknown;
		const encoder = new TextEncoder();
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(sse));
				controller.close();
			},
		});

		const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://api.github.com/repos/openai/codex/releases/latest") {
				return new Response(JSON.stringify({ tag_name: "rust-v0.0.0" }), { status: 200 });
			}
			if (url.startsWith("https://raw.githubusercontent.com/openai/codex/")) {
				return new Response("PROMPT", { status: 200, headers: { etag: '"etag"' } });
			}
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
				requestedReasoning = body?.reasoning;

				return new Response(stream, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});

		vi.stubGlobal("fetch", fetchMock);

		const model: Model<"openai-codex-responses"> = {
			id: modelId,
			name: modelId,
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			thinkingLevelMap: { minimal: "low" },
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		const context: Context = {
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};

		const streamResult = streamOpenAICodexResponses(model, context, {
			apiKey: token,
			reasoningEffort: "minimal",
			transport: "sse",
		});
		await streamResult.result();
		expect(requestedReasoning).toEqual({ effort: "low", summary: "auto" });
	});

	it.each([
		["gpt-5.1-codex", "flex", 0.5],
		["gpt-5.1-codex", "priority", 2],
		["gpt-5.5", "flex", 0.5],
		["gpt-5.5", "priority", 2.5],
	] as const)(
		"uses the client-sent %s service tier for %s when Codex echoes default",
		async (modelId, serviceTier, multiplier) => {
			const tempDir = mkdtempSync(join(tmpdir(), "volt-codex-stream-"));
			process.env.VOLT_CODING_AGENT_DIR = tempDir;
			const token = mockToken();
			const sse = `${[
				`data: ${JSON.stringify({
					type: "response.output_item.added",
					item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
				})}`,
				`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
				`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello" })}`,
				`data: ${JSON.stringify({
					type: "response.output_item.done",
					item: {
						type: "message",
						id: "msg_1",
						role: "assistant",
						status: "completed",
						content: [{ type: "output_text", text: "Hello" }],
					},
				})}`,
				`data: ${JSON.stringify({
					type: "response.completed",
					response: {
						status: "completed",
						service_tier: "default",
						usage: {
							input_tokens: 1000000,
							output_tokens: 1000000,
							total_tokens: 2000000,
							input_tokens_details: { cached_tokens: 0 },
						},
					},
				})}`,
			].join("\n\n")}\n\n`;

			const encoder = new TextEncoder();
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(encoder.encode(sse));
					controller.close();
				},
			});

			const fetchMock = vi.fn(async (input: string | URL) => {
				const url = typeof input === "string" ? input : input.toString();
				if (url === "https://api.github.com/repos/openai/codex/releases/latest") {
					return new Response(JSON.stringify({ tag_name: "rust-v0.0.0" }), { status: 200 });
				}
				if (url.startsWith("https://raw.githubusercontent.com/openai/codex/")) {
					return new Response("PROMPT", { status: 200, headers: { etag: '"etag"' } });
				}
				if (url === "https://chatgpt.com/backend-api/codex/responses") {
					return new Response(stream, {
						status: 200,
						headers: { "content-type": "text/event-stream" },
					});
				}
				return new Response("not found", { status: 404 });
			});
			vi.stubGlobal("fetch", fetchMock);

			const model: Model<"openai-codex-responses"> = {
				id: modelId,
				name: modelId === "gpt-5.5" ? "GPT-5.5" : "GPT-5.1 Codex",
				api: "openai-codex-responses",
				provider: "openai-codex",
				baseUrl: "https://chatgpt.com/backend-api",
				reasoning: true,
				input: ["text"],
				cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 400000,
				maxTokens: 128000,
			};

			const context: Context = {
				systemPrompt: "You are a helpful assistant.",
				messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
			};

			const result = await streamOpenAICodexResponses(model, context, {
				apiKey: token,
				serviceTier,
				transport: "sse",
			}).result();

			expect(result.usage.cost.input).toBe(1 * multiplier);
			expect(result.usage.cost.output).toBe(2 * multiplier);
			expect(result.usage.cost.total).toBe(3 * multiplier);
		},
	);

	it("does not set session-id/x-client-request-id headers when sessionId is not provided", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "volt-codex-stream-"));
		process.env.VOLT_CODING_AGENT_DIR = tempDir;

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toString("base64");
		const token = `aaa.${payload}.bbb`;

		const sse = `${[
			`data: ${JSON.stringify({
				type: "response.output_item.added",
				item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
			})}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello" })}`,
			`data: ${JSON.stringify({
				type: "response.output_item.done",
				item: {
					type: "message",
					id: "msg_1",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "Hello" }],
				},
			})}`,
			`data: ${JSON.stringify({
				type: "response.completed",
				response: {
					status: "completed",
					usage: {
						input_tokens: 5,
						output_tokens: 3,
						total_tokens: 8,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			})}`,
		].join("\n\n")}\n\n`;

		const encoder = new TextEncoder();
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(sse));
				controller.close();
			},
		});

		const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://api.github.com/repos/openai/codex/releases/latest") {
				return new Response(JSON.stringify({ tag_name: "rust-v0.0.0" }), { status: 200 });
			}
			if (url.startsWith("https://raw.githubusercontent.com/openai/codex/")) {
				return new Response("PROMPT", { status: 200, headers: { etag: '"etag"' } });
			}
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				const headers = init?.headers instanceof Headers ? init.headers : undefined;
				// Verify headers are not set when sessionId is not provided
				expect(headers?.has("session-id")).toBe(false);
				expect(headers?.has("session_id")).toBe(false);
				expect(headers?.has("x-client-request-id")).toBe(false);

				return new Response(stream, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});

		vi.stubGlobal("fetch", fetchMock);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		const context: Context = {
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};

		// No sessionId provided
		const streamResult = streamOpenAICodexResponses(model, context, { apiKey: token, transport: "sse" });
		await streamResult.result();
	});
	it("forwards auto transport from streamSimple options and uses cached websocket context", async () => {
		const token = mockToken();
		const sentBodies: unknown[] = [];
		let capturedWebSocketHeaders: Record<string, string> | undefined;

		const fetchMock = vi.fn(async () => new Response("unexpected fetch", { status: 500 }));
		vi.stubGlobal("fetch", fetchMock);

		class MockWebSocket {
			private listeners = new Map<string, Set<(event: unknown) => void>>();

			constructor(_url: string, protocols?: string | string[] | { headers?: Record<string, string> }) {
				if (protocols && typeof protocols === "object" && !Array.isArray(protocols)) {
					capturedWebSocketHeaders = protocols.headers;
				}
				queueMicrotask(() => this.dispatch("open", {}));
			}

			addEventListener(type: string, listener: (event: unknown) => void): void {
				let listeners = this.listeners.get(type);
				if (!listeners) {
					listeners = new Set();
					this.listeners.set(type, listeners);
				}
				listeners.add(listener);
			}

			removeEventListener(type: string, listener: (event: unknown) => void): void {
				this.listeners.get(type)?.delete(listener);
			}

			send(data: string): void {
				sentBodies.push(JSON.parse(data));
				const events = [
					{
						type: "response.output_item.added",
						item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
					},
					{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
					{ type: "response.output_text.delta", delta: "Hello" },
					{
						type: "response.output_item.done",
						item: {
							type: "message",
							id: "msg_1",
							role: "assistant",
							status: "completed",
							content: [{ type: "output_text", text: "Hello" }],
						},
					},
					{
						type: "response.completed",
						response: {
							status: "completed",
							usage: {
								input_tokens: 5,
								output_tokens: 3,
								total_tokens: 8,
								input_tokens_details: { cached_tokens: 0 },
							},
						},
					},
				];
				queueMicrotask(() => {
					for (const event of events) {
						this.dispatch("message", { data: JSON.stringify(event) });
					}
				});
			}

			close(): void {}

			private dispatch(type: string, event: unknown): void {
				for (const listener of this.listeners.get(type) ?? []) {
					listener(event);
				}
			}
		}

		vi.stubGlobal("WebSocket", MockWebSocket);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context: Context = {
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: 1 }],
		};

		model.promptCache = { modes: ["implicit"], retention: { short: {} } };
		await streamSimpleOpenAICodexResponses(model, context, {
			apiKey: token,
			sessionId: "session-auto",
			transport: "auto",
		}).result();

		expect(sentBodies).toHaveLength(1);
		expect(capturedWebSocketHeaders?.["session-id"]).toBe("session-auto");
		expect(capturedWebSocketHeaders?.session_id).toBeUndefined();
		expect(capturedWebSocketHeaders?.["x-client-request-id"]).toBe("session-auto");
		expect(global.fetch).not.toHaveBeenCalled();
		expect(getOpenAICodexWebSocketDebugStats("session-auto")).toMatchObject({
			cachedContextRequests: 1,
			fullContextRequests: 1,
		});
	});

	it("does not reuse websocket affinity or continuation state when cache retention is none", async () => {
		const token = mockToken();
		const sentBodies: Record<string, unknown>[] = [];
		const websocketSessionIds: string[] = [];
		let websocketConnections = 0;
		let websocketCloses = 0;

		const fetchMock = vi.fn(async () => new Response("unexpected fetch", { status: 500 }));
		vi.stubGlobal("fetch", fetchMock);

		class MockWebSocket {
			static OPEN = 1;
			readyState = MockWebSocket.OPEN;
			private listeners = new Map<string, Set<(event: unknown) => void>>();

			constructor(_url: string, protocols?: string | string[] | { headers?: Record<string, string> }) {
				websocketConnections++;
				if (protocols && typeof protocols === "object" && !Array.isArray(protocols)) {
					const sessionId = protocols.headers?.["session-id"];
					if (sessionId) websocketSessionIds.push(sessionId);
				}
				queueMicrotask(() => this.dispatch("open", {}));
			}

			addEventListener(type: string, listener: (event: unknown) => void): void {
				let listeners = this.listeners.get(type);
				if (!listeners) {
					listeners = new Set();
					this.listeners.set(type, listeners);
				}
				listeners.add(listener);
			}

			removeEventListener(type: string, listener: (event: unknown) => void): void {
				this.listeners.get(type)?.delete(listener);
			}

			send(data: string): void {
				const body = JSON.parse(data) as Record<string, unknown>;
				sentBodies.push(body);
				const requestNumber = sentBodies.length;
				const responseId = `resp_${requestNumber}`;
				const messageId = `msg_${requestNumber}`;
				const text = requestNumber === 1 ? "Hello" : "Done";
				const events = [
					{ type: "response.created", response: { id: responseId } },
					{
						type: "response.output_item.added",
						item: { type: "message", id: messageId, role: "assistant", status: "in_progress", content: [] },
					},
					{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
					{ type: "response.output_text.delta", delta: text },
					{
						type: "response.output_item.done",
						item: {
							type: "message",
							id: messageId,
							role: "assistant",
							status: "completed",
							content: [{ type: "output_text", text }],
						},
					},
					{
						type: "response.completed",
						response: {
							id: responseId,
							status: "completed",
							usage: {
								input_tokens: 5,
								output_tokens: 3,
								total_tokens: 8,
								input_tokens_details: { cached_tokens: 0 },
							},
						},
					},
				];
				queueMicrotask(() => {
					for (const event of events) {
						this.dispatch("message", { data: JSON.stringify(event) });
					}
				});
			}

			close(): void {
				this.readyState = 3;
				websocketCloses++;
			}

			private dispatch(type: string, event: unknown): void {
				for (const listener of this.listeners.get(type) ?? []) {
					listener(event);
				}
			}
		}

		vi.stubGlobal("WebSocket", MockWebSocket);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
			promptCache: { modes: ["implicit"], retention: { short: {} } },
		};
		const firstContext: Context = {
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: 1 }],
		};
		const options = {
			apiKey: token,
			sessionId: "session-no-cache",
			cacheRetention: "none" as const,
			transport: "websocket-cached" as const,
		};

		const first = await streamOpenAICodexResponses(model, firstContext, options).result();
		const secondContext: Context = {
			systemPrompt: firstContext.systemPrompt,
			messages: [...firstContext.messages, first, { role: "user", content: "Now finish", timestamp: 2 }],
		};
		await streamOpenAICodexResponses(model, secondContext, options).result();

		expect(fetchMock).not.toHaveBeenCalled();
		expect(websocketConnections).toBe(2);
		expect(websocketCloses).toBe(2);
		expect(websocketSessionIds).toHaveLength(2);
		expect(websocketSessionIds[0]).not.toBe(options.sessionId);
		expect(websocketSessionIds[1]).not.toBe(options.sessionId);
		expect(websocketSessionIds[1]).not.toBe(websocketSessionIds[0]);
		expect(sentBodies).toHaveLength(2);
		expect(sentBodies[0].previous_response_id).toBeUndefined();
		expect(sentBodies[1].previous_response_id).toBeUndefined();
		expect(sentBodies[0].input).toHaveLength(2);
		expect(sentBodies[1].input).toHaveLength(4);
		expect(JSON.stringify(sentBodies[1].input)).toContain("Say hello");
		expect(JSON.stringify(sentBodies[1].input)).toContain("Now finish");
		expect(getOpenAICodexWebSocketDebugStats(options.sessionId)).toMatchObject({
			requests: 2,
			connectionsCreated: 2,
			connectionsReused: 0,
			cachedContextRequests: 0,
			fullContextRequests: 2,
			deltaRequests: 0,
		});
	});

	it("remembers websocket fallback by transport session when cache retention is none", async () => {
		vi.useFakeTimers();
		const token = mockToken();
		const encoder = new TextEncoder();
		const sse = buildSSEPayload({ status: "completed" });

		const fetchMock = vi.fn(async (input: string | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url !== "https://chatgpt.com/backend-api/codex/responses") {
				throw new Error(`Unexpected URL: ${url}`);
			}

			return new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(encoder.encode(sse));
						controller.close();
					},
				}),
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);
		});
		vi.stubGlobal("fetch", fetchMock);

		let websocketConnections = 0;
		class MockWebSocket {
			private listeners = new Map<string, Set<(event: unknown) => void>>();

			constructor() {
				websocketConnections++;
			}

			addEventListener(type: string, listener: (event: unknown) => void): void {
				let listeners = this.listeners.get(type);
				if (!listeners) {
					listeners = new Set();
					this.listeners.set(type, listeners);
				}
				listeners.add(listener);
			}

			removeEventListener(type: string, listener: (event: unknown) => void): void {
				this.listeners.get(type)?.delete(listener);
			}

			send(): void {
				throw new Error("send should not be called before websocket open");
			}

			close(): void {}
		}

		vi.stubGlobal("WebSocket", MockWebSocket);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context: Context = {
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: 1 }],
		};

		model.promptCache = { modes: ["implicit"], retention: { short: {} } };
		const resultPromise = streamOpenAICodexResponses(model, context, {
			apiKey: token,
			sessionId: "ws-connect-timeout",
			cacheRetention: "none",
			transport: "auto",
			timeoutMs: 300_000,
			websocketConnectTimeoutMs: 50,
		}).result();

		await vi.advanceTimersByTimeAsync(50);

		const result = await resultPromise;
		expect(result.content.find((content) => content.type === "text")?.text).toBe("Hello");
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(getOpenAICodexWebSocketDebugStats("ws-connect-timeout")).toMatchObject({
			websocketFailures: 1,
			sseFallbacks: 1,
			websocketFallbackActive: true,
			lastWebSocketError: "WebSocket connect timeout after 50ms",
		});

		const secondResult = await streamOpenAICodexResponses(model, context, {
			apiKey: token,
			sessionId: "ws-connect-timeout",
			cacheRetention: "none",
			transport: "auto",
			timeoutMs: 300_000,
			websocketConnectTimeoutMs: 50,
		}).result();

		expect(secondResult.content.find((content) => content.type === "text")?.text).toBe("Hello");
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(websocketConnections).toBe(1);
		expect(getOpenAICodexWebSocketDebugStats("ws-connect-timeout")).toMatchObject({
			websocketFailures: 1,
			sseFallbacks: 2,
			websocketFallbackActive: true,
		});
	});

	it("falls back to SSE when a websocket is idle before the first event", async () => {
		vi.useFakeTimers();
		const token = mockToken();
		const sentBodies: unknown[] = [];
		const encoder = new TextEncoder();
		const sse = buildSSEPayload({ status: "completed" });

		const fetchMock = vi.fn(async (input: string | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url !== "https://chatgpt.com/backend-api/codex/responses") {
				throw new Error(`Unexpected URL: ${url}`);
			}

			return new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(encoder.encode(sse));
						controller.close();
					},
				}),
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);
		});
		vi.stubGlobal("fetch", fetchMock);

		class MockWebSocket {
			static OPEN = 1;
			readyState = MockWebSocket.OPEN;
			private listeners = new Map<string, Set<(event: unknown) => void>>();

			constructor(_url: string, _protocols?: string | string[] | { headers?: Record<string, string> }) {
				queueMicrotask(() => this.dispatch("open", {}));
			}

			addEventListener(type: string, listener: (event: unknown) => void): void {
				let listeners = this.listeners.get(type);
				if (!listeners) {
					listeners = new Set();
					this.listeners.set(type, listeners);
				}
				listeners.add(listener);
			}

			removeEventListener(type: string, listener: (event: unknown) => void): void {
				this.listeners.get(type)?.delete(listener);
			}

			send(data: string): void {
				sentBodies.push(JSON.parse(data));
			}

			close(): void {
				this.readyState = 3;
			}

			private dispatch(type: string, event: unknown): void {
				for (const listener of this.listeners.get(type) ?? []) {
					listener(event);
				}
			}
		}

		vi.stubGlobal("WebSocket", MockWebSocket);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context: Context = {
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: 1 }],
		};

		model.promptCache = { modes: ["implicit"], retention: { short: {} } };
		const resultPromise = streamOpenAICodexResponses(model, context, {
			apiKey: token,
			sessionId: "ws-idle-before-start",
			transport: "auto",
			timeoutMs: 50,
		}).result();

		await vi.advanceTimersByTimeAsync(0);
		expect(sentBodies).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(50);

		const result = await resultPromise;
		expect(result.content.find((content) => content.type === "text")?.text).toBe("Hello");
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(getOpenAICodexWebSocketDebugStats("ws-idle-before-start")).toMatchObject({
			websocketFailures: 1,
			sseFallbacks: 1,
			websocketFallbackActive: true,
		});
	});

	it("errors when a websocket is idle after the stream started", async () => {
		vi.useFakeTimers();
		const token = mockToken();

		const fetchMock = vi.fn(async () => new Response("unexpected fetch", { status: 500 }));
		vi.stubGlobal("fetch", fetchMock);

		class MockWebSocket {
			static OPEN = 1;
			readyState = MockWebSocket.OPEN;
			private listeners = new Map<string, Set<(event: unknown) => void>>();

			constructor(_url: string, _protocols?: string | string[] | { headers?: Record<string, string> }) {
				queueMicrotask(() => this.dispatch("open", {}));
			}

			addEventListener(type: string, listener: (event: unknown) => void): void {
				let listeners = this.listeners.get(type);
				if (!listeners) {
					listeners = new Set();
					this.listeners.set(type, listeners);
				}
				listeners.add(listener);
			}

			removeEventListener(type: string, listener: (event: unknown) => void): void {
				this.listeners.get(type)?.delete(listener);
			}

			send(): void {
				queueMicrotask(() => {
					this.dispatch("message", {
						data: JSON.stringify({
							type: "response.output_item.added",
							item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
						}),
					});
				});
			}

			close(): void {
				this.readyState = 3;
			}

			private dispatch(type: string, event: unknown): void {
				for (const listener of this.listeners.get(type) ?? []) {
					listener(event);
				}
			}
		}

		vi.stubGlobal("WebSocket", MockWebSocket);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context: Context = {
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: 1 }],
		};

		const resultPromise = streamOpenAICodexResponses(model, context, {
			apiKey: token,
			transport: "auto",
			timeoutMs: 50,
		}).result();

		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(50);

		const result = await resultPromise;
		expect(result.stopReason).toBe("error");
		expect(result.error?.message).toBe("WebSocket idle timeout after 50ms");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	function websocketResponse(request: number): Record<string, unknown>[] {
		const id = `resp_${request}`;
		const message = { type: "message", id: `msg_${request}`, role: "assistant" };
		const text = request === 1 ? "Hello" : "Done";
		return [
			{ type: "response.created", response: { id } },
			{ type: "response.output_item.added", item: { ...message, status: "in_progress", content: [] } },
			{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
			{ type: "response.output_text.delta", delta: text },
			{
				type: "response.output_item.done",
				item: { ...message, status: "completed", content: [{ type: "output_text", text }] },
			},
			{
				type: "response.completed",
				response: {
					id,
					status: "completed",
					usage: {
						input_tokens: 5,
						output_tokens: 3,
						total_tokens: 8,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			},
		];
	}

	function stubWebSockets(
		respond = websocketResponse,
		options: { pauseReconnect?: boolean; onClose?: () => void } = {},
	) {
		const sockets: ScriptedWebSocket[] = [];
		let requests = 0;
		class ScriptedWebSocket extends EventTarget {
			readyState = 0;
			readonly sent: Record<string, unknown>[] = [];

			constructor() {
				super();
				sockets.push(this);
				if (!options.pauseReconnect || sockets.length === 1) queueMicrotask(() => this.open());
			}

			open(): void {
				this.readyState = 1;
				this.dispatchEvent(new Event("open"));
			}

			send(data: string): void {
				this.sent.push(JSON.parse(data));
				const events = respond(++requests);
				queueMicrotask(() => this.emit(events));
			}

			emit(events: Record<string, unknown>[]): void {
				for (const event of events)
					this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
			}

			close(): void {
				this.readyState = 3;
				options.onClose?.();
			}
		}
		vi.stubGlobal("WebSocket", ScriptedWebSocket);
		return sockets;
	}

	it("keeps the request body stable and sends only response input deltas in websocket-cached mode", async () => {
		const token = mockToken();
		const sockets = stubWebSockets();

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		model.promptCache = { modes: ["implicit"], retention: { short: {} } };
		const firstContext: Context = {
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: 1 }],
		};

		const first = await streamOpenAICodexResponses(model, firstContext, {
			apiKey: token,
			sessionId: "session-1",
			transport: "websocket-cached",
		}).result();

		const secondContext: Context = {
			systemPrompt: "You are a helpful assistant.",
			messages: [...firstContext.messages, first, { role: "user", content: "Now finish", timestamp: 2 }],
		};
		await streamOpenAICodexResponses(model, secondContext, {
			apiKey: token,
			sessionId: "session-1",
			transport: "websocket-cached",
		}).result();

		expect(sockets).toHaveLength(1);
		expect(sockets[0].sent).toHaveLength(2);
		const [firstBody, secondBody] = sockets[0].sent;
		expect(firstBody.store).toBe(false);
		expect(firstBody.previous_response_id).toBeUndefined();
		expect(firstBody).not.toHaveProperty("instructions");
		expect(firstBody.input).toEqual([
			{ role: "developer", content: [{ type: "input_text", text: firstContext.systemPrompt }] },
			{ role: "user", content: [{ type: "input_text", text: "Say hello" }] },
		]);
		expect(secondBody.store).toBe(false);
		expect(secondBody.previous_response_id).toBe("resp_1");
		expect(secondBody.input).toEqual([{ role: "user", content: [{ type: "input_text", text: "Now finish" }] }]);
		const withoutContinuationInput = (body: Record<string, unknown>) => {
			const { input: _input, previous_response_id: _previousResponseId, ...rest } = body;
			return rest;
		};
		expect(withoutContinuationInput(secondBody)).toEqual(withoutContinuationInput(firstBody));
		expect(getOpenAICodexWebSocketDebugStats("session-1")).toMatchObject({
			requests: 2,
			connectionsCreated: 1,
			connectionsReused: 1,
			cachedContextRequests: 2,
			storeTrueRequests: 0,
			fullContextRequests: 1,
			deltaRequests: 1,
			lastDeltaInputItems: 1,
			lastPreviousResponseId: "resp_1",
		});
	});

	const limit = {
		type: "error",
		error: {
			code: "websocket_connection_limit_reached",
			message:
				"Responses websocket connection limit reached (60 minutes). Create a new websocket connection to continue.",
		},
	};

	describe("Codex WebSocket connection lifetime", () => {
		const model = getModel("openai-codex", "gpt-6.3-astra");
		const options = { apiKey: mockToken(), sessionId: "socket-lifetime", transport: "auto" as const };
		const context: Context = { messages: [{ role: "user", content: "Say hello", timestamp: 1 }] };
		const minute = 60_000;

		beforeEach(() => {
			vi.useFakeTimers({ now: 0 });
			vi.stubGlobal("fetch", vi.fn());
		});

		afterEach(() => {
			expect(fetch).not.toHaveBeenCalled();
			const stats = getOpenAICodexWebSocketDebugStats(options.sessionId);
			expect(stats).toMatchObject({ websocketFailures: 0, sseFallbacks: 0 });
			expect(stats?.websocketFallbackActive).not.toBe(true);
		});

		it.each([
			{ lastReuse: 52 * minute, rotateAt: 56 * minute, hook: "no ID", temperature: 0.3, rejectRotation: false },
			{ lastReuse: 55 * minute - 1, rotateAt: 55 * minute, hook: "full", temperature: 0.3, rejectRotation: false },
			{ lastReuse: 55 * minute - 1, rotateAt: 55 * minute, hook: "full", temperature: 0.7, rejectRotation: false },
			{ lastReuse: 55 * minute - 1, rotateAt: 55 * minute, hook: "delta", temperature: 0.3, rejectRotation: false },
			{ lastReuse: 55 * minute - 1, rotateAt: 55 * minute, hook: "delta", temperature: 0.3, rejectRotation: true },
			{
				lastReuse: 52 * minute,
				rotateAt: 55 * minute,
				hook: "consecutive deltas",
				temperature: 0.3,
				rejectRotation: false,
			},
			{
				lastReuse: 52 * minute,
				rotateAt: 55 * minute,
				hook: "consecutive deltas",
				temperature: 0.3,
				rejectRotation: true,
			},
		])(
			"rotates an active session between requests at $rotateAt ms ($hook, temperature $temperature, rejected: $rejectRotation)",
			async ({ lastReuse, rotateAt, hook, temperature, rejectRotation }) => {
				let retainedInput: unknown[] = [];
				let rejectedRequest: number | undefined;
				const sockets = stubWebSockets((n) => (n === rejectedRequest ? [limit] : websocketResponse(n)), {
					onClose: () => retainedInput.pop(),
				});
				const conversation: Context = { messages: [] };
				let fullBody: Record<string, unknown> | undefined;
				const turn = async (at: number, previousResponseId?: string) => {
					vi.advanceTimersByTime(at - Date.now());
					conversation.messages.push({ role: "user", content: `Turn at ${at}`, timestamp: at });
					const reply = await streamOpenAICodexResponses(model, conversation, {
						...options,
						maxRetries: 1,
						temperature: at < rotateAt ? 0.3 : temperature,
						onPayload(payload) {
							const body = payload as { input: unknown[] };
							fullBody = structuredClone(body);
							retainedInput = body.input;
							if (!previousResponseId || hook === "no ID") return;
							if (hook !== "full") body.input.splice(0, body.input.length - 1);
							return { ...body, previous_response_id: previousResponseId };
						},
					}).result();
					expect(reply.stopReason).toBe("stop");
					conversation.messages.push(reply);
					return reply;
				};

				let precedingId: string | undefined;
				for (let at = 0; at < lastReuse; at += 4 * minute) precedingId = (await turn(at)).responseId;
				const previous = await turn(lastReuse, hook === "consecutive deltas" ? precedingId : undefined);
				expect(sockets).toHaveLength(1);
				expect(precedingId).toBeDefined();
				expect(sockets[0].sent.at(-1)).toMatchObject({
					previous_response_id: precedingId,
					input: [{ role: "user", content: [{ text: `Turn at ${lastReuse}` }] }],
				});
				if (rejectRotation) rejectedRequest = sockets[0].sent.length + 1;
				const replacement = await turn(rotateAt, previous.responseId);
				expect(sockets.map((socket) => socket.readyState)).toEqual(rejectRotation ? [3, 3, 1] : [3, 1]);
				for (const socket of sockets.slice(1)) {
					expect(socket.sent[0]).not.toHaveProperty("previous_response_id");
					expect(socket.sent).toEqual([{ type: "response.create", ...fullBody, temperature }]);
				}
				expect(previous.diagnostics).toMatchObject([
					{ type: "codex_request", details: { connectionReused: true, continuationReason: "eligible" } },
				]);
				const nextAt = rotateAt + 4 * minute;
				await turn(nextAt);
				expect(sockets).toHaveLength(rejectRotation ? 3 : 2);
				expect(sockets.at(-1)?.sent[1]).toMatchObject({
					previous_response_id: replacement.responseId,
					temperature,
					input: [{ role: "user", content: [{ text: `Turn at ${nextAt}` }] }],
				});
			},
		);

		it("leaves an active response open across rotation and an overlapping request", async () => {
			const events = websocketResponse(1);
			const sockets = stubWebSockets((n) => (n === 1 ? events.slice(0, 1) : websocketResponse(n)));
			const active = streamOpenAICodexResponses(model, context, options).result();
			await vi.advanceTimersByTimeAsync(0);
			expect(sockets[0].sent).toHaveLength(1);
			vi.advanceTimersByTime(55 * minute);
			const overlap = await streamOpenAICodexResponses(model, context, options).result();
			expect(overlap.stopReason).toBe("stop");
			expect(sockets.map((socket) => socket.readyState)).toEqual([1, 3]);
			sockets[0].emit(events.slice(1));
			expect(await active).toMatchObject({ stopReason: "stop", responseId: "resp_1" });

			const next = await streamOpenAICodexResponses(model, context, options).result();
			expect(next.stopReason).toBe("stop");
			expect(sockets.map((socket) => socket.readyState)).toEqual([3, 3, 1]);
			expect(sockets[2].sent[0]).not.toHaveProperty("previous_response_id");
		});

		it.each([
			["auto", "delta", undefined],
			["auto", "delta", 3],
			["websocket-cached", "delta", undefined],
			["websocket-cached", "delta", 3],
			["auto", "full request", 3],
			["websocket-cached", "full request", 3],
		] as const)("recovers a rejected %s %s once with maxRetries %s", async (transport, mode, maxRetries) => {
			const temperature = mode === "delta" ? 0.3 : 0.7;
			let retainedText: { text: string } | undefined;
			const sockets = stubWebSockets((n) => (n === 2 ? [limit] : websocketResponse(n)), {
				onClose() {
					if (retainedText) retainedText.text = "changed during close";
				},
			});
			const payloads: Record<string, unknown>[] = [];
			const settings = {
				...options,
				transport,
				maxRetries,
				onPayload(payload: unknown) {
					const body = payload as { input: { content: { text: string }[] }[] };
					const full = { ...body, temperature: payloads.length === 0 ? 0.3 : temperature };
					payloads.push(structuredClone(full));
					if (payloads.length !== 2) return full;
					retainedText = full.input.at(-1)!.content[0];
					return { ...full, previous_response_id: mode === "delta" ? "stale" : "resp_1" };
				},
			};
			const first = await streamOpenAICodexResponses(model, context, settings).result();
			const next: Context = {
				messages: [...context.messages, first, { role: "user", content: "Next", timestamp: 2 }],
			};
			const stream = streamOpenAICodexResponses(model, next, settings);
			const terminals: string[] = [];
			for await (const event of stream) {
				if (event.type === "done" || event.type === "error") terminals.push(event.type);
			}
			const recovered = await stream.result();
			expect(terminals).toEqual(["done"]);
			expect(recovered).toMatchObject({ stopReason: "stop", responseId: "resp_3" });
			expect(payloads).toHaveLength(2);
			expect(retainedText?.text).toBe("changed during close");
			expect(sockets).toHaveLength(2);
			expect(sockets[0].readyState).toBe(3);
			const expected = { type: "response.create", ...payloads[1], temperature };
			if (mode === "delta") {
				expect(sockets[0].sent[1]).toMatchObject({ previous_response_id: "resp_1", input: [{ role: "user" }] });
			} else {
				expect(sockets[0].sent[1]).toEqual(expected);
			}
			expect(sockets[1].sent).toEqual([expected]);
			expect(sockets[1].sent[0].input).toHaveLength(4);
			const continuationReason = mode === "delta" ? "eligible" : "non_input_changed";
			expect(recovered.diagnostics).toMatchObject([
				{ type: "codex_request", details: { connectionReused: true, continuationReason } },
				{ type: "codex_request", details: { connectionReused: false, continuationReason: "no_previous_response" } },
			]);

			next.messages.push(recovered, { role: "user", content: "Finish", timestamp: 3 });
			const last = await streamOpenAICodexResponses(model, next, settings).result();
			expect(last.stopReason).toBe("stop");
			expect(sockets[1].sent[1]).toMatchObject({
				previous_response_id: recovered.responseId,
				temperature,
				input: [{ role: "user", content: [{ text: "Finish" }] }],
			});
			expect(getOpenAICodexWebSocketDebugStats(options.sessionId)).toMatchObject({
				requests: 4,
				connectionsCreated: 2,
				connectionsReused: 2,
				fullContextRequests: mode === "delta" ? 2 : 3,
				deltaRequests: mode === "delta" ? 2 : 1,
			});
		});

		it.each(["getter", "toJSON"])("uses one hook %s snapshot for a rejected delta and its recovery", async (kind) => {
			const sockets = stubWebSockets((n) => (n === 2 ? [limit] : websocketResponse(n)));
			const first = await streamOpenAICodexResponses(model, context, options).result();
			const next: Context = {
				messages: [...context.messages, first, { role: "user", content: "Next", timestamp: 2 }],
			};
			let reads = 0;
			const result = await streamOpenAICodexResponses(model, next, {
				...options,
				onPayload(payload) {
					const body = payload as { input: unknown[] };
					const prefix = body.input.slice(0, -1);
					const item = () => ({ role: "user", content: `Next ${++reads}` });
					if (kind === "toJSON") return { ...body, input: [...prefix, { toJSON: item }] };
					return {
						...body,
						get input() {
							return [...prefix, item()];
						},
					};
				},
			}).result();
			expect(result.stopReason).toBe("stop");
			expect(sockets.map((socket) => socket.sent.length)).toEqual([2, 1]);
			const rejected = sockets[0].sent[1];
			const replacement = sockets[1].sent[0];
			expect(rejected.previous_response_id).toBe(first.responseId);
			expect(replacement).not.toHaveProperty("previous_response_id");
			expect(replacement.input).toHaveLength(4);
			expect(rejected.input).toEqual((replacement.input as unknown[]).slice(-1));
			expect(rejected.input).toEqual([{ role: "user", content: "Next 1" }]);
			expect(reads).toBe(1);
		});

		it.each(["reused socket", "changed ID", "changed prefix", "changed suffix"])(
			"does not replay a hook's dependent delta without its previous response (%s)",
			async (scenario) => {
				const sockets = stubWebSockets((n) => (n === 2 ? [limit] : websocketResponse(n)));
				const first = await streamOpenAICodexResponses(model, context, options).result();
				const rotate = scenario !== "reused socket";
				if (rotate) vi.setSystemTime(55 * minute);
				const next: Context = {
					systemPrompt: scenario === "changed prefix" ? "Changed" : undefined,
					messages: [...context.messages, first, { role: "user", content: "Next", timestamp: 2 }],
				};
				const previousResponseId = scenario === "changed ID" ? "other" : first.responseId;
				const text = scenario === "changed suffix" ? "Edited" : "Next";
				const result = await streamOpenAICodexResponses(model, next, {
					...options,
					maxRetries: 3,
					onPayload(payload) {
						const body = payload as { input: { content: { text: string }[] }[] };
						const input = body.input.slice(-1);
						input[0].content[0].text = text;
						return { ...body, input, previous_response_id: previousResponseId };
					},
				}).result();
				expect(result).toMatchObject({ stopReason: "error", error: { providerCode: limit.error.code } });
				expect(sockets.map((socket) => socket.sent.length)).toEqual(rotate ? [1, 1] : [2]);
				expect(sockets.at(-1)?.sent.at(-1)).toMatchObject({
					previous_response_id: previousResponseId,
					input: [{ role: "user", content: [{ text }] }],
				});
				expect(sockets.every((socket) => socket.readyState === 3)).toBe(true);
			},
		);

		it.each([0, 1])("counts recovery against maxRetries: %i", async (maxRetries) => {
			const rateLimit = { type: "error", error: { code: "rate_limit_exceeded" } };
			const sockets = stubWebSockets((n) => [n === 1 ? limit : rateLimit]);
			const settings = { ...options, maxRetries };
			const pending = streamOpenAICodexResponses(model, context, settings).result();
			await vi.advanceTimersByTimeAsync(1000);
			expect(await pending).toMatchObject({
				stopReason: "error",
				error:
					maxRetries === 0
						? { providerCode: limit.error.code }
						: { providerCode: rateLimit.error.code, kind: "rate_limit", retryable: true },
			});
			expect(sockets.map((socket) => socket.sent.length)).toEqual(maxRetries === 0 ? [1] : [1, 1]);
			expect(settings.maxRetries).toBe(maxRetries);
		});

		it.each(["response.created", "response.output_text.delta"])(
			"does not replay a limit error after %s",
			async (after) => {
				const events = websocketResponse(1);
				const sockets = stubWebSockets(() => [
					...events.slice(0, events.findIndex((event) => event.type === after) + 1),
					limit,
				]);
				const result = await streamOpenAICodexResponses(model, context, { ...options, maxRetries: 3 }).result();
				expect(result).toMatchObject({
					stopReason: "error",
					responseId: "resp_1",
					error: { providerCode: limit.error.code },
					content: after === "response.created" ? [] : [{ type: "text", text: "Hello" }],
				});
				expect(sockets).toHaveLength(1);
				expect(sockets[0].sent).toHaveLength(1);
			},
		);

		it.each(["cleanup", "connecting", "opened"])("does not replay when cancelled at %s", async (phase) => {
			const controller = new AbortController();
			const sockets = stubWebSockets(() => [limit], {
				pauseReconnect: true,
				onClose: phase === "cleanup" ? () => controller.abort() : undefined,
			});
			const pending = streamOpenAICodexResponses(model, context, { ...options, signal: controller.signal }).result();
			await vi.advanceTimersByTimeAsync(0);
			expect(sockets).toHaveLength(phase === "cleanup" ? 1 : 2);
			if (phase !== "cleanup") {
				if (phase === "opened") sockets[1].open();
				controller.abort();
			}
			expect((await pending).stopReason).toBe("aborted");
			expect(sockets.flatMap((socket) => socket.sent)).toHaveLength(1);
			expect(sockets.every((socket) => socket.readyState === 3)).toBe(true);
		});

		it("surfaces a second rejection without another retry or transport fallback", async () => {
			const sockets = stubWebSockets((n) =>
				n <= 2 ? [{ ...limit, error: { ...limit.error, message: `Rejected ${n}` } }] : websocketResponse(n),
			);
			const result = await streamOpenAICodexResponses(model, context, { ...options, maxRetries: 3 }).result();
			expect(result).toMatchObject({
				stopReason: "error",
				error: { providerCode: limit.error.code, retryable: false, message: "Rejected 2" },
			});
			expect(sockets.map((socket) => socket.sent.length)).toEqual([1, 1]);
			expect(sockets.every((socket) => socket.readyState === 3)).toBe(true);
		});
	});

	it("keeps the full snapshot through a replacement socket failure, SSE fallback and ordinary retry", async () => {
		vi.useFakeTimers();
		const model = getModel("openai-codex", "gpt-6.3-astra");
		const options = { apiKey: mockToken(), sessionId: "socket-fallback", transport: "auto" as const };
		const context: Context = { messages: [{ role: "user", content: "Say hello", timestamp: 1 }] };
		const fetchMock = vi.fn(
			async (_url: string, _init: RequestInit) => new Response(buildSSEPayload({ status: "completed" })),
		);
		fetchMock.mockResolvedValueOnce(Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429 }));
		vi.stubGlobal("fetch", fetchMock);
		const sockets = stubWebSockets((n) => {
			if (n === 3) throw new Error("connection lost");
			return n === 2 ? [limit] : websocketResponse(n);
		});
		const first = await streamOpenAICodexResponses(model, context, options).result();
		context.messages.push(first, { role: "user", content: "Next", timestamp: 2 });
		let expected: Record<string, unknown> | undefined;
		const pending = streamOpenAICodexResponses(model, context, {
			...options,
			maxRetries: 2,
			onPayload(payload) {
				const body = payload as Record<string, unknown>;
				expected = structuredClone(body);
				return { ...body, previous_response_id: first.responseId };
			},
		}).result();
		await vi.advanceTimersByTimeAsync(0);
		expect(sockets[1].sent).toEqual([{ type: "response.create", ...expected }]);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1000);
		expect((await pending).stopReason).toBe("stop");
		expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)))).toEqual([expected, expected]);
		expect(getOpenAICodexWebSocketDebugStats(options.sessionId)).toMatchObject({
			websocketFailures: 1,
			sseFallbacks: 1,
		});
	});

	it.each([
		["retry-after-ms", () => ({ "content-type": "application/json", "retry-after-ms": "1500" }), 1500],
		["retry-after seconds", () => ({ "content-type": "application/json", "retry-after": "60" }), 60_000],
		[
			"retry-after HTTP date",
			() => ({ "content-type": "application/json", "retry-after": new Date(Date.now() + 45_000).toUTCString() }),
			45_000,
		],
	] as const)("uses %s for SSE retries", async (_name, makeHeaders, expectedDelay) => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-05-13T00:00:00Z"));
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
		const token = mockToken();
		const encoder = new TextEncoder();
		const sse = buildSSEPayload({ status: "completed" });
		let codexRequests = 0;

		const fetchMock = vi.fn(async (input: string | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url !== "https://chatgpt.com/backend-api/codex/responses") {
				throw new Error(`Unexpected URL: ${url}`);
			}

			codexRequests++;
			if (codexRequests === 1) {
				return new Response(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "rate limited" } }), {
					status: 429,
					headers: makeHeaders(),
				});
			}

			return new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(encoder.encode(sse));
						controller.close();
					},
				}),
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);
		});
		vi.stubGlobal("fetch", fetchMock);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context: Context = {
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};

		const resultPromise = streamOpenAICodexResponses(model, context, {
			apiKey: token,
			transport: "sse",
			maxRetries: 1,
		}).result();
		await vi.advanceTimersByTimeAsync(0);
		expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), expectedDelay);

		await vi.advanceTimersToNextTimerAsync();
		const result = await resultPromise;
		expect(result.content.find((content) => content.type === "text")?.text).toBe("Hello");
		expect(codexRequests).toBe(2);
	});

	it("uses exponential backoff across repeated SSE retries without retry headers", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-05-13T00:00:00Z"));
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
		const token = mockToken();
		const encoder = new TextEncoder();
		const sse = buildSSEPayload({ status: "completed" });
		let codexRequests = 0;

		const fetchMock = vi.fn(async (input: string | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url !== "https://chatgpt.com/backend-api/codex/responses") {
				throw new Error(`Unexpected URL: ${url}`);
			}

			codexRequests++;
			if (codexRequests <= 3) {
				return new Response(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "rate limited" } }), {
					status: 429,
					headers: { "content-type": "application/json" },
				});
			}

			return new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(encoder.encode(sse));
						controller.close();
					},
				}),
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);
		});
		vi.stubGlobal("fetch", fetchMock);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context: Context = {
			systemPrompt: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};

		const retryTimeoutDelays = () =>
			setTimeoutSpy.mock.calls
				.map((call) => call[1])
				.filter((delay): delay is number => delay === 1000 || delay === 2000 || delay === 4000);

		const resultPromise = streamOpenAICodexResponses(model, context, {
			apiKey: token,
			transport: "sse",
			maxRetries: 3,
		}).result();
		await vi.advanceTimersByTimeAsync(0);
		expect(retryTimeoutDelays()).toEqual([1000]);

		await vi.advanceTimersToNextTimerAsync();
		expect(retryTimeoutDelays()).toEqual([1000, 2000]);

		await vi.advanceTimersToNextTimerAsync();
		expect(retryTimeoutDelays()).toEqual([1000, 2000, 4000]);

		await vi.advanceTimersToNextTimerAsync();
		const result = await resultPromise;
		expect(result.content.find((content) => content.type === "text")?.text).toBe("Hello");
		expect(codexRequests).toBe(4);
	});
	it("does not retry a ChatGPT usage limit and reports it as quota", async () => {
		const fetchMock = vi.fn(
			async () =>
				new Response(
					JSON.stringify({ error: { code: "usage_limit_reached", message: "limit", plan_type: "PLUS" } }),
					{ status: 429, headers: { "content-type": "application/json", "retry-after": "1" } },
				),
		);
		vi.stubGlobal("fetch", fetchMock);
		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const result = await streamOpenAICodexResponses(
			model,
			{ messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }] },
			{ apiKey: mockToken(), transport: "sse", maxRetries: 3 },
		).result();

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(result).toMatchObject({
			stopReason: "error",
			error: {
				kind: "quota",
				retryable: false,
				providerCode: "usage_limit_reached",
				message: "You have hit your ChatGPT usage limit (plus plan).",
			},
		});
	});

	describe("a refusal in a WebSocket error event", () => {
		const model = getModel("openai-codex", "gpt-6.3-astra");
		const context: Context = { messages: [{ role: "user", content: "Say ok", timestamp: 0 }] };
		// As received in https://github.com/volt-hq/Volt/issues/1729, which leaves out what the headers held.
		const usageLimitEvent = {
			type: "error",
			error: {
				type: "usage_limit_reached",
				message: "The usage limit has been reached",
				plan_type: "pro",
				resets_at: 1798322348,
				limit_window_minutes: 10080,
				resets_in_seconds: 173940,
			},
			status_code: 429,
			headers: {},
		};

		beforeEach(() => {
			vi.spyOn(Date, "now").mockReturnValue(
				(usageLimitEvent.error.resets_at - usageLimitEvent.error.resets_in_seconds) * 1000,
			);
		});

		/** Stub a WebSocket that answers each request with `event`; returns the mock that counts the requests. */
		function stubWebSocket(event: Record<string, unknown>) {
			const requested = vi.fn();
			class RefusingWebSocket extends EventTarget {
				constructor() {
					super();
					queueMicrotask(() => this.dispatchEvent(new Event("open")));
				}
				send(): void {
					requested();
					queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) })));
				}
				close(): void {}
			}
			vi.stubGlobal("WebSocket", RefusingWebSocket);
			return requested;
		}

		it("reports a used-up ChatGPT limit as quota, with its sentence, and does not retry it", async () => {
			const requested = stubWebSocket(usageLimitEvent);
			const fetchMock = vi.fn();
			vi.stubGlobal("fetch", fetchMock);

			const result = await streamOpenAICodexResponses(model, context, {
				apiKey: mockToken(),
				transport: "auto",
				maxRetries: 3,
			}).result();

			expect(result.stopReason).toBe("error");
			expect(result.error).toEqual({
				kind: "quota",
				retryable: false,
				providerCode: "usage_limit_reached",
				message: "You have hit your ChatGPT usage limit (pro plan). Try again in ~2899 min.",
			});
			expect(requested).toHaveBeenCalledTimes(1);
			expect(fetchMock).not.toHaveBeenCalled();
		});

		it.each([
			{ type: "usage_limit_reached", kind: "quota", retryable: false },
			{ type: "usage_not_included", kind: "quota", retryable: false },
			{ type: "rate_limit_exceeded", kind: "rate_limit", retryable: true },
		])("reports $type as over HTTP", async ({ type, kind, retryable }) => {
			const event = { ...usageLimitEvent, error: { ...usageLimitEvent.error, type } };
			const requested = stubWebSocket(event);
			const fetchMock = vi.fn(async () => Response.json({ error: event.error }, { status: 429 }));
			vi.stubGlobal("fetch", fetchMock);
			const options = { apiKey: mockToken() };

			const http = await streamOpenAICodexResponses(model, context, { ...options, transport: "sse" }).result();
			expect(requested).not.toHaveBeenCalled();
			expect(fetchMock).toHaveBeenCalledTimes(1);
			const websocket = await streamOpenAICodexResponses(model, context, { ...options, transport: "auto" }).result();
			expect(requested).toHaveBeenCalledTimes(1);
			expect(fetchMock).toHaveBeenCalledTimes(1);

			expect(websocket.error).toEqual({
				kind,
				retryable,
				providerCode: type,
				message: "You have hit your ChatGPT usage limit (pro plan). Try again in ~2899 min.",
			});
			expect(websocket.error).toEqual(http.error);
		});
	});
});
