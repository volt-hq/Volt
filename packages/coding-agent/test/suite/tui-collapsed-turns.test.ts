/**
 * Fullscreen folds a finished turn's activity (#1235): once a run ends in a
 * reply, the turn's tool calls, thinking, and the assistant messages before
 * the reply show as one summary row between the prompt and the reply. A
 * running, aborted, or failed turn stays expanded, but an error the run
 * retried past stays part of the turn that folds; a user message starts
 * another turn, and so does the message that starts another run, after a run
 * a tool stopped; a call the transcript hides, such as a rejection the agent
 * corrects, is not counted or folded; `app.turns.expand` expands every folded turn; the
 * `collapseFinishedTurns` setting turns folding off. Regular mode shows every
 * row, and `/transcript` folds as fullscreen does.
 */

import type { ToolCallOrigin } from "@hansjm10/volt-agent-core";
import {
	type AssistantMessage,
	createProviderError,
	fauxAssistantMessage,
	fauxText,
	fauxThinking,
	fauxToolCall,
	type JsonValue,
	type ToolCall,
	type Usage,
} from "@hansjm10/volt-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import type { ExtensionFactory } from "../../src/core/extensions/types.ts";
import { createTuiHarness, type TuiHarness, type TuiModeFixture } from "./tui-harness.ts";

type ModeAccess = { renderer: { readonly mode: "regular" | "fullscreen" } };

// Faux bash calls give no description, so their cards keep the `$ command` title.
const SETTINGS = {
	theme: "dark",
	quietStartup: true,
	lsp: { enabled: false },
	compaction: { enabled: false },
	requireBashDescription: false,
};
const ESC = "\x1b";
const EXPAND_TURNS = "\x1bo";
const TOGGLE_THINKING = "\x14";

const USAGE: Usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const harnesses: TuiHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	vi.restoreAllMocks();
});

function assistant(session: AgentSession, content: AssistantMessage["content"], rest: Partial<AssistantMessage> = {}) {
	const model = session.model;
	if (!model) throw new Error("The session has no model");
	return {
		role: "assistant" as const,
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: USAGE,
		stopReason: "stop" as const,
		timestamp: Date.now(),
		...rest,
	};
}

async function user(session: AgentSession, text: string): Promise<void> {
	await session.sessionWriter.appendMessage({ role: "user", content: text, timestamp: Date.now() });
}

async function recordCall(
	session: AgentSession,
	tool: ToolCall,
	details?: JsonValue,
	isError = false,
): Promise<ToolCallOrigin> {
	const assistantEntryId = await session.sessionWriter.appendMessage(
		assistant(session, [tool], { stopReason: "toolUse" }),
	);
	await recordResult(session, tool, details, isError);
	return { assistantEntryId, toolCallIndex: 0 };
}

async function recordResult(
	session: AgentSession,
	tool: ToolCall,
	details?: JsonValue,
	isError = false,
): Promise<void> {
	await session.sessionWriter.appendMessage({
		role: "toolResult",
		toolCallId: tool.id,
		toolName: tool.name,
		content: [{ type: "text", text: isError ? "failed" : "ok" }],
		...(details === undefined ? {} : { details }),
		isError,
		timestamp: Date.now(),
	});
}

/** A bash call and its result. */
async function call(session: AgentSession, id: string, command: string, isError = false): Promise<void> {
	await session.sessionWriter.appendMessage(
		assistant(session, [{ type: "toolCall", id, name: "bash", arguments: { command } }], { stopReason: "toolUse" }),
	);
	await session.sessionWriter.appendMessage({
		role: "toolResult",
		toolCallId: id,
		toolName: "bash",
		content: [{ type: "text", text: isError ? "failed" : "ok" }],
		isError,
		timestamp: Date.now(),
	});
}

/** A bash call the tool rejected, the `consecutive`th in a row. */
async function rejectedCall(session: AgentSession, id: string, command: string, consecutive: number): Promise<void> {
	await session.sessionWriter.appendMessage(
		assistant(session, [{ type: "toolCall", id, name: "bash", arguments: { command } }], { stopReason: "toolUse" }),
	);
	await session.sessionWriter.appendMessage({
		role: "toolResult",
		toolCallId: id,
		toolName: "bash",
		content: [{ type: "text", text: "rewrite the command" }],
		details: { rejection: { consecutive } },
		isError: true,
		timestamp: Date.now(),
	});
}

/** A finished turn: a prompt, two calls, then a reply after thinking. */
async function finishedTurn(session: AgentSession): Promise<void> {
	await user(session, "inspect the repo");
	await call(session, "call-1", "echo alpha");
	await call(session, "call-2", "echo beta", true);
	await session.sessionWriter.appendMessage(
		assistant(session, [
			{ type: "thinking", thinking: "private reasoning" },
			{ type: "text", text: "The repo is fine." },
		]),
	);
}

async function start(
	options: {
		tuiMode?: "regular" | "fullscreen";
		settings?: Record<string, unknown>;
		before?: (session: AgentSession) => Promise<void>;
		extension?: ExtensionFactory;
	} = {},
): Promise<{ harness: TuiHarness; tui: TuiModeFixture; session: AgentSession }> {
	const harness = await createTuiHarness({
		globalSettings: { ...SETTINGS, ...options.settings },
		...(options.extension === undefined ? {} : { extension: options.extension }),
	});
	harnesses.push(harness);
	await options.before?.(harness.startup.session);
	const tui = await harness.startMode({ tuiMode: options.tuiMode ?? "fullscreen", columns: 100, rows: 40 });
	return { harness, tui, session: harness.startup.session };
}

async function screen(tui: TuiModeFixture): Promise<string> {
	tui.ui.requestRender();
	await tui.terminal.waitForRender();
	return tui.screen();
}

async function waitForScreen(tui: TuiModeFixture, ...texts: string[]): Promise<string> {
	let shown = "";
	await vi.waitFor(
		async () => {
			shown = await screen(tui);
			for (const text of texts) expect(shown).toContain(text);
		},
		{ timeout: 5_000 },
	);
	return shown;
}

async function waitForScreenWithout(tui: TuiModeFixture, ...texts: string[]): Promise<string> {
	let shown = "";
	await vi.waitFor(
		async () => {
			shown = await screen(tui);
			for (const text of texts) expect(shown).not.toContain(text);
		},
		{ timeout: 5_000 },
	);
	return shown;
}

function occurrences(text: string, part: string): number {
	return text.split(part).length - 1;
}

// Running marks hold still, so a test can name the one it expects.
beforeEach(() => {
	vi.stubEnv("REDUCE_MOTION", "1");
});
afterEach(() => {
	vi.unstubAllEnvs();
});

describe("finished turns in fullscreen", () => {
	it("keeps a running turn expanded and folds it once the run ends in a reply", async () => {
		const { harness, tui, session } = await start();
		harness.faux.setResponses([
			fauxAssistantMessage([fauxThinking("planning the work"), fauxToolCall("bash", { command: "echo one" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxText("Checking more."), fauxToolCall("bash", { command: "sleep 2; echo two" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxThinking("wrapping up"), fauxText("All done.")]),
		]);

		const run = session.prompt("do the work");
		const running = await waitForScreen(tui, "do the work", "$ echo one", "⠊⠱ $ sleep 2; echo two");
		expect(running).toContain("planning the work");
		expect(running).not.toContain("Worked for");
		await run;
		await session.waitForIdle();

		const shown = await waitForScreen(tui, "Worked for", "2 tool calls", "All done.");
		for (const hidden of ["echo one", "echo two", "planning the work", "Checking more.", "wrapping up"]) {
			expect(shown).not.toContain(hidden);
		}
		expect(shown).not.toContain("failed");
		expect(shown.indexOf("do the work")).toBeLessThan(shown.indexOf("Worked for"));
		expect(shown.indexOf("Worked for")).toBeLessThan(shown.indexOf("All done."));
	});

	it("shows earlier finished turns folded when the conversation opens, with the failed calls", async () => {
		const { tui } = await start({ before: finishedTurn });
		const shown = await waitForScreen(tui, "inspect the repo", "2 tool calls", "1 failed", "The repo is fine.");
		expect(shown).not.toContain("echo alpha");
		expect(shown).not.toContain("private reasoning");
	});

	it.each([
		{ ending: "aborted", stopReason: "aborted" as const },
		{ ending: "failed", stopReason: "error" as const },
	])("keeps a turn that $ending expanded", async ({ stopReason }) => {
		const { tui } = await start({
			before: async (session) => {
				await user(session, "try it");
				await call(session, "call-1", "echo alpha");
				await session.sessionWriter.appendMessage(
					assistant(session, [{ type: "text", text: "Partial answer." }], {
						stopReason,
						...(stopReason === "error" ? { error: createProviderError("server", "the provider failed") } : {}),
					}),
				);
			},
		});
		const shown = await waitForScreen(tui, "try it", "$ echo alpha", "Partial answer.");
		expect(shown).not.toContain("Worked for");
	});

	it("folds a run that recovered from an error by retrying as one turn", async () => {
		const { tui } = await start({
			before: async (session) => {
				await user(session, "try it");
				await call(session, "call-1", "echo alpha", true);
				await session.sessionWriter.appendMessage(
					assistant(session, [{ type: "text", text: "Interrupted answer." }], {
						stopReason: "error",
						error: createProviderError("server", "the provider failed"),
					}),
				);
				await call(session, "call-2", "echo beta");
				await session.sessionWriter.appendMessage(
					assistant(session, [{ type: "text", text: "Recovered answer." }]),
				);
			},
		});
		const shown = await waitForScreen(tui, "try it", "2 tool calls", "1 failed", "Recovered answer.");
		expect(occurrences(shown, "Worked for")).toBe(1);
		for (const hidden of ["echo alpha", "echo beta", "Interrupted answer."]) expect(shown).not.toContain(hidden);
	});

	it("counts only the calls the transcript shows, not rejections the agent corrected", async () => {
		const { tui } = await start({
			before: async (session) => {
				await user(session, "try it");
				await rejectedCall(session, "call-1", "echo first", 1);
				await rejectedCall(session, "call-2", "echo second", 2);
				// The third rejection in a row shows, as a failed call.
				await rejectedCall(session, "call-3", "echo third", 3);
				await call(session, "call-4", "echo fixed");
				await session.sessionWriter.appendMessage(assistant(session, [{ type: "text", text: "Fixed answer." }]));
			},
		});
		const shown = await waitForScreen(tui, "try it", "Worked for", "2 tool calls", "1 failed", "Fixed answer.");
		expect(shown).not.toContain("4 tool calls");

		tui.terminal.sendInput(EXPAND_TURNS);
		const expanded = await waitForScreen(tui, "$ echo third", "$ echo fixed", "Fixed answer.");
		expect(expanded).not.toContain("echo first");
		expect(expanded).not.toContain("echo second");
	});

	it("does not fold a turn whose only calls the transcript hides", async () => {
		const { tui } = await start({
			before: async (session) => {
				await user(session, "try it");
				await rejectedCall(session, "call-1", "echo rejected", 1);
				await session.sessionWriter.appendMessage(assistant(session, [{ type: "text", text: "Plain answer." }]));
			},
		});
		const shown = await waitForScreen(tui, "try it", "Plain answer.");
		expect(shown).not.toContain("Worked for");
		expect(shown).not.toContain("echo rejected");
	});

	it("starts another turn at a user message sent while the run went on", async () => {
		const { tui } = await start({
			before: async (session) => {
				await user(session, "first ask");
				await call(session, "call-1", "echo alpha", true);
				await user(session, "steer this way");
				await call(session, "call-2", "echo beta");
				await session.sessionWriter.appendMessage(assistant(session, [{ type: "text", text: "Steered answer." }]));
			},
		});
		const shown = await waitForScreen(tui, "first ask", "steer this way", "Steered answer.");
		expect(occurrences(shown, "Worked for")).toBe(2);
		expect(occurrences(shown, "1 failed")).toBe(1);
		expect(shown).not.toContain("echo alpha");
		expect(shown).not.toContain("echo beta");
		const steer = shown.indexOf("steer this way");
		expect(shown.indexOf("Worked for")).toBeLessThan(steer);
		expect(shown.lastIndexOf("Worked for")).toBeGreaterThan(steer);
		expect(shown.lastIndexOf("Worked for")).toBeLessThan(shown.indexOf("Steered answer."));
	});

	it("folds a run a tool stopped apart from the run a custom message started after it", async () => {
		// Like submit_plan, then approving the plan: the tool stops the run, and a custom message starts the next.
		const { harness, tui, session } = await start({
			extension: (volt) => {
				volt.registerTool({
					name: "submit_work",
					label: "submit work",
					description: "Submits the work and stops the run",
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: "submitted" }], disposition: "stop" }),
				});
			},
		});
		harness.faux.setResponses([
			fauxAssistantMessage([fauxThinking("planning the work"), fauxToolCall("bash", { command: "echo plan" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall("submit_work", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 2; echo exec" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Executed.")]),
		]);
		await session.prompt("plan the work");
		await session.waitForIdle();
		await waitForScreen(tui, "plan the work", "$ echo plan");

		const run = session.sendCustomMessage(
			{ customType: "execute", content: "Execute the approved work.", display: true },
			{ triggerTurn: true },
		);
		// While the next run goes on, the run the tool stopped is folded on its own.
		const running = await waitForScreen(tui, "2 tool calls", "⠊⠱ $ sleep 2; echo exec");
		expect(running).not.toContain("$ echo plan");
		expect(running).not.toContain("planning the work");
		await run;
		await session.waitForIdle();

		const shown = await waitForScreen(tui, "2 tool calls", "1 tool call", "Executed.");
		for (const hidden of ["$ echo plan", "planning the work", "echo exec"]) expect(shown).not.toContain(hidden);
		const custom = shown.indexOf("Execute the approved work.");
		expect(custom).toBeGreaterThan(-1);
		expect(shown.indexOf("2 tool calls")).toBeLessThan(custom);
		expect(shown.indexOf("1 tool call")).toBeGreaterThan(custom);
		expect(shown.indexOf("1 tool call")).toBeLessThan(shown.indexOf("Executed."));
	});

	it("folds late diagnostics with the originating call even when they start a later run", async () => {
		const { harness, tui, session } = await start();
		const details = { toolCallId: "write-1", path: "a.ts", trigger: "write", operationId: "check-1" };
		harness.faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("write", { path: "a.ts", content: "const n = 1;" }, { id: details.toolCallId })],
				{
					stopReason: "toolUse",
				},
			),
			fauxAssistantMessage([fauxText("File written.")]),
			fauxAssistantMessage([fauxText("Checked the report.")]),
		]);
		await session.prompt("write the file");
		await session.waitForIdle();
		await waitForScreen(tui, "1 tool call", "File written.");
		const owner = session.sessionManager
			.getEntries()
			.find((entry) => entry.type === "message" && entry.message.role === "assistant");
		if (!owner) throw new Error("Missing assistant entry");
		const origin = { assistantEntryId: owner.id, toolCallIndex: 0 };

		await session.sendCustomMessage(
			{
				customType: "lsp_diagnostics",
				content: "Late finding in a.ts",
				display: true,
				details: { ...details, origin },
			},
			{ triggerTurn: true },
		);
		const folded = await waitForScreen(tui, "1 tool call", "Checked the report.");
		expect(folded).not.toContain("lsp_diagnostics");
		expect(folded).not.toContain("Late finding in a.ts");
		tui.terminal.sendInput(EXPAND_TURNS);
		const expanded = await waitForScreen(tui, "File written.", "Late finding in a.ts", "Checked the report.");
		const finding = expanded.indexOf("Late finding in a.ts");
		expect(expanded.indexOf("File written.")).toBeLessThan(finding);
		expect(finding).toBeLessThan(expanded.indexOf("Checked the report."));
	});

	it("folds a late diagnostic with its finished write while another turn is open", async () => {
		const details = { toolCallId: "write-1", path: "finished.ts", trigger: "write" };
		const { tui } = await start({
			before: async (session) => {
				const writer = session.sessionWriter;
				await user(session, "write the file");
				await call(session, "bash-0", "echo before");
				const origin = await recordCall(
					session,
					fauxToolCall("write", { path: details.path, content: "new" }, { id: details.toolCallId }),
				);
				await writer.appendMessage(assistant(session, [{ type: "text", text: "File written." }]));

				await user(session, "check the repo");
				await call(session, "bash-1", "echo later");
				await writer.appendCustomMessageEntry("lsp_diagnostics", "Late finding", true, { ...details, origin });
			},
		});
		const folded = await waitForScreen(tui, "Worked for", "File written.", "check the repo", "$ echo later");
		expect(occurrences(folded, "Worked for")).toBe(1);
		expect(folded.indexOf("Worked for")).toBeLessThan(folded.indexOf("File written."));
		expect(folded).not.toContain(details.path);
		expect(folded).not.toContain("Late finding");

		tui.terminal.sendInput(EXPAND_TURNS);
		const expanded = await waitForScreen(tui, details.path, "$ echo later", "Late finding");
		expect(expanded.indexOf("$ echo later")).toBeLessThan(expanded.indexOf("Late finding"));
	});

	it.each(["write", "run_code"])("folds only the first file's finding when %s reuses an ID", async (tool) => {
		const id = "reused";
		const toolCallId = tool === "write" ? id : `${id}:cm:1`;
		const { tui } = await start({
			before: async (session) => {
				const writer = session.sessionWriter;
				async function writeFile(path: string) {
					if (tool === "write") {
						return recordCall(session, fauxToolCall("write", { path, content: "new" }, { id }));
					} else {
						return recordCall(session, fauxToolCall("run_code", { code: `// write ${path}` }, { id }), {
							status: "completed",
							calls: [{ seq: 1, tool: "write", path, status: "completed" }],
						});
					}
				}
				await user(session, "write the first file");
				const first = await writeFile("a.ts");
				await writer.appendMessage(assistant(session, [{ type: "text", text: "First file written." }]));
				await user(session, "write the second file");
				const second = await writeFile("b.ts");
				for (const [path, origin] of [
					["b.ts", second],
					["a.ts", first],
				] as const) {
					await writer.appendCustomMessageEntry("lsp_diagnostics", `Finding in ${path}`, true, {
						toolCallId,
						origin,
						trigger: "write",
						path,
					});
				}
			},
		});
		const folded = await waitForScreen(tui, "1 tool call", "First file written.", "Finding in b.ts");
		expect(folded).not.toContain("Finding in a.ts");
		tui.terminal.sendInput(EXPAND_TURNS);
		const expanded = await waitForScreen(tui, "Finding in b.ts", "Finding in a.ts");
		expect(expanded.indexOf("Finding in b.ts")).toBeLessThan(expanded.indexOf("Finding in a.ts"));
	});

	it.each(["edit", "run_code"])("keeps the first finding folded after a failed mutation via %s", async (tool) => {
		const id = "reused";
		const path = "a.ts";
		const { tui } = await start({
			before: async (session) => {
				const writer = session.sessionWriter;
				async function mutate(status: "completed" | "failed") {
					if (tool === "edit") {
						const edit = fauxToolCall("edit", { path, edits: [{ oldText: "x", newText: "y" }] }, { id });
						return recordCall(session, edit, undefined, status === "failed");
					} else {
						return recordCall(session, fauxToolCall("run_code", { code: "// write a.ts" }, { id }), {
							status: "completed",
							calls: [{ seq: 1, tool: "write", path, status }],
						});
					}
				}
				await user(session, "change the file");
				const origin = await mutate("completed");
				await writer.appendMessage(assistant(session, [{ type: "text", text: "File changed." }]));
				await user(session, "retry the change");
				await mutate("failed");
				await writer.appendCustomMessageEntry("lsp_diagnostics", "First finding", true, {
					origin,
					toolCallId: tool === "edit" ? id : `${id}:cm:1`,
					trigger: tool === "edit" ? "edit" : "write",
					path,
				});
			},
		});
		const folded = await waitForScreen(tui, "1 tool call", "File changed.", "retry the change");
		expect(folded).not.toContain("First finding");
		tui.terminal.sendInput(EXPAND_TURNS);
		const expanded = await waitForScreen(tui, "retry the change", "First finding");
		expect(expanded.indexOf("retry the change")).toBeLessThan(expanded.indexOf("First finding"));
	});

	it("folds a late finding when an unrelated tool reuses the write ID", async () => {
		const details = { toolCallId: "reused", path: "a.ts", trigger: "write" };
		const { tui } = await start({
			before: async (session) => {
				const writer = session.sessionWriter;
				await user(session, "write the file");
				const origin = await recordCall(
					session,
					fauxToolCall("write", { path: details.path, content: "new" }, { id: details.toolCallId }),
				);
				await writer.appendMessage(assistant(session, [{ type: "text", text: "File written." }]));
				await user(session, "check the repo");
				await call(session, details.toolCallId, "echo later");
				await writer.appendCustomMessageEntry("lsp_diagnostics", "Late finding", true, { ...details, origin });
			},
		});
		const folded = await waitForScreen(tui, "1 tool call", "File written.", "check the repo");
		expect(folded).not.toContain("Late finding");
		tui.terminal.sendInput(EXPAND_TURNS);
		await waitForScreen(tui, "Late finding");
	});

	it("distinguishes reports from identical writes even after their ID is reused", async () => {
		const details = { toolCallId: "reused", path: "a.ts", trigger: "write" };
		const { tui } = await start({
			before: async (session) => {
				const writer = session.sessionWriter;
				const write = fauxToolCall("write", { path: details.path, content: "new" }, { id: details.toolCallId });
				await user(session, "write the file");
				const first = await recordCall(session, write);
				await writer.appendMessage(assistant(session, [], { stopReason: "aborted" }));
				await user(session, "write again");
				const second = await recordCall(session, write);
				await writer.appendMessage(assistant(session, [{ type: "text", text: "Wrote again." }]));
				await writer.appendCustomMessageEntry("lsp_diagnostics", "Second finding", true, {
					...details,
					origin: second,
				});
				await writer.appendCustomMessageEntry("lsp_diagnostics", "First finding", true, {
					...details,
					origin: first,
				});
			},
		});
		const folded = await waitForScreen(tui, "First finding", "1 tool call", "Wrote again.");
		expect(folded).not.toContain("Second finding");
		tui.terminal.sendInput(EXPAND_TURNS);
		await waitForScreen(tui, "First finding", "Second finding");
	});

	it("keeps a late diagnostic from an aborted turn visible when a later turn folds", async () => {
		const details = { toolCallId: "write-1", path: "aborted.ts", trigger: "write" };
		const { tui } = await start({
			before: async (session) => {
				const writer = session.sessionWriter;
				await user(session, "write the file");
				const origin = await recordCall(
					session,
					fauxToolCall("write", { path: details.path, content: "new" }, { id: details.toolCallId }),
				);
				await writer.appendMessage(
					assistant(session, [{ type: "text", text: "Partial answer." }], { stopReason: "aborted" }),
				);

				await user(session, "check the repo");
				await call(session, "bash-1", "echo later");
				await writer.appendCustomMessageEntry("lsp_diagnostics", "Late finding", true, { ...details, origin });
				await writer.appendMessage(assistant(session, [{ type: "text", text: "Checked." }]));
			},
		});
		const shown = await waitForScreen(
			tui,
			details.path,
			"Partial answer.",
			"check the repo",
			"Worked for",
			"Late finding",
			"Checked.",
		);
		expect(occurrences(shown, "Worked for")).toBe(1);
		expect(shown.indexOf("Worked for")).toBeGreaterThan(shown.indexOf("check the repo"));
		expect(shown).not.toContain("echo later");
	});

	it("keeps a diagnostic without its origin visible before a later write reuses the ID", async () => {
		const { tui } = await start({
			before: async (session) => {
				// Compaction kept the report but not the write it came from.
				const writer = session.sessionWriter;
				const details = { toolCallId: "reused", trigger: "write", path: "a.ts" };
				await writer.appendCustomMessageEntry("lsp_diagnostics", "Earlier finding", true, {
					...details,
					operationId: "first",
					origin: { assistantEntryId: "compacted-away", toolCallIndex: 0 },
				});
				await user(session, "write again");
				const origin = await recordCall(
					session,
					fauxToolCall("write", { path: "a.ts", content: "new" }, { id: details.toolCallId }),
				);
				await writer.appendCustomMessageEntry("lsp_diagnostics", "New finding", true, {
					...details,
					operationId: "second",
					origin,
				});
				await writer.appendMessage(assistant(session, [{ type: "text", text: "Wrote again." }]));
			},
		});
		const shown = await waitForScreen(tui, "write again", "1 tool call", "Wrote again.");
		expect(shown).toContain("Earlier finding");
		expect(shown.indexOf("Earlier finding")).toBeLessThan(shown.indexOf("write again"));
		expect(shown.indexOf("write again")).toBeLessThan(shown.indexOf("1 tool call"));
		expect(shown.indexOf("1 tool call")).toBeLessThan(shown.indexOf("Wrote again."));
		expect(shown).not.toContain("New finding");
	});

	it("folds both same-ID sibling writes after an earlier result is renamed and a write is marked failed", async () => {
		const { tui } = await start({
			before: async (session) => {
				const writer = session.sessionWriter;
				await user(session, "write two files");
				const bash = fauxToolCall("bash", { command: "echo ready" });
				const first = fauxToolCall("write", { path: "a.ts", content: "a" }, { id: "shared" });
				const second = fauxToolCall("write", { path: "b.ts", content: "b" }, { id: "shared" });
				const assistantEntryId = await writer.appendMessage(
					assistant(session, [bash, first, second], { stopReason: "toolUse" }),
				);
				await recordResult(session, { ...bash, name: "renamed" });
				await recordResult(session, first);
				await recordResult(session, second, { lsp: { outcome: "pending" } }, true);
				await writer.appendMessage(assistant(session, [fauxText("Wrote both.")]));
				for (const [toolCallIndex, path] of [
					[2, "b.ts"],
					[1, "a.ts"],
				] as const) {
					await writer.appendCustomMessageEntry("lsp_diagnostics", `Finding in ${path}`, true, {
						toolCallId: "shared",
						trigger: "write",
						path,
						origin: { assistantEntryId, toolCallIndex },
					});
				}
			},
		});
		const folded = await waitForScreen(tui, "3 tool calls", "1 failed", "Wrote both.");
		expect(folded).not.toContain("Finding in");
		tui.terminal.sendInput(EXPAND_TURNS);
		const expanded = await waitForScreen(tui, "Finding in a.ts", "Finding in b.ts");
		expect(expanded.indexOf("Finding in b.ts")).toBeLessThan(expanded.indexOf("Finding in a.ts"));
	});

	it.each([
		{ scenario: "a sibling reuses the script ID", sibling: true, isError: false },
		{ scenario: "the script fails", sibling: false, isError: true },
	])("folds a completed nested write when $scenario", async ({ sibling, isError }) => {
		const { tui } = await start({
			before: async (session) => {
				const writer = session.sessionWriter;
				await user(session, "write the file");
				const script = fauxToolCall("run_code", { code: "// write a.ts" }, { id: "script" });
				const bash = fauxToolCall("bash", { command: "echo next" }, { id: script.id });
				const calls = sibling ? [script, bash] : [script];
				const assistantEntryId = await writer.appendMessage(assistant(session, calls, { stopReason: "toolUse" }));
				await recordResult(
					session,
					script,
					{
						status: isError ? "failed" : "completed",
						calls: [{ seq: 1, tool: "write", path: "a.ts", status: "completed" }],
					},
					isError,
				);
				if (sibling) await recordResult(session, bash);
				await writer.appendMessage(assistant(session, [{ type: "text", text: "File written." }]));
				await writer.appendCustomMessageEntry("lsp_diagnostics", "Write finding", true, {
					toolCallId: "script:cm:1",
					origin: { assistantEntryId, toolCallIndex: 0 },
					trigger: "write",
					path: "a.ts",
				});
			},
		});
		const folded = await waitForScreen(tui, sibling ? "2 tool calls" : "1 failed", "File written.");
		expect(folded).not.toContain("Write finding");
		tui.terminal.sendInput(EXPAND_TURNS);
		const expanded = await waitForScreen(tui, "File written.", "Write finding");
		expect(expanded.indexOf("File written.")).toBeLessThan(expanded.indexOf("Write finding"));
	});

	it("folds nested edit and write reports with run_code but not lookalike IDs", async () => {
		const { tui } = await start({
			before: async (session) => {
				await user(session, "update the files");
				const script = fauxToolCall("run_code", { code: "// update the files" }, { id: "script" });
				const origin = await recordCall(session, script, {
					status: "completed",
					calls: [
						{ seq: 1, tool: "edit", path: "a.ts", status: "completed" },
						{ seq: 2, tool: "read", path: "b.ts", status: "completed" },
						{ seq: 3, tool: "write", path: "c.ts", status: "completed" },
					],
				});
				// The reports arrive in a different order from the script's calls.
				for (const [seq, trigger, path, content] of [
					[3, "write", "c.ts", "Write finding"],
					[2, "write", "b.ts", "Read lookalike"],
					[1, "edit", "a.ts", "Edit finding"],
					[4, "edit", "a.ts", "Missing sequence"],
				] as const) {
					await session.sessionWriter.appendMessage({
						role: "custom",
						customType: "lsp_diagnostics",
						content,
						display: true,
						details: {
							toolCallId: `script:cm:${seq}`,
							trigger,
							path,
							...(seq === 1 || seq === 3 ? { origin } : {}),
							operationId: `check-${seq}`,
						},
						timestamp: Date.now(),
					});
				}
				await session.sessionWriter.appendMessage(assistant(session, [{ type: "text", text: "Updated." }]));
			},
		});
		const folded = await waitForScreen(tui, "1 tool call", "Read lookalike", "Missing sequence", "Updated.");
		expect(folded).not.toContain("Write finding");
		expect(folded).not.toContain("Edit finding");
		tui.terminal.sendInput(EXPAND_TURNS);
		const expanded = await waitForScreen(tui, "Write finding", "Read lookalike", "Edit finding", "Missing sequence");
		expect(expanded.indexOf("Write finding")).toBeLessThan(expanded.indexOf("Read lookalike"));
		expect(expanded.indexOf("Read lookalike")).toBeLessThan(expanded.indexOf("Edit finding"));
		expect(expanded.indexOf("Edit finding")).toBeLessThan(expanded.indexOf("Missing sequence"));
	});

	it("keeps extension notes and diagnostics with absent or invalid origins visible", async () => {
		const details = { toolCallId: "write-1", path: "folded.ts", trigger: "write" };
		const { tui } = await start({
			before: async (session) => {
				const writer = session.sessionWriter;
				await user(session, "write the file");
				const origin = await recordCall(
					session,
					fauxToolCall("write", { path: details.path, content: "new" }, { id: details.toolCallId }),
				);
				await writer.appendCustomMessageEntry("note", "an extension note", true, { ...details, origin });
				await writer.appendCustomMessageEntry("lsp_diagnostics", "Write finding", true, { ...details, origin });
				await writer.appendCustomMessageEntry("lsp_diagnostics", "No origin", true, details);
				await writer.appendCustomMessageEntry("lsp_diagnostics", "Missing sibling", true, {
					...details,
					origin: { ...origin, toolCallIndex: 1 },
				});
				await writer.appendCustomMessageEntry("lsp_diagnostics", "Invalid index", true, {
					...details,
					origin: { ...origin, toolCallIndex: -1 },
				});
				await writer.appendCustomMessageEntry("lsp_diagnostics", "Fractional index", true, {
					...details,
					origin: { ...origin, toolCallIndex: 0.5 },
				});
				await writer.appendMessage(assistant(session, [{ type: "text", text: "Done." }]));
			},
		});
		const shown = await waitForScreen(
			tui,
			"Worked for",
			"an extension note",
			"No origin",
			"Missing sibling",
			"Invalid index",
			"Fractional index",
			"Done.",
		);
		expect(shown).not.toContain(details.path);
		expect(shown).not.toContain("Write finding");
	});

	it("expands and collapses every folded turn with app.turns.expand", async () => {
		const { tui } = await start({ before: finishedTurn });
		await waitForScreen(tui, "Worked for", "The repo is fine.");

		tui.terminal.sendInput(EXPAND_TURNS);
		const expanded = await waitForScreen(
			tui,
			"$ echo alpha",
			"$ echo beta",
			"private reasoning",
			"The repo is fine.",
		);
		expect(expanded).not.toContain("Worked for");

		tui.terminal.sendInput(EXPAND_TURNS);
		await waitForScreen(tui, "Worked for", "The repo is fine.");
		await waitForScreenWithout(tui, "$ echo alpha");
	});

	it("refolds at once when /settings changes collapseFinishedTurns, clearing an app.turns.expand override", async () => {
		const { tui } = await start({ before: finishedTurn });
		await waitForScreen(tui, "Worked for", "The repo is fine.");

		const toggleSetting = async () => {
			void tui.submit("/settings");
			await waitForScreen(tui, "type to search");
			// (A space would change the highlighted setting: the search is typed without one.)
			tui.terminal.sendInput("Collapsefinished");
			await waitForScreenWithout(tui, "Collapse changelog");
			await waitForScreen(tui, "Collapse finished turns");
			tui.terminal.sendInput("\r");
			tui.terminal.sendInput(ESC);
			await waitForScreenWithout(tui, "Collapse finished turns");
		};

		await toggleSetting();
		const off = await waitForScreen(tui, "$ echo alpha", "private reasoning", "The repo is fine.");
		expect(off).not.toContain("Worked for");

		await toggleSetting();
		await waitForScreen(tui, "Worked for", "The repo is fine.");
		await waitForScreenWithout(tui, "$ echo alpha");

		// Changing the setting drops the expand override, so turning it back on folds again.
		tui.terminal.sendInput(EXPAND_TURNS);
		await waitForScreen(tui, "$ echo alpha", "The repo is fine.");
		await toggleSetting();
		await waitForScreen(tui, "$ echo alpha", "The repo is fine.");
		await toggleSetting();
		await waitForScreen(tui, "Worked for", "The repo is fine.");
		await waitForScreenWithout(tui, "$ echo alpha");
	});

	it("keeps folded turns folded, without their thinking, as thinking is hidden and shown", async () => {
		const { tui } = await start({ before: finishedTurn });
		await waitForScreen(tui, "Worked for", "The repo is fine.");

		for (const [now, thinking, other] of [
			["hidden", "Thinking...", "private reasoning"],
			["visible", "private reasoning", "Thinking..."],
		] as const) {
			tui.terminal.sendInput(TOGGLE_THINKING);
			const folded = await waitForScreen(tui, "Worked for", "The repo is fine.", `Thinking blocks: ${now}`);
			for (const text of ["private reasoning", "Thinking...", "$ echo alpha"]) expect(folded).not.toContain(text);

			tui.terminal.sendInput(EXPAND_TURNS);
			expect(await waitForScreen(tui, "$ echo alpha", thinking, "The repo is fine.")).not.toContain(other);
			tui.terminal.sendInput(EXPAND_TURNS);
			await waitForScreenWithout(tui, "$ echo alpha");
		}
	});

	it("shows every row with collapseFinishedTurns off", async () => {
		const { tui } = await start({ settings: { collapseFinishedTurns: false }, before: finishedTurn });
		const shown = await waitForScreen(tui, "$ echo alpha", "private reasoning", "The repo is fine.");
		expect(shown).not.toContain("Worked for");
	});
});

describe("finished turns in regular mode", () => {
	it("shows every row, including late diagnostics, and folds them only in /transcript", async () => {
		const { tui } = await start({
			tuiMode: "regular",
			before: async (session) => {
				await user(session, "write the file");
				const write = fauxToolCall("write", { path: "a.ts", content: "new" });
				const origin = await recordCall(session, write);
				await session.sessionWriter.appendMessage(assistant(session, [fauxText("File written.")]));
				await session.sessionWriter.appendCustomMessageEntry("lsp_diagnostics", "Late finding", true, {
					toolCallId: write.id,
					trigger: "write",
					path: "a.ts",
					origin,
				});
				// A later turn puts the report in regular scrollback rather than the last live row.
				await finishedTurn(session);
			},
		});
		const regular = await waitForScreen(
			tui,
			"a.ts",
			"Late finding",
			"$ echo alpha",
			"private reasoning",
			"The repo is fine.",
		);
		expect(regular).not.toContain("Worked for");

		await tui.submit("/transcript");
		const viewer = await waitForScreen(tui, "Transcript", "1 tool call", "File written.", "The repo is fine.");
		expect(viewer).not.toContain("a.ts");
		expect(viewer).not.toContain("Late finding");
		expect(viewer).not.toContain("$ echo alpha");

		tui.terminal.sendInput(EXPAND_TURNS);
		await waitForScreen(tui, "Transcript", "a.ts", "Late finding", "$ echo alpha", "The repo is fine.");

		tui.terminal.sendInput(ESC);
		await vi.waitFor(() => expect((tui.mode as unknown as ModeAccess).renderer.mode).toBe("regular"));
		const back = await waitForScreen(tui, "a.ts", "Late finding", "$ echo alpha", "The repo is fine.");
		expect(back).not.toContain("Worked for ");
	});
});
