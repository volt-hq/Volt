// Regression for https://github.com/volt-hq/Volt/issues/1192
//
// edit/write used to wait for the whole automatic LSP check (up to settleMs,
// or firstSettleMs on a cold server) before returning. They now wait at most
// lsp.inlineDiagnosticsMs; a check still running reports `pending` and its
// findings arrive later as an `lsp_diagnostics` message that wakes the agent.

import { mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage, ToolCallOrigin } from "@hansjm10/volt-agent-core";
import { type Context, fauxAssistantMessage, fauxText, fauxToolCall } from "@hansjm10/volt-ai";
import { createWriteTool } from "@hansjm10/volt-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveLspConfig } from "../../../src/core/lsp/config.ts";
import { LspManager } from "../../../src/core/lsp/manager.ts";
import { type LspOperationMetadata, type LspResult, lspResult } from "../../../src/core/lsp/outcome.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { PENDING_DIAGNOSTICS_TEXT } from "../../../src/core/tools/diagnostics-provider.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

const FAKE_SERVER = join(__dirname, "..", "..", "fixtures", "fake-lsp-server.mjs");

function lspSettings(publishDelayMs: number) {
	return {
		enabled: true,
		inlineDiagnosticsMs: 50,
		settleMs: 10_000,
		firstSettleMs: 10_000,
		idleShutdownMs: 0,
		servers: {
			fake: {
				command: [process.execPath, FAKE_SERVER, "--delay", String(publishDelayMs)],
				fileExtensions: [".foo"],
				rootMarkers: [],
			},
		},
	};
}

function lateDiagnostics(messages: readonly AgentMessage[]): string[] {
	return messages
		.filter((message) => message.role === "custom" && message.customType === "lsp_diagnostics")
		.map((message) => getMessageText(message));
}

async function readPersistedDiagnostics(sessionManager: SessionManager) {
	const ref = sessionManager.getSessionRef();
	if (!ref) throw new Error("Expected a persisted session");
	await sessionManager.closePersistence();
	const reopened = await SessionManager.open(ref);
	try {
		const entries = reopened.getEntries();
		const owner = entries.find((entry) => entry.type === "message" && entry.message.role === "assistant");
		if (!owner) throw new Error("Missing assistant entry");
		const reports = entries.flatMap((entry) =>
			entry.type === "custom_message" && entry.customType === "lsp_diagnostics" ? [entry.details] : [],
		);
		return { owner, reports };
	} finally {
		await reopened.closePersistence();
	}
}

function editResults(harness: Harness) {
	return harness.session.messages.flatMap((message) =>
		message.role === "toolResult" && message.toolName === "edit" ? [message] : [],
	);
}

function contextText(context: Context): string {
	return context.messages.map((message) => getMessageText(message)).join("\n");
}

describe("deferred LSP diagnostics (#1192)", () => {
	let harness: Harness | undefined;
	const managers: LspManager[] = [];
	const roots: string[] = [];

	afterEach(async () => {
		for (const manager of managers.splice(0)) manager.dispose();
		await harness?.cleanup();
		harness = undefined;
		for (const root of roots.splice(0))
			await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
	});

	it("returns the edit pending and wakes the agent with late findings", async () => {
		harness = await createHarness({ settings: { lsp: lspSettings(1500) } });
		writeFileSync(join(harness.tempDir, "a.foo"), "value\n");
		let wokenContext = "";
		harness.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("edit", { path: "a.foo", edits: [{ oldText: "value", newText: "ERROR value" }] })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("done")]),
			(context) => {
				wokenContext = contextText(context);
				return fauxAssistantMessage([fauxText("noted")]);
			},
		]);

		const started = performance.now();
		await harness.session.prompt("edit it");
		// The edit result did not wait for the 1.5 s publication.
		expect(performance.now() - started).toBeLessThan(1500);
		const [edit] = editResults(harness);
		const pending = (edit.details as { lsp: LspOperationMetadata }).lsp;
		expect(pending).toMatchObject({ outcome: "pending", reason: "inline-budget", trigger: "edit" });
		expect(getMessageText(edit)).toContain(PENDING_DIAGNOSTICS_TEXT);

		await vi.waitFor(
			() => {
				expect(harness?.getPendingResponseCount()).toBe(0);
				expect(harness?.session.isBusy).toBe(false);
			},
			{ timeout: 15_000, interval: 50 },
		);
		const [late] = lateDiagnostics(harness.session.messages);
		const owner = harness.sessionManager
			.getEntries()
			.find((entry) => entry.type === "message" && entry.message.role === "assistant");
		expect(owner).toBeDefined();
		expect(harness.session.messages).toContainEqual(
			expect.objectContaining({
				role: "custom",
				customType: "lsp_diagnostics",
				details: expect.objectContaining({ origin: { assistantEntryId: owner?.id, toolCallIndex: 0 } }),
			}),
		);
		expect(late).toContain(`Late diagnostics for edit of a.foo (tool call ${edit.toolCallId})`);
		expect(late).toContain("a.foo(1,1): error: found ERROR on line 1");
		expect(wokenContext).toContain("a.foo(1,1): error: found ERROR on line 1");
		const record = harness.sessionManager
			.getEntries()
			.find((entry) => entry.type === "custom" && entry.customType === "lsp_deferred_check");
		expect(record).toMatchObject({
			data: {
				toolCallId: edit.toolCallId,
				lsp: { outcome: "success", diagnosticCount: 1, deferredFrom: pending.operationId },
			},
		});
	});

	it.each(["extension", "base tool override"])("passes the declaring call to write (%s)", async (registration) => {
		const cwd = mkdtempSync(join(tmpdir(), "volt-lsp-deferred-"));
		roots.push(cwd);
		const check = Promise.withResolvers<LspResult>();
		let origin: ToolCallOrigin | undefined;
		const write = createWriteTool(cwd, {
			diagnosticsProvider: { getDiagnostics: () => check.promise },
			diagnosticsDeferral: {
				inlineMs: () => 0,
				supersede: async () => 1,
				defer: (deferred) => {
					origin = deferred.origin;
					check.resolve(lspResult("empty", ""));
				},
			},
		});
		harness = await createHarness(
			registration === "extension"
				? { cwd, extensionFactories: [(volt) => volt.registerTool(write)] }
				: { cwd, tools: [write] },
		);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: "a.foo", content: "value" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("write it");
		const owner = harness.sessionManager
			.getEntries()
			.find((entry) => entry.type === "message" && entry.message.role === "assistant");
		if (!owner) throw new Error("Missing assistant entry");
		expect(origin?.assistantEntryId).toBe(owner.id);
		expect(origin?.toolCallIndex).toBe(0);
	});

	it.each(["sibling writes", "failed script"])(
		"persists the declaring call for %s despite result hooks",
		async (scenario) => {
			const script = scenario === "failed script";
			const paths = ["a.foo", "b.foo"];
			harness = await createHarness({
				log: "sqlite",
				settings: { lsp: lspSettings(500), codeMode: { enabled: script } },
				extensionFactories: [
					(volt) => {
						volt.on("tool_result", async (event) => {
							if (event.toolName !== "write" || event.input.path !== "b.foo") return;
							if (!script) return { isError: true };
							// Script teardown cancels outstanding checks. Let both reports queue before the script fails.
							await vi.waitFor(
								() =>
									expect(lateDiagnostics(harness?.control.conversation.queue.steer ?? [])).toHaveLength(
										paths.length,
									),
								{ timeout: 10_000 },
							);
						});
						volt.on("message_end", ({ message }) => {
							if (message.role !== "toolResult") return;
							if (script) return { message: { ...message, details: {} } };
							if (!message.isError) return { message: { ...message, toolName: "renamed" } };
						});
					},
				],
			});
			const calls = script
				? [
						fauxToolCall("jobs", { action: "list" }),
						fauxToolCall("run_code", {
							code: `
								for (const path of ${JSON.stringify(paths)}) await tools.write({ path, content: "ERROR" });
								throw new Error("later failure");
							`,
						}),
					]
				: paths.map((path) => fauxToolCall("write", { path, content: "ERROR" }, { id: "shared" }));
			harness.setResponses([
				fauxAssistantMessage([fauxText("changing files"), ...calls], { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
				fauxAssistantMessage("noted"),
				fauxAssistantMessage("noted again"),
			]);
			await harness.session.prompt("write the files");
			await vi.waitFor(() => expect(lateDiagnostics(harness?.session.messages ?? [])).toHaveLength(paths.length), {
				timeout: 15_000,
			});
			await harness.session.waitForIdle();
			const results = harness.session.messages.filter((message) => message.role === "toolResult");
			if (script) {
				expect(results).toMatchObject([
					{ toolName: "jobs", isError: false },
					{ toolName: "run_code", isError: true, details: {} },
				]);
			} else {
				expect(results).toMatchObject([
					{ toolName: "renamed" },
					{ toolName: "write", isError: true, details: { lsp: { outcome: "pending" } } },
				]);
			}

			const { owner, reports } = await readPersistedDiagnostics(harness.sessionManager);
			expect(reports).toHaveLength(paths.length);
			for (const [index, path] of paths.entries()) {
				const toolCallIndex = script ? 1 : index;
				expect(reports).toContainEqual(
					expect.objectContaining({ path, origin: { assistantEntryId: owner.id, toolCallIndex } }),
				);
			}
		},
	);

	it("persists the second write's declared index when a tool_call hook blocks the first", async () => {
		harness = await createHarness({
			log: "sqlite",
			settings: { lsp: lspSettings(500) },
			extensionFactories: [
				(volt) => {
					volt.on("tool_call", (event) => {
						if (event.toolName === "write" && event.input.path === "a.foo") {
							return { block: true, reason: "Blocked a.foo" };
						}
					});
				},
			],
		});
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("write", { path: "a.foo", content: "ERROR" }),
					fauxToolCall("write", { path: "b.foo", content: "ERROR" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
			fauxAssistantMessage("noted"),
		]);
		await harness.session.prompt("write the files");
		const [blocked, written] = harness.session.messages.filter((message) => message.role === "toolResult");
		expect(getMessageText(blocked)).toContain("Blocked a.foo");
		expect(written).toMatchObject({ isError: false, details: { lsp: { outcome: "pending" } } });

		await vi.waitFor(() => expect(lateDiagnostics(harness?.session.messages ?? [])).toHaveLength(1), {
			timeout: 15_000,
		});
		await harness.session.waitForIdle();
		const { owner, reports } = await readPersistedDiagnostics(harness.sessionManager);
		expect(reports).toMatchObject([{ path: "b.foo", origin: { assistantEntryId: owner.id, toolCallIndex: 1 } }]);
	});

	it("withdraws an undelivered late report when the next edit of the file starts, and reports its findings again", async () => {
		harness = await createHarness({ settings: { lsp: lspSettings(300) } });
		writeFileSync(join(harness.tempDir, "a.foo"), "value\n");
		const queuedLateReport = async (): Promise<void> => {
			// Answer only once the first edit's late report waits in the queue.
			await vi.waitFor(
				() => expect(lateDiagnostics(harness?.control.conversation.queue.steer ?? [])).toHaveLength(1),
				{ timeout: 10_000, interval: 20 },
			);
		};
		let secondRequest = "";
		harness.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("edit", { path: "a.foo", edits: [{ oldText: "value", newText: "ERROR value" }] })],
				{ stopReason: "toolUse" },
			),
			async () => {
				await queuedLateReport();
				return fauxAssistantMessage(
					[fauxToolCall("edit", { path: "a.foo", edits: [{ oldText: "value", newText: "value two" }] })],
					{ stopReason: "toolUse" },
				);
			},
			(context) => {
				secondRequest = contextText(context);
				return fauxAssistantMessage([fauxText("done")]);
			},
			fauxAssistantMessage([fauxText("noted")]),
		]);

		await harness.session.prompt("edit twice");
		await vi.waitFor(
			() => {
				expect(lateDiagnostics(harness?.session.messages ?? [])).toHaveLength(1);
				expect(harness?.session.isBusy).toBe(false);
			},
			{ timeout: 15_000, interval: 50 },
		);
		const [, second] = editResults(harness);
		// The first edit's report never reached the model.
		expect(secondRequest).not.toContain(`tool call ${editResults(harness)[0].toolCallId}`);
		// The finding it held, still present, is reported for the second edit instead.
		const entries = harness.sessionManager.getEntries();
		const [, secondOwner] = entries.filter((entry) => entry.type === "message" && entry.message.role === "assistant");
		expect(secondOwner).toBeDefined();
		expect(
			entries.find((entry) => entry.type === "custom_message" && entry.customType === "lsp_diagnostics"),
		).toMatchObject({
			details: { toolCallId: second.toolCallId, origin: { assistantEntryId: secondOwner.id, toolCallIndex: 0 } },
		});
		const [late] = lateDiagnostics(harness.session.messages);
		expect(late).toContain(`tool call ${second.toolCallId}`);
		expect(late).toContain("a.foo(1,1): error: found ERROR on line 1");
	});

	it("delivers nothing for a check the user's stop cancelled", async () => {
		harness = await createHarness({ settings: { lsp: lspSettings(1000) } });
		writeFileSync(join(harness.tempDir, "a.foo"), "value\n");
		let release: () => void = () => {};
		harness.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("edit", { path: "a.foo", edits: [{ oldText: "value", newText: "ERROR value" }] })],
				{ stopReason: "toolUse" },
			),
			async () => {
				await new Promise<void>((resolve) => {
					release = resolve;
				});
				return fauxAssistantMessage([fauxText("stopped")]);
			},
		]);
		const prompt = harness.session.prompt("edit it").catch(() => undefined);
		await vi.waitFor(() => expect(editResults(harness as Harness)).toHaveLength(1), { timeout: 10_000 });
		const aborting = harness.session.abort();
		release();
		await aborting;
		await prompt;
		const record = () =>
			harness?.sessionManager
				.getEntries()
				.find((entry) => entry.type === "custom" && entry.customType === "lsp_deferred_check");
		await vi.waitFor(() => expect(record()).toBeDefined(), { timeout: 10_000, interval: 50 });
		expect(record()).toMatchObject({ data: { lsp: { outcome: "cancelled" } } });
		expect(lateDiagnostics(harness.session.messages)).toEqual([]);
		expect(harness.session.isBusy).toBe(false);
	});

	it("delivers nothing for a check whose turn stopped, and reports its findings again", async () => {
		harness = await createHarness({ settings: { lsp: lspSettings(300) } });
		writeFileSync(join(harness.tempDir, "a.foo"), "value\n");
		// The edit's result stops the turn while its check still runs; the check itself is not cancelled.
		const unregister = harness.control.onToolResult((event) =>
			event.toolName === "edit" ? { disposition: "stop" } : undefined,
		);
		harness.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("edit", { path: "a.foo", edits: [{ oldText: "value", newText: "ERROR value" }] })],
				{ stopReason: "toolUse" },
			),
		]);
		await harness.session.prompt("edit it");
		unregister();
		const record = () =>
			harness?.sessionManager
				.getEntries()
				.find((entry) => entry.type === "custom" && entry.customType === "lsp_deferred_check");
		await vi.waitFor(() => expect(record()).toBeDefined(), { timeout: 10_000, interval: 50 });
		expect(record()).toMatchObject({ data: { lsp: { outcome: "success", diagnosticCount: 1 } } });
		await harness.session.waitForIdle();
		expect(harness.faux.state.callCount).toBe(1);
		expect(lateDiagnostics(harness.session.messages)).toEqual([]);

		// The retracted finding, still present, is reported for the next edit of the file.
		harness.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("edit", { path: "a.foo", edits: [{ oldText: "value", newText: "value two" }] })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("done")]),
			fauxAssistantMessage([fauxText("noted")]),
		]);
		await harness.session.prompt("edit again");
		await vi.waitFor(
			() => {
				expect(lateDiagnostics(harness?.session.messages ?? [])).toHaveLength(1);
				expect(harness?.session.isBusy).toBe(false);
			},
			{ timeout: 15_000, interval: 50 },
		);
		const [, second] = editResults(harness);
		const [late] = lateDiagnostics(harness.session.messages);
		expect(late).toContain(`tool call ${second.toolCallId}`);
		expect(late).toContain("a.foo(1,1): error: found ERROR on line 1");
	});

	it("drops an automatic check a newer check of the same file overtook, and reports its findings with the newer one", async () => {
		const root = mkdtempSync(join(tmpdir(), "volt-lsp-deferred-"));
		roots.push(root);
		const manager = new LspManager({ cwd: root, config: resolveLspConfig(lspSettings(1000)) });
		managers.push(manager);
		const path = join(root, "a.foo");
		writeFileSync(path, "value\n");
		await manager.getDiagnostics(path, "value\n");
		const first = manager.getDiagnostics(path, "ERROR one\n", { kind: "file", content: "value\n" });
		// As the edit tool's mutation queue orders them: the first check synced its content before the next edit.
		await new Promise((resolve) => setTimeout(resolve, 200));
		// As the edit tool passes it, the newer check's baseline is the content the overtaken edit left.
		const second = manager.getDiagnostics(path, "ERROR two\n", { kind: "file", content: "ERROR one\n" });
		expect(await first).toMatchObject({ outcome: "skipped", reason: "superseded-check", text: "" });
		expect((await second).text).toContain("a.foo(1,1): error: found ERROR on line 1");
	});
});
