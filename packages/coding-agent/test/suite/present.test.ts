import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FINAL_RESPONSE_POLICY } from "@hansjm10/volt-agent-core";
import { applyReplayPolicy, type Context, fauxAssistantMessage, fauxThinking, fauxToolCall } from "@hansjm10/volt-ai";
import { Type } from "typebox";
import { expect, it } from "vitest";
import type { ExtensionFactory, ToolResultEventResult } from "../../src/core/extensions/types.ts";
import { convertToLlm } from "../../src/core/messages.ts";
import { localProfile } from "../../src/core/protocol/profiles.ts";
import { sessionProjectionSource } from "../../src/core/protocol/projection/entries.ts";
import { projectTranscriptItem } from "../../src/core/protocol/projection/transcript.ts";
import { policyTimeline } from "../../src/core/session/provider-policy.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { getScratchDirectoryName, getScratchSessionsDirectory } from "../../src/core/session-scratch.ts";
import { encodeSolidPng } from "../utilities/test-images.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";
import { createHostHarness } from "./host-harness.ts";

it("keeps the caption regex out of both Codex tool catalogs on a text prompt", async () => {
	const h = await createHarness({ api: "openai-codex-responses" });
	try {
		let request: Context | undefined;
		h.setResponses([
			(context) => {
				request = context;
				return fauxAssistantMessage("ok");
			},
		]);
		await h.session.prompt("Hello");
		for (const tools of [request!.tools, request!.providerPrefix!.tools]) {
			const parameters = tools?.find(({ name }) => name === "present")?.parameters;
			expect(parameters).toHaveProperty("properties.images.items.required", ["path"]);
			expect(parameters).toHaveProperty("properties.images.items.properties.caption.maxLength", 256);
			expect(parameters).not.toHaveProperty("properties.images.items.properties.caption.pattern");
		}
	} finally {
		await h.cleanup();
	}
});

it("offers present only in ordinary Build requests, including in the cached provider catalog", async () => {
	const h = await createHarness({ systemPrompt: "" });
	try {
		const runtime = h.control.toolRuntime;
		const catalog = runtime.providerCatalog()!;
		expect(catalog.tools.map(({ name }) => name)).toContain("present");
		expect(runtime.trustedOperationResolver("present")?.resolve({})).toMatchObject({
			capabilities: ["workspace.read", "session.execution"],
		});
		const check = (mode: keyof typeof catalog.selections) => {
			expect(h.session.getActiveToolNames()).toEqual(catalog.selections[mode]);
			expect(h.session.getActiveToolNames().includes("present")).toBe(mode === "build");
			expect(h.session.getAllTools().some(({ name }) => name === "present")).toBe(mode === "build");
			expect(h.session.systemPrompt.includes("call present alone")).toBe(mode === "build");
		};
		check("build");
		await h.session.startGoal("Complete the export");
		check("goal");
		await h.session.stopGoal();
		check("build");
		await h.session.setAgentMode("plan");
		check("plan");
		h.setResponses([fauxAssistantMessage("ok")]);
		await h.session.prompt("Research");
		const draft = await h.session.updatePlan({ title: "T", summary: "S", steps: [{ text: "one" }] });
		await h.session.submitPlan({ planId: draft.id, expectedRevision: draft.revision, title: "T", summary: "S" });
		const ready = h.session.planningState.plan!;
		await h.session.activatePlan(ready.id, ready.revision, {
			strategy: "retain_context",
			id: "r",
			approvedRevision: ready.revision,
			sourceSessionId: h.session.sessionId,
			targetSessionId: h.session.sessionId,
		});
		check("approved");
		expect(runtime.providerCatalog()).toEqual(catalog);
	} finally {
		await h.cleanup();
	}
});

it.each([false, true])(
	"disables tools for exactly the final reply and replays that boundary (blockImages=%s)",
	async (blockImages) => {
		const h = await createHostHarness({ globalSettings: { images: { blockImages } } });
		try {
			const conversation = await h.openStartup();
			const { session } = conversation;
			const bytes = await encodeSolidPng(3, 2);
			writeFileSync(join(h.tempDir, "good.png"), bytes);
			const requests: Context[] = [];
			const record = (answer: ReturnType<typeof fauxAssistantMessage>) => (ctx: Context) => {
				requests.push(ctx);
				return answer;
			};
			const select = (path: string) => fauxToolCall("present", { images: [{ path }] });
			h.faux.setResponses([
				record(fauxAssistantMessage(select("bad.png"), { stopReason: "toolUse" })),
				record(fauxAssistantMessage(select("good.png"), { stopReason: "toolUse" })),
				record(fauxAssistantMessage("Here it is")),
				record(fauxAssistantMessage("Next")),
			]);
			await session.prompt("Show me");
			expect(requests).toHaveLength(3);
			expect(requests[2].tools).toEqual([]);
			expect(requests[2].systemPrompt).toContain(FINAL_RESPONSE_POLICY);
			await session.prompt("Continue");
			expect(requests).toHaveLength(4);
			for (const index of [0, 1, 3]) {
				expect(requests[index].tools?.map(({ name }) => name)).toContain("present");
				expect(requests[index].systemPrompt).not.toContain(FINAL_RESPONSE_POLICY);
			}
			for (const request of requests.slice(2)) {
				expect(JSON.stringify(request.messages).includes(bytes.toString("base64"))).toBe(!blockImages);
			}
			const ref = session.sessionRef!;
			await h.host.close(conversation);
			const reopened = await createHarness({ sessionManager: await SessionManager.open(ref) });
			try {
				const state = reopened.control.conversation.state;
				const messages = applyReplayPolicy(convertToLlm([...state.context.messages]));
				expect(policyTimeline(state, messages, false)?.map(({ mode }) => mode)).toEqual([
					"build",
					"final",
					"build",
				]);
				expect(reopened.session.getActiveToolNames()).toContain("present");
				expect(JSON.stringify(messages)).toContain(bytes.toString("base64"));
			} finally {
				await reopened.cleanup();
			}
		} finally {
			await h.cleanup();
		}
	},
);

it.each(["draft", true])(
	"preserves SDK present details without trusting finalResponse=%s on reopen",
	async (finalResponse) => {
		const details = { finalResponse };
		const h = await createHostHarness({
			customTools: [
				{
					name: "present",
					label: "Draft",
					description: "Create a draft",
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: "draft" }], details }),
				},
			],
		});
		try {
			const conversation = await h.openStartup();
			const { session } = conversation;
			h.faux.setResponses([
				fauxAssistantMessage(fauxToolCall("present", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("Done"),
			]);
			await session.prompt("Draft");
			const result = session.messages.find((message) => message.role === "toolResult");
			expect(result?.isError).toBe(false);
			expect(result?.details).toEqual(details);
			const ref = session.sessionRef!;
			await h.host.close(conversation);
			const reopened = await createHarness({ sessionManager: await SessionManager.open(ref) });
			try {
				const state = reopened.control.conversation.state;
				const messages = applyReplayPolicy(convertToLlm([...state.context.messages]));
				expect(messages.find((m) => m.role === "toolResult")?.details).toEqual(details);
				expect(policyTimeline(state, messages, false)).toBeUndefined();
			} finally {
				await reopened.cleanup();
			}
		} finally {
			await h.cleanup();
		}
	},
);

it.each(["details", "content", "failed call", "marked error", "non-object details", "name"])(
	"replays the actual request when a result hook changes %s",
	async (change) => {
		const h = await createHarness({
			api: "openai-codex-responses",
			extensionFactories: [
				(volt) => {
					volt.on("message_end", ({ message }) => {
						if (change === "failed call" && message.role === "assistant" && message.stopReason === "stop") {
							return {
								message: {
									...message,
									diagnostics: [{ type: "runtime_final_response", timestamp: message.timestamp }],
								},
							};
						}
						if (change === "name" && message.role === "toolResult" && message.toolName === "present") {
							return { message: { ...message, toolName: "display_image" } };
						}
					});
					volt.on("tool_result", (event): ToolResultEventResult | undefined => {
						if (event.toolName !== "present" || change === "name") return;
						if (change === "marked error") return { isError: true };
						if (change === "non-object details") return { details: "redacted" };
						if (change === "details") return { details: {} };
						if (change === "content") return { content: [{ type: "text", text: "redacted" }] };
						// A failed execution has no final disposition, even if a hook makes it look successful.
						return {
							isError: false,
							details: { finalImages: [{}], finalResponse: true },
							content: [
								{ type: "text", text: "attached" },
								{ type: "image", data: "AA==", mimeType: "image/png" },
							],
						};
					});
				},
			],
		});
		try {
			const path = "preview.png";
			if (change !== "failed call") writeFileSync(join(h.tempDir, path), encodeSolidPng(3, 2));
			const frames: Context[] = [];
			h.setResponses([
				fauxAssistantMessage(fauxToolCall("present", { images: [{ path }] }), { stopReason: "toolUse" }),
				...["reported", "next"].map((text) => (ctx: Context) => {
					frames.push(ctx);
					return fauxAssistantMessage(text);
				}),
			]);
			await h.session.prompt("Show me");
			await h.session.prompt("Continue");
			const final = change !== "failed call" && change !== "marked error";
			expect(frames[0].systemPrompt?.includes(FINAL_RESPONSE_POLICY)).toBe(final);
			if (change === "failed call") {
				const source = sessionProjectionSource(h.sessionManager);
				const result = h.sessionManager
					.getBranch()
					.findLast((e) => e.type === "message" && e.message.role === "toolResult");
				const view = projectTranscriptItem(source.entry(result!.id)!, source, localProfile.projection);
				expect(view).toMatchObject({ status: "completed", imageCount: 1 });
				expect(view?.finalImages).toBeUndefined();
			}
			const controls = frames[0].providerPrefix!.controls;
			expect(controls.at(-1)!.active).toEqual(final ? [] : h.session.getActiveToolNames());
			if (change === "non-object details") {
				expect(frames[1].providerPrefix).toBeUndefined();
				return;
			}
			const replay = frames[1].providerPrefix!.controls;
			expect(final ? replay.slice(0, -1) : replay).toEqual(controls);
			expect(replay.at(-1)!.active).toEqual(h.session.getActiveToolNames());
		} finally {
			await h.cleanup();
		}
	},
);

const compactPreview: ExtensionFactory = (volt) => {
	volt.on("session_before_compact", ({ preparation }) => ({
		compaction: {
			summary: "Show the preview",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		},
	}));
};

it.each([true, false])(
	"restores the saved request across pre-prompt overflow recovery (present succeeded: %s)",
	async (success) => {
		const h = await createHostHarness({ globalSettings: { compaction: { enabled: false } } });
		try {
			const conversation = await h.openStartup();
			const path = "preview.png";
			if (success) writeFileSync(join(h.tempDir, path), encodeSolidPng(3, 2));
			h.faux.setResponses([
				fauxAssistantMessage(fauxToolCall("present", { images: [{ path }] }), { stopReason: "toolUse" }),
				fauxAssistantMessage("", {
					stopReason: "error",
					error: { kind: "context_overflow", retryable: false, message: "prompt is too long" },
				}),
			]);
			await conversation.session.prompt("Show me");
			const ref = conversation.session.sessionRef!;
			await h.host.close(conversation);
			const reopened = await createHarness({
				sessionManager: await SessionManager.open(ref),
				settings: { compaction: { keepRecentTokens: 1 } },
				extensionFactories: [compactPreview],
			});
			try {
				const requests: Context[] = [];
				reopened.setResponses(
					["recovered", "next"].map((text) => (ctx: Context) => {
						requests.push(ctx);
						return fauxAssistantMessage(text);
					}),
				);
				await reopened.session.prompt("New work");
				expect(reopened.eventsOfType("compaction_end")).toMatchObject([{ reason: "overflow", willRetry: true }]);
				expect(requests).toHaveLength(2);
				expect(requests[0].messages.some((m) => getMessageText(m) === "New work")).toBe(false);
				expect(requests[0].tools?.length === 0).toBe(success);
				expect(requests[0].systemPrompt?.includes(FINAL_RESPONSE_POLICY)).toBe(success);
				expect(getMessageText(requests[1].messages.at(-1))).toBe("New work");
				expect(requests[1].tools?.map(({ name }) => name)).toContain("present");
			} finally {
				await reopened.cleanup();
			}
		} finally {
			await h.cleanup();
		}
	},
);

it.each(["retry", "queued custom input", "compaction note", "idle note"])(
	"replays the policy after a reasoning-only length stop (%s)",
	async (next) => {
		const prePrompt = next === "idle note";
		const h: Harness = await createHarness({
			api: "openai-codex-responses",
			settings: { compaction: { enabled: !prePrompt, keepRecentTokens: 1 } },
			extensionFactories: [
				compactPreview,
				(volt) => {
					volt.on("session_compact", async () => {
						if (next === "compaction note") {
							await h.session.sessionWriter.appendCustomMessageEntry("notice", "Preview saved", false);
						}
					});
				},
			],
		});
		try {
			const path = "preview.png";
			writeFileSync(join(h.tempDir, path), encodeSolidPng(2, 2));
			const requests: Context[] = [];
			const totalTokens = h.getModel().contextWindow;
			h.setResponses([
				fauxAssistantMessage(fauxToolCall("present", { images: [{ path }] }), { stopReason: "toolUse" }),
				async () => {
					if (next === "queued custom input") {
						await h.session.sendCustomMessage(
							{ customType: "notice", content: "New work", display: true },
							{ deliverAs: "followUp" },
						);
					}
					return fauxAssistantMessage(fauxThinking("unfinished"), {
						stopReason: "length",
						usage: { ...fauxAssistantMessage("").usage, input: totalTokens - 1, output: 1, totalTokens },
					});
				},
				...["After compaction", "Next"].map((text) => (ctx: Context) => {
					requests.push(ctx);
					return fauxAssistantMessage(text);
				}),
			]);
			await h.session.prompt("Show me");
			expect(requests).toHaveLength(prePrompt ? 0 : 1);
			if (prePrompt) {
				await h.session.sendCustomMessage({ customType: "notice", content: "Preview saved", display: false });
				h.session.setAutoCompactionEnabled(true);
			}
			await h.session.prompt("Continue");
			expect(h.eventsOfType("compaction_end")).toMatchObject([{ reason: "threshold", willRetry: true }]);
			const tools = h.session.getActiveToolNames();
			const expected = next === "queued custom input" ? tools : [];
			expect(requests[0].tools?.map((tool) => tool.name)).toEqual(expected);
			const replay = requests[1];
			const reply = replay.messages.findIndex((message) => getMessageText(message) === "After compaction");
			expect(reply).toBeGreaterThanOrEqual(0);
			const controls = replay.providerPrefix!.controls;
			const historical = controls.findLast(({ before }) => before <= reply);
			expect(historical?.active).toEqual(expected);
			expect(historical?.instructions.includes(FINAL_RESPONSE_POLICY)).toBe(expected.length === 0);
			expect(controls.at(-1)?.active).toEqual(tools);
		} finally {
			await h.cleanup();
		}
	},
);

it("does not replay a custom run after an interrupted final reply as tool-free", async () => {
	const h = await createHostHarness();
	try {
		const conversation = await h.openStartup();
		const path = "preview.png";
		writeFileSync(join(h.tempDir, path), encodeSolidPng(3, 2));
		h.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("present", { images: [{ path }] }), { stopReason: "toolUse" }),
			fauxAssistantMessage("interrupted", { stopReason: "aborted" }),
		]);
		await conversation.session.prompt("Show me");
		const ref = conversation.session.sessionRef!;
		await h.host.close(conversation);
		const reopened = await createHarness({ sessionManager: await SessionManager.open(ref) });
		try {
			let request: Context | undefined;
			reopened.setResponses([
				(ctx) => {
					request = ctx;
					return fauxAssistantMessage("new run");
				},
			]);
			await reopened.session.sendCustomMessage(
				{ customType: "notice", content: "New work", display: true },
				{ triggerTurn: true },
			);
			expect(request?.tools?.map(({ name }) => name)).toContain("present");
			const state = reopened.control.conversation.state;
			const messages = applyReplayPolicy(convertToLlm([...state.context.messages]));
			expect(policyTimeline(state, messages, false)?.map(({ mode }) => mode)).toEqual(["build"]);
		} finally {
			await reopened.cleanup();
		}
	} finally {
		await h.cleanup();
	}
});

it.each(["disabled", "exhausted", "nonretryable", "stop", "recovered", "custom"] as const)(
	"delivers queued input after only scheduled final-response attempts (%s)",
	async (outcome) => {
		const h = await createHarness({
			settings: {
				retry: { enabled: outcome !== "disabled" && outcome !== "custom", maxRetries: 1, baseDelayMs: 1 },
			},
		});
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		try {
			const path = "preview.png";
			writeFileSync(join(h.tempDir, path), encodeSolidPng(3, 2));
			const failure = fauxAssistantMessage("", {
				stopReason: "error",
				error: { kind: "server", retryable: outcome !== "nonretryable", message: "failed" },
			});
			const requests: Context[] = [];
			const retry = outcome === "exhausted" || outcome === "recovered";
			const respond = (ctx: Context) => {
				requests.push(ctx);
				if (requests.length === 2 && outcome === "exhausted") return failure;
				return fauxAssistantMessage("done");
			};
			h.setResponses([
				fauxAssistantMessage(fauxToolCall("present", { images: [{ path }] }), { stopReason: "toolUse" }),
				async (ctx) => {
					requests.push(ctx);
					started.resolve();
					await release.promise;
					return failure;
				},
				respond,
				respond,
				respond,
			]);
			const prompt = h.session.prompt("Show me");
			await started.promise;
			if (outcome === "custom") {
				await h.session.sendCustomMessage(
					{ customType: "notice", content: "queued work", display: true },
					{ deliverAs: "followUp" },
				);
			} else {
				await h.session.prompt("queued work", { streamingBehavior: outcome === "disabled" ? "steer" : "followUp" });
			}
			const stop =
				outcome === "stop" ? h.session.abort("remote_request", { deliverQueuedMessages: true }) : undefined;
			release.resolve();
			await Promise.all([prompt, stop]);
			await h.session.waitForIdle();
			expect(requests.map((ctx) => ctx.tools?.length === 0)).toEqual(retry ? [true, true, false] : [true, false]);
			for (const ctx of requests.slice(0, -1)) {
				expect(ctx.systemPrompt).toContain(FINAL_RESPONSE_POLICY);
				expect(ctx.messages.some((m) => getMessageText(m) === "queued work")).toBe(false);
			}
			const next = requests.at(-1)!;
			expect(next.tools?.map(({ name }) => name)).toContain("present");
			expect(getMessageText(next.messages.at(-1))).toBe("queued work");
			expect(h.session.pendingMessageCount).toBe(0);
			const state = h.control.conversation.state;
			const messages = applyReplayPolicy(convertToLlm([...state.context.messages]));
			expect(policyTimeline(state, messages, false)?.map(({ mode }) => mode)).toEqual(
				outcome === "recovered" ? ["build", "final", "build"] : ["build"],
			);
		} finally {
			release.resolve();
			await h.cleanup();
		}
	},
);

it.each(["present", "read"])("refuses a selection batched with %s without disabling tools", async (sibling) => {
	const h = await createHarness();
	try {
		const path = "good.png";
		writeFileSync(join(h.tempDir, path), await encodeSolidPng(2, 2));
		const select = () => fauxToolCall("present", { images: [{ path }] });
		let next: Context | undefined;
		h.setResponses([
			fauxAssistantMessage([select(), sibling === "present" ? select() : fauxToolCall("read", { path })], {
				stopReason: "toolUse",
			}),
			(ctx) => {
				next = ctx;
				return fauxAssistantMessage("retry later");
			},
		]);
		await h.session.prompt("Show me");
		const results = h.session.messages.filter((m) => m.role === "toolResult");
		expect(results.map((m) => m.isError)).toEqual([true, sibling === "present"]);
		expect(getMessageText(results[0])).toContain("Call present alone");
		expect(next?.tools?.map(({ name }) => name)).toContain("present");
	} finally {
		await h.cleanup();
	}
});

it("expands scratch aliases in each image path and rejects traversal before delivery", async () => {
	const h = await createHarness();
	try {
		const dir = join(
			getScratchSessionsDirectory(h.scratchRoot),
			getScratchDirectoryName(h.session.sessionId),
			"scratch",
		);
		writeFileSync(join(dir, "one.png"), await encodeSolidPng(2, 2));
		writeFileSync(join(dir, "two.png"), await encodeSolidPng(3, 2));
		const select = (file: string) =>
			fauxAssistantMessage(
				fauxToolCall("present", {
					images: [{ path: "$VOLT_SCRATCH_DIR/one.png" }, { path: `$VOLT_SCRATCH_DIR/${file}`, caption: "Two" }],
				}),
				{ stopReason: "toolUse" },
			);
		h.setResponses([select("../scratch/two.png"), select("two.png"), fauxAssistantMessage("done")]);
		await h.session.prompt("Show both");
		const [bad, good] = h.session.messages.filter((message) => message.role === "toolResult");
		expect(bad.isError).toBe(true);
		expect(getMessageText(bad)).toContain("Scratch paths cannot contain");
		expect(good).toMatchObject({ isError: false, details: { finalImages: [{}, { caption: "Two" }] } });
	} finally {
		await h.cleanup();
	}
});
