/**
 * The live feed: what a conversation's session sets in its live state, and
 * the streaming state the committed entries end.
 */

import { fauxAssistantMessage, fauxText, fauxToolCall, type JsonObject } from "@hansjm10/volt-ai";
import type { LiveItem } from "@hansjm10/volt-protocol";
import { emptyLiveFold, foldLiveItems, HOST_NOTICE_SOURCE, liveStreamingItems } from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "../../src/core/agent-session.ts";
import { feedLiveState } from "../../src/core/host/live-feed.ts";
import type { LiveUpdate } from "../../src/core/host/live-state.ts";
import { intentRegistry, intentStateOf, LOCAL_INTENT_PROFILE } from "../../src/core/protocol/intents/index.ts";
import { liveIntentAvailability } from "../../src/core/protocol/intents/state.ts";
import { localProfile } from "../../src/core/protocol/profiles.ts";
import { conversationProjectionSource, projectEntry } from "../../src/core/protocol/projection/entries.ts";
import { PRESENTATION_COALESCE_MS } from "../../src/core/ui/presentation-state.ts";
import { createHarness, type Harness } from "../suite/harness.ts";

describe("live feed", () => {
	const harnesses: Harness[] = [];
	afterEach(async () => {
		while (harnesses.length > 0) await harnesses.pop()?.cleanup();
	});

	async function feedHarness(...options: Parameters<typeof createHarness>) {
		const harness = await createHarness(...options);
		harnesses.push(harness);
		const updates: LiveUpdate[] = [];
		const feed = feedLiveState(harness.session);
		harness.session.liveState.attach("observer", {
			acceptsHostRequest: () => true,
			apply: (update) => updates.push(update),
		});
		const emit = (event: AgentSessionEvent): void =>
			(harness.session as unknown as { _events: { emit(event: AgentSessionEvent): void } })._events.emit(event);
		return { harness, feed, updates, emit, items: (): LiveItem[] => updates.flatMap((update) => update.items) };
	}

	it("sets the phase, usage, Git, prompt-cache, and intents values from the start", async () => {
		const { harness } = await feedHarness();
		const keys = harness.session.liveState.entries().map(([key]) => key);
		expect(keys).toEqual(expect.arrayContaining(["phase", "intents", "usage", "git", "prompt_cache"]));
		expect(harness.session.liveState.get("phase")).toEqual({ kind: "phase", busy: false, operation: null });
	});

	it("streams a turn's assistant message and tool, then drops them as their entries commit", async () => {
		const { harness, items } = await feedHarness({ initialActiveToolNames: ["ls"] });
		harness.setResponses([
			fauxAssistantMessage([fauxText("Listing"), fauxToolCall("ls", { path: "." })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("list");
		await harness.session.waitForIdle();

		const types = items().map((item) => (item.type === "set" ? `set:${item.key}` : item.type));
		expect(types).toContain("assistant_start");
		expect(types).toContain("assistant_delta");
		expect(items()).toContainEqual(expect.objectContaining({ type: "tool", op: "start", toolName: "ls" }));
		expect(items()).toContainEqual(expect.objectContaining({ type: "tool", op: "end", toolName: "ls" }));
		const phases = items().flatMap((item) =>
			item.type === "set" && item.value.kind === "phase" ? [item.value.busy] : [],
		);
		expect(phases).toContain(true);
		expect(phases.at(-1)).toBe(false);
		// Every streamed message and tool committed: nothing streams any more.
		const snapshot = harness.session.liveState.snapshot();
		expect(snapshot.assistant).toBeUndefined();
		expect(snapshot.tools.size).toBe(0);
		const usage = harness.session.liveState.get("usage");
		expect(usage?.kind === "usage" && usage.tokens).toEqual(harness.session.getSessionStats().tokens);
	});

	it("carries the stateful intents' availability and state as the registry computes them", async () => {
		const { harness } = await feedHarness();
		const view = { state: intentStateOf(harness.session), services: {}, profile: LOCAL_INTENT_PROFILE };
		const expected = intentRegistry
			.names()
			.map((name) => intentRegistry.get(name))
			.filter((definition) => definition.state !== undefined)
			.map((definition) => {
				const availability = intentRegistry.availability(definition, view);
				return {
					name: definition.name,
					enabled: availability.enabled,
					...(availability.enabled ? {} : { reason: availability.reason }),
					state: definition.state?.(view),
				};
			});
		expect(liveIntentAvailability(harness.session)).toEqual(expect.arrayContaining(expected));
		expect(liveIntentAvailability(harness.session)).toHaveLength(expected.length);
		expect(harness.session.liveState.get("intents")).toEqual({
			kind: "intents",
			availability: liveIntentAvailability(harness.session),
		});
	});

	it.each([
		{ scenario: "no other tool running", gateway: false },
		{ scenario: "a gateway call of the same server and tool running", gateway: true },
	])("streams a separate MCP server call lifecycle with $scenario", async ({ gateway }) => {
		const { harness, feed, items, emit } = await feedHarness();
		const target = { server: "docs", tool: "search" };
		const call = { ...target, id: "c1", timestamp: new Date(0).toISOString(), risk: "read" as const };
		if (gateway) {
			emit({
				type: "tool_execution_start",
				toolCallId: "gateway",
				toolName: "mcp",
				args: { action: "call", ...target },
			});
		}
		const before = harness.session.liveState.snapshot().tools.get("gateway");
		expect(before?.ended).toBe(gateway ? false : undefined);
		emit({ type: "mcp_call_start", call: { ...call, status: "started" } });
		emit({
			type: "mcp_call_update",
			call: { id: "c1", server: "docs", tool: "search" },
			progress: { progress: 1, total: 3, message: "page 1" },
		});
		expect(harness.session.liveState.snapshot().tools.get("mcp_call:c1")).toMatchObject({
			toolName: "mcp",
			args: { server: "docs", tool: "search" },
			partial: { content: [{ type: "text", text: "page 1" }] },
		});
		// How the call progresses is its presentation's to show; the live item carries no details.
		expect(harness.session.liveState.snapshot().tools.get("mcp_call:c1")?.partial).not.toHaveProperty("details");
		expect(harness.session.liveState.snapshot().tools.get("gateway")).toEqual(before);
		emit({ type: "mcp_call_end", call: { ...call, status: "failed", durationMs: 5 } });
		expect(harness.session.liveState.snapshot().tools.get("gateway")).toEqual(before);
		expect(
			items().flatMap((item) => (item.type === "tool" && item.toolCallId === "mcp_call:c1" ? [item.op] : [])),
		).toEqual(["start", "update", "end"]);
		expect(items().at(-1)).toMatchObject({ type: "tool", op: "end", isError: true });
		// Nothing commits a nested call: it leaves the streaming state when it ends.
		expect(harness.session.liveState.snapshot().tools.has("mcp_call:c1")).toBe(false);
		feed.close();
	});

	it.each([
		{ caller: "gateway", toolName: "mcp", args: { action: "call", server: "docs", tool: "search" } as JsonObject },
		{ caller: "direct tool", toolName: "mcp__docs__search", args: { query: "x" } as JsonObject },
	])("gives each of two $caller calls in a row its own row, even when the first failed", async (caller) => {
		const { harness, feed, items, emit } = await feedHarness();
		const target = { server: "docs", tool: "search" };
		const tools = () => harness.session.liveState.snapshot().tools;
		for (const [index, status] of (["failed", "completed"] as const).entries()) {
			const toolCallId = `gateway-${index}`;
			const gateway = { toolCallId, toolName: caller.toolName };
			const call = { ...target, id: `c${index}`, timestamp: new Date(0).toISOString(), risk: "read" as const };
			emit({ type: "tool_execution_start", ...gateway, args: caller.args });
			emit({ type: "mcp_call_start", toolCallId, call: { ...call, status: "started" } });
			emit({ type: "mcp_call_update", toolCallId, call, progress: { progress: 1, message: `page ${index}` } });
			expect([...tools().keys()].filter((id) => id.startsWith("mcp_call:"))).toEqual([]);
			expect(tools().get(toolCallId)?.partial?.content).toEqual([{ type: "text", text: `page ${index}` }]);
			emit({ type: "mcp_call_end", toolCallId, call: { ...call, status } });
			emit({ type: "tool_execution_end", ...gateway, result: { content: [], details: {} }, isError: index === 0 });
		}
		// Every item names the tool of the row it belongs to.
		expect(items().flatMap((item) => (item.type === "tool" ? [item.toolName] : []))).toEqual(
			Array.from({ length: 6 }, () => caller.toolName),
		);
		feed.close();
	});

	it.each(["", " \t"])("keeps gateway progress in one row with argument padding %j", async (padding) => {
		const { harness, feed, emit } = await feedHarness();
		const target = { server: "mobilebuildmcp", tool: "build_run_sim" };
		const toolCallId = "gateway";
		const gateway = { toolCallId, toolName: "mcp" };
		const call = { ...target, id: "c1", timestamp: new Date(0).toISOString(), risk: "write" as const };
		const args = { action: "call", server: target.server + padding, tool: padding + target.tool };
		emit({ type: "tool_execution_start", ...gateway, args });
		emit({ type: "mcp_call_start", toolCallId, call: { ...call, status: "started" } });
		const tools = () => harness.session.liveState.snapshot().tools;
		expect([...tools().keys()]).toEqual([toolCallId]);
		expect(tools().get(toolCallId)?.presentation?.title).toBe("Building and launching app");
		vi.useFakeTimers();
		try {
			emit({
				type: "mcp_call_update",
				toolCallId,
				call,
				progress: { progress: 1, total: 3, message: "Compiling" },
			});
			expect(tools().get(toolCallId)?.partial?.content).toEqual([{ type: "text", text: "Compiling" }]);
			vi.advanceTimersByTime(PRESENTATION_COALESCE_MS);
			expect(tools().get(toolCallId)?.presentation?.summary).toMatchObject([
				{ type: "progress", kind: "determinate", value: 1, max: 3, label: "Compiling" },
			]);
		} finally {
			vi.useRealTimers();
		}
		emit({ type: "mcp_call_end", toolCallId, call: { ...call, status: "completed" } });
		expect(tools().get(toolCallId)?.ended).toBe(false);
		emit({
			type: "tool_execution_end",
			...gateway,
			result: { content: [], details: { result: { ...target, status: "completed" } } },
			isError: false,
		});
		expect(tools().get(toolCallId)).toMatchObject({
			ended: true,
			presentation: { title: "Built and launched app" },
		});
		feed.close();
	});

	it("shows each of two server calls that run at once on the row of the tool that made it", async () => {
		const { harness, feed, items, emit } = await feedHarness();
		const target = { server: "docs", tool: "search" };
		const call = (toolCallId: string) => ({
			...target,
			id: `${toolCallId}-call`,
			timestamp: new Date(0).toISOString(),
			risk: "read" as const,
		});
		const gateway = { toolCallId: "gateway", toolName: "mcp" };
		const direct = { toolCallId: "direct", toolName: "mcp__docs__search" };
		const progress = ({ toolCallId }: typeof gateway, step: number): void =>
			emit({
				type: "mcp_call_update",
				toolCallId,
				call: call(toolCallId),
				progress: { progress: step, total: 3, message: `${toolCallId} step ${step}` },
			});
		const messages = () =>
			[...harness.session.liveState.snapshot().tools].map(([id, row]) => [id, row.ended, row.partial?.content]);
		const said = (text: string) => [{ type: "text", text }];

		emit({ type: "tool_execution_start", ...gateway, args: { action: "call", ...target } });
		emit({ type: "tool_execution_start", ...direct, args: { query: "x" } });
		for (const { toolCallId } of [gateway, direct]) {
			emit({ type: "mcp_call_start", toolCallId, call: { ...call(toolCallId), status: "started" } });
		}
		progress(gateway, 1);
		progress(direct, 1);
		expect(messages()).toEqual([
			["gateway", false, said("gateway step 1")],
			["direct", false, said("direct step 1")],
		]);
		progress(gateway, 2);
		// The server call's end leaves the row to the tool's own result.
		emit({ type: "mcp_call_end", toolCallId: "direct", call: { ...call("direct"), status: "completed" } });
		expect(messages()).toEqual([
			["gateway", false, said("gateway step 2")],
			["direct", false, said("direct step 1")],
		]);

		emit({ type: "tool_execution_end", ...direct, result: { content: [], details: {} }, isError: false });
		const before = items().length;
		progress(direct, 2);
		expect(items()).toHaveLength(before);
		progress(gateway, 3);
		expect(messages()).toEqual([
			["gateway", false, said("gateway step 3")],
			["direct", true, said("direct step 1")],
		]);
		// Every item names the tool of the row it belongs to, and no call opened a row of its own.
		expect(
			new Set(items().flatMap((item) => (item.type === "tool" ? [`${item.toolCallId} ${item.toolName}`] : []))),
		).toEqual(new Set(["gateway mcp", "direct mcp__docs__search"]));
		feed.close();
	});

	it("presents a running call, patches its output as it streams, and ends where the committed view does", async () => {
		const { harness, items } = await feedHarness({ initialActiveToolNames: ["bash"] });
		const command = "for i in 1 2 3 4 5 6 7 8 9 10; do echo line$i; sleep 0.12; done";
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("run it");
		await harness.session.waitForIdle();
		const tools = items().filter((item): item is Extract<LiveItem, { type: "tool" }> => item.type === "tool");
		const start = tools.find((item) => item.op === "start");
		expect(start?.presentation?.title).toEqual([
			{ text: "$ ", bold: true },
			{ text: command, code: true },
		]);
		// Output streamed as appended lines of the presentation the client holds.
		const appends = tools
			.flatMap((item) => [...(item.patch?.summary ?? []), ...(item.patch?.body ?? [])])
			.filter((op) => op.op === "append_lines");
		expect(appends.length).toBeGreaterThan(0);
		let fold = emptyLiveFold();
		for (const item of tools) fold = foldLiveItems(fold, [item]);
		const live = fold.tools.values().next().value?.presentation;
		const result = harness.sessionManager
			.getEntries()
			.find((entry) => entry.type === "message" && entry.message.role === "toolResult");
		const committed = result
			? projectEntry(
					harness.sessionManager.getCommittedEntry(result.id)!,
					conversationProjectionSource(harness.session),
					localProfile.projection,
				)
			: undefined;
		expect(committed && "view" in committed ? committed.view?.presentation : undefined).toEqual(live);
	});

	it("times a call by the host's clock, live and committed", async () => {
		const { harness, items } = await feedHarness({ initialActiveToolNames: ["bash"] });
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.2" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		const before = Date.now();
		await harness.session.prompt("wait");
		await harness.session.waitForIdle();
		const after = Date.now();

		const tools = items().filter((item): item is Extract<LiveItem, { type: "tool" }> => item.type === "tool");
		const startedAt = tools.find((item) => item.op === "start")?.startedAt ?? 0;
		const endedAt = tools.find((item) => item.op === "end")?.endedAt ?? 0;
		expect(startedAt).toBeGreaterThanOrEqual(before);
		expect(endedAt - startedAt).toBeGreaterThanOrEqual(150);
		expect(endedAt).toBeLessThanOrEqual(after);
		// A client that joins while the call streams receives the same times.
		const replayed = liveStreamingItems(foldLiveItems(emptyLiveFold(), tools));
		expect(replayed).toContainEqual(expect.objectContaining({ op: "start", startedAt }));
		expect(replayed).toContainEqual(expect.objectContaining({ op: "end", endedAt }));
		// The committed view carries how long the call took, as the agent loop measured it.
		const result = harness.sessionManager
			.getEntries()
			.find((entry) => entry.type === "message" && entry.message.role === "toolResult");
		const committed = result
			? projectEntry(
					harness.sessionManager.getCommittedEntry(result.id)!,
					conversationProjectionSource(harness.session),
					localProfile.projection,
				)
			: undefined;
		const durationMs = committed && "view" in committed ? committed.view?.durationMs : undefined;
		expect(durationMs).toBeGreaterThanOrEqual(150);
		expect(Math.abs((durationMs ?? 0) - (endedAt - startedAt))).toBeLessThan(50);
	});

	it("presents a call as its arguments stream, before it runs, and the presentations leave with the message", async () => {
		const { harness, items } = await feedHarness({ initialActiveToolNames: ["bash"] });
		const command = "printf 'presented while streaming'";
		harness.setResponses([
			fauxAssistantMessage([fauxText("Running"), fauxToolCall("bash", { command })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("run it");
		await harness.session.waitForIdle();

		const all = items();
		const presented = all.filter(
			(item): item is Extract<LiveItem, { type: "toolcall_presentation" }> => item.type === "toolcall_presentation",
		);
		expect(presented.length).toBeGreaterThan(0);
		// The call is presented before it runs, with its arguments complete at last.
		const start = all.findIndex((item) => item.type === "tool" && item.op === "start");
		expect(all.indexOf(presented[0]!)).toBeLessThan(start);
		expect(presented.at(-1)?.presentation.title).toEqual([
			{ text: "$ ", bold: true },
			{ text: command, code: true },
		]);
		// A client folding them holds the presentation with the streaming message until the call runs.
		const fold = foldLiveItems(emptyLiveFold(), all.slice(0, start));
		const toolCallId = presented.at(-1)?.toolCallId ?? "";
		expect(fold.assistant?.presentations.get(toolCallId)).toEqual(presented.at(-1)?.presentation);
		// The next message streams without it.
		const next = all.findLastIndex((item) => item.type === "assistant_start");
		expect(foldLiveItems(emptyLiveFold(), all.slice(0, next + 1)).assistant?.presentations.size).toBe(0);
	});

	it("carries a scheduled retry's start time and error in the phase, and raises a host notice when retries give up", async () => {
		const { harness, items } = await feedHarness({
			settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
		});
		const overloaded = () =>
			fauxAssistantMessage("", {
				stopReason: "error",
				error: { kind: "overloaded", retryable: true, message: "overloaded_error" },
			});
		harness.setResponses([overloaded(), overloaded()]);
		const before = Date.now();
		await harness.session.prompt("retry me");
		await harness.session.waitForIdle();

		const retries = items().flatMap((item) =>
			item.type === "set" && item.value.kind === "phase" && item.value.retry ? [item.value.retry] : [],
		);
		expect(retries[0]).toEqual({
			attempt: 1,
			maxAttempts: 1,
			retryAt: expect.any(Number),
			error: "overloaded_error",
		});
		expect(retries[0]?.retryAt).toBeGreaterThanOrEqual(before);
		expect(harness.session.liveState.get("phase")).toEqual({ kind: "phase", busy: false, operation: null });
		const notices = items().filter((item) => item.type === "notice");
		expect(notices).toEqual([
			{
				type: "notice",
				level: "error",
				message: "Retry failed after 1 attempts: overloaded_error",
				source: HOST_NOTICE_SOURCE,
			},
		]);
	});

	it("carries a fractional retry backoff's start time as whole epoch milliseconds", async () => {
		const { harness, items } = await feedHarness({
			settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1.5 } },
		});
		const overloaded = () =>
			fauxAssistantMessage("", {
				stopReason: "error",
				error: { kind: "overloaded", retryable: true, message: "overloaded_error" },
			});
		harness.setResponses([overloaded(), overloaded()]);
		const before = Date.now();
		await harness.session.prompt("retry me");
		await harness.session.waitForIdle();

		const retries = items().flatMap((item) =>
			item.type === "set" && item.value.kind === "phase" && item.value.retry ? [item.value.retry] : [],
		);
		expect(retries[0]).toEqual({
			attempt: 1,
			maxAttempts: 1,
			retryAt: expect.any(Number),
			error: "overloaded_error",
		});
		expect(Number.isSafeInteger(retries[0]?.retryAt)).toBe(true);
		expect(retries[0]?.retryAt).toBeGreaterThanOrEqual(before + 2);
	});
});
