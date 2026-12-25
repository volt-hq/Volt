import type { ResponseStreamEvent } from "openai/resources/responses/responses.js";
import { describe, expect, it } from "vitest";
import { getModel } from "../src/models.ts";
import type { AssistantStreamFragment } from "../src/stream/fragments.ts";
import { AssistantStreamNormalizer } from "../src/stream/normalizer.ts";
import { createProviderError } from "../src/stream/provider-errors.ts";
import { parseStreamingJson } from "../src/utils/json-parse.ts";
import { pushAndRead, readQueued } from "./queued-events.ts";
import { streamResponsesEvents } from "./responses-stream.ts";

const init = { api: "test", provider: "test", model: "test", timestamp: 0 };

/** Every event the normalizer emits: reading after each fragment keeps queued deltas from combining. */
async function normalize(fragments: AssistantStreamFragment[]) {
	const normalizer = new AssistantStreamNormalizer();
	const events = await pushAndRead(normalizer, [
		{ type: "start", init },
		{ type: "toolcall_start", contentIndex: 0, id: "call-1", name: "edit" },
		...fragments,
	]);
	normalizer.end();
	events.push(...(await readQueued(normalizer.stream)));
	return { events, result: await normalizer.stream.result() };
}

describe("strict tool argument completion", () => {
	it.each([
		'{"text":"unfinished',
		'{"text":"done"',
		'{"text":"a\\q"}',
		'{"text":1,}',
		'{\t"text":"tab outside strings is whitespace",}',
		"[]",
		"null",
		'"text"',
		"true",
		"",
		'{"text":"a\tunfinished',
		'{"text":"a\tb",}',
		'{"text":"a\tb\\q"}',
		'["a\tb"]',
	])("rejects the final payload %j without promoting its preview", async (raw) => {
		const { events, result } = await normalize([
			{ type: "toolcall_delta", contentIndex: 0, argsTextDelta: raw },
			{ type: "toolcall_end", contentIndex: 0 },
			{ type: "done", reason: "toolUse" },
		]);
		expect(result.stopReason).toBe("error");
		expect(result.diagnostics).toContainEqual(
			expect.objectContaining({
				type: "invalid_tool_arguments",
				details: { code: "invalid_json", contentIndex: 0 },
			}),
		);
		expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index));
		expect(events.at(-1)?.type).toBe("error");
		expect(events.find((event) => event.type === "toolcall_delta")?.snapshot.content[0]).toMatchObject({
			arguments: parseStreamingJson(raw),
		});
	});

	it.each([
		{ raw: '{"text":"private\\\tvalue"}', codePoint: 0x09, cause: "an unescaped tab (U+0009)", encoded: "\\t" },
		{
			// The tab before it is repairable, so it is not the cause.
			raw: '{"text":"\tprivate\\\nvalue"}',
			codePoint: 0x0a,
			cause: "an unescaped line feed (U+000A)",
			encoded: "\\n",
		},
		{
			raw: '{"text":"private\\\u0001value"}',
			codePoint: 0x01,
			cause: "an unescaped control character (U+0001)",
			encoded: "\\u0001",
		},
	])("names $cause without echoing the arguments", async ({ raw, codePoint, cause, encoded }) => {
		const { result } = await normalize([
			{ type: "toolcall_delta", contentIndex: 0, argsTextDelta: raw },
			{ type: "toolcall_end", contentIndex: 0 },
			{ type: "done", reason: "toolUse" },
		]);
		expect(result).toMatchObject({
			stopReason: "error",
			error: {
				kind: "invalid_tool_call",
				retryable: false,
				message: `Tool arguments contained ${cause} inside a JSON string; encode it as ${encoded}. No tools were executed.`,
			},
		});
		expect(result.diagnostics).toContainEqual(
			expect.objectContaining({
				type: "invalid_tool_arguments",
				details: { code: "invalid_json", contentIndex: 0, reason: "unescaped_control_character", codePoint },
			}),
		);
		expect(`${result.error?.message} ${JSON.stringify(result.diagnostics)}`).not.toContain("private");
	});

	it.each<{ cause: string; raw: string; args: Record<string, unknown>; codePoints: number[] }>([
		{ cause: "a tab", raw: '{"text":"private\tvalue"}', args: { text: "private\tvalue" }, codePoints: [0x09] },
		{ cause: "a line feed", raw: '{"text":"private\nvalue"}', args: { text: "private\nvalue" }, codePoints: [0x0a] },
		{
			cause: "a carriage return",
			raw: '{"text":"private\rvalue"}',
			args: { text: "private\rvalue" },
			codePoints: [0x0d],
		},
		{
			cause: "another C0 character",
			raw: '{"text":"private\u0001value"}',
			args: { text: "private\u0001value" },
			codePoints: [0x01],
		},
		{ cause: "a tab in a key", raw: '{"private\tkey":1}', args: { "private\tkey": 1 }, codePoints: [0x09] },
		{
			cause: "a tab after an escaped backslash",
			raw: '{"text":"private\\\\\tvalue"}',
			args: { text: "private\\\tvalue" },
			codePoints: [0x09],
		},
		{
			cause: "repeated characters, but no whitespace outside strings",
			raw: '{\r"text":"\n\tprivate\n\tvalue"}',
			args: { text: "\n\tprivate\n\tvalue" },
			codePoints: [0x0a, 0x09],
		},
	])("admits the exact text of a string with $cause left raw", async ({ raw, args, codePoints }) => {
		const { result } = await normalize([
			{ type: "toolcall_delta", contentIndex: 0, argsTextDelta: raw },
			{ type: "toolcall_end", contentIndex: 0 },
			{ type: "done", reason: "toolUse" },
		]);
		expect(result.stopReason).toBe("toolUse");
		expect(result.error).toBeUndefined();
		expect(result.content).toEqual([{ type: "toolCall", id: "call-1", name: "edit", arguments: args }]);
		expect(result.diagnostics).toEqual([
			{
				type: "repaired_tool_arguments",
				timestamp: expect.any(Number),
				details: { contentIndex: 0, codePoints },
			},
		]);
		expect(JSON.stringify(result.diagnostics)).not.toContain("private");
	});

	it("admits escaped tabs inside JSON strings", async () => {
		const { result } = await normalize([
			{ type: "toolcall_delta", contentIndex: 0, argsTextDelta: '{"text":"a\\tb"}' },
			{ type: "toolcall_end", contentIndex: 0 },
			{ type: "done", reason: "toolUse" },
		]);
		expect(result.stopReason).toBe("toolUse");
		expect(result.content[0]).toMatchObject({ arguments: { text: "a\tb" } });
		expect(result.diagnostics).toBeUndefined();
	});

	it.each(['{"text":"done"}', '{"text":"done\t"}'])(
		"rejects the complete preview %j without explicit completion",
		async (raw) => {
			const { result } = await normalize([
				{ type: "toolcall_delta", contentIndex: 0, argsTextDelta: raw },
				{ type: "done", reason: "toolUse" },
			]);
			expect(result.stopReason).toBe("error");
			expect(result.diagnostics).toContainEqual(
				expect.objectContaining({
					type: "invalid_tool_arguments",
					details: { code: "missing_completion", contentIndex: 0 },
				}),
			);
		},
	);

	it.each([false, true])("preserves provider failures after tool completion=%s", async (completed) => {
		const diagnostic = {
			type: "provider_transport_failure",
			timestamp: 1,
			error: { name: "Error", message: "WebSocket error" },
		};
		const { events, result } = await normalize([
			{ type: "toolcall_delta", contentIndex: 0, argsTextDelta: completed ? '{"text":"done"}' : '{"text":"partial' },
			...(completed ? [{ type: "toolcall_end" as const, contentIndex: 0 }] : []),
			{
				type: "error",
				reason: "error",
				error: createProviderError("network", "WebSocket error"),
				diagnostics: [diagnostic],
			},
		]);
		expect(result).toMatchObject({
			stopReason: "error",
			error: { kind: "network", retryable: true, message: "WebSocket error" },
			diagnostics: [diagnostic],
		});
		expect(events.at(-1)?.type).toBe("error");
		expect(events.some((event) => event.type === "done")).toBe(false);
	});

	it("keeps invalid completed arguments authoritative over a later transport failure", async () => {
		const { result } = await normalize([
			{ type: "toolcall_delta", contentIndex: 0, argsTextDelta: '{"text":"unfinished' },
			{ type: "toolcall_end", contentIndex: 0 },
			{ type: "error", reason: "error", error: createProviderError("network", "WebSocket error") },
		]);
		expect(result).toMatchObject({
			stopReason: "error",
			error: {
				kind: "invalid_tool_call",
				message: "Tool arguments must be a complete, valid JSON object. No tools were executed.",
			},
		});
		expect(result.diagnostics).toContainEqual(
			expect.objectContaining({
				type: "invalid_tool_arguments",
				details: { code: "invalid_json", contentIndex: 0 },
			}),
		);
	});

	it.each(['{"text":"done"}', '{"text":"done\t"}'])(
		"rejects a length-limited response even if an earlier call completed with %j",
		async (raw) => {
			const { result } = await normalize([
				{ type: "toolcall_delta", contentIndex: 0, argsTextDelta: raw },
				{ type: "toolcall_end", contentIndex: 0 },
				{ type: "done", reason: "length" },
			]);
			expect(result.stopReason).toBe("error");
			expect(result.diagnostics).toContainEqual(
				expect.objectContaining({
					type: "invalid_tool_arguments",
					details: { code: "length_limit", contentIndex: 0 },
				}),
			);
		},
	);

	it("uses the complete raw final payload instead of a schema-valid preview", async () => {
		const { result } = await normalize([
			{ type: "toolcall_delta", contentIndex: 0, argsTextDelta: '{"text":"preview"}' },
			{ type: "toolcall_end", contentIndex: 0, argumentsText: '{"text":"truncated' },
			{ type: "done", reason: "toolUse" },
		]);
		expect(result.stopReason).toBe("error");
		expect(JSON.stringify(result.diagnostics)).not.toContain("truncated");
	});

	it("preserves escaped code strings and immutable snapshots for a completed fragmented call", async () => {
		const args = { text: 'const path = "C:\\notes";\nconsole.log("done");' };
		const raw = JSON.stringify(args);
		const { events, result } = await normalize([
			...Array.from(
				raw,
				(argsTextDelta): AssistantStreamFragment => ({ type: "toolcall_delta", contentIndex: 0, argsTextDelta }),
			),
			{ type: "toolcall_end", contentIndex: 0 },
			{ type: "done", reason: "toolUse" },
		]);
		expect(result.stopReason).toBe("toolUse");
		expect(result.content[0]).toMatchObject({ arguments: args });
		expect(events.filter((event) => event.type === "toolcall_end")).toHaveLength(1);
		for (const event of events) {
			expect(Object.isFrozen(event)).toBe(true);
			if ("snapshot" in event) expect(Object.isFrozen(event.snapshot)).toBe(true);
		}
	});

	it("retains JSON object keys without treating __proto__ as a setter", async () => {
		const raw = '{"__proto__":{"text":"literal key"},"constructor":"also literal"}';
		const { result } = await normalize([
			{ type: "toolcall_delta", contentIndex: 0, argsTextDelta: raw },
			{ type: "toolcall_end", contentIndex: 0 },
			{ type: "done", reason: "toolUse" },
		]);
		expect(result.stopReason).toBe("toolUse");
		const block = result.content[0];
		if (block.type !== "toolCall") throw new Error("Expected tool call");
		expect(JSON.stringify(block.arguments)).toBe(raw);
		expect(Object.getPrototypeOf(block.arguments)).toBe(Object.prototype);
	});
});

async function responses(
	argumentsText: string,
	completion:
		| "item"
		| "arguments"
		| "incomplete"
		| "missing"
		| "incomplete_item"
		| "incomplete_without_status"
		| "queued",
) {
	const item = { type: "function_call", id: "fc_1", call_id: "call-1", name: "edit", arguments: "" };
	const events: unknown[] = [
		{ type: "response.output_item.added", output_index: 0, item },
		{ type: "response.function_call_arguments.delta", output_index: 0, delta: '{"text":"preview"}' },
	];
	if (completion === "item" || completion === "incomplete_item") {
		if (completion === "incomplete_item")
			events.push({ type: "response.function_call_arguments.done", output_index: 0, arguments: argumentsText });
		events.push({
			type: "response.output_item.done",
			output_index: 0,
			item: {
				...item,
				arguments: argumentsText,
				status: completion === "incomplete_item" ? "incomplete" : "completed",
			},
		});
	} else if (completion !== "missing") {
		events.push({ type: "response.function_call_arguments.done", output_index: 0, arguments: argumentsText });
	}
	if (completion !== "missing") {
		const incomplete = completion === "incomplete" || completion === "incomplete_without_status";
		events.push({
			type: incomplete ? "response.incomplete" : "response.completed",
			response: {
				status:
					completion === "incomplete_without_status"
						? undefined
						: completion === "queued"
							? "queued"
							: incomplete
								? "incomplete"
								: "completed",
			},
		});
	}
	return streamResponsesEvents(
		(async function* () {
			for (const event of events) yield event as ResponseStreamEvent;
		})(),
		getModel("openai", "gpt-4o"),
	).stream.result();
}

describe("Responses authoritative tool arguments", () => {
	it.each(["item", "arguments"] as const)("strictly validates %s completion payloads", async (completion) => {
		const result = await responses('{"text":"unfinished', completion);
		expect(result.stopReason).toBe("error");
		expect(result.diagnostics?.[0]?.type).toBe("invalid_tool_arguments");
	});

	it("does not turn empty final arguments into an empty object", async () => {
		expect((await responses("", "item")).stopReason).toBe("error");
	});

	it.each(["incomplete", "missing", "incomplete_item", "incomplete_without_status", "queued"] as const)(
		"rejects %s responses",
		async (completion) => {
			expect((await responses('{"text":"done"}', completion)).stopReason).toBe("error");
		},
	);

	it("admits the valid authoritative object exactly", async () => {
		const result = await responses('{"text":"final"}', "item");
		expect(result.stopReason).toBe("toolUse");
		expect(result.content[0]).toMatchObject({ id: "call-1|fc_1", arguments: { text: "final" } });
	});
});
