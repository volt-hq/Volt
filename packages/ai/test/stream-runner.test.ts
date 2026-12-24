import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderStreamError } from "../src/stream/provider-errors.ts";
import {
	createProviderStream,
	type ProviderRequest,
	type ProviderStreamSink,
	type StopReasonMapping,
	type StreamProvider,
} from "../src/stream/runner.ts";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	Model,
	StreamOptions,
	ToolCall,
	Usage,
} from "../src/types.ts";

const model: Model<"test-api"> = {
	id: "test-model",
	name: "Test",
	api: "test-api",
	provider: "test-provider",
	baseUrl: "http://localhost:0",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000,
	maxTokens: 100,
};

type Stop = "end" | "max" | "blocked";

interface Script {
	/** Send outcomes in order; an Error rejects that attempt. */
	sends?: (Error | "ok")[];
	parse?: (sink: ProviderStreamSink<Stop, number>, signal: AbortSignal) => Promise<void>;
	request?: Partial<ProviderRequest<{ prompt: string } | undefined, string>>;
	provider?: Partial<StreamProvider<"test-api", StreamOptions, { prompt: string } | undefined, string, Stop, number>>;
}

function scriptedStream(script: Script) {
	const sent: unknown[] = [];
	const sends = [...(script.sends ?? ["ok"])];
	const stream = createProviderStream<"test-api", StreamOptions, { prompt: string } | undefined, string, Stop, number>(
		{
			buildRequest: () => ({
				payload: { prompt: "hello" },
				async send(payload) {
					sent.push(payload);
					const outcome = sends.shift() ?? "ok";
					if (outcome instanceof Error) throw outcome;
					return { response: { status: 200, headers: { "x-test": "1" } }, body: "body" };
				},
				...script.request,
			}),
			parse: async (_body, sink, ctx) => {
				if (script.parse) {
					await script.parse(sink, ctx.options.signal);
					return;
				}
				sink.push({ type: "text_start", contentIndex: 0 });
				sink.push({ type: "text_delta", contentIndex: 0, delta: "hi" });
				sink.push({ type: "text_end", contentIndex: 0 });
				sink.stop("end");
			},
			mapStopReason: (stop): StopReasonMapping =>
				stop === "blocked"
					? {
							stopReason: "error",
							error: {
								kind: "refusal",
								retryable: false,
								providerCode: "blocked",
								message: "blocked by policy",
							},
						}
					: { stopReason: stop === "max" ? "length" : "stop" },
			mapUsage: (count): Usage | undefined =>
				count < 0
					? undefined
					: {
							availability: "complete",
							input: count,
							output: count,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 2 * count,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
			...script.provider,
		},
	);
	return { stream, sent };
}

async function collect(stream: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

function httpError(status: number, headers?: Record<string, string>): Error {
	return Object.assign(new Error(`${status} failure`), { status, ...(headers ? { headers } : {}) });
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("stream runner lifecycle and hooks", () => {
	it("starts lazily, maps the stop reason, and ends with done", async () => {
		const { stream } = scriptedStream({});
		const events = await collect(stream(model, { messages: [] }));
		expect(events.map((event) => event.type)).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);
		const result = await stream(model, { messages: [] }).result();
		expect(result).toMatchObject({
			api: "test-api",
			provider: "test-provider",
			model: "test-model",
			stopReason: "stop",
			content: [{ type: "text", text: "hi" }],
		});
	});

	it("maps an error stop reason to an error terminal", async () => {
		const { stream } = scriptedStream({ parse: async (sink) => sink.stop("blocked") });
		const events = await collect(stream(model, { messages: [] }));
		expect(events.map((event) => event.type)).toEqual(["start", "error"]);
		expect(events[1]).toMatchObject({
			reason: "error",
			error: { error: { kind: "refusal", retryable: false, providerCode: "blocked", message: "blocked by policy" } },
		});
	});

	it("passes an unreported stop reason to the hook as undefined", async () => {
		const mapStopReason = vi.fn((): StopReasonMapping => ({ stopReason: "length" }));
		const { stream } = scriptedStream({ parse: async () => {}, provider: { mapStopReason } });
		expect((await stream(model, { messages: [] }).result()).stopReason).toBe("length");
		expect(mapStopReason).toHaveBeenCalledWith(undefined, expect.anything());
	});

	it("records usage mapped by the usage hook and ignores unmapped reports", async () => {
		const { stream } = scriptedStream({
			parse: async (sink) => {
				sink.usage(3);
				sink.usage(-1);
				sink.stop("end");
			},
		});
		const result = await stream(model, { messages: [] }).result();
		expect(result.usage).toMatchObject({ availability: "complete", input: 3, output: 3, totalTokens: 6 });
	});

	it("passes the payload through onPayload once and reports the accepted response", async () => {
		const onPayload = vi.fn(() => ({ prompt: "replaced" }));
		const onResponse = vi.fn();
		const { stream, sent } = scriptedStream({});
		await stream(model, { messages: [] }, { onPayload, onResponse }).result();
		expect(onPayload).toHaveBeenCalledWith({ prompt: "hello" }, model);
		expect(sent).toEqual([{ prompt: "replaced" }]);
		expect(onResponse).toHaveBeenCalledWith({ status: 200, headers: { "x-test": "1" } }, model);
	});

	it("skips onPayload when the provider has no wire payload", async () => {
		const onPayload = vi.fn();
		const { stream } = scriptedStream({ request: { payload: undefined } });
		await stream(model, { messages: [] }, { onPayload }).result();
		expect(onPayload).not.toHaveBeenCalled();
	});

	it("runs finish before the terminal fragment on success and on failure", async () => {
		for (const sends of [["ok"], [httpError(400)]] as const) {
			const order: string[] = [];
			const { stream } = scriptedStream({
				sends: [...sends],
				request: {
					finish: async () => {
						order.push("finish");
					},
				},
			});
			const events = stream(model, { messages: [] });
			for await (const event of events) {
				if (event.type === "done" || event.type === "error") order.push(event.type);
			}
			expect(order).toEqual(["finish", sends[0] === "ok" ? "done" : "error"]);
		}
	});

	it("reports build failures as error terminals", async () => {
		const { stream } = scriptedStream({
			provider: {
				buildRequest: () => {
					throw new ProviderStreamError("auth", "No API key for provider: test-provider");
				},
			},
		});
		const events = await collect(stream(model, { messages: [] }));
		expect(events.map((event) => event.type)).toEqual(["start", "error"]);
		expect(events[1]).toMatchObject({
			error: { error: { kind: "auth", retryable: false, message: "No API key for provider: test-provider" } },
		});
	});

	it("attaches the diagnostics of a typed provider failure", async () => {
		const diagnostic = { type: "invalid_tool_arguments", timestamp: 1, details: { code: "invalid_json" } };
		const { stream } = scriptedStream({
			parse: async () => {
				throw new ProviderStreamError("invalid_tool_call", "bad arguments", { diagnostics: [diagnostic] });
			},
		});
		const result = await stream(model, { messages: [] }).result();
		expect(result).toMatchObject({
			stopReason: "error",
			error: { kind: "invalid_tool_call", message: "bad arguments" },
		});
		expect(result.diagnostics).toEqual([diagnostic]);
	});

	it("falls back to the shared classification when mapError throws", async () => {
		const { stream } = scriptedStream({
			sends: [httpError(400)],
			provider: {
				mapError: () => {
					throw new Error("mapping failed");
				},
			},
		});
		expect(await stream(model, { messages: [] }).result()).toMatchObject({
			stopReason: "error",
			error: { kind: "invalid_request", retryable: false, providerCode: "400", message: "400 failure" },
		});
	});
});

describe("stream runner abort mapping", () => {
	it("maps an already-aborted signal to an aborted terminal", async () => {
		const controller = new AbortController();
		controller.abort();
		const { stream, sent } = scriptedStream({});
		const events = await collect(stream(model, { messages: [] }, { signal: controller.signal }));
		expect(events.map((event) => event.type)).toEqual(["start", "error"]);
		expect(events[1]).toMatchObject({
			reason: "aborted",
			error: { stopReason: "aborted", error: { kind: "aborted", retryable: false, message: "Request was aborted" } },
		});
		expect(sent).toHaveLength(0);
	});

	it("maps an abort during parsing to an aborted terminal regardless of the thrown error", async () => {
		const controller = new AbortController();
		const { stream } = scriptedStream({
			parse: async (sink) => {
				sink.push({ type: "text_start", contentIndex: 0 });
				sink.push({ type: "text_delta", contentIndex: 0, delta: "partial" });
				controller.abort();
				throw httpError(500);
			},
		});
		const result = await stream(model, { messages: [] }, { signal: controller.signal }).result();
		expect(result).toMatchObject({
			stopReason: "aborted",
			error: { kind: "aborted", message: "Request was aborted" },
			content: [{ type: "text", text: "partial" }],
		});
	});

	it("maps an abort after a successful parse to an aborted terminal", async () => {
		const controller = new AbortController();
		const { stream } = scriptedStream({
			parse: async (sink) => {
				sink.stop("end");
				controller.abort();
			},
		});
		const result = await stream(model, { messages: [] }, { signal: controller.signal }).result();
		expect(result.stopReason).toBe("aborted");
	});

	it("stops waiting for a retry when aborted", async () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		const { stream, sent } = scriptedStream({ sends: [httpError(503), "ok"] });
		const result = stream(model, { messages: [] }, { signal: controller.signal, maxRetries: 1 }).result();
		await vi.advanceTimersByTimeAsync(0);
		controller.abort();
		expect(await result).toMatchObject({ stopReason: "aborted", error: { kind: "aborted" } });
		expect(sent).toHaveLength(1);
	});
});

describe("stream runner tool call ids", () => {
	const FRESH_ID = /^[A-Za-z0-9_-]{1,40}$/;

	/** A context that holds a call with each of `ids`. */
	function contextWith(...ids: string[]): Context {
		const message: AssistantMessage = {
			role: "assistant",
			content: ids.map((id) => ({ type: "toolCall", id, name: "read", arguments: {} })),
			api: "test-api",
			provider: "test-provider",
			model: "test-model",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 1,
		};
		return { messages: [message] };
	}

	/** Whole calls, each with its id on its start and on its end. */
	function calls(...ids: (string | undefined)[]): NonNullable<Script["parse"]> {
		return async (sink) => {
			for (const [contentIndex, id] of ids.entries()) {
				sink.push({ type: "toolcall_start", contentIndex, name: "read", ...(id === undefined ? {} : { id }) });
				sink.push({ type: "toolcall_delta", contentIndex, argsTextDelta: "{}" });
				sink.push({
					type: "toolcall_end",
					contentIndex,
					...(id === undefined ? {} : { toolCall: { type: "toolCall", id, name: "read", arguments: {} } }),
				});
			}
			sink.stop("end");
		};
	}

	/** Run `parse`: the ids its message ends with, once every call's start, end and snapshots agree with them. */
	async function idsOf(
		parse: NonNullable<Script["parse"]>,
		context: Context = { messages: [] },
		options?: StreamOptions,
	): Promise<string[]> {
		const events = await collect(scriptedStream({ parse }).stream(model, context, options));
		const last = events.at(-1);
		if (last?.type !== "done") throw new Error("Expected the stream to complete");
		const ids = last.message.content.map((block) => (block as ToolCall).id);
		for (const event of events) {
			if (event.type === "toolcall_start") expect(event.id).toBe(ids[event.contentIndex]);
			if (event.type === "toolcall_end") expect(event.toolCall.id).toBe(ids[event.contentIndex]);
		}
		return ids;
	}

	it("keeps new ids exactly as the provider sent them", async () => {
		const sent = ["call_0", "call_abc|fc_0123456789abcdef0123456789abcdef0123456789abcdef"];
		expect(await idsOf(calls(...sent), contextWith("other"), { usedToolCallIds: () => ["another"] })).toEqual(sent);
	});

	it.each([
		{ name: "missing", ids: [undefined, undefined], context: contextWith(), used: [] },
		{ name: "empty", ids: ["", ""], context: contextWith(), used: [] },
		{ name: "taken in the context", ids: ["call_0", "call_1"], context: contextWith("call_0", "call_1"), used: [] },
		{
			name: "among usedToolCallIds",
			ids: ["call_0", "call_1"],
			context: contextWith(),
			used: ["call_0", "call_1"],
		},
	])("gives calls whose ids are $name fresh ones", async ({ ids, context, used }) => {
		const fresh = await idsOf(calls(...ids), context, { usedToolCallIds: () => used });
		expect(new Set([...fresh, "call_0", "call_1"]).size).toBe(4);
		for (const id of fresh) expect(id).toMatch(FRESH_ID);
	});

	it("gives only the later calls of a response that repeats an id fresh ones", async () => {
		const [first, second, third] = await idsOf(calls("call_x", "call_x", "call_x"));
		expect(first).toBe("call_x");
		expect(new Set([first, second, third]).size).toBe(3);
		expect(second).toMatch(FRESH_ID);
		expect(third).toMatch(FRESH_ID);
	});

	it("draws a fresh id again while another call has it", async () => {
		const drawn = vi.spyOn(globalThis.crypto, "randomUUID");
		drawn.mockReturnValueOnce("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
		drawn.mockReturnValueOnce("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
		expect(await idsOf(calls(""), contextWith("aaaaaaaaa"))).toEqual(["bbbbbbbbb"]);
	});

	it("takes an id that arrives after the start, unless another call has it", async () => {
		const late = (id: string): NonNullable<Script["parse"]> => {
			return async (sink) => {
				sink.push({ type: "toolcall_start", contentIndex: 0, name: "read" });
				sink.push({ type: "toolcall_delta", contentIndex: 0, argsTextDelta: "{", id });
				sink.push({ type: "toolcall_delta", contentIndex: 0, argsTextDelta: "}" });
				sink.push({ type: "toolcall_end", contentIndex: 0 });
				sink.stop("end");
			};
		};
		const run = async (id: string) =>
			await collect(scriptedStream({ parse: late(id) }).stream(model, contextWith("call_0")));
		const startAndEnd = (events: AssistantMessageEvent[]) =>
			events.flatMap((event) =>
				event.type === "toolcall_start" ? [event.id] : event.type === "toolcall_end" ? [event.toolCall.id] : [],
			);

		const [fresh, taken] = startAndEnd(await run("call_1"));
		expect(fresh).toMatch(FRESH_ID);
		expect(taken).toBe("call_1");

		const [kept, stillKept] = startAndEnd(await run("call_0"));
		expect(kept).toMatch(FRESH_ID);
		expect(stillKept).toBe(kept);
	});

	it("names a call that a delta opens without a start", async () => {
		const events = await collect(
			scriptedStream({
				parse: async (sink) => {
					sink.push({ type: "toolcall_delta", contentIndex: 0, argsTextDelta: "{}", name: "read" });
					sink.push({ type: "toolcall_end", contentIndex: 0 });
					sink.stop("end");
				},
			}).stream(model, { messages: [] }),
		);
		const last = events.at(-1);
		expect(last?.type === "done" && (last.message.content[0] as ToolCall).id).toMatch(FRESH_ID);
	});

	it("reads the used ids once, at the first call, and never for a response without calls", async () => {
		const usedToolCallIds = vi.fn(() => ["call_0"]);
		await scriptedStream({}).stream(model, { messages: [] }, { usedToolCallIds }).result();
		expect(usedToolCallIds).not.toHaveBeenCalled();
		await idsOf(calls("call_0", "call_1"), { messages: [] }, { usedToolCallIds });
		expect(usedToolCallIds).toHaveBeenCalledOnce();
	});
});

describe("stream runner retry policy", () => {
	it("does not retry by default", async () => {
		const { stream, sent } = scriptedStream({ sends: [httpError(503), "ok"] });
		expect(await stream(model, { messages: [] }).result()).toMatchObject({
			stopReason: "error",
			error: { kind: "overloaded", retryable: true, message: "503 failure" },
		});
		expect(sent).toHaveLength(1);
	});

	it("retries retryable send failures with exponential backoff up to maxRetries", async () => {
		vi.useFakeTimers();
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
		const { stream, sent } = scriptedStream({ sends: [httpError(429), httpError(500), httpError(529), "ok"] });
		const result = stream(model, { messages: [] }, { maxRetries: 3 }).result();
		await vi.advanceTimersByTimeAsync(7_000);
		expect((await result).stopReason).toBe("stop");
		expect(sent).toHaveLength(4);
		const delays = setTimeoutSpy.mock.calls.map((call) => call[1]).filter((delay) => typeof delay === "number");
		expect(delays).toEqual(expect.arrayContaining([1000, 2000, 4000]));
	});

	it("gives up after maxRetries", async () => {
		vi.useFakeTimers();
		const { stream, sent } = scriptedStream({ sends: [httpError(503), httpError(503), "ok"] });
		const result = stream(model, { messages: [] }, { maxRetries: 1 }).result();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(await result).toMatchObject({
			stopReason: "error",
			error: { kind: "overloaded", message: "503 failure" },
		});
		expect(sent).toHaveLength(2);
	});

	it.each([
		[400, "invalid_request"],
		[401, "auth"],
		[402, "quota"],
		[413, "context_overflow"],
	])("does not retry status %i (%s)", async (status) => {
		const { stream, sent } = scriptedStream({ sends: [httpError(status), "ok"] });
		expect((await stream(model, { messages: [] }, { maxRetries: 3 }).result()).stopReason).toBe("error");
		expect(sent).toHaveLength(1);
	});

	it("does not retry a quota error reported with a 429", async () => {
		const quota = Object.assign(httpError(429), { code: "insufficient_quota" });
		const { stream, sent } = scriptedStream({ sends: [quota, "ok"] });
		expect((await stream(model, { messages: [] }, { maxRetries: 3 }).result()).stopReason).toBe("error");
		expect(sent).toHaveLength(1);
	});

	it("retries transport failures found along the cause chain", async () => {
		vi.useFakeTimers();
		const network = new TypeError("fetch failed", {
			cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
		});
		const { stream, sent } = scriptedStream({ sends: [network, "ok"] });
		const result = stream(model, { messages: [] }, { maxRetries: 1 }).result();
		await vi.advanceTimersByTimeAsync(1_000);
		expect((await result).stopReason).toBe("stop");
		expect(sent).toHaveLength(2);
	});

	it("waits the server-requested delay", async () => {
		vi.useFakeTimers();
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
		const { stream, sent } = scriptedStream({ sends: [httpError(429, { "retry-after": "7" }), "ok"] });
		const result = stream(model, { messages: [] }, { maxRetries: 1 }).result();
		await vi.advanceTimersByTimeAsync(7_000);
		expect((await result).stopReason).toBe("stop");
		expect(sent).toHaveLength(2);
		expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 7_000);
	});

	it("fails immediately when the server asks for longer than maxRetryDelayMs", async () => {
		const { stream, sent } = scriptedStream({ sends: [httpError(429, { "retry-after": "120" }), "ok"] });
		const result = await stream(model, { messages: [] }, { maxRetries: 1, maxRetryDelayMs: 60_000 }).result();
		expect(result.stopReason).toBe("error");
		expect(result.error?.message).toContain("429 failure");
		expect(result.error?.message).toContain("120s retry delay");
		expect(sent).toHaveLength(1);
	});

	it("honors any server-requested delay when the cap is disabled", async () => {
		vi.useFakeTimers();
		const { stream, sent } = scriptedStream({ sends: [httpError(429, { "retry-after-ms": "120000" }), "ok"] });
		const result = stream(model, { messages: [] }, { maxRetries: 1, maxRetryDelayMs: 0 }).result();
		await vi.advanceTimersByTimeAsync(120_000);
		expect((await result).stopReason).toBe("stop");
		expect(sent).toHaveLength(2);
	});

	it("never retries a failure after the response was accepted", async () => {
		const { stream, sent } = scriptedStream({
			sends: ["ok", "ok"],
			parse: async (sink) => {
				sink.push({ type: "text_start", contentIndex: 0 });
				throw new ProviderStreamError("network", "connection dropped");
			},
		});
		const result = await stream(model, { messages: [] }, { maxRetries: 3 }).result();
		expect(result).toMatchObject({
			stopReason: "error",
			error: { kind: "network", retryable: true, message: "connection dropped" },
		});
		expect(sent).toHaveLength(1);
	});
});
