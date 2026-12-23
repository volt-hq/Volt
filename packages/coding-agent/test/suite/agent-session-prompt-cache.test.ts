import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, AssistantMessageDiagnostic, Usage } from "@hansjm10/volt-ai";
import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { feedLiveState } from "../../src/core/host/live-feed.ts";
import { PROMPT_CACHE_AUDIT_DIRECTORY } from "../../src/core/prompt-cache-audit.ts";
import { createLiveRecorder } from "../utilities/live-recorder.ts";
import { readRecords } from "../utilities/prompt-cache-audit.ts";
import { createHarness, type Harness, type HarnessOptions } from "./harness.ts";

function lastAssistant(harness: Harness): AssistantMessage {
	const message = harness.session.messages.findLast(
		(candidate): candidate is AssistantMessage => candidate.role === "assistant",
	);
	if (!message) throw new Error("expected an assistant message");
	return message;
}

/** Reload rebuilds the model registry, which unregisters the harness's faux provider; register it again. */
async function reload(harness: Harness): Promise<void> {
	await harness.session.reload();
	harness.session.modelRegistry.client.registerProvider(harness.faux);
}

describe("AgentSession prompt cache status", () => {
	const harnesses: Harness[] = [];

	afterEach(async () => {
		while (harnesses.length > 0) {
			await harnesses.pop()?.cleanup();
		}
	});

	it("publishes the latest request after a turn settles and serves it as the live prompt cache value", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		feedLiveState(harness.session);
		expect(harness.session.getPromptCacheStatus()).toBeUndefined();
		expect(harness.session.liveState.get("prompt_cache")).toEqual({ kind: "prompt_cache", promptCache: null });

		harness.setResponses([fauxAssistantMessage("hello")]);
		await harness.session.prompt("hi");
		await harness.session.waitForIdle();

		// The faux provider caches implicitly without a published retention window.
		const expected = { kind: "retained", lastRequestAt: lastAssistant(harness).timestamp };
		expect(harness.session.getPromptCacheStatus()).toEqual(expected);
		expect(harness.eventsOfType("prompt_cache_changed").map((event) => event.promptCache)).toEqual([expected]);
		expect(harness.session.liveState.get("prompt_cache")).toEqual({ kind: "prompt_cache", promptCache: expected });
	});

	const retentionModels = [
		{
			id: "cached",
			promptCache: {
				modes: ["explicit" as const],
				retention: { short: { ttlSeconds: 300 }, long: { ttlSeconds: 3600 } },
			},
		},
	];

	it("keeps each request's documented window when promptCache.retention changes on reload", async () => {
		const harness = await createHarness({ models: retentionModels });
		harnesses.push(harness);
		harness.setResponses([
			() => fauxAssistantMessage("one"),
			() => fauxAssistantMessage("two"),
			() => fauxAssistantMessage("three"),
		]);
		await harness.session.prompt("a");
		await harness.session.waitForIdle();
		const shortRequestAt = lastAssistant(harness).timestamp;
		const shortRetained = {
			kind: "retained",
			lastRequestAt: shortRequestAt,
			expiresAt: shortRequestAt + 300_000,
		};
		expect(harness.session.getPromptCacheStatus()).toEqual(shortRetained);

		// The request already sent asked the provider for the short window; a longer setting cannot extend it.
		harness.settingsManager.applyOverrides({ promptCache: { retention: "long" } });
		await reload(harness);
		expect(harness.session.getPromptCacheStatus()).toEqual(shortRetained);

		await harness.session.prompt("b");
		await harness.session.waitForIdle();
		const longRequestAt = lastAssistant(harness).timestamp;
		const longRetained = {
			kind: "retained",
			lastRequestAt: longRequestAt,
			expiresAt: longRequestAt + 3_600_000,
		};
		expect(harness.session.getPromptCacheStatus()).toEqual(longRetained);
		expect(harness.eventsOfType("prompt_cache_changed").at(-1)?.promptCache).toEqual(longRetained);

		// The request already sent asked for the long window and keeps it after a shorter setting.
		harness.settingsManager.applyOverrides({ promptCache: { retention: "short" } });
		await reload(harness);
		expect(harness.session.getPromptCacheStatus()).toEqual(longRetained);

		await harness.session.prompt("c");
		await harness.session.waitForIdle();
		const renewedAt = lastAssistant(harness).timestamp;
		expect(harness.session.getPromptCacheStatus()).toEqual({
			kind: "retained",
			lastRequestAt: renewedAt,
			expiresAt: renewedAt + 300_000,
		});
	});

	it("applies the current promptCache.retention to requests from before the session opened", async () => {
		const requestAt = Date.now() - 10_000;
		const harness = await createHarness({
			models: retentionModels,
			seed: (seed) => seed.user("hi").assistant("hello", { timestamp: requestAt, usage: { input: 1000 } }),
		});
		harnesses.push(harness);
		expect(harness.session.getPromptCacheStatus()).toEqual({
			kind: "retained",
			lastRequestAt: requestAt,
			expiresAt: requestAt + 300_000,
		});

		harness.settingsManager.applyOverrides({ promptCache: { retention: "long" } });
		await reload(harness);

		const longRetained = { kind: "retained", lastRequestAt: requestAt, expiresAt: requestAt + 3_600_000 };
		expect(harness.session.getPromptCacheStatus()).toEqual(longRetained);
		expect(harness.eventsOfType("prompt_cache_changed").at(-1)?.promptCache).toEqual(longRetained);
	});

	it("reports a cold cache after switching to a model without prior requests", async () => {
		const harness = await createHarness({
			models: [
				{ id: "faux-a", name: "Faux A" },
				{ id: "faux-b", name: "Faux B" },
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("hello")]);
		await harness.session.prompt("hi");
		await harness.session.waitForIdle();

		await harness.session.setModel(harness.getModel("faux-b")!);

		expect(harness.session.getPromptCacheStatus()).toEqual({ kind: "model_changed" });
		expect(harness.eventsOfType("prompt_cache_changed").at(-1)?.promptCache).toEqual({ kind: "model_changed" });
	});
});

describe("cache-read flatline", () => {
	const harnesses: Harness[] = [];
	const directories: string[] = [];

	afterEach(async () => {
		vi.unstubAllEnvs();
		for (const harness of harnesses.splice(0)) await harness.cleanup();
		for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
	});

	const PROMPT = "a private question";
	const RESPONSE = "a private answer";
	const CACHE_READ = 9_728;
	/** Uncached tokens of a baseline request and of the five flat requests after it: exactly 50,000 over the five. */
	const BASELINE = 1_000;
	const FLAT = [8_000, 9_000, 10_000, 11_000, 12_000];
	/** A second series whose context keeps growing after the first: 80,000 over the five. */
	const LATER_BASELINE = 13_000;
	const LATER_FLAT = [14_000, 15_000, 16_000, 17_000, 18_000];

	async function start(
		options: HarnessOptions = {},
	): Promise<{ harness: Harness; notices: () => Array<[string, string]> }> {
		const harness = await createHarness({
			// Large enough that automatic compaction stays out of the series.
			models: [
				{ id: "faux-a", contextWindow: 1_000_000 },
				{ id: "faux-b", contextWindow: 1_000_000 },
			],
			...options,
		});
		harnesses.push(harness);
		feedLiveState(harness.session);
		const live = createLiveRecorder();
		harness.session.liveState.attach("client", live);
		return { harness, notices: () => live.notices() };
	}

	function usageOf(tokens: Partial<Usage>): Usage {
		const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...tokens };
		return {
			availability: "complete",
			...usage,
			totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
	}

	/** Run one prompt, answered by one request that reports `tokens`, until the session is idle. */
	async function request(
		harness: Harness,
		tokens: Partial<Usage>,
		message: Partial<AssistantMessage> = {},
	): Promise<void> {
		harness.setResponses([() => ({ ...fauxAssistantMessage(RESPONSE, { usage: usageOf(tokens) }), ...message })]);
		await harness.session.prompt(PROMPT);
		await harness.session.waitForIdle();
	}

	/** One request per uncached input, each reading the same tokens from the cache. */
	async function requests(harness: Harness, inputs: readonly number[], cacheRead = CACHE_READ): Promise<void> {
		for (const input of inputs) await request(harness, { input, cacheRead });
	}

	/** A Codex request record as the provider leaves it without VOLT_CODEX_REQUEST_DIAGNOSTICS. */
	function codexRequest(continuationReason: string): AssistantMessageDiagnostic {
		return {
			type: "codex_request",
			timestamp: Date.now(),
			details: { transport: "websocket", continuationReason, connectionReused: true },
		};
	}

	function ownAgentDir(): string {
		const directory = mkdtempSync(join(tmpdir(), "volt-flatline-"));
		directories.push(directory);
		return directory;
	}

	async function close(harness: Harness): Promise<void> {
		harnesses.splice(harnesses.indexOf(harness), 1);
		await harness.cleanup();
	}

	it("warns once, on the fifth flat request that brings the uncached tokens to 50,000", async () => {
		const { harness, notices } = await start();
		await requests(harness, [BASELINE, ...FLAT.slice(0, 4)]);
		expect(notices()).toEqual([]);

		await requests(harness, FLAT.slice(4));
		expect(notices()).toHaveLength(1);

		await requests(harness, [13_000, 14_000]);
		expect(notices()).toHaveLength(1);
		expect(harness.eventsOfType("prompt_cache_flatline")).toHaveLength(1);
	});

	it("waits for both limits", async () => {
		const few = await start();
		await requests(few.harness, [BASELINE, 12_000, 13_000, 14_000, 15_000]);
		expect(few.notices()).toEqual([]);

		const small = await start();
		await requests(small.harness, [BASELINE, 5_000, 6_000, 7_000, 8_000, 9_000]);
		expect(small.notices()).toEqual([]);
		await requests(small.harness, [15_000]);
		expect(small.notices()).toEqual([
			["warning", expect.stringContaining("the 6 requests sent 50,000 tokens uncached")],
		]);
	});

	it("counts cache writes as uncached, and their one-hour share once", async () => {
		const { harness, notices } = await start();
		const write = (cacheWrite: number) =>
			request(harness, { cacheRead: CACHE_READ, cacheWrite, cacheWrite1h: cacheWrite });
		for (const tokens of [BASELINE, ...FLAT.slice(0, 4)]) await write(tokens);
		expect(notices()).toEqual([]);

		await write(12_000);
		expect(notices()).toEqual([["warning", expect.stringContaining("the 5 requests sent 50,000 tokens uncached")]]);
	});

	interface RestartCase {
		event: string;
		options?: HarnessOptions;
		cacheRead?: number;
		restart?: (harness: Harness) => Promise<unknown>;
	}
	const restarts: RestartCase[] = [
		{ event: "cache reads grow", cacheRead: 12_000 },
		{
			event: "a compaction",
			options: {
				extensionFactories: [
					(volt) => {
						volt.on("session_before_compact", async ({ preparation }) => ({
							compaction: {
								summary: "summary",
								firstKeptEntryId: preparation.firstKeptEntryId,
								tokensBefore: preparation.tokensBefore,
								details: {},
							},
						}));
					},
				],
			},
			restart: (harness) => harness.session.compact(),
		},
		{
			// No request runs on the other model, so only the model changes can start the streak over.
			event: "a model change and back",
			restart: async (harness) => {
				await harness.session.setModel(harness.getModel("faux-b")!);
				await harness.session.setModel(harness.getModel("faux-a")!);
			},
		},
		{
			event: "a branch change",
			restart: async (harness) => {
				const firstResponse = harness.sessionManager
					.getEntries()
					.find((entry) => entry.type === "message" && entry.message.role === "assistant");
				await harness.session.navigateTree(firstResponse!.id);
			},
		},
	];
	it.each(restarts)("starts over after $event", async ({ options, cacheRead = CACHE_READ, restart }) => {
		const { harness, notices } = await start(options);
		await requests(harness, [BASELINE, ...FLAT]);
		expect(notices()).toHaveLength(1);

		await restart?.(harness);
		await requests(harness, [LATER_BASELINE, ...LATER_FLAT.slice(0, 4)], cacheRead);
		expect(notices()).toHaveLength(1);

		await requests(harness, LATER_FLAT.slice(4), cacheRead);
		expect(notices()).toHaveLength(2);
		expect(harness.eventsOfType("prompt_cache_flatline").at(-1)).toEqual({
			type: "prompt_cache_flatline",
			requests: 5,
			uncachedTokens: 80_000,
			cacheRead,
		});
	});

	it("never warns for a model whose provider reported no cache read", async () => {
		const { harness, notices } = await start();
		await requests(harness, [BASELINE, ...FLAT], 0);

		await harness.session.setModel(harness.getModel("faux-b")!);
		await requests(harness, [BASELINE]);
		await harness.session.setModel(harness.getModel("faux-a")!);
		await requests(harness, [LATER_BASELINE, ...LATER_FLAT], 0);

		expect(notices()).toEqual([]);
	});

	it("says what was seen", async () => {
		const { harness, notices } = await start();
		await requests(harness, [BASELINE, ...FLAT]);

		expect(notices()).toEqual([
			[
				"warning",
				"Prompt cache reads have not grown for 5 requests while the context did: the last request read 9,728 tokens from the cache, and the 5 requests sent 50,000 tokens uncached.",
			],
		]);
		expect(harness.eventsOfType("prompt_cache_flatline")).toStrictEqual([
			{ type: "prompt_cache_flatline", requests: 5, uncachedTokens: 50_000, cacheRead: 9_728 },
		]);
	});

	it("names the continuation reason of the last Codex request", async () => {
		const { harness, notices } = await start();
		const reasons = [
			["no_previous_response"],
			["eligible"],
			["input_prefix_changed"],
			["eligible"],
			["input_prefix_changed"],
			["input_shorter", "non_input_changed"],
		];
		for (const [index, input] of [BASELINE, ...FLAT].entries()) {
			const diagnostics = reasons[index]!.map(codexRequest);
			await request(harness, { input, cacheRead: CACHE_READ }, { diagnostics });
		}

		expect(notices()).toEqual([
			[
				"warning",
				"Prompt cache reads have not grown for 5 requests while the context did: the last request read 9,728 tokens from the cache, and the 5 requests sent 50,000 tokens uncached. Last Codex continuation: non_input_changed.",
			],
		]);
		expect(harness.eventsOfType("prompt_cache_flatline")).toStrictEqual([
			{
				type: "prompt_cache_flatline",
				requests: 5,
				uncachedTokens: 50_000,
				cacheRead: 9_728,
				continuationReason: "non_input_changed",
			},
		]);
	});

	it("audits one flatline record without prompt or response text", async () => {
		const agentDir = ownAgentDir();
		const { harness } = await start({ agentDir });
		for (const input of [BASELINE, ...FLAT, 13_000]) {
			await request(harness, { input, cacheRead: CACHE_READ }, { diagnostics: [codexRequest("non_input_changed")] });
		}
		await close(harness);

		const records = readRecords(agentDir);
		expect(records.filter((record) => record.kind === "flatline")).toEqual([
			expect.objectContaining({
				provider: "faux",
				model: "faux-a",
				requests: 5,
				uncachedTokens: 50_000,
				cacheRead: 9_728,
				continuationReason: "non_input_changed",
			}),
		]);
		expect(JSON.stringify(records)).not.toContain(PROMPT);
		expect(JSON.stringify(records)).not.toContain(RESPONSE);
	});

	it("warns with the audit turned off", async () => {
		vi.stubEnv("VOLT_PROMPT_CACHE_AUDIT", "0");
		const agentDir = ownAgentDir();
		const { harness, notices } = await start({ agentDir });
		await requests(harness, [BASELINE, ...FLAT]);
		expect(notices()).toHaveLength(1);
		await close(harness);

		expect(existsSync(join(agentDir, PROMPT_CACHE_AUDIT_DIRECTORY))).toBe(false);
	});

	it("passes over a failed request without usage", async () => {
		const { harness, notices } = await start({ settings: { retry: { enabled: false } } });
		await requests(harness, [BASELINE, ...FLAT.slice(0, 3)]);
		await request(
			harness,
			{},
			{ stopReason: "error", error: { kind: "unknown", retryable: false, message: "stream failed" } },
		);
		await requests(harness, FLAT.slice(3, 4));
		expect(notices()).toEqual([]);

		await requests(harness, FLAT.slice(4));
		expect(notices()).toEqual([["warning", expect.stringContaining("the 5 requests sent 50,000 tokens uncached")]]);
	});

	it("starts over from a request whose context did not grow", async () => {
		const { harness, notices } = await start();
		await requests(harness, [BASELINE, ...FLAT.slice(0, 4)]);
		// As large as the request before it: the baseline of the next streak.
		await requests(harness, [11_000, 12_000, 13_000, 14_000, 15_000]);
		expect(notices()).toEqual([]);

		await requests(harness, [16_000]);
		expect(notices()).toEqual([["warning", expect.stringContaining("the 5 requests sent 70,000 tokens uncached")]]);
	});

	it("does not count requests from before the conversation was opened", async () => {
		const { harness, notices } = await start({
			seed: (seed) => {
				for (const input of [BASELINE, ...FLAT.slice(0, 4)]) {
					seed.user(PROMPT).assistant(RESPONSE, { usage: { input, cacheRead: CACHE_READ } });
				}
			},
		});
		await requests(harness, [LATER_BASELINE, ...LATER_FLAT.slice(0, 4)]);
		expect(notices()).toEqual([]);

		await requests(harness, LATER_FLAT.slice(4));
		expect(notices()).toEqual([["warning", expect.stringContaining("the 5 requests sent 80,000 tokens uncached")]]);
	});

	it("does not take a cache read from before the conversation was opened as reported", async () => {
		const { harness, notices } = await start({
			seed: (seed) => seed.user(PROMPT).assistant(RESPONSE, { usage: { input: 1_000, cacheRead: CACHE_READ } }),
		});
		await requests(harness, [LATER_BASELINE, ...LATER_FLAT], 0);
		expect(notices()).toEqual([]);
	});
});
