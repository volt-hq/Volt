import { afterEach, expect, it, vi } from "vitest";
import { fauxAssistantMessage } from "../../ai/src/providers/faux.ts";
import { runProbe, scoreProbe } from "./sdk-plan-cache-probe.ts";

afterEach(() => vi.unstubAllGlobals());

it("includes cache writes and separates a real zero from missing or cold evidence", () => {
	const model = { cost: { input: 4, cacheRead: 1, cacheWrite: 5, output: 20 } };
	const usage = {
		...fauxAssistantMessage("ok").usage,
		availability: "complete" as const,
		input: 5,
		output: 1,
		cacheWrite: 30000,
		cacheRead: 0,
	};
	expect(scoreProbe(model, usage, 29000)).toMatchObject({ status: "measured", relativeReads: 0, usd: 0.15004 });
	expect(scoreProbe(model, { ...usage, cacheWrite: 0, cacheRead: 27000 }, 30000)).toMatchObject({
		relativeReads: 0.9,
	});
	expect(scoreProbe(model, usage, 500).status).toBe("inconclusive");
	expect(scoreProbe(model, { ...usage, availability: "partial" }, 30000)).toEqual({ status: "unmeasured" });
});

it("caps each isolated arm and outputs only redacted metrics", async () => {
	const rows: Record<string, unknown>[] = [];
	const keys = new Set<string>();
	const limits: number[] = [];
	vi.stubGlobal("fetch", async (_: unknown, init: RequestInit) => {
		const body = JSON.parse(String(init.body));
		keys.add(body.prompt_cache_key);
		limits.push(body.max_output_tokens);
		const event = {
			type: "response.completed",
			response: {
				status: "completed",
				id: "private_response",
				usage: {
					input_tokens: 30001,
					output_tokens: 1,
					total_tokens: 30002,
					input_tokens_details: { cached_tokens: 30000 },
				},
			},
		};
		return new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
	});
	await runProbe("openai", "mock-private-token", 12, (row) => rows.push(row));
	expect(rows).toHaveLength(22);
	expect(limits).toEqual(Array(22).fill(64));
	expect(keys.size).toBe(4);
	expect(new Set(rows.map((row) => row.sessionHash)).size).toBe(4);
	const transitions = rows.filter((row) => row.scenario === "transitions");
	expect(new Set(transitions.filter((r) => r.arm === "default").map((r) => r.prefixHash)).size).toBe(1);
	expect(new Set(transitions.filter((r) => r.arm === "baseline").map((r) => r.prefixHash)).size).toBe(4);
	expect(rows.at(-1)).toMatchObject({ mode: "build", status: "measured", relativeReads: 1, fallback: false });
	const serialized = JSON.stringify(rows);
	for (const secret of [...keys, "private", "sample", "operations", "update_plan"])
		expect(serialized).not.toContain(secret);
});

it("refuses a missing budget and never retries a rejected output cap", async () => {
	const send = vi.fn(async () =>
		Response.json({ error: { code: "unsupported_parameter", param: "max_output_tokens" } }, { status: 400 }),
	);
	vi.stubGlobal("fetch", send);
	await expect(runProbe("anthropic", "mock", 0, vi.fn())).rejects.toThrow();
	await expect(runProbe("openai", "mock", 0.01, vi.fn())).rejects.toThrow();
	expect(send).not.toHaveBeenCalled();
	const token = `mock.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "mock" } })).toString("base64")}.mock`;
	await expect(runProbe("openai-codex", token, 12, vi.fn())).rejects.toThrow();
	expect(send).toHaveBeenCalledTimes(1);
});
