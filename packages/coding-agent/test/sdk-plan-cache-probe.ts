#!/usr/bin/env node
/** Manual only. No agent, real session content, tools, credentials lookup or retries. */
import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { Type } from "typebox";
import { calculateCost, getModel } from "../../ai/src/models.ts";
import { streamSimpleAnthropic } from "../../ai/src/providers/anthropic.ts";
import { fauxAssistantMessage } from "../../ai/src/providers/faux.ts";
import { streamSimpleOpenAICodexResponses } from "../../ai/src/providers/openai-codex-responses.ts";
import { streamSimpleOpenAIResponses } from "../../ai/src/providers/openai-responses.ts";
import { cleanupSessionResources } from "../../ai/src/session-resources.ts";
import type { Context, Model, ProviderPrefix, SimpleStreamOptions, Usage } from "../../ai/src/types.ts";

const OUTPUT_LIMIT = 64;
const schedules = {
	build: ["build", "build", "build"],
	transitions: ["build", "build", "plan", "plan", "approved", "approved", "final", "build"],
} as const;
const active = {
	build: ["read", "write"],
	plan: ["read", "update_plan"],
	approved: ["read", "write", "progress"],
	final: [],
};
const tools = ["read", "write", "update_plan", "progress"].map((name) => ({
	name,
	description: `Synthetic ${name} operation. Do not call.`,
	parameters: Type.Object({}),
}));

function digest(value: unknown) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
}

/** Compare against observed warm reads, not context size, request size or transport mode. */
export function scoreProbe(model: Pick<Model<string>, "cost">, usage: Usage, warmReads?: number) {
	if (usage.availability !== "complete") return { status: "unmeasured" } as const;
	const usd = calculateCost(model, usage).total;
	const counts = {
		input: usage.input,
		output: usage.output,
		cacheRead: usage.cacheRead,
		cacheWrite: usage.cacheWrite,
		usd,
	};
	if (!warmReads || warmReads < 24000) return { status: "inconclusive", ...counts } as const;
	return { status: "measured", ...counts, relativeReads: usage.cacheRead / warmReads } as const;
}

function history(key: string, steps: readonly (keyof typeof active)[], baseline: boolean): Context[] {
	const systemPrompt = `Synthetic test ${key}. Reply only OK. Never call tools.`;
	const messages: Context["messages"] = [];
	const controls: ProviderPrefix["controls"][number][] = [];
	return steps.map((mode, index) => {
		// Fixed synthetic replies keep both arms independent of generated content and reasoning.
		if (index) messages.push(fauxAssistantMessage("OK", { timestamp: index }));
		messages.push({
			role: "user",
			timestamp: index,
			content: `${index === 0 ? " sample".repeat(30000) : ""}\nCheckpoint ${index}: reply OK.`,
		});
		const names: string[] = active[mode];
		const instructions = `Current mode: ${mode}. Available operations: ${names.join(", ") || "none"}. Reply OK without calling any tools.`;
		if (steps[index - 1] !== mode) controls.push({ before: messages.length, instructions, active: names });
		return {
			systemPrompt: `${systemPrompt}\n${instructions}`,
			messages: [...messages],
			tools: tools.filter((t) => names.includes(t.name)),
			...(!baseline && { providerPrefix: { systemPrompt, tools, controls: [...controls] } }),
		};
	});
}

export async function runProbe(
	provider: "openai" | "openai-codex" | "anthropic",
	apiKey: string,
	budgetUsd: number,
	record: (row: Record<string, unknown>) => void,
) {
	if (!apiKey || !Number.isFinite(budgetUsd) || budgetUsd <= 0)
		throw new Error("Explicit credentials and budget required");
	const model = {
		anthropic: getModel("anthropic", "claude-opus-5-5"),
		openai: getModel("openai", "gpt-6.3-astra"),
		"openai-codex": getModel("openai-codex", "gpt-6.3-astra"),
	}[provider];
	// Conservative per-request allowance, not a provider billing guarantee.
	const allowance =
		(45000 * Math.max(model.cost.input, model.cost.cacheWrite) + OUTPUT_LIMIT * model.cost.output) / 1e6;
	let spent = 0;
	let requests = 0;
	for (const [scenario, steps] of Object.entries(schedules))
		for (const arm of ["baseline", "default"]) {
			const sessionId = randomUUID();
			const frames = history(sessionId, steps, arm === "baseline");
			let warmReads: number | undefined;
			try {
				for (const [index, context] of frames.entries()) {
					if (++requests > 22 || spent + allowance > budgetUsd) throw new Error("Probe limit reached");
					let prefixHash: string | undefined;
					let fallback = false;
					const options: SimpleStreamOptions = {
						apiKey,
						sessionId,
						maxTokens: OUTPUT_LIMIT,
						maxRetries: 0,
						transport: "sse",
						cacheRetention: "short",
						signal: AbortSignal.timeout(60000),
						onPayload(raw) {
							const body = raw as {
								tools?: unknown[];
								input?: unknown[];
								system?: unknown;
								max_output_tokens?: number;
							};
							// The subscription adapter normally omits the cap. Fail closed on routes rejecting it.
							if (provider === "openai-codex") body.max_output_tokens = OUTPUT_LIMIT;
							prefixHash = digest([body.tools ?? [], body.input?.[0] ?? body.system]);
							fallback = arm === "default" && body.tools?.length !== tools.length;
						},
						onProviderPrefixRejected: () => {
							fallback = true;
							return () => false;
						},
					};
					const start = performance.now();
					const stream =
						model.api === "anthropic-messages"
							? streamSimpleAnthropic(model, context, options)
							: model.api === "openai-codex-responses"
								? streamSimpleOpenAICodexResponses(model, context, options)
								: streamSimpleOpenAIResponses(model, context, options);
					const reply = await stream.result();
					const usage = reply.usage;
					const warm = index > 0 && steps[index] === steps[index - 1];
					const complete = reply.stopReason === "stop" && usage.availability === "complete";
					if (warm && complete) warmReads = usage.cacheRead;
					const score = complete ? scoreProbe(model, usage, warmReads) : { status: "unmeasured" as const };
					record({
						arm,
						scenario,
						index,
						mode: steps[index],
						warm,
						sessionHash: digest(sessionId),
						prefixHash,
						transport: "sse",
						fallback,
						elapsedMs: Math.round(performance.now() - start),
						...score,
					});
					if (fallback || !("usd" in score) || score.usd === undefined || usage.output > OUTPUT_LIMIT)
						throw new Error("Incomplete measurement");
					spent += score.usd;
				}
			} finally {
				cleanupSessionResources(sessionId);
			}
		}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const [flag, provider, budget, ...extra] = process.argv.slice(2);
	if (
		flag !== "--live" ||
		extra.length ||
		!budget ||
		!(provider === "openai" || provider === "openai-codex" || provider === "anthropic")
	) {
		console.error(
			"Usage: VOLT_PROBE_API_KEY=... node test/sdk-plan-cache-probe.ts --live <openai|openai-codex|anthropic> <budget-usd>",
		);
		process.exitCode = 2;
	} else {
		try {
			await runProbe(provider, process.env.VOLT_PROBE_API_KEY ?? "", Number(budget), (row) =>
				console.log(JSON.stringify(row)),
			);
		} catch {
			console.error("Probe stopped: unmeasured or incomplete. Check authorization, limits and provider support.");
			process.exitCode = 1;
		}
	}
}
