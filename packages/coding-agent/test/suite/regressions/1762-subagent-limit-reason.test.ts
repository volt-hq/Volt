/**
 * A subagent run that a limit stops ends `cancelled` with the limit's message
 * as its `error`: on the run's `ended`, its work item, its registry entry, and
 * what the main agent's tools return. A run stopped any other way has none.
 */

import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createProviderError,
	type FauxResponseFactory,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
	type JsonObject,
	type Usage,
} from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "../../../src/core/agent-session-services.ts";
import type {
	ExtensionCommandContext,
	ExtensionSubagentLimits,
	ExtensionSubagentRun,
} from "../../../src/core/extensions/index.ts";
import type { ConversationFactory } from "../../../src/core/host/hosted-conversation.ts";
import { createSyntheticSourceInfo } from "../../../src/core/source-info.ts";
import {
	type SubagentDefinition,
	SubagentDelegationScope,
	SubagentManager,
	type SubagentManagerOptions,
	SubagentRegistry,
} from "../../../src/core/subagents/index.ts";
import { createSubagentRegistryTool } from "../../../src/core/tools/index.ts";
import type { JobSummary } from "../../../src/core/tools/jobs.ts";
import { createTestResourceLoader } from "../../utilities.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	vi.useRealTimers();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const definition: SubagentDefinition = {
	name: "worker",
	description: "Works an issue",
	systemPrompt: "Work the issue.",
	source: "user",
	sourceInfo: createSyntheticSourceInfo(join(tmpdir(), "subagent-limit-reason-worker.md"), {
		source: "local",
		scope: "user",
	}),
	filePath: join(tmpdir(), "subagent-limit-reason-worker.md"),
};

/** 125 tokens for $0.003. */
const usage: Usage = {
	input: 100,
	output: 20,
	cacheRead: 5,
	cacheWrite: 0,
	totalTokens: 125,
	cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
};

/** A child reply that holds until its request is aborted. */
const heldUntilAborted: FauxResponseFactory = async (_context, options) => {
	await new Promise<void>((resolve) => {
		const signal = options?.signal;
		if (signal?.aborted) resolve();
		signal?.addEventListener("abort", () => resolve(), { once: true });
	});
	return fauxAssistantMessage("", { stopReason: "aborted" });
};

/** A child reply without text that asks for a tool. */
const asksForTool = (): FauxResponseStep =>
	fauxAssistantMessage(fauxToolCall("read", { path: "README.md" }), { stopReason: "toolUse" });

/** Limits that no run below reaches on its own. */
const unreachedLimits = { maxTurns: 5, maxTotalTokens: 1_000, maxDurationMs: 600_000 };

interface Setup {
	readonly parent: Harness;
	readonly manager: SubagentManager;
	/** Start `worker` through the extension's `ctx.subagents.start`; resolves once the child took its task. */
	start(limits?: ExtensionSubagentLimits): Promise<ExtensionSubagentRun>;
	/** The extension's `ctx.subagents`, once it started a run. */
	subagents(): ExtensionCommandContext["subagents"];
}

/** A parent conversation with an extension that starts `worker` children, which answer `childResponses`. */
async function setup(
	childResponses: FauxResponseStep[],
	managerOptions: Pick<SubagentManagerOptions, "delegationLimits" | "turnLimits" | "subagentContext"> = {},
	childTokensPerSecond?: number,
): Promise<Setup> {
	const children: Harness[] = [];
	const createRuntime: ConversationFactory = async ({ cwd, sessionManager }) => {
		const child = await createHarness({ tokensPerSecond: childTokensPerSecond });
		children.push(child);
		child.setResponses(childResponses);
		const services = await createAgentSessionServices({
			cwd,
			agentDir: child.tempDir,
			authStorage: child.authStorage,
			resourceLoaderOptions: {
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			},
		});
		services.modelRegistry.client.registerProvider(child.faux);
		services.settingsManager.applyOverrides({ lsp: { enabled: false }, retry: { enabled: false } });
		const created = await createAgentSessionFromServices({
			services,
			sessionManager,
			model: child.getModel(),
			tools: ["read"],
		});
		return { ...created, services, diagnostics: services.diagnostics };
	};
	const manager = new SubagentManager({
		createRuntime,
		cwd: tmpdir(),
		agentDir: tmpdir(),
		resourceLoader: {
			...createTestResourceLoader({ systemPrompt: "You are a test assistant." }),
			getSubagents: () => ({ definitions: [definition], diagnostics: [] }),
		},
		...managerOptions,
	});
	let limits: ExtensionSubagentLimits | undefined;
	let context: ExtensionCommandContext | undefined;
	let started: Promise<ExtensionSubagentRun> | undefined;
	const parent = await createHarness({
		subagentToolManager: manager,
		initialActiveToolNames: ["subagent", "jobs"],
		extensionFactories: [
			{
				id: "delegator",
				permissions: ["exec"],
				factory: (volt) => {
					volt.registerCommand("delegate", {
						handler: async (_args, ctx) => {
							context = ctx;
							started = ctx.subagents.start({
								agent: "worker",
								task: "Work issue 12",
								...(limits === undefined ? {} : { limits }),
							});
							await started;
						},
					});
				},
			},
		],
		settings: { lsp: { enabled: false }, retry: { enabled: false } },
	});
	cleanups.push(async () => {
		await parent.cleanup();
		await manager.dispose().catch(() => undefined);
		for (const child of children) await child.cleanup().catch(() => undefined);
	});
	return {
		parent,
		manager,
		start: async (runLimits) => {
			limits = runLimits;
			await parent.session.prompt("/delegate");
			if (!started) throw new Error("/delegate did not run");
			return started;
		},
		subagents: () => {
			if (!context) throw new Error("/delegate did not run");
			return context.subagents;
		},
	};
}

/** Expect every place that reports run `id` to say `cancelled` with `error`, or without one. */
async function expectCancelled({ parent, manager }: Setup, id: string, error: string | undefined): Promise<void> {
	await parent.session.work.waitForIdle();
	const reports = [
		parent.session.work.get(id),
		manager.listActivities().find((activity) => activity.id === id),
		manager.listDelegations().find((record) => record.id === id),
	];
	expect(reports).toEqual([
		expect.objectContaining({ outcome: "cancelled" }),
		expect.objectContaining({ status: "cancelled" }),
		expect.objectContaining({ status: "cancelled" }),
	]);
	expect(reports.map((report) => report?.error)).toEqual([error, error, error]);
}

/** Call the main agent's `subagent` tool, confirming its preflight. */
async function callSubagent({ parent }: Setup, options: JsonObject = {}, signal?: AbortSignal) {
	const params = { agent: "worker", task: "Work issue 12", ...options };
	const subagent = parent.session.state.tools.find((tool) => tool.name === "subagent");
	if (!subagent) throw new Error("The parent has no subagent tool");
	const confirm = /"confirm": "([^"]+)"/.exec(getMessageText(await subagent.execute("preflight", params)))?.[1];
	if (!confirm) throw new Error("Expected a confirmation preflight");
	return subagent.execute("start", { ...params, confirm }, signal);
}

describe("the limit that stopped a subagent (#1762)", () => {
	it.each([
		["cost", { maxTotalCostUsd: 0.001 }, "exceeded its $0.001 cost budget (maxTotalCostUsd)."],
		["token", { maxTotalTokens: 100 }, "exceeded its 100-token budget (maxTotalTokens)."],
	])("names the %s limit of a run", async (_name, limits, message) => {
		const context = await setup([fauxAssistantMessage("issue worked", { usage })]);

		const run = await context.start(limits);
		const end = await run.ended;
		expect(end).toMatchObject({ status: "cancelled", error: expect.stringContaining(message) });
		await expectCancelled(context, run.id, end.error);
	});

	it.each([
		["the run's own", { maxDurationMs: 50 }, undefined],
		["the host's stricter", { maxDurationMs: 3_600_000 }, { maxDurationMs: 50 }],
	])("names %s time limit", async (_name, limits, delegationLimits) => {
		const context = await setup([heldUntilAborted], delegationLimits ? { delegationLimits } : {});
		// Taking the task may outlast the deadline on a busy machine: advance it only afterwards.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

		const run = await context.start(limits);
		await vi.advanceTimersByTimeAsync(50);
		const end = await run.ended;
		expect(end).toMatchObject({
			status: "cancelled",
			error: expect.stringContaining("exceeded its 50ms deadline (maxDurationMs)."),
		});
		await expectCancelled(context, run.id, end.error);
	});

	it("names the limit of the enclosing tree that stopped a nested run", async () => {
		const tree = new SubagentDelegationScope({ limits: { maxTotalTokens: 100 } });
		cleanups.push(() => tree.dispose());
		const context = await setup([fauxAssistantMessage("issue worked", { usage })], {
			subagentContext: {
				depth: 1,
				agentName: "coordinator",
				subagentId: "sa_coordinator",
				path: ["coordinator"],
				delegationScope: tree,
				registry: new SubagentRegistry(),
				allowedSubagents: ["worker"],
			},
		});

		const run = await context.start({ maxTotalTokens: 1_000 });
		const error = `Subagent delegation tree ${tree.id} exceeded its 100-token budget (maxTotalTokens).`;
		expect(await run.ended).toMatchObject({ status: "cancelled", error });
		await expectCancelled(context, run.id, error);
	});

	it("names the turn limit of a run that asks for a tool instead of its final report", async () => {
		const context = await setup([asksForTool(), asksForTool()]);

		const run = await context.start({ maxTurns: 1 });
		const error = `Subagent ${run.id} exceeded its 1-turn limit (maxTurns).`;
		expect(await run.ended).toMatchObject({ status: "cancelled", error });
		await expectCancelled(context, run.id, error);

		const registry = createSubagentRegistryTool(context.parent.tempDir, { manager: context.manager });
		const listed = getMessageText(await registry.execute("list", { list: true }));
		expect(listed.split("\n").find((line) => line.startsWith(run.id))).toContain(`[error: ${error}]`);
		const followed = await registry.execute("follow", { follow: run.id });
		expect(getMessageText(followed)).toContain(error);
		expect(followed.details).toMatchObject({ status: "cancelled", error: { message: error } });
	});

	it("tells the main agent the turn limit that stopped a child without text", async () => {
		const context = await setup([asksForTool(), asksForTool()], { turnLimits: { maxTurns: 1 } });

		const result = await callSubagent(context);
		const [record] = context.manager.listDelegations();
		const error = `Subagent ${record?.id} exceeded its 1-turn limit (maxTurns).`;
		expect(getMessageText(result)).toBe(error);
		expect(result.details).toMatchObject({ status: "cancelled", error: { message: error } });
	});

	it("puts the turn limit that stopped a background child in the job's output", async () => {
		const context = await setup([asksForTool(), asksForTool()], { turnLimits: { maxTurns: 1 } });

		const started = await callSubagent(context, { background: true });
		const jobId = (started.details as { job: JobSummary }).job.id;
		await context.parent.session.work.waitForIdle();
		const jobs = context.parent.session.state.tools.find((tool) => tool.name === "jobs");
		const read = await jobs?.execute("read", { action: "read", id: jobId });
		const [record] = context.manager.listDelegations();
		expect(getMessageText(read)).toContain(`Subagent ${record?.id} exceeded its 1-turn limit (maxTurns).`);
		expect(getMessageText(read)).not.toContain("(no output)");
		expect(read?.details).toMatchObject({ job: { status: "failed" } });
	});

	it("names no limit for a run whose final report request fails", async () => {
		const context = await setup([
			asksForTool(),
			fauxAssistantMessage("", {
				stopReason: "error",
				error: createProviderError("invalid_request", "bad request"),
			}),
		]);

		const run = await context.start({ maxTurns: 1 });
		expect(await run.ended).toMatchObject({ status: "failed", error: "bad request" });
		await context.parent.session.work.waitForIdle();
		expect(context.parent.session.work.get(run.id)).toMatchObject({ outcome: "failed", error: "bad request" });
	});

	it.each([
		["a person", ({ parent }: Setup, id: string) => parent.session.work.cancel(id)],
		["its extension", ({ subagents }: Setup, id: string) => subagents().cancel(id)],
	])("names no limit for a run with limits that %s cancels", async (_name, cancel) => {
		const context = await setup([heldUntilAborted]);

		const run = await context.start(unreachedLimits);
		await cancel(context, run.id);
		const end = await run.ended;
		expect(end.status).toBe("cancelled");
		expect(end.error).toBeUndefined();
		await expectCancelled(context, run.id, undefined);
	});

	it("names no limit for a run with limits that Escape stops", async () => {
		const { maxTurns, ...delegationLimits } = unreachedLimits;
		const escapeKey = new AbortController();
		const context = await setup(
			[
				(...request) => {
					escapeKey.abort();
					return heldUntilAborted(...request);
				},
			],
			{ delegationLimits, turnLimits: { maxTurns } },
		);

		await expect(callSubagent(context, {}, escapeKey.signal)).rejects.toThrow("aborted");
		const [record] = context.manager.listDelegations();
		await expectCancelled(context, record?.id ?? "", undefined);
	});

	it("names no limit for a run with limits whose conversation closes", async () => {
		const context = await setup([heldUntilAborted]);

		const run = await context.start(unreachedLimits);
		// As its host closes a conversation: the work stops before the session is disposed.
		await context.parent.session.work.cancelAll("closed");
		context.parent.session.dispose();
		const end = await run.ended;
		expect(end.status).toBe("cancelled");
		expect(end.error).toBeUndefined();
		// The work stays open: the next open of the conversation finds it suspended.
		const item = context.parent.session.work.get(run.id);
		expect(item).toMatchObject({ kind: "subagent" });
		expect(item?.outcome).toBeUndefined();
		expect(item?.error).toBeUndefined();
		const record = context.manager.listDelegations().find((candidate) => candidate.id === run.id);
		expect(record?.status).toBe("cancelled");
		expect(record?.error).toBeUndefined();
	});

	it("names no limit that only the reply of a child stopped in its own conversation crosses", async () => {
		// The reply is paced so slowly that it is still streaming when it is stopped.
		const context = await setup([fauxAssistantMessage("a reply cut short", { usage })], {}, 0.01);

		const run = await context.start({ maxTotalTokens: 100 });
		const child = context.manager.childConversation(run.sessionId)?.session;
		if (!child) throw new Error("The child conversation is not open");
		await vi.waitFor(() => expect(child.state.streamingMessage).toBeDefined());
		await child.abort();
		const end = await run.ended;
		// The stopped reply still reports usage over the limit.
		expect(end.usage.tokens).toBe(125);
		expect(end.status).toBe("cancelled");
		expect(end.error).toBeUndefined();
		await expectCancelled(context, run.id, undefined);
	});
});
