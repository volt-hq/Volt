import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentMessage } from "@hansjm10/volt-agent-core";
import { type Context, fauxAssistantMessage, fauxToolCall, type JsonObject } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { CompactionDetails } from "../../src/core/compaction/compaction.ts";
import type { ExtensionOperationOrigin } from "../../src/core/extensions/index.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { getScratchDirectoryName, getScratchSessionsDirectory } from "../../src/core/session-scratch.ts";
import type { RunCodeDetails } from "../../src/core/tools/run-code.ts";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "./harness.ts";

const CODE_MODE = { settings: { codeMode: { enabled: true } } } satisfies HarnessOptions;

function toolResponse(name: string, input: JsonObject) {
	return fauxAssistantMessage(fauxToolCall(name, input), { stopReason: "toolUse" });
}

function runCode(code: string) {
	return toolResponse("run_code", { code });
}

/** The binding lines of the `run_code` description the model was offered in `context`. */
function offeredBindings(context: Context): string[] {
	const description = context.tools?.find((tool) => tool.name === "run_code")?.description ?? "";
	return description.split("\n").filter((line) => line.startsWith("- "));
}

type ToolResultMessage = Extract<AgentMessage, { role: "toolResult" }>;

function toolResults(harness: Harness, toolName?: string): ToolResultMessage[] {
	return harness.session.messages.filter(
		(message): message is ToolResultMessage =>
			message.role === "toolResult" && (toolName === undefined || message.toolName === toolName),
	);
}

const READ_LINE = "- tools.read(args): Promise<string | ImageRef>";

describe("run_code in a session", () => {
	const harnesses: Harness[] = [];

	afterEach(async () => {
		for (const harness of harnesses.splice(0).reverse()) await harness.cleanup();
	});

	async function setup(options: HarnessOptions = {}): Promise<Harness> {
		const harness = await createHarness(options);
		harnesses.push(harness);
		return harness;
	}

	it("is active by default, in Build and Plan mode, only when codeMode.enabled is set", async () => {
		const off = await setup();
		expect(off.session.getAllTools().map((tool) => tool.name)).toContain("run_code");
		expect(off.session.getActiveToolNames()).not.toContain("run_code");
		await off.session.setAgentMode("plan");
		expect(off.session.getActiveToolNames()).not.toContain("run_code");

		const on = await setup(CODE_MODE);
		expect(on.session.getActiveToolNames()).toContain("run_code");
		await on.session.setAgentMode("plan");
		expect(on.session.getActiveToolNames()).toContain("run_code");

		const excluded = await setup({ ...CODE_MODE, excludedToolNames: ["run_code"] });
		expect(excluded.session.getAllTools().map((tool) => tool.name)).not.toContain("run_code");
		expect(excluded.session.getActiveToolNames()).not.toContain("run_code");

		const listed = await setup({ allowedToolNames: ["read", "run_code"] });
		expect(listed.session.getActiveToolNames()).toEqual(expect.arrayContaining(["read", "run_code"]));
		expect(listed.session.getActiveToolNames()).not.toContain("bash");
	});

	it("offers selective scripting and deterministic read-loop guidance only while run_code is active", async () => {
		const harness = await setup({ ...CODE_MODE, systemPrompt: "" });
		const offered: Context[] = [];
		const respond = (context: Context) => {
			offered.push(context);
			return fauxAssistantMessage("ready");
		};
		harness.setResponses([respond, respond]);
		harness.session.setActiveToolsByName(["read", "run_code"]);
		await harness.session.prompt("prepare to inspect large results");
		harness.session.setActiveToolsByName(["read"]);
		await harness.session.prompt("continue without code mode");

		expect(offered).toHaveLength(2);
		const [enabled, disabled] = offered;
		expect(enabled.systemPrompt).toContain("Prefer run_code for batches of independent tool calls, pagination");
		expect(enabled.systemPrompt).toContain("results too large to read in full, including a single large listing");
		expect(enabled.systemPrompt).toContain("For read-only workflows with known schemas");
		expect(enabled.systemPrompt).toContain("graph traversal or binary search) in one bounded run_code script");
		expect(enabled.systemPrompt).toContain("Dependent calls do not necessarily require model judgment.");
		expect(enabled.systemPrompt).toContain(
			"Use direct calls for results you can read in full, such as one document of a few kilobytes that you must interpret",
		);
		expect(enabled.systemPrompt).toContain("for trivial projections or filters, and for questions to the user");
		expect(enabled.systemPrompt).toContain(
			"Stop the script for ambiguous evidence, an unfamiliar tool, or a new strategy.",
		);
		expect(enabled.systemPrompt).toContain("check which nested calls completed before running it again");
		expect(enabled.systemPrompt).toContain(
			"Every run_code script is another model request: aim to answer from one script.",
		);
		expect(enabled.systemPrompt).toContain(
			"Print the relevant fields, counts, and excerpts you need rather than whole tool results.",
		);
		expect(enabled.systemPrompt).toContain(
			"Always give run_code a short description of what the script does; the user sees it as the call's title",
		);
		const description = enabled.tools?.find((tool) => tool.name === "run_code")?.description;
		expect(description).toContain("large-result reduction, or deterministic read-only loops");
		expect(description).toContain("Use direct calls for small results or steps requiring interpretation.");
		expect(description).toContain("Run independent calls concurrently with Promise.allSettled");
		expect(description).toContain("inspect rejected results, and await dependent calls in order");
		expect(disabled.systemPrompt).not.toContain("Prefer run_code");
		expect(disabled.systemPrompt).not.toContain("Every run_code script");
		expect(disabled.systemPrompt).not.toContain("Dependent calls do not necessarily require model judgment");
		expect(disabled.systemPrompt).not.toContain("Stop the script for ambiguous evidence");
		expect(disabled.tools?.map((tool) => tool.name)).not.toContain("run_code");
	});

	it("runs a script whose nested reads pass the session's hooks and returns only its result", async () => {
		const hooked: Array<{ toolName: string; toolCallId: string; origin: ExtensionOperationOrigin | undefined }> = [];
		const harness = await setup({
			...CODE_MODE,
			extensionFactories: [
				(volt) => {
					volt.on("tool_call", (event) => {
						hooked.push({ toolName: event.toolName, toolCallId: event.toolCallId, origin: event.origin });
						return undefined;
					});
				},
			],
		});
		writeFileSync(join(harness.tempDir, "a.txt"), "alpha");
		writeFileSync(join(harness.tempDir, "b.txt"), "beta");
		harness.setResponses([
			runCode(
				"const a: string = await tools.read({ path: 'a.txt' });\nconst b = await tools.read({ path: 'b.txt' });\nreturn a + '+' + b;",
			),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("combine the files");

		const [result] = toolResults(harness, "run_code");
		expect(result.isError).toBe(false);
		expect(getMessageText(result)).toMatch(/^Script completed in \S+ \(2 tool calls\)\nReturn value: alpha\+beta$/);
		const details = result.details as RunCodeDetails;
		expect(details).toMatchObject({ status: "completed", language: "typescript", complete: true });
		expect(details.calls).toMatchObject([
			{ seq: 1, tool: "read", path: "a.txt", status: "completed", readOnly: true },
			{ seq: 2, tool: "read", path: "b.txt", status: "completed", readOnly: true },
		]);

		// Nested calls are neither tool executions nor transcript entries of their own.
		expect(harness.eventsOfType("tool_execution_start").map((event) => event.toolName)).toEqual(["run_code"]);
		expect(toolResults(harness).map((message) => message.toolName)).toEqual(["run_code"]);

		const parent = result.toolCallId;
		expect(hooked).toEqual([
			{ toolName: "run_code", toolCallId: parent, origin: { kind: "agent" } },
			{
				toolName: "read",
				toolCallId: `${parent}:cm:1`,
				origin: { kind: "code_mode", parentToolCallId: parent, seq: 1 },
			},
			{
				toolName: "read",
				toolCallId: `${parent}:cm:2`,
				origin: { kind: "code_mode", parentToolCallId: parent, seq: 2 },
			},
		]);
	});

	it("reports a script that fails after a write, which stays applied", async () => {
		const harness = await setup(CODE_MODE);
		harness.setResponses([
			runCode("await tools.write({ path: 'out.txt', content: 'written' });\nthrow new Error('after the write');"),
			fauxAssistantMessage("noted"),
		]);
		await harness.session.prompt("write then fail");

		const [result] = toolResults(harness, "run_code");
		expect(result.isError).toBe(true);
		const text = getMessageText(result);
		expect(text).toMatch(/^Script failed after \S+ \(1 tool call\): uncaught Error\n/);
		expect(text).toContain("Error: after the write");
		expect(text).toContain("Nested tool calls: 1 (1 completed). Completed calls were not undone.");
		expect(text).toContain('May have changed state:\n- write path="out.txt" content="written": completed');
		expect((result.details as RunCodeDetails).calls).toMatchObject([
			{ tool: "write", path: "out.txt", status: "completed", readOnly: false },
		]);
		expect(readFileSync(join(harness.tempDir, "out.txt"), "utf8")).toBe("written");
	});

	it("keeps stored values across scripts and when the session is reopened", async () => {
		const harness = await setup({ ...CODE_MODE, log: "sqlite" });
		harness.setResponses([
			runCode("store('cursor', { page: 2, id: 2n ** 70n + 1n }); return 'saved';"),
			fauxAssistantMessage("saved"),
			runCode(
				"const cursor = load('cursor'); store('cursor', { ...cursor, page: cursor.page + 1 }); return cursor.page;",
			),
			fauxAssistantMessage("advanced"),
		]);
		await harness.session.prompt("save");
		await harness.session.prompt("advance");
		const [saved, advanced] = toolResults(harness, "run_code");
		expect(getMessageText(saved)).toMatch(/\nStored keys: cursor$/);
		expect(getMessageText(advanced)).toContain("Return value: 2\nStored keys: cursor");
		const entries = harness.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "custom" && entry.customType === "volt-run-code-store");
		expect(entries.map((entry) => (entry.type === "custom" ? entry.data : undefined))).toStrictEqual([
			{ set: [["cursor", '{"page":2,"id":1180591620717411303425}']], delete: [] },
			{ set: [["cursor", '{"page":3,"id":1180591620717411303425}']], delete: [] },
		]);

		const ref = harness.session.sessionRef!;
		harness.session.dispose();
		await harness.session.waitForClosed();
		const reopened = await setup({ ...CODE_MODE, sessionManager: await SessionManager.open(ref) });
		reopened.setResponses([runCode("return load('cursor');"), fauxAssistantMessage("loaded")]);
		await reopened.session.prompt("load");
		expect(getMessageText(toolResults(reopened, "run_code").at(-1)!)).toContain(
			'Return value: {"page":3,"id":1180591620717411303425}',
		);
	});

	it("gives a branch the values written on its own path", async () => {
		const harness = await setup(CODE_MODE);
		harness.setResponses([
			fauxAssistantMessage("ready"),
			runCode("store('cursor', 1);"),
			fauxAssistantMessage("stored"),
			runCode("return String(load('cursor'));"),
			fauxAssistantMessage("checked"),
		]);
		await harness.session.prompt("start");
		const ready = harness.sessionManager.getLeafId()!;
		await harness.session.prompt("store");
		await harness.session.navigateTree(ready);
		await harness.session.prompt("check");
		expect(getMessageText(toolResults(harness, "run_code").at(-1)!)).toContain("Return value: undefined");
	});

	it("keeps each conversation's values to itself, as a subagent's conversation is its own", async () => {
		const first = await setup(CODE_MODE);
		const second = await setup(CODE_MODE);
		first.setResponses([runCode("store('owner', 'first');"), fauxAssistantMessage("stored")]);
		second.setResponses([runCode("return String(load('owner'));"), fauxAssistantMessage("checked")]);
		await first.session.prompt("store");
		await second.session.prompt("check");
		expect(getMessageText(toolResults(second, "run_code")[0])).toContain("Return value: undefined");
	});

	it("lists the files a script read and edited in the next compaction", async () => {
		const harness = await setup({ settings: { ...CODE_MODE.settings, compaction: { keepRecentTokens: 1 } } });
		writeFileSync(join(harness.tempDir, "notes.txt"), "a = 2");
		writeFileSync(join(harness.tempDir, "src.ts"), "const a = 1;\n");
		harness.setResponses([
			runCode(
				"const notes = await tools.read({ path: 'notes.txt' });\nawait tools.edit({ path: 'src.ts', edits: [{ oldText: 'a = 1', newText: notes }] });",
			),
			fauxAssistantMessage("edited"),
			fauxAssistantMessage("next"),
		]);
		await harness.session.prompt("apply the notes");
		await harness.session.prompt("continue");
		expect(readFileSync(join(harness.tempDir, "src.ts"), "utf8")).toBe("const a = 2;\n");

		harness.setResponses([fauxAssistantMessage("checkpoint")]);
		const result = await harness.session.compact();

		const details = result.details as CompactionDetails;
		expect(details.readFiles).toEqual(["notes.txt"]);
		expect(details.modifiedFiles).toEqual(["src.ts"]);
		expect(result.summary).toContain("<modified-files>\nsrc.ts\n</modified-files>");
		expect(result.summary).toContain("<read-files>\nnotes.txt\n</read-files>");
	});

	it("binds only what the research profile authorizes in Plan mode, where only nested reads count as research", async () => {
		const harness = await setup(CODE_MODE);
		const { session } = harness;
		writeFileSync(join(harness.tempDir, "notes.txt"), "evidence");
		const scratch = join(
			getScratchSessionsDirectory(harness.scratchRoot),
			getScratchDirectoryName(session.sessionId),
			"scratch",
		);
		await session.setAgentMode("plan");
		const draft = await session.updatePlan({
			title: "Plan from evidence",
			summary: "Plan the change from the notes.",
			steps: [{ text: "Make the change" }],
		});
		const submit = () =>
			toolResponse("submit_plan", {
				planId: draft.id,
				expectedRevision: draft.revision,
				title: draft.title!,
				summary: draft.summary!,
			});
		harness.setResponses([
			(context) => {
				const bindings = offeredBindings(context);
				expect(bindings[0]).toBe(READ_LINE);
				expect(bindings.join("\n")).not.toMatch(/tools\.bash\(/);
				// write and edit are bound for the session scratch directory only.
				expect(bindings.join("\n")).toMatch(/tools\.write\(/);
				return runCode("await tools.bash({ command: 'echo hi' });");
			},
			runCode(
				[
					`await tools.write({ path: ${JSON.stringify(join(scratch, "draft.md"))}, content: "draft" });`,
					"try { await tools.write({ path: 'workspace.txt', content: 'no' }); } catch (error) { return error.kind; }",
				].join("\n"),
			),
			// A scratch write is not research.
			submit(),
			runCode("return (await tools.read({ path: 'notes.txt' })).length;"),
			submit(),
			fauxAssistantMessage("submitted"),
		]);
		await session.prompt("plan it");

		const [withoutBash, withWrites, withRead] = toolResults(harness, "run_code");
		expect(withoutBash.isError).toBe(true);
		expect(getMessageText(withoutBash)).toContain("TypeError");
		expect((withoutBash.details as RunCodeDetails).calls).toEqual([]);
		expect(withWrites.isError).toBe(false);
		expect(getMessageText(withWrites)).toContain("blocked");
		expect(readFileSync(join(scratch, "draft.md"), "utf8")).toBe("draft");
		expect(existsSync(join(harness.tempDir, "workspace.txt"))).toBe(false);
		expect(withRead.isError).toBe(false);
		expect(getMessageText(withRead)).toContain("Return value: 8");

		const [blocked, accepted] = toolResults(harness, "submit_plan");
		expect(blocked.isError).toBe(true);
		expect(getMessageText(blocked)).toContain("requires at least one successful read");
		expect(accepted.isError).toBe(false);
		expect(session.planningState.plan?.phase).toBe("ready");
	});

	it("stays inactive in Plan mode while it would bind nothing, so submit_plan reports research is impossible", async () => {
		const harness = await setup({ ...CODE_MODE, allowedToolNames: ["run_code", "bash"] });
		const { session } = harness;
		expect(session.getActiveToolNames()).toContain("run_code");
		await session.setAgentMode("plan");
		expect(session.getActiveToolNames()).not.toContain("run_code");

		const draft = await session.updatePlan({
			title: "Plan without reads",
			summary: "Plan the change without any read tool.",
			steps: [{ text: "Make the change" }],
		});
		harness.setResponses([
			toolResponse("submit_plan", {
				planId: draft.id,
				expectedRevision: draft.revision,
				title: draft.title!,
				summary: draft.summary!,
			}),
			fauxAssistantMessage("cannot submit"),
		]);
		await session.prompt("plan it");

		const [blocked] = toolResults(harness, "submit_plan");
		expect(blocked.isError).toBe(true);
		expect(getMessageText(blocked)).toContain("exposes no research-capable tools");
	});

	it("stays active in Plan mode with only scratch-write bindings, while submit_plan still reports research is impossible", async () => {
		const harness = await setup({ ...CODE_MODE, allowedToolNames: ["run_code", "write"] });
		const { session } = harness;
		await session.setAgentMode("plan");
		expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(["run_code", "write"]));

		const draft = await session.updatePlan({
			title: "Plan with scratch writes only",
			summary: "Plan the change with no read tool.",
			steps: [{ text: "Make the change" }],
		});
		harness.setResponses([
			toolResponse("submit_plan", {
				planId: draft.id,
				expectedRevision: draft.revision,
				title: draft.title!,
				summary: draft.summary!,
			}),
			fauxAssistantMessage("cannot submit"),
		]);
		await session.prompt("plan it");

		const [blocked] = toolResults(harness, "submit_plan");
		expect(blocked.isError).toBe(true);
		expect(getMessageText(blocked)).toContain("exposes no research-capable tools");
	});

	it("describes the bindings of the tools active when the tool set is staged", async () => {
		const harness = await setup(CODE_MODE);
		const offered: string[][] = [];
		harness.setResponses([
			(context) => {
				offered.push(offeredBindings(context));
				return fauxAssistantMessage("first");
			},
			(context) => {
				offered.push(offeredBindings(context));
				return fauxAssistantMessage("second");
			},
		]);
		harness.session.setActiveToolsByName(["read", "run_code"]);
		await harness.session.prompt("first");
		harness.session.setActiveToolsByName(["read", "bash", "run_code"]);
		await harness.session.prompt("second");

		expect(offered[0]).toEqual([READ_LINE]);
		expect(offered[1]).toHaveLength(2);
		expect(offered[1][0]).toMatch(/^- tools\.bash\(args\): Promise<\{ output: string; exitCode/);
		expect(offered[1][1]).toBe(READ_LINE);
		// The registered tool keeps its own description; only the staged copy lists bindings.
		const registered = harness.session.getAllTools().find((tool) => tool.name === "run_code");
		expect(registered?.description).not.toContain("tools.read(args)");
	});
});
