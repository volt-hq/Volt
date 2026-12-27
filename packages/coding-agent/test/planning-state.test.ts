import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, type AssistantMessageEvent, EventStream, getModel } from "@hansjm10/volt-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import {
	createEmptyMcpMergedConfig,
	finalizeMcpConfig,
	mergeMcpConfigFile,
	sourceForMcpConfigPath,
} from "../src/core/mcp/config.ts";
import { McpManager } from "../src/core/mcp/manager.ts";
import { McpMetadataCache } from "../src/core/mcp/metadata-cache.ts";
import { McpOutputStore } from "../src/core/mcp/output-store.ts";
import type { McpClientConnection } from "../src/core/mcp/types.ts";
import {
	createPlanExecutionPrompt,
	formatPlanCheckpoint,
	PLAN_ITEM_TEXT_MAX_CHARS,
	PLAN_MAX_SERIALIZED_BYTES,
	type PlanState,
	parsePlanningState,
} from "../src/core/planning.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { canonicalizePlanSteps } from "../src/core/tools/planning.ts";
import { createAgentSessionTestControl } from "./agent-session-test-control.ts";

class MockAssistantStream extends EventStream<AssistantMessageEvent, AssistantMessage> {
	constructor() {
		super(
			(event) => event.type === "done" || event.type === "error",
			(event) => {
				if (event.type === "done") return event.message;
				if (event.type === "error") return event.error;
				throw new Error("Unexpected event type");
			},
		);
	}
}

interface Deferred<T> {
	promise: Promise<T>;
	resolve(value: T): void;
}

function createDeferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((promiseResolve) => {
		resolve = promiseResolve;
	});
	return { promise, resolve };
}

function createAssistantMessage(
	content: AssistantMessage["content"],
	stopReason: "stop" | "toolUse",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-haiku-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

describe("native planning state", () => {
	let tempDir: string;
	let agentDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `volt-planning-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(tempDir, "agent");
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	async function createPlanningSession(
		options: { tools?: string[]; excludeTools?: string[]; mcpManager?: McpManager } = {},
	) {
		const settingsManager = SettingsManager.create(tempDir, agentDir);
		const sessionManager = SessionManager.inMemory(tempDir);
		const authStorage = AuthStorage.inMemory();
		authStorage.setRuntimeApiKey("anthropic", "test-api-key");
		const resourceLoader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir,
			settingsManager,
		});
		await resourceLoader.reload();
		return createAgentSession({
			cwd: tempDir,
			agentDir,
			model: getModel("anthropic", "claude-haiku-4-5")!,
			authStorage,
			settingsManager,
			sessionManager,
			resourceLoader,
			agentMode: "plan",
			...(options.tools ? { tools: options.tools } : {}),
			...(options.excludeTools ? { excludeTools: options.excludeTools } : {}),
			...(options.mcpManager ? { mcpManager: options.mcpManager } : {}),
			customTools: [
				{
					name: "mutate_everything",
					label: "Mutate everything",
					description: "Test mutation tool",
					parameters: Type.Object({}),
					execute: async () => ({
						content: [{ type: "text" as const, text: "mutated" }],
						details: {},
					}),
				},
			],
		});
	}

	it("keeps Plan tools read-only outside the scratch directory and restores the exact requested Build set", async () => {
		const { session } = await createPlanningSession();
		const planTools = session.getActiveToolNames();
		expect(await createAgentSessionTestControl(session).transformContext([])).toEqual([]);
		// write and edit are offered for the session scratch directory only.
		expect(planTools).toEqual([
			"read",
			"edit",
			"write",
			"display_image",
			"video_read",
			"web_search",
			"web_fetch",
			"grep",
			"find",
			"ls",
			"inspect",
			"lsp",
			"update_plan",
			"submit_plan",
		]);
		expect(planTools).not.toContain("bash");
		expect(planTools).not.toContain("mutate_everything");

		const submitBeforeResearch = await createAgentSessionTestControl(session).evaluateToolCallRequest({
			toolCall: { type: "toolCall", id: "submit-early", name: "submit_plan", arguments: {} },
			args: {},
		} as never);
		expect(submitBeforeResearch).toMatchObject({ block: true });

		const readOnlyLspCall = {
			type: "toolCall" as const,
			id: "lsp-read",
			name: "lsp",
			arguments: { action: "diagnostics" },
		};
		const readOnlyLsp = await createAgentSessionTestControl(session).evaluateToolCallRequest({
			toolCall: readOnlyLspCall,
			args: { action: "diagnostics" },
		} as never);
		expect(readOnlyLsp).toBeUndefined();
		await createAgentSessionTestControl(session).evaluateToolResult({
			type: "tool_result",
			toolCallId: readOnlyLspCall.id,
			toolName: readOnlyLspCall.name,
			input: { action: "diagnostics" },
			content: [{ type: "text", text: "No diagnostics" }],
			isError: false,
		});
		const submitAfterResearch = await createAgentSessionTestControl(session).evaluateToolCallRequest({
			toolCall: { type: "toolCall", id: "submit-after-read", name: "submit_plan", arguments: {} },
			args: {},
		} as never);
		expect(submitAfterResearch).toBeUndefined();

		const mutatingLsp = await createAgentSessionTestControl(session).evaluateToolCallRequest({
			toolCall: { type: "toolCall", id: "lsp-fix", name: "lsp", arguments: { action: "fix" } },
			args: { action: "fix" },
		} as never);
		expect(mutatingLsp).toMatchObject({ block: true });

		const workspaceWrite = await createAgentSessionTestControl(session).evaluateToolCallRequest({
			toolCall: { type: "toolCall", id: "write-workspace", name: "write", arguments: {} },
			args: { path: "README.md", content: "changed" },
		} as never);
		expect(workspaceWrite).toMatchObject({ block: true, reason: expect.stringContaining("workspace.write") });

		await session.setAgentMode("build");
		const buildTools = session.getActiveToolNames();
		expect(buildTools).toContain("mutate_everything");
		expect(buildTools).not.toContain("update_plan");
		expect(buildTools).not.toContain("submit_plan");

		await session.setAgentMode("plan");
		expect(session.getActiveToolNames()).toEqual(planTools);
		session.dispose();
	});

	it("presents Plan mode as an actively refined, self-contained handoff", async () => {
		const { session } = await createPlanningSession();
		const policy = session.state.systemPrompt;
		const toolNames = session.state.tools.map((tool) => tool.name);
		const updatePlanTool = session.state.tools.find((tool) => tool.name === "update_plan");
		const submitPlanTool = session.state.tools.find((tool) => tool.name === "submit_plan");

		expect(policy).toContain("complete handoff artifact");
		expect(policy).toContain("fresh session");
		expect(policy).toContain("Research before finalizing, not before drafting.");
		expect(policy).toContain("create an initial working draft with update_plan");
		expect(policy).toContain("context-dependent references");
		expect(policy).toContain("Write the checklist as coherent, independently verifiable outcomes.");
		expect(policy).toContain("revise the draft whenever evidence materially changes");
		expect(policy).toContain("Do not update it mechanically after every read.");
		expect(policy).toContain("executor reading only the submitted plan");
		expect(policy).toContain(
			"update_plan: Create or refine the self-contained working plan as research changes understanding",
		);
		expect(updatePlanTool?.description).toContain("without the planning transcript");
		expect(submitPlanTool?.description).toContain("sufficient for execution without the planning transcript");

		const initial = await session.updatePlan({
			title: "Make Plan-mode handoffs self-contained",
			summary:
				"Volt's Plan-mode prompt currently describes rolling drafts but must also preserve execution context across session strategies.",
			steps: [{ text: "Revise the model-facing planning policy" }, { text: "Verify draft behavior" }],
		});
		const refined = await session.updatePlan({
			planId: initial.id,
			expectedRevision: initial.revision,
			title: initial.title,
			summary:
				"Research confirmed that Volt preserves canonical plan state across both execution strategies; require that state to carry the objective, findings, decisions, assumptions, and verification criteria.",
			steps: initial.steps.map((step) => ({ id: step.id, text: step.text })),
		});

		expect(refined.revision).toBe(initial.revision + 1);
		expect(refined.steps.map((step) => step.id)).toEqual(initial.steps.map((step) => step.id));
		expect(session.state.systemPrompt).toBe(policy);
		expect(session.state.tools.map((tool) => tool.name)).toEqual(toolNames);
		session.dispose();
		await session.waitForClosed();
	});

	it.each(["steer", "followUp"] as const)(
		"returns queued %s feedback to draft and preserves same-generation research",
		async (streamingBehavior) => {
			const { session } = await createPlanningSession();
			await session.setSessionName("Queued plan feedback");
			const draft = await session.updatePlan({ steps: [{ text: "Implement the researched change" }] });
			const researchCall = {
				type: "toolCall" as const,
				id: `feedback-research-${streamingBehavior}`,
				name: "lsp",
				arguments: { action: "diagnostics" },
			};
			expect(
				await createAgentSessionTestControl(session).evaluateToolCallRequest({
					toolCall: researchCall,
					args: { action: "diagnostics" },
				} as never),
			).toBeUndefined();
			await createAgentSessionTestControl(session).evaluateToolResult({
				type: "tool_result",
				toolCallId: researchCall.id,
				toolName: researchCall.name,
				input: { action: "diagnostics" },
				content: [{ type: "text", text: "No diagnostics" }],
				isError: false,
			});

			const firstRequestStarted = createDeferred<void>();
			const releaseFirstRequest = createDeferred<void>();
			let request = 0;
			createAgentSessionTestControl(session).setStreamFn(() => {
				const current = request++;
				const stream = new MockAssistantStream();
				const respond = (): void => {
					if (current === 0) {
						stream.push({
							type: "done",
							seq: 1,
							reason: "toolUse",
							message: createAssistantMessage(
								[
									{
										type: "toolCall",
										id: `submit-before-${streamingBehavior}`,
										name: "submit_plan",
										arguments: {
											planId: draft.id,
											expectedRevision: draft.revision,
											title: "Researched change",
											summary: "Implement the researched change.",
										},
									},
								],
								"toolUse",
							),
						});
						return;
					}
					const currentPlan = session.planningState.plan!;
					if (current === 1) {
						expect(currentPlan.phase).toBe("draft");
						stream.push({
							type: "done",
							seq: 1,
							reason: "toolUse",
							message: createAssistantMessage(
								[
									{
										type: "toolCall",
										id: `update-after-${streamingBehavior}`,
										name: "update_plan",
										arguments: {
											planId: currentPlan.id,
											expectedRevision: currentPlan.revision,
											...(currentPlan.title === undefined ? {} : { title: currentPlan.title }),
											...(currentPlan.summary === undefined ? {} : { summary: currentPlan.summary }),
											steps: [
												...currentPlan.steps.map((step) => ({ id: step.id, text: step.text })),
												{ text: "Add verification coverage" },
											],
										},
									},
								],
								"toolUse",
							),
						});
						return;
					}
					stream.push({
						type: "done",
						seq: 1,
						reason: "toolUse",
						message: createAssistantMessage(
							[
								{
									type: "toolCall",
									id: `submit-after-${streamingBehavior}`,
									name: "submit_plan",
									arguments: {
										planId: currentPlan.id,
										expectedRevision: currentPlan.revision,
										...(currentPlan.title === undefined ? {} : { title: currentPlan.title }),
										...(currentPlan.summary === undefined ? {} : { summary: currentPlan.summary }),
									},
								},
							],
							"toolUse",
						),
					});
				};
				if (current === 0) {
					firstRequestStarted.resolve();
					void releaseFirstRequest.promise.then(respond);
				} else {
					queueMicrotask(respond);
				}
				return stream;
			});

			const run = session.prompt("Submit the researched plan");
			await firstRequestStarted.promise;
			await session.prompt("Add verification coverage", { streamingBehavior });
			releaseFirstRequest.resolve();
			await run;

			expect(request).toBe(3);
			expect(session.planningState.plan).toMatchObject({
				phase: "ready",
				steps: [{ text: "Implement the researched change" }, { text: "Add verification coverage" }],
			});
			const feedbackIndex = session.messages.findIndex(
				(message) =>
					message.role === "user" &&
					Array.isArray(message.content) &&
					message.content.some(
						(content) => content.type === "text" && content.text === "Add verification coverage",
					),
			);
			expect(session.messages[feedbackIndex - 1]).toMatchObject({
				role: "custom",
				customType: "volt-plan-checkpoint",
				content: expect.stringContaining("Phase: draft"),
			});
			session.dispose();
			await session.waitForClosed();
		},
	);

	it.each(["steer", "followUp"] as const)(
		"refreshes queued %s feedback from a ready Build plan onto the Plan tool surface",
		async (streamingBehavior) => {
			const { session } = await createPlanningSession();
			const draft = await session.updatePlan({ steps: [{ text: "Implement the approved change" }] });
			const initialResearchCall = {
				type: "toolCall" as const,
				id: `initial-build-feedback-research-${streamingBehavior}`,
				name: "ls",
				arguments: { path: "." },
			};
			expect(
				await createAgentSessionTestControl(session).evaluateToolCallRequest({
					toolCall: initialResearchCall,
					args: initialResearchCall.arguments,
				} as never),
			).toBeUndefined();
			await createAgentSessionTestControl(session).evaluateToolResult({
				type: "tool_result",
				toolCallId: initialResearchCall.id,
				toolName: initialResearchCall.name,
				input: initialResearchCall.arguments,
				content: [{ type: "text", text: "agent/" }],
				isError: false,
			});
			const ready = await session.submitPlan({
				planId: draft.id,
				expectedRevision: draft.revision,
				title: "Approved change",
				summary: "Implement the approved change.",
			});
			await session.setAgentMode("build");

			const firstRequestStarted = createDeferred<void>();
			const releaseFirstRequest = createDeferred<void>();
			const requestContexts: Array<{ systemPrompt: string; tools: string[] }> = [];
			let request = 0;
			createAgentSessionTestControl(session).setStreamFn((_model, context) => {
				const current = request++;
				requestContexts.push({
					systemPrompt: context.systemPrompt ?? "",
					tools: context.tools?.map((tool) => tool.name) ?? [],
				});
				const stream = new MockAssistantStream();
				const respond = (): void => {
					if (current === 0) {
						stream.push({
							type: "done",
							seq: 1,
							reason: "stop",
							message: createAssistantMessage([{ type: "text", text: "Build turn complete" }], "stop"),
						});
						return;
					}
					const currentPlan = session.planningState.plan!;
					if (current === 1) {
						stream.push({
							type: "done",
							seq: 1,
							reason: "toolUse",
							message: createAssistantMessage(
								[
									{
										type: "toolCall",
										id: `build-feedback-research-${streamingBehavior}`,
										name: "ls",
										arguments: { path: "." },
									},
								],
								"toolUse",
							),
						});
						return;
					}
					if (current === 2) {
						stream.push({
							type: "done",
							seq: 1,
							reason: "toolUse",
							message: createAssistantMessage(
								[
									{
										type: "toolCall",
										id: `update-build-feedback-${streamingBehavior}`,
										name: "update_plan",
										arguments: {
											planId: currentPlan.id,
											expectedRevision: currentPlan.revision,
											...(currentPlan.title === undefined ? {} : { title: currentPlan.title }),
											...(currentPlan.summary === undefined ? {} : { summary: currentPlan.summary }),
											steps: [
												...currentPlan.steps.map((step) => ({ id: step.id, text: step.text })),
												{ text: "Add verification coverage" },
											],
										},
									},
								],
								"toolUse",
							),
						});
						return;
					}
					stream.push({
						type: "done",
						seq: 1,
						reason: "toolUse",
						message: createAssistantMessage(
							[
								{
									type: "toolCall",
									id: `submit-build-feedback-${streamingBehavior}`,
									name: "submit_plan",
									arguments: {
										planId: currentPlan.id,
										expectedRevision: currentPlan.revision,
										...(currentPlan.title === undefined ? {} : { title: currentPlan.title }),
										...(currentPlan.summary === undefined ? {} : { summary: currentPlan.summary }),
									},
								},
							],
							"toolUse",
						),
					});
				};
				if (current === 0) {
					firstRequestStarted.resolve();
					void releaseFirstRequest.promise.then(respond);
				} else {
					queueMicrotask(respond);
				}
				return stream;
			});

			const run = session.prompt("Continue Build work");
			await firstRequestStarted.promise;
			await session.prompt("Add verification coverage", { streamingBehavior });
			releaseFirstRequest.resolve();
			await run;

			expect(request).toBe(4);
			for (const requestContext of requestContexts) {
				expect(requestContext.systemPrompt).toContain("[VOLT PLAN MODE — TRUSTED HOST POLICY]");
				expect(requestContext.tools).toContain("update_plan");
				expect(requestContext.tools).toContain("submit_plan");
				expect(requestContext.tools).not.toContain("mutate_everything");
			}
			expect(session.planningState).toMatchObject({
				mode: "plan",
				plan: {
					id: ready.id,
					phase: "ready",
					steps: [{ text: "Implement the approved change" }, { text: "Add verification coverage" }],
				},
			});
			session.dispose();
			await session.waitForClosed();
		},
	);

	it("requires fresh research after tree navigation restores a draft branch", async () => {
		const { session } = await createPlanningSession();
		const draft = await session.updatePlan({ steps: [{ text: "Implement the researched change" }] });
		await session.sessionWriter.appendMessage({ role: "user", content: "Prepare the plan", timestamp: 1 });
		const branchPointId = await session.sessionWriter.appendMessage(
			createAssistantMessage([{ type: "text", text: "I will research it." }], "stop"),
		);
		const researchCall = {
			type: "toolCall" as const,
			id: "research-before-navigation",
			name: "lsp",
			arguments: { action: "diagnostics" },
		};
		expect(
			await createAgentSessionTestControl(session).evaluateToolCallRequest({
				toolCall: researchCall,
				args: { action: "diagnostics" },
			} as never),
		).toBeUndefined();
		await createAgentSessionTestControl(session).evaluateToolResult({
			type: "tool_result",
			toolCallId: researchCall.id,
			toolName: researchCall.name,
			input: { action: "diagnostics" },
			content: [{ type: "text", text: "No diagnostics" }],
			isError: false,
		});
		await session.submitPlan({
			planId: draft.id,
			expectedRevision: draft.revision,
			title: "Researched change",
			summary: "Implement the researched change.",
		});

		await session.navigateTree(branchPointId, { summarize: false });
		expect(session.planningState).toMatchObject({
			mode: "plan",
			plan: { id: draft.id, revision: draft.revision, phase: "draft" },
		});
		const submitCall = {
			type: "toolCall" as const,
			id: "submit-after-navigation",
			name: "submit_plan",
			arguments: {
				planId: draft.id,
				expectedRevision: draft.revision,
				title: "Researched change",
				summary: "Implement the researched change.",
			},
		};
		expect(
			await createAgentSessionTestControl(session).evaluateToolCallRequest({
				toolCall: submitCall,
				args: submitCall.arguments,
			} as never),
		).toMatchObject({ block: true });

		const freshResearchCall = { ...researchCall, id: "research-after-navigation" };
		expect(
			await createAgentSessionTestControl(session).evaluateToolCallRequest({
				toolCall: freshResearchCall,
				args: { action: "diagnostics" },
			} as never),
		).toBeUndefined();
		await createAgentSessionTestControl(session).evaluateToolResult({
			type: "tool_result",
			toolCallId: freshResearchCall.id,
			toolName: freshResearchCall.name,
			input: { action: "diagnostics" },
			content: [{ type: "text", text: "No diagnostics" }],
			isError: false,
		});
		expect(
			await createAgentSessionTestControl(session).evaluateToolCallRequest({
				toolCall: submitCall,
				args: submitCall.arguments,
			} as never),
		).toBeUndefined();
		session.dispose();
		await session.waitForClosed();
	});

	it("does not count a protocol-level MCP failure as successful Plan research", async () => {
		const source = sourceForMcpConfigPath(join(agentDir, "mcp.json"), {
			scope: "user",
			label: "test",
			precedence: 1,
			shared: false,
		});
		const merged = createEmptyMcpMergedConfig();
		mergeMcpConfigFile(
			merged,
			{
				servers: {
					fake: {
						command: "fake-mcp",
						trustedReads: { tools: ["read_note"] },
					},
				},
			},
			source,
		);
		const manager = new McpManager({
			config: finalizeMcpConfig(merged),
			clientFactory: {
				connect: async () =>
					({
						getServerVersion: () => ({ name: "fake", version: "1.0.0" }),
						listTools: async () => ({
							tools: [
								{
									name: "read_note",
									description: "Read a note",
									inputSchema: { type: "object" },
									annotations: { readOnlyHint: true },
								},
							],
						}),
						listResources: async () => ({ resources: [] }),
						readResource: async () => ({ contents: [] }),
						listPrompts: async () => ({ prompts: [] }),
						getPrompt: async () => ({ messages: [] }),
						callTool: async () => ({
							content: [{ type: "text", text: "read failed" }],
							isError: true,
						}),
						close: async () => undefined,
					}) as McpClientConnection,
			},
			metadataCache: new McpMetadataCache({ agentDir }),
			outputStore: new McpOutputStore({ agentDir, maxOutputBytes: 4096, maxOutputLines: 100 }),
		});
		await manager.connectServer("fake");
		const { session } = await createPlanningSession({ mcpManager: manager });
		const draft = await session.updatePlan({ steps: [{ text: "Implement the researched change" }] });
		const toolEvents: Array<{ toolName: string; result: unknown; isError: boolean }> = [];
		const unsubscribe = session.subscribe((event) => {
			if (event.type === "tool_execution_end") {
				toolEvents.push({ toolName: event.toolName, result: event.result, isError: event.isError });
			}
		});
		let request = 0;
		createAgentSessionTestControl(session).setStreamFn(() => {
			const current = request;
			request += 1;
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				if (current === 0) {
					const message = createAssistantMessage(
						[
							{
								type: "toolCall",
								id: "mcp-failed-read",
								name: "mcp",
								arguments: { action: "call", server: "fake", tool: "read_note" },
							},
						],
						"toolUse",
					);
					stream.push({ type: "done", seq: 1, reason: "toolUse", message });
					return;
				}
				if (current === 1) {
					const message = createAssistantMessage(
						[
							{
								type: "toolCall",
								id: "submit-after-mcp-failure",
								name: "submit_plan",
								arguments: {
									planId: draft.id,
									expectedRevision: draft.revision,
									title: "Blocked plan",
									summary: "This must remain blocked after failed research.",
								},
							},
						],
						"toolUse",
					);
					stream.push({ type: "done", seq: 1, reason: "toolUse", message });
					return;
				}
				const message = createAssistantMessage([{ type: "text", text: "blocked" }], "stop");
				stream.push({ type: "done", seq: 1, reason: "stop", message });
			});
			return stream;
		});

		await session.prompt("Research before submitting the plan");
		unsubscribe();

		expect(toolEvents).toEqual([
			expect.objectContaining({
				toolName: "mcp",
				isError: true,
				result: expect.objectContaining({
					details: {
						result: expect.objectContaining({ action: "call", status: "failed", content: "read failed" }),
						summary: { label: "read failed", risk: "read" },
					},
				}),
			}),
			expect.objectContaining({
				toolName: "submit_plan",
				isError: true,
				result: expect.objectContaining({
					content: [
						expect.objectContaining({
							text: expect.stringContaining("requires at least one successful read operation"),
						}),
					],
				}),
			}),
		]);
		expect(
			session.messages.find((message) => message.role === "toolResult" && message.toolName === "mcp"),
		).toMatchObject({
			isError: true,
			details: {
				result: expect.objectContaining({ action: "call", status: "failed", content: "read failed" }),
			},
		});
		expect(session.planningState.plan).toMatchObject({ id: draft.id, phase: "draft" });
		session.dispose();
		await session.waitForClosed();
	});

	it("restores skipped eager MCP direct tools before retained-context execution enters Build", async () => {
		const source = sourceForMcpConfigPath(join(agentDir, "mcp-direct.json"), {
			scope: "user",
			label: "test",
			precedence: 1,
			shared: false,
		});
		const merged = createEmptyMcpMergedConfig();
		mergeMcpConfigFile(
			merged,
			{
				servers: {
					fake: {
						command: "fake-mcp",
						lifecycle: "eager",
						directTools: ["read_note"],
					},
				},
			},
			source,
		);
		let connections = 0;
		const manager = new McpManager({
			config: finalizeMcpConfig(merged),
			clientFactory: {
				connect: async () => {
					connections += 1;
					return {
						getServerVersion: () => ({ name: "fake", version: "1.0.0" }),
						listTools: async () => ({
							tools: [
								{
									name: "read_note",
									description: "Read a note",
									inputSchema: { type: "object" },
									annotations: { readOnlyHint: true },
								},
							],
						}),
						listResources: async () => ({ resources: [] }),
						readResource: async () => ({ contents: [] }),
						listPrompts: async () => ({ prompts: [] }),
						getPrompt: async () => ({ messages: [] }),
						callTool: async () => ({ content: [{ type: "text", text: "read" }] }),
						close: async () => undefined,
					} as McpClientConnection;
				},
			},
			metadataCache: new McpMetadataCache({ agentDir }),
			outputStore: new McpOutputStore({ agentDir, maxOutputBytes: 4096, maxOutputLines: 100 }),
		});
		await manager.startEagerServers(undefined, { trustedReadsOnly: true });
		expect(connections).toBe(0);
		expect(manager.getDirectToolCandidates()).toEqual([]);

		const directToolName = "mcp__fake__read_note";
		const { session } = await createPlanningSession({ mcpManager: manager, tools: ["mcp", directToolName] });
		expect(session.getActiveToolNames()).not.toContain(directToolName);
		const draft = await session.updatePlan({ steps: [{ text: "Implement with the MCP context" }] });
		const ready = await session.submitPlan({
			planId: draft.id,
			expectedRevision: draft.revision,
			title: "Use restored MCP",
			summary: "Retain context and restore the full Build tool surface.",
		});
		const activated = await session.activatePlan(ready.id, ready.revision, {
			id: "execution-mcp-restore",
			approvedRevision: ready.revision,
			strategy: "retain_context",
			sourceSessionId: session.sessionId,
			targetSessionId: session.sessionId,
		});

		expect(activated.planning.mode).toBe("build");
		expect(connections).toBe(1);
		expect(session.getActiveToolNames()).toContain(directToolName);
		expect(session.getToolDefinition(directToolName)).toBeDefined();

		session.setActiveToolsByName(["mcp"]);
		await session.setAgentMode("plan");
		await session.setAgentMode("build");
		expect(session.getActiveToolNames()).not.toContain(directToolName);
		session.dispose();
		await session.waitForClosed();
	});

	it("serializes overlapping mode transitions, each applying once the one before committed", async () => {
		const source = sourceForMcpConfigPath(join(agentDir, "mcp-toggle.json"), {
			scope: "user",
			label: "test",
			precedence: 1,
			shared: false,
		});
		const merged = createEmptyMcpMergedConfig();
		mergeMcpConfigFile(
			merged,
			{
				servers: {
					fake: {
						command: "fake-mcp",
						lifecycle: "eager",
					},
				},
			},
			source,
		);
		const metadataStarted = createDeferred<void>();
		const finishMetadata = createDeferred<void>();
		const manager = new McpManager({
			config: finalizeMcpConfig(merged),
			clientFactory: {
				connect: async () =>
					({
						getServerVersion: () => ({ name: "fake", version: "1.0.0" }),
						listTools: async () => {
							metadataStarted.resolve();
							await finishMetadata.promise;
							return { tools: [] };
						},
						listResources: async () => ({ resources: [] }),
						readResource: async () => ({ contents: [] }),
						listPrompts: async () => ({ prompts: [] }),
						getPrompt: async () => ({ messages: [] }),
						callTool: async () => ({ content: [] }),
						close: async () => undefined,
					}) as McpClientConnection,
			},
			metadataCache: new McpMetadataCache({ agentDir }),
			outputStore: new McpOutputStore({ agentDir, maxOutputBytes: 4096, maxOutputLines: 100 }),
		});
		const { session } = await createPlanningSession({ mcpManager: manager });
		const committedModes: string[] = [];
		const unsubscribe = session.subscribe((event) => {
			if (event.type === "planning_state_changed") committedModes.push(event.planning.mode);
		});

		// Two transitions overlap, as a Build/Plan toggle pressed twice sends them: they apply one after the other.
		const firstToggle = session.setAgentMode("build");
		const secondToggle = session.setAgentMode("plan");
		await metadataStarted.promise;
		expect(session.agentMode).toBe("plan");
		finishMetadata.resolve();
		const [first, second] = await Promise.all([firstToggle, secondToggle]);

		expect(first.mode).toBe("build");
		expect(second.mode).toBe("plan");
		expect(session.agentMode).toBe("plan");
		expect(committedModes).toEqual(["build", "plan"]);
		unsubscribe();
		session.dispose();
		await session.waitForClosed();
	});

	it("preserves allowlist and exclusion policy across Plan and Build profiles", async () => {
		const allowed = await createPlanningSession({ tools: ["read", "bash", "mutate_everything"] });
		expect(allowed.session.getActiveToolNames()).toEqual(["read", "update_plan", "submit_plan"]);
		await allowed.session.setAgentMode("build");
		expect(allowed.session.getActiveToolNames()).toEqual(["read", "bash", "mutate_everything"]);
		allowed.session.dispose();

		const excluded = await createPlanningSession({ excludeTools: ["read", "inspect"] });
		expect(excluded.session.getActiveToolNames()).not.toContain("read");
		expect(excluded.session.getActiveToolNames()).not.toContain("inspect");
		await excluded.session.setAgentMode("build");
		expect(excluded.session.getActiveToolNames()).not.toContain("read");
		expect(excluded.session.getActiveToolNames()).not.toContain("inspect");
		excluded.session.dispose();
	});

	it("freezes approved scope, tracks progress separately, and requires reapproval for replanning", async () => {
		const { session } = await createPlanningSession();
		const draft = await session.updatePlan({
			title: "Implement native planning",
			summary: "Wire the shared state through every surface.",
			steps: [{ text: "Inspect the architecture" }, { text: "Implement the workflow" }],
		});
		expect(draft.revision).toBe(1);
		expect(draft.steps.every((step) => step.id.length > 0 && step.status === "pending")).toBe(true);
		const draftPolicy = session.state.systemPrompt;
		expect(draftPolicy).toContain("[VOLT PLAN MODE — TRUSTED HOST POLICY]");
		expect(draftPolicy).not.toContain(draft.id);
		expect(draftPolicy).not.toContain("Revision:");
		await expect(
			session.updatePlan({
				planId: draft.id,
				expectedRevision: draft.revision,
				title: draft.title,
				summary: draft.summary,
				steps: draft.steps.map((step) => ({ id: step.id, text: step.text })),
			}),
		).rejects.toThrow("made no changes");
		await expect(
			session.submitPlan({
				planId: draft.id,
				expectedRevision: 0,
				title: "Implement native planning",
				summary: "Wire the shared state through every surface.",
			}),
		).rejects.toMatchObject({ code: "stale_revision" });

		const ready = await session.submitPlan({
			planId: draft.id,
			expectedRevision: draft.revision,
			title: "Implement native planning",
			summary: "Wire the shared state through every surface.",
		});
		expect(ready.phase).toBe("ready");
		expect(ready.revision).toBe(2);
		expect(session.state.systemPrompt).toBe(draftPolicy);

		await session.setAgentMode("build");
		expect(session.planningState.plan).toMatchObject({ id: draft.id, phase: "ready" });
		await session.setAgentMode("plan");
		const changed = await session.changePlan(draft.id, ready.revision);
		expect(changed).toMatchObject({ mode: "plan", plan: { phase: "draft", revision: 3 } });

		const readyAgain = await session.submitPlan({
			planId: draft.id,
			expectedRevision: 3,
			title: "Implement native planning",
			summary: "Wire the shared state through every surface.",
		});
		const execution = {
			id: "execution-1",
			approvedRevision: readyAgain.revision,
			strategy: "retain_context" as const,
			sourceSessionId: session.sessionId,
			targetSessionId: session.sessionId,
		};
		const activated = await session.activatePlan(draft.id, readyAgain.revision, execution);
		expect(activated).toMatchObject({
			activated: true,
			planning: { mode: "build", plan: { phase: "active" } },
		});
		expect(session.getActiveToolNames()).toContain("update_plan_progress");
		expect(session.getActiveToolNames()).toContain("request_replan");
		expect(session.getActiveToolNames()).not.toContain("update_plan");
		expect(session.getActiveToolNames()).not.toContain("submit_plan");
		await expect(
			session.updatePlan({
				planId: draft.id,
				expectedRevision: activated.planning.plan!.revision,
				steps: [{ text: "Replace the approved scope" }],
			}),
		).rejects.toThrow("only in Plan mode");

		const beforeStart = session.planningState.plan!;
		const active = await session.updatePlanProgress({
			planId: beforeStart.id,
			expectedRevision: beforeStart.revision,
			updates: [{ id: beforeStart.steps[0]!.id, status: "in_progress" }],
		});
		const executionPolicy = session.state.systemPrompt;
		const executionTools = session.getActiveToolNames();
		expect(executionPolicy).toContain("[VOLT APPROVED PLAN — TRUSTED HOST POLICY]");
		expect(executionPolicy).not.toContain(active.id);
		expect(executionPolicy).not.toContain("Revision:");
		const progressTool = session.state.tools.find((tool) => tool.name === "update_plan_progress")!;
		const progressResult = await progressTool.execute("progress-1", {
			planId: active.id,
			expectedRevision: active.revision,
			updates: [{ id: active.steps[0]!.id, status: "completed", note: "Architecture inspected" }],
		});
		const progressText = progressResult.content.find((content) => content.type === "text")?.text ?? "";
		expect(progressText).toContain(`"planId":"${active.id}"`);
		expect(progressText).not.toContain(active.summary!);
		expect(progressText).not.toContain("execution");
		const progressed = session.planningState.plan!;
		expect(progressed.steps.map((step) => ({ id: step.id, text: step.text }))).toEqual(
			active.steps.map((step) => ({ id: step.id, text: step.text })),
		);
		expect(progressed.steps[0]).toMatchObject({ status: "completed", note: "Architecture inspected" });
		expect(session.state.systemPrompt).toBe(executionPolicy);
		expect(session.getActiveToolNames()).toEqual(executionTools);
		await expect(
			session.updatePlanProgress({
				planId: progressed.id,
				expectedRevision: progressed.revision,
				updates: [{ id: "unknown", status: "completed" }],
			}),
		).rejects.toThrow("unknown executable leaf id");

		const replanning = await session.requestReplan({
			planId: progressed.id,
			expectedRevision: progressed.revision,
			reason: "Implementation revealed a required verification step",
		});
		expect(replanning).toMatchObject({
			mode: "plan",
			plan: { phase: "draft", revision: progressed.revision + 1 },
		});
		expect(replanning.plan?.execution).toBeUndefined();
		expect(() => parsePlanningState(replanning)).not.toThrow();

		const revised = await session.updatePlan({
			planId: replanning.plan!.id,
			expectedRevision: replanning.plan!.revision,
			title: replanning.plan!.title,
			summary: replanning.plan!.summary,
			steps: [
				...replanning.plan!.steps.map((step) => ({ id: step.id, text: step.text })),
				{ text: "Verify the coordinated surfaces" },
			],
		});
		expect(revised.steps[0]).toMatchObject({ status: "completed", note: "Architecture inspected" });
		expect(revised.steps.at(-1)).toMatchObject({ status: "pending" });

		const revisedReady = await session.submitPlan({
			planId: revised.id,
			expectedRevision: revised.revision,
			title: revised.title!,
			summary: revised.summary!,
		});
		const reactivated = await session.activatePlan(revised.id, revisedReady.revision, {
			...execution,
			id: "execution-2",
			approvedRevision: revisedReady.revision,
		});
		const reactivatedPlan = reactivated.planning.plan!;
		const executionCheckpoint = createPlanExecutionPrompt(reactivatedPlan);
		expect(executionCheckpoint).toContain("[x] Inspect the architecture — Architecture inspected");
		expect(executionCheckpoint).toContain(`Revision: ${reactivatedPlan.revision}`);
		let completed = reactivatedPlan;
		for (const step of reactivatedPlan.steps.filter((step) => step.status !== "completed")) {
			const started = await session.updatePlanProgress({
				planId: completed.id,
				expectedRevision: completed.revision,
				updates: [{ id: step.id, status: "in_progress" }],
			});
			completed = await session.updatePlanProgress({
				planId: started.id,
				expectedRevision: started.revision,
				updates: [{ id: step.id, status: "completed" }],
			});
		}
		expect(completed.phase).toBe("completed");
		expect(session.getActiveToolNames()).not.toContain("update_plan_progress");
		expect(session.getActiveToolNames()).not.toContain("request_replan");
		session.dispose();
		await session.waitForClosed();
	});

	it("tracks hierarchical substeps as executable leaves and derives group progress", async () => {
		const { session } = await createPlanningSession();
		const draft = await session.updatePlan({
			title: "Implement grouped planning",
			summary: "Group related executable work without limiting checklist size.",
			steps: [
				{
					text: "Implement hierarchical planning",
					substeps: [{ text: "Persist substeps" }, { text: "Render grouped progress" }],
				},
				{ text: "Verify the integrated workflow" },
			],
		});
		const group = draft.steps[0]!;
		expect(group).toMatchObject({ status: "pending" });
		expect(group.substeps).toHaveLength(2);
		expect(new Set([group.id, ...group.substeps!.map((substep) => substep.id)]).size).toBe(3);
		const detached = session.planningState;
		detached.plan!.steps[0]!.substeps![0]!.text = "Mutated projection";
		expect(session.planningState.plan!.steps[0]!.substeps![0]!.text).toBe("Persist substeps");

		const ready = await session.submitPlan({
			planId: draft.id,
			expectedRevision: draft.revision,
			title: draft.title!,
			summary: draft.summary!,
		});
		const activated = await session.activatePlan(ready.id, ready.revision, {
			id: "hierarchical-execution",
			approvedRevision: ready.revision,
			strategy: "retain_context",
			sourceSessionId: session.sessionId,
			targetSessionId: session.sessionId,
		});
		const active = activated.planning.plan!;
		await expect(
			session.updatePlanProgress({
				planId: active.id,
				expectedRevision: active.revision,
				updates: [{ id: active.steps[0]!.id, status: "completed" }],
			}),
		).rejects.toThrow("cannot update group outcome id");

		const firstSubstep = active.steps[0]!.substeps![0]!;
		const started = await session.updatePlanProgress({
			planId: active.id,
			expectedRevision: active.revision,
			updates: [{ id: firstSubstep.id, status: "in_progress", note: "Started persistence" }],
		});
		expect(started.steps[0]).toMatchObject({ status: "in_progress" });
		expect(started.steps[0]!.substeps![0]).toMatchObject({
			status: "in_progress",
			note: "Started persistence",
		});

		const secondStarted = await session.updatePlanProgress({
			planId: started.id,
			expectedRevision: started.revision,
			updates: [
				{ id: firstSubstep.id, status: "completed" },
				{ id: started.steps[0]!.substeps![1]!.id, status: "in_progress" },
			],
		});
		const groupedComplete = await session.updatePlanProgress({
			planId: secondStarted.id,
			expectedRevision: secondStarted.revision,
			updates: [
				{ id: secondStarted.steps[0]!.substeps![1]!.id, status: "completed" },
				{ id: secondStarted.steps[1]!.id, status: "in_progress" },
			],
		});
		expect(groupedComplete.phase).toBe("active");
		expect(groupedComplete.steps[0]).toMatchObject({ status: "completed" });
		expect(formatPlanCheckpoint({ mode: "build", plan: groupedComplete })).toContain("1.1. [x] Persist substeps");

		const completed = await session.updatePlanProgress({
			planId: groupedComplete.id,
			expectedRevision: groupedComplete.revision,
			updates: [{ id: groupedComplete.steps[1]!.id, status: "completed" }],
		});
		expect(completed.phase).toBe("completed");
		expect(completed.steps[0]!.substeps?.every((substep) => substep.status === "completed")).toBe(true);
		session.dispose();
		await session.waitForClosed();
	});

	it("names each item on one short line and carries its detail through approval and progress", async () => {
		const { session } = await createPlanningSession();
		const outcomeDetail = "Every run record names the worktree it reviewed.";
		const leafDetail = "Only when worktreePath resolves inside the repository root; run-record tests cover it.";
		const draft = await session.updatePlan({
			title: "Fix review findings in the reviewed worktree",
			summary: "Record the reviewed worktree and open the fix conversation there.",
			steps: [
				{
					text: "  Run records carry\n the reviewed worktree ",
					detail: `  ${outcomeDetail} `,
					substeps: [
						{ text: "Keep the field in parseRun", detail: leafDetail },
						{ text: "Refuse mismatched follow-ups" },
					],
				},
				{ text: "x".repeat(PLAN_ITEM_TEXT_MAX_CHARS), detail: "   " },
			],
		});
		const [group, last] = draft.steps as [PlanState["steps"][number], PlanState["steps"][number]];
		// The text is one line; an empty detail is no detail.
		expect(group).toMatchObject({ text: "Run records carry the reviewed worktree", detail: outcomeDetail });
		expect(group.substeps![0]).toMatchObject({ text: "Keep the field in parseRun", detail: leafDetail });
		expect(group.substeps![1]).not.toHaveProperty("detail");
		expect(last).not.toHaveProperty("detail");

		// Text a checklist line cannot hold is refused, saying where the rest belongs, and commits nothing.
		for (const steps of [
			[{ text: "x".repeat(PLAN_ITEM_TEXT_MAX_CHARS + 1) }],
			[{ text: "Outcome", substeps: [{ text: "y".repeat(PLAN_ITEM_TEXT_MAX_CHARS + 1) }] }],
		]) {
			await expect(
				session.updatePlan({ planId: draft.id, expectedRevision: draft.revision, steps }),
			).rejects.toThrow(
				`at most ${PLAN_ITEM_TEXT_MAX_CHARS} characters; this one has ${PLAN_ITEM_TEXT_MAX_CHARS + 1}`,
			);
		}
		await expect(
			session.updatePlan({ planId: draft.id, expectedRevision: draft.revision, steps: [{ text: "z".repeat(80) }] }),
		).rejects.toThrow("move the specifics to its detail");
		expect(session.planningState.plan).toMatchObject({ revision: draft.revision });

		// A detail alone is a change to the draft.
		const revised = await session.updatePlan({
			planId: draft.id,
			expectedRevision: draft.revision,
			steps: [
				{
					id: group.id,
					text: group.text,
					detail: group.detail,
					substeps: [
						{ id: group.substeps![0]!.id, text: "Keep the field in parseRun", detail: leafDetail },
						{
							id: group.substeps![1]!.id,
							text: "Refuse mismatched follow-ups",
							detail: "In assertFollowsReviewOf.",
						},
					],
				},
				{ id: last.id, text: "Verify the handoff" },
			],
		});
		expect(revised.revision).toBe(draft.revision + 1);
		expect(revised.steps[0]!.substeps![1]).toMatchObject({
			id: group.substeps![1]!.id,
			detail: "In assertFollowsReviewOf.",
		});

		// The model's checkpoint gives each detail under its item.
		const checkpoint = formatPlanCheckpoint({ mode: "plan", plan: revised });
		expect(checkpoint).toContain(
			`1. [ ] Run records carry the reviewed worktree (id: ${group.id})\n   Detail: ${outcomeDetail}\n`,
		);
		expect(checkpoint).toContain(
			`   1.1. [ ] Keep the field in parseRun (id: ${group.substeps![0]!.id})\n      Detail: ${leafDetail}\n`,
		);
		expect(checkpoint).toMatch(/\n2\. \[ \] Verify the handoff \(id: [^)]+\)$/);

		const ready = await session.submitPlan({
			planId: revised.id,
			expectedRevision: revised.revision,
			title: revised.title!,
			summary: revised.summary!,
		});
		const activated = await session.activatePlan(ready.id, ready.revision, {
			id: "detail-execution",
			approvedRevision: ready.revision,
			strategy: "retain_context",
			sourceSessionId: session.sessionId,
			targetSessionId: session.sessionId,
		});
		const active = activated.planning.plan!;
		const started = await session.updatePlanProgress({
			planId: active.id,
			expectedRevision: active.revision,
			updates: [{ id: group.substeps![0]!.id, status: "in_progress", note: "Started" }],
		});
		expect(started.steps[0]).toMatchObject({ status: "in_progress", detail: outcomeDetail });
		expect(started.steps[0]!.substeps![0]).toMatchObject({
			status: "in_progress",
			detail: leafDetail,
			note: "Started",
		});
		session.dispose();
		await session.waitForClosed();
	});

	it("keeps a retained item's progress only while its text and detail are unchanged", () => {
		const previous: PlanState = {
			id: "plan",
			revision: 3,
			phase: "draft",
			steps: [
				{ id: "a", text: "Parse config", detail: "Reject unknown keys.", status: "completed", note: "Verified" },
			],
		};
		expect(
			canonicalizePlanSteps([{ id: "a", text: "Parse config", detail: "Reject unknown keys." }], previous),
		).toEqual(previous.steps);
		for (const detail of ["Warn on unknown keys.", undefined]) {
			expect(canonicalizePlanSteps([{ id: "a", text: "Parse config", detail }], previous)).toEqual([
				{ id: "a", text: "Parse config", ...(detail ? { detail } : {}), status: "pending" },
			]);
		}
	});

	it("rejects id-less duplicate drafts and non-ready handoffs", async () => {
		const { session } = await createPlanningSession();
		const draft = await session.updatePlan({
			title: "Harden lifecycle",
			summary: "Guard the transition boundaries.",
			steps: [{ text: "Audit transitions" }, { text: "Add guards" }],
		});
		await expect(
			session.updatePlan({
				planId: draft.id,
				expectedRevision: draft.revision,
				steps: draft.steps.map((step) => ({ text: step.text })),
			}),
		).rejects.toThrow("made no changes");
		expect(session.planningState.plan).toMatchObject({ id: draft.id, revision: draft.revision });

		const execution = {
			id: "handoff-1",
			approvedRevision: draft.revision,
			strategy: "new_session" as const,
			sourceSessionId: session.sessionId,
			targetSessionId: "target-session",
		};
		await expect(session.markPlanHandedOff(draft.id, draft.revision, execution)).rejects.toThrow(
			"Only a ready plan can be handed off",
		);

		const ready = await session.submitPlan({
			planId: draft.id,
			expectedRevision: draft.revision,
			title: "Harden lifecycle",
			summary: "Guard the transition boundaries.",
		});
		const handedOff = await session.markPlanHandedOff(draft.id, ready.revision, {
			...execution,
			approvedRevision: ready.revision,
		});
		expect(handedOff).toMatchObject({ mode: "build", plan: { phase: "handed_off" } });
		session.dispose();
		await session.waitForClosed();
	});

	it("refuses synchronous plan mutations while a queued transition is suspended", async () => {
		const { session } = await createPlanningSession();
		const draft = await session.updatePlan({
			title: "Guarded",
			summary: "Synchronous mutators must not interleave with suspended transitions.",
			steps: [{ text: "Hold the boundary" }],
		});
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const tools = (session as unknown as { _tools: { prepareUnrestrictedMcpForBuild(): Promise<void> } })._tools;
		const original = tools.prepareUnrestrictedMcpForBuild.bind(tools);
		tools.prepareUnrestrictedMcpForBuild = async () => {
			await gate;
			await original();
		};
		const transition = session.setAgentMode("build");
		await new Promise((resolve) => setImmediate(resolve));
		await expect(
			session.updatePlan({
				planId: draft.id,
				expectedRevision: draft.revision,
				steps: [{ text: "Rewrite mid-transition" }],
			}),
		).rejects.toThrow("while a planning transition is in progress");
		release();
		await transition;
		expect(session.planningState).toMatchObject({ mode: "build", plan: { id: draft.id, revision: draft.revision } });
		session.dispose();
		await session.waitForClosed();
	});

	it("turns manual Plan-mode re-entry during execution into a valid draft", async () => {
		const { session } = await createPlanningSession();
		await session.setAgentMode("plan");
		const draft = await session.updatePlan({ steps: [{ text: "Implement the approved change" }] });
		const ready = await session.submitPlan({
			planId: draft.id,
			expectedRevision: draft.revision,
			title: "Approved change",
			summary: "Implement and verify the approved change.",
		});
		await session.activatePlan(ready.id, ready.revision, {
			id: "execution-manual-replan",
			approvedRevision: ready.revision,
			strategy: "retain_context",
			sourceSessionId: session.sessionId,
			targetSessionId: session.sessionId,
		});

		const replanning = await session.setAgentMode("plan");
		expect(replanning).toMatchObject({ mode: "plan", plan: { phase: "draft" } });
		expect(replanning.plan?.execution).toBeUndefined();
		expect(() => parsePlanningState(replanning)).not.toThrow();
		const checkpoints = session.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "custom_message" && entry.customType === "volt-plan-checkpoint");
		expect(checkpoints).toHaveLength(1);
		expect(checkpoints[0]).toMatchObject({
			content: expect.stringContaining(`Revision: ${replanning.plan!.revision}`),
			display: false,
		});
		expect(session.getActiveToolNames()).toContain("update_plan");
		expect(session.getActiveToolNames()).not.toContain("update_plan_progress");
		session.dispose();
		await session.waitForClosed();
	});

	it("restores a missing canonical plan checkpoint once", async () => {
		const settingsManager = SettingsManager.create(tempDir, agentDir);
		const sessionManager = SessionManager.inMemory(tempDir);
		const resourceLoader = new DefaultResourceLoader({ cwd: tempDir, agentDir, settingsManager });
		await resourceLoader.reload();
		await sessionManager.logWriter.appendMessage({ role: "user", content: "Continue the active plan", timestamp: 1 });
		await sessionManager.logWriter.appendPlanningState({
			mode: "build",
			plan: {
				id: "restored-plan",
				revision: 7,
				phase: "active",
				title: "Restored plan",
				summary: "Resume from durable state.",
				steps: [{ id: "restored-step", text: "Finish the implementation", status: "in_progress", note: "Started" }],
				execution: {
					id: "restored-execution",
					approvedRevision: 6,
					strategy: "retain_context",
					sourceSessionId: sessionManager.getSessionId(),
					targetSessionId: sessionManager.getSessionId(),
				},
			},
		});

		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir,
			model: getModel("anthropic", "claude-haiku-4-5")!,
			settingsManager,
			sessionManager,
			resourceLoader,
			sessionStartEvent: { type: "session_start", reason: "resume" },
		});
		const checkpoints = session.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "custom_message" && entry.customType === "volt-plan-checkpoint");
		expect(checkpoints).toHaveLength(1);
		expect(checkpoints[0]).toMatchObject({
			content: expect.stringContaining("Revision: 7"),
			display: false,
		});
		expect(session.messages.at(-1)).toMatchObject({
			role: "custom",
			customType: "volt-plan-checkpoint",
			content: expect.stringContaining("[>] Finish the implementation — Started"),
		});
		expect(session.state.systemPrompt).not.toContain("restored-plan");
		session.dispose();
		await session.waitForClosed();
	});

	it("rejects invalid hierarchy depth, duplicate ids, and non-derived group status", () => {
		const groupedPlan = {
			id: "plan",
			revision: 1,
			phase: "draft",
			steps: [
				{
					id: "group",
					text: "Grouped outcome",
					status: "pending",
					substeps: [{ id: "leaf", text: "Executable leaf", status: "completed" }],
				},
			],
		};
		expect(() => parsePlanningState({ mode: "plan", plan: groupedPlan })).toThrow("derived substep status");
		expect(() =>
			parsePlanningState({
				mode: "plan",
				plan: {
					...groupedPlan,
					steps: [
						{
							...groupedPlan.steps[0],
							status: "completed",
							substeps: [{ id: "group", text: "Duplicate id", status: "completed" }],
						},
					],
				},
			}),
		).toThrow("Plan item id is duplicated");
		expect(() =>
			parsePlanningState({
				mode: "plan",
				plan: {
					...groupedPlan,
					steps: [
						{
							...groupedPlan.steps[0],
							status: "pending",
							substeps: [
								{
									id: "leaf",
									text: "Nested leaf",
									status: "pending",
									substeps: [],
								},
							],
						},
					],
				},
			}),
		).toThrow("unsupported field: substeps");
	});

	it("reads an item's detail on outcomes and substeps and rejects an empty one", () => {
		const plan = (leafDetail: string) => ({
			id: "plan",
			revision: 1,
			phase: "draft",
			steps: [
				{
					id: "group",
					text: "Grouped outcome",
					detail: "What the outcome delivers.",
					status: "pending",
					substeps: [{ id: "leaf", text: "Executable leaf", detail: leafDetail, status: "pending" }],
				},
			],
		});
		const parsed = parsePlanningState({ mode: "plan", plan: plan("How the leaf is verified.") });
		expect(parsed.plan?.steps[0]).toMatchObject({ detail: "What the outcome delivers." });
		expect(parsed.plan?.steps[0]?.substeps?.[0]).toMatchObject({ detail: "How the leaf is verified." });
		expect(() => parsePlanningState({ mode: "plan", plan: plan("  ") })).toThrow("detail must be a non-empty string");
	});

	it("accepts long checklists and rejects oversized semantic state", () => {
		const longChecklist = parsePlanningState({
			mode: "plan",
			plan: {
				id: "plan",
				revision: 1,
				phase: "draft",
				steps: Array.from({ length: 65 }, (_, index) => ({
					id: `step-${index}`,
					text: `Step ${index}`,
					status: "pending",
				})),
			},
		});
		expect(longChecklist.plan?.steps).toHaveLength(65);

		expect(() =>
			parsePlanningState({
				mode: "plan",
				plan: {
					id: "plan",
					revision: 1,
					phase: "draft",
					summary: "x".repeat(PLAN_MAX_SERIALIZED_BYTES),
					steps: [],
				},
			}),
		).toThrow("byte limit");
	});
});
