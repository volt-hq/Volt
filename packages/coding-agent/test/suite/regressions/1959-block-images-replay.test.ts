// Regression: https://github.com/volt-hq/Volt/issues/1959
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AssistantMessage,
	type Context,
	createFauxProvider,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type ImageContent,
	type Usage,
} from "@hansjm10/volt-ai";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createLoopbackClient } from "../../../src/client/protocol-client.ts";
import {
	PROMPT_CACHE_REFRESH_ENTRY_TYPE,
	PROMPT_CACHE_REFRESH_LEAD_MS,
} from "../../../src/core/prompt-cache-keepalive.ts";
import type { PromptCacheStatus } from "../../../src/core/prompt-cache-status.ts";
import { createAgentSession } from "../../../src/core/sdk.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { watchConversationSettings } from "../../../src/daemon/worker/settings-watcher.ts";
import { readRecords } from "../../utilities/prompt-cache-audit.ts";
import { createTuiHarness } from "../tui-harness.ts";

const image: ImageContent = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==",
};
const placeholder = fauxText("Image reading is disabled.");
const refreshUsage: Usage = {
	availability: "complete",
	input: 2,
	output: 0,
	cacheRead: 1000,
	cacheWrite: 0,
	totalTokens: 1002,
	cost: { input: 0, output: 0, cacheRead: 0.25, cacheWrite: 0, total: 0.25 },
};

function expectNoImages(context: Context) {
	for (const message of context.messages) {
		if (Array.isArray(message.content))
			expect(message.content).not.toContainEqual(expect.objectContaining({ type: "image" }));
	}
	expect(JSON.stringify(context)).not.toContain(image.data);
}

async function start(tuiMode: "regular" | "fullscreen", projectBlockImages?: boolean, onBoundary?: () => void) {
	const globalSettings = {
		images: { blockImages: false },
		codeMode: { enabled: true },
		promptCache: { keepAliveIdleMinutes: 15 },
		compaction: { keepRecentTokens: 1 },
		retry: { enabled: true, maxRetries: 1, baseDelayMs: 0 },
	};
	const harness = await createTuiHarness({
		globalSettings,
		extension(volt) {
			if (onBoundary) volt.on("request_boundary", onBoundary);
		},
		models: [{ id: "probe", input: ["text", "image"], contextWindow: 128_000 }],
		startup: {
			seed: async (writer) => {
				await writer.appendSessionInfo("Replay");
			},
		},
		beforeCreate(manager) {
			if (projectBlockImages === undefined) return;
			const dir = join(manager.getCwd(), ".volt");
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "settings.json"), JSON.stringify({ images: { blockImages: projectBlockImages } }));
		},
	});
	onTestFinished(() => harness.cleanup());
	writeFileSync(join(harness.tempDir, "probe.png"), Buffer.from(image.data, "base64"));
	const tui = await harness.startMode({ tuiMode });
	return { harness, tui, session: harness.startup.session, client: tui.store.client, globalSettings };
}

const read = () => fauxToolCall("read", { path: "probe.png" });

const replayCases = [
	{ source: "attachment", change: "file" },
	{ source: "read", change: "file" },
	{ source: "run_code", change: "file" },
	{ source: "attachment", change: "conversation" },
	{ source: "read", change: "conversation" },
	{ source: "run_code", change: "conversation" },
	{ source: "text", change: "file" },
	{ source: "already filtered", change: "file" },
	{ source: "permitted by project", change: "conversation" },
] as const;

describe.each(["regular", "fullscreen"] as const)("Block images on replay in %s mode", (tuiMode) => {
	async function startReplay(project?: boolean, onBoundary?: () => void) {
		vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["Date", "setTimeout", "clearTimeout"] });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const fixture = await start(tuiMode, project, onBoundary);
		const { harness, session } = fixture;
		const refreshes: Context[] = [];
		const faux = createFauxProvider({
			api: harness.faux.api,
			models: [
				{
					id: "probe",
					input: ["text", "image"],
					cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
					promptCache: { modes: ["explicit"], retention: { short: { ttlSeconds: 300 } }, refreshesOnHit: true },
				},
			],
			refreshPromptCache(context) {
				refreshes.push(context);
				return { status: "refreshed", usage: refreshUsage };
			},
		});
		// The harness's extension only registers streamSimple. Even a rebuild that publishes no
		// model change replaces the client provider, so restore the same queues and refresh hook.
		const registry = session.modelRegistry;
		const rebuild = registry.refresh.bind(registry);
		const spy = vi.spyOn(registry, "refresh").mockImplementation(() => {
			rebuild();
			registry.client.registerProvider(faux);
		});
		onTestFinished(() => spy.mockRestore());
		registry.client.registerProvider(faux);
		await session.setModel(faux.getModel(), { persistDefault: false });
		return { ...fixture, faux, refreshes, registry };
	}

	it("never renews an undispatched image prefix after blocking at request_boundary and unblocking before idle refresh", async () => {
		let first = true;
		const { session, client, faux, refreshes, registry } = await startReplay(undefined, () => {
			if (!first) return;
			first = false;
			session.settingsManager.setBlockImages(true);
		});
		const requests: Context[] = [];
		const capture = (context: Context) => {
			requests.push(context);
			return fauxAssistantMessage("Seen");
		};
		faux.setResponses([capture, capture]);
		await client.promptAndWait("Inspect", { images: [image] });
		expectNoImages(requests[0]!);
		expect(requests[0]?.messages.at(-1)?.content).toEqual([fauxText("Inspect"), placeholder]);
		expect(session.messages).toContainEqual(expect.objectContaining({ content: [fauxText("Inspect"), image] }));
		const before = session.getPromptCacheStatus();
		if (before?.kind !== "retained" || !before.expiresAt) throw new Error("Expected a retained prefix");
		const stats = session.getSessionStats();
		session.settingsManager.setBlockImages(false);
		expect(await client.query("settings")).toMatchObject({ blockImages: false });
		expect(registry.client.supportsPromptCacheRefresh(session.model!)).toBe(true);
		await vi.advanceTimersByTimeAsync(before.expiresAt - PROMPT_CACHE_REFRESH_LEAD_MS - Date.now() + 1000);
		expect(refreshes).toHaveLength(0);
		expect(faux.state.callCount).toBe(1);
		expect(session.getPromptCacheStatus()).toEqual(before);
		expect(before).not.toHaveProperty("keepAliveUntil");
		expect(session.getSessionStats()).toMatchObject({ tokens: stats.tokens, cost: stats.cost });

		// Only the mismatched request is ineligible. A later turn can send and renew the original image.
		await client.promptAndWait("Again");
		expect(requests[1]?.messages).toContainEqual(expect.objectContaining({ content: [fauxText("Inspect"), image] }));
		await vi.advanceTimersByTimeAsync(241_000);
		expect(refreshes.map((context) => context.messages)).toEqual([requests[1]?.messages]);
	});

	it.each(replayCases)("checks the idle $source prefix after a $change change", async ({ source, change }) => {
		const project = source === "permitted by project" ? false : source === "already filtered" ? true : undefined;
		const { harness, session, client, globalSettings, faux, refreshes, registry } = await startReplay(project);
		const call =
			source === "read"
				? read()
				: source === "run_code"
					? fauxToolCall("run_code", {
							description: "Show probe",
							code: 'image(await tools.read({ path: "probe.png" }))',
						})
					: undefined;
		const requests: Context[] = [];
		faux.setResponses([
			...(call ? [fauxAssistantMessage(call, { stopReason: "toolUse" })] : []),
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("Seen");
			},
		]);
		await client.prompt("Inspect", call || source === "text" ? {} : { images: [image] });
		await client.waitForIdle();
		expect(requests).toHaveLength(1);
		const original = requests[0]!;
		const prefix = structuredClone(original.messages);
		const result = prefix.findLast((m) =>
			call ? m.role === "toolResult" && m.toolCallId === call.id : m.role === "user",
		);
		if (source === "text" || source === "already filtered") {
			expectNoImages(original);
			if (source === "already filtered") expect(result?.content).toContainEqual(placeholder);
		} else {
			expect(result?.content).toContainEqual(image);
		}
		const before = session.getPromptCacheStatus();
		if (before?.kind !== "retained" || !before.expiresAt) throw new Error("Expected a retained prefix");
		expect(before.keepAliveUntil).toBeGreaterThan(before.expiresAt);
		const stats = session.getSessionStats();
		const events: (PromptCacheStatus | null)[] = [];
		session.subscribe((event) => {
			if (event.type === "prompt_cache_changed") events.push(event.promptCache);
		});
		const changed = Promise.withResolvers<void>();
		const stop = watchConversationSettings(
			harness.startup,
			(catalog) => {
				if (catalog === "settings" && session.settingsManager.getGlobalEffectiveSettings().images?.blockImages)
					changed.resolve();
			},
			() => true,
		);
		onTestFinished(stop);
		if (change === "file") {
			writeFileSync(
				join(harness.tempDir, "settings.json"),
				JSON.stringify({ ...globalSettings, images: { blockImages: true } }),
			);
		} else {
			const other = await createLoopbackClient(harness.host, await harness.openStartup());
			onTestFinished(() => other.stop());
			await other.intent("set_settings", { blockImages: true });
		}
		await changed.promise;
		expect(await client.query("settings")).toMatchObject({ blockImages: project ?? true });
		await client.query("models"); // Rebuild even on platforms where a settings write isn't a rename.
		expect(registry.client.supportsPromptCacheRefresh(session.model!)).toBe(true);
		expect(registry.client.getProvider(session.model!.api)?.refreshPromptCache).toBe(faux.refreshPromptCache);
		expect(session.getPromptCacheStatus()).toEqual(before);
		expect(faux.state.refreshCount).toBe(0);
		const deadline = before.expiresAt - PROMPT_CACHE_REFRESH_LEAD_MS;
		await vi.advanceTimersByTimeAsync(deadline - Date.now() + 1000);

		const skip = source === "attachment" || source === "read" || source === "run_code";
		expect(refreshes.map((context) => context.messages)).toEqual(skip ? [] : [prefix]);
		expect(faux.state).toEqual({ callCount: call ? 2 : 1, simpleCallCount: 0, refreshCount: skip ? 0 : 1 });
		expect(original.messages).toEqual(prefix);
		if (source !== "text") {
			const stored = session.sessionManager
				.getEntries()
				.flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
			expect(stored).toContainEqual(expect.objectContaining({ content: expect.arrayContaining([image]) }));
		}
		// The refresh publishes its status before the persistent session finishes the append.
		await expect
			.poll(() =>
				session.sessionManager
					.getEntries()
					.filter((entry) => entry.type === "custom" && entry.customType === PROMPT_CACHE_REFRESH_ENTRY_TYPE),
			)
			.toMatchObject(skip ? [] : [{ data: { reason: "idle", usage: refreshUsage } }]);
		const after = session.getPromptCacheStatus();
		const { tokens, cost } = session.getSessionStats();
		if (skip) {
			const { keepAliveUntil: _, ...unchanged } = before;
			expect(after).toEqual(unchanged);
			expect(events).toEqual([unchanged]);
			expect(tokens).toEqual(stats.tokens);
			expect(cost).toBe(stats.cost);
		} else {
			expect(after).toMatchObject({ lastRequestAt: deadline, expiresAt: deadline + 300_000 });
			expect(events).toEqual([after]);
			expect(tokens).toEqual({
				...stats.tokens,
				input: stats.tokens.input + 2,
				cacheRead: stats.tokens.cacheRead + 1000,
				total: stats.tokens.total + 1002,
			});
			expect(cost).toBe(stats.cost + 0.25);
		}
		stop();
		await harness.host.dispose(); // Flush the audit before the harness removes its directory.
		expect(readRecords(harness.tempDir).filter((record) => record.kind === "refresh")).toMatchObject([
			{ reason: "idle", outcome: skip ? "unsupported" : "refreshed" },
		]);
	});

	it.each(["correction", "retry"])("blocks a native goal summary %s after the preceding dispatch", async (phase) => {
		const { harness, session, tui, client } = await start(tuiMode);
		const held = Promise.withResolvers<AbortSignal | undefined>();
		const release = Promise.withResolvers<void>();
		const summaries: Context[] = [];
		const pauseAt = phase === "correction" ? 1 : 2;
		function summary(response: AssistantMessage): FauxResponseStep {
			return async (context, options) => {
				summaries.push(context);
				if (summaries.length === pauseAt) {
					held.resolve(options?.signal);
					await release.promise;
				}
				return response;
			};
		}
		const resumed: Context[] = [];
		harness.faux.setResponses([
			fauxAssistantMessage(
				fauxToolCall("update_goal", {
					add: ["Picture verified"],
					update: [{ id: "1", status: "done", note: "Checked probe.png" }],
					finish: true,
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(read(), { stopReason: "toolUse", usage: usage(110_000) }),
			summary(
				fauxAssistantMessage(fauxToolCall("read", { path: "again.png" }), {
					stopReason: "toolUse",
					usage: usage(1),
				}),
			),
			(context) => {
				resumed.push(context);
				return fauxAssistantMessage(fauxToolCall("report_goal_gaps", { gaps: [] }), {
					stopReason: "toolUse",
					usage: usage(8),
				});
			},
			fauxAssistantMessage("Done"),
		]);
		harness.faux.setSimpleResponses([
			summary(
				fauxAssistantMessage("", {
					stopReason: "error",
					error: { kind: "overloaded", retryable: true, message: "Busy" },
					usage: usage(2),
				}),
			),
			summary(fauxAssistantMessage("Verified the picture", { usage: usage(4) })),
		]);
		await tui.submit("/goal Verify the picture");
		const signal = await held.promise;
		const sent = summaries.map((context) => structuredClone(context.messages));
		try {
			expect(summaries[0]?.tools?.map((tool) => tool.name)).toContain("report_goal_gaps");
			for (const messages of sent) {
				expect(messages.find((m) => m.role === "toolResult" && m.toolName === "read")?.content).toContainEqual(
					image,
				);
			}
			await client.intent("set_settings", { blockImages: true });
			expect(await client.query("settings")).toMatchObject({ blockImages: true });
			expect(signal?.aborted).toBe(false);
		} finally {
			release.resolve();
		}
		await client.waitForIdle();
		expect(summaries).toHaveLength(3);
		expect(summaries.slice(0, pauseAt).map((context) => context.messages)).toEqual(sent);
		for (const context of summaries.slice(1)) expect(context.tools).toBeUndefined();
		for (const context of summaries.slice(pauseAt)) {
			expectNoImages(context);
			expect(context.messages.find((m) => m.role === "toolResult" && m.toolName === "read")?.content).toContainEqual(
				placeholder,
			);
		}
		expect(resumed[0]?.tools?.map((tool) => tool.name)).toContain("report_goal_gaps");
		expect(JSON.stringify(resumed[0]?.messages)).toContain("Verified the picture");
		expectNoImages(resumed[0]!);
		expect(session.planningState.goal?.status).toBe("complete");
		const finish = session.messages.find((m) => m.role === "toolResult" && m.toolName === "update_goal");
		expect(finish).toMatchObject({
			isError: false,
			details: { check: { input: 110_015, output: 5, cacheRead: 0, cacheWrite: 0, cost: 5 } },
		});
		expect(harness.faux.state).toMatchObject({ callCount: 5, simpleCallCount: 2 });
	});

	it("collapses only adjacent images, keeps stored bytes and sends them again when allowed", async () => {
		const { harness, session, client } = await start(tuiMode);
		const before = fauxText("Before");
		const between = fauxText("Between");
		const after = fauxText("After");
		const content = [before, image, image, between, image, after];
		await session.sessionWriter.appendMessage({ role: "user", content, timestamp: Date.now() });
		const requests: Context[] = [];
		const capture = (context: Context) => {
			requests.push(context);
			return fauxAssistantMessage("Done");
		};
		harness.faux.setResponses([capture, capture]);
		await client.intent("set_settings", { blockImages: true });
		await client.promptAndWait("Blocked", { images: [image, image] });
		expectNoImages(requests[0]!);
		expect(requests[0]?.messages.filter((m) => m.role === "user").map((m) => m.content)).toEqual([
			[before, placeholder, between, placeholder, after],
			[fauxText("Blocked"), placeholder],
		]);
		await client.intent("set_settings", { blockImages: false });
		await client.promptAndWait("Allowed", { images: [image] });
		expect(requests[1]?.messages.filter((m) => m.role === "user").map((m) => m.content)).toEqual([
			content,
			[fauxText("Blocked"), image, image],
			[fauxText("Allowed"), image],
		]);
	});
});

function usage(input: number): Usage {
	return {
		availability: "complete",
		input,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + 1,
		cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
	};
}

it("applies Block images after waiting for inference accounting", async () => {
	const harness = await createTuiHarness();
	onTestFinished(() => harness.cleanup());
	const { modelRegistry, settingsManager, model } = harness.startup.session;
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { session } = await createAgentSession({
		cwd: harness.tempDir,
		agentDir: harness.tempDir,
		modelRegistry,
		settingsManager,
		model,
		sessionManager: SessionManager.inMemory(harness.tempDir),
		disableMcp: true,
		async inferenceAccounting() {
			started.resolve();
			await release.promise;
			return { async observe() {} };
		},
	});
	onTestFinished(async () => {
		session.dispose();
		await session.waitForClosed();
	});
	await session.setSessionName("Accounted");
	const requests: Context[] = [];
	harness.faux.setResponses([
		(context) => {
			requests.push(context);
			return fauxAssistantMessage("Done");
		},
	]);
	const prompt = session.prompt("Inspect", { images: [image] });
	await started.promise;
	settingsManager.setBlockImages(true);
	release.resolve();
	await prompt;
	expect(requests).toHaveLength(1);
	expectNoImages(requests[0]!);
	expect(requests[0]?.messages.at(-1)?.content).toContainEqual(placeholder);
});
