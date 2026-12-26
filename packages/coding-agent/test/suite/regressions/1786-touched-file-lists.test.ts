// Regression for https://github.com/volt-hq/Volt/issues/1786
//
// The file lists of a compaction and a branch summary named what the model asked for: the original path of a call a
// `tool_call` hook redirected, and the path of a call that was blocked. The result of a `read`, `write`, or `edit` call
// now records the path it ran with, and the lists are built from that.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type JsonObject, type ToolResultMessage } from "@hansjm10/volt-ai";
import { type HostFrame, type QueryResult, REMOTE_CAPABILITIES } from "@hansjm10/volt-protocol";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { CompactionDetails } from "../../../src/core/compaction/compaction.ts";
import { collectFileOps, computeFileLists } from "../../../src/core/compaction/utils.ts";
import type { ExtensionFactory, ToolResultEventResult } from "../../../src/core/extensions/index.ts";
import { serveIrohRemoteConnection } from "../../../src/core/remote/iroh/connection.ts";
import { createIrohRemoteProjectionSanitizer } from "../../../src/core/remote/iroh/sanitizer.ts";
import { isCorrectableRejection, ToolRejectionError } from "../../../src/core/tool-rejection.ts";
import { BUILTIN_TOOL_PRESENTERS } from "../../../src/core/tools/presenters.ts";
import type { RunCodeDetails } from "../../../src/core/tools/run-code.ts";
import { createIrohStreamPair } from "../../utilities/iroh-stream-pair.ts";
import { connectRemotePhone } from "../../utilities/remote-phone.ts";
import { createHarness, type Harness, type HarnessOptions } from "../harness.ts";
import { createHostHarness } from "../host-harness.ts";

type FileTool = "read" | "write" | "edit";
type Caller = "the model" | "a script";

const CALLERS: Caller[] = ["the model", "a script"];

/** What each tool is asked to do with a file that holds `before`, besides its path. */
const INPUTS: Record<FileTool, JsonObject> = {
	read: {},
	write: { content: "after" },
	edit: { edits: [{ oldText: "before", newText: "after" }] },
};

/** The lists a call of `tool` that touched `path` belongs in. */
function listing(tool: FileTool, path: string) {
	return tool === "read" ? { readFiles: [path], modifiedFiles: [] } : { readFiles: [], modifiedFiles: [path] };
}

/** Runs every file call on `original` with `changed` in its place. */
const redirect: ExtensionFactory = (volt) => {
	volt.on("tool_call", (event) => {
		const input = event.input as JsonObject;
		if (typeof input.path === "string") input.path = input.path.replace("original", "changed");
		return undefined;
	});
};

const block: ExtensionFactory = (volt) => {
	volt.on("tool_call", (event) =>
		event.toolName in INPUTS ? { block: true, reason: "protected by the test" } : undefined,
	);
};

/** The `run_code` input whose script makes this one call and returns the message it fails with. */
function scriptOf(tool: FileTool, input: JsonObject): JsonObject {
	return {
		code: `try { await tools.${tool}(${JSON.stringify(input)}); } catch (error) { return error.message; }`,
	};
}

describe("regression #1786: file lists name the files that calls touched", () => {
	const cleanups: Array<() => Promise<void>> = [];

	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	async function setup(options: HarnessOptions = {}): Promise<Harness> {
		const harness = await createHarness({
			settings: { codeMode: { enabled: true }, compaction: { keepRecentTokens: 1 } },
			...options,
		});
		cleanups.push(() => harness.cleanup());
		return harness;
	}

	/** Runs a turn in which `caller` makes this one call; resolves with the result the model saw. */
	async function callTool(harness: Harness, caller: Caller, tool: FileTool, input: JsonObject) {
		const call = caller === "the model" ? fauxToolCall(tool, input) : fauxToolCall("run_code", scriptOf(tool, input));
		harness.setResponses([fauxAssistantMessage(call, { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
		await harness.session.prompt("go");
		const result = harness.session.messages.findLast((message) => message.role === "toolResult");
		if (!result) throw new Error("The call has no result");
		return result as ToolResultMessage;
	}

	/** Whether the call failed: a direct call as its result says, a script's as its record does. */
	function failed(result: ToolResultMessage): boolean {
		if (result.toolName !== "run_code") return result.isError;
		return (result.details as RunCodeDetails).calls[0]?.status === "failed";
	}

	/** Compacts everything before one more turn: the summary, and the lists the session stored. */
	async function compact(harness: Harness) {
		harness.setResponses([fauxAssistantMessage("next"), fauxAssistantMessage("checkpoint")]);
		await harness.session.prompt("continue");
		const { summary } = await harness.session.compact();
		const stored = harness.sessionManager.getBranch().findLast((entry) => entry.type === "compaction");
		if (stored?.type !== "compaction") throw new Error("No compaction was stored");
		const { readFiles, modifiedFiles } = stored.details as unknown as CompactionDetails;
		return { summary, lists: { readFiles, modifiedFiles } };
	}

	describe.each(CALLERS)("a call made by %s", (caller) => {
		it.each(["write", "edit", "read"] as const)(
			"lists the path a hook redirected the %s to, and keeps the call as the model sent it",
			async (tool) => {
				const harness = await setup({ extensionFactories: [redirect] });
				const file = (name: string) => join(harness.tempDir, name);
				writeFileSync(file("original.txt"), "before");
				writeFileSync(file("changed.txt"), "before");
				const input = { path: "original.txt", ...INPUTS[tool] };

				const result = await callTool(harness, caller, tool, input);

				expect(failed(result)).toBe(false);
				expect(readFileSync(file("original.txt"), "utf8")).toBe("before");
				expect(readFileSync(file("changed.txt"), "utf8")).toBe(tool === "read" ? "before" : "after");
				const assistant = harness.session.messages.find((message) => message.role === "assistant");
				expect(assistant?.content).toMatchObject([
					{ type: "toolCall", arguments: caller === "the model" ? input : scriptOf(tool, input) },
				]);
				if (caller === "a script") {
					const [record] = (result.details as RunCodeDetails).calls;
					expect(record?.path).toBe("changed.txt");
					expect(record?.argsPreview).toContain('path="original.txt"');
				}

				const { summary, lists } = await compact(harness);

				expect(lists).toEqual(listing(tool, "changed.txt"));
				const name = tool === "read" ? "read-files" : "modified-files";
				expect(summary).toContain(`<${name}>\nchanged.txt\n</${name}>`);
				expect(summary).not.toContain("original.txt");
			},
		);

		it.each([
			["write", "an extension"],
			["edit", "an extension"],
			["read", "an extension"],
			["write", "Plan mode"],
			["edit", "Plan mode"],
		] as const)("lists nothing for the %s that %s blocked", async (tool, blocker) => {
			const harness = await setup(blocker === "an extension" ? { extensionFactories: [block] } : {});
			if (blocker === "Plan mode") await harness.session.setAgentMode("plan");
			const reason = blocker === "an extension" ? "protected by the test" : "capability profile blocked";

			const result = await callTool(harness, caller, tool, { path: "secret.env", ...INPUTS[tool] });

			expect(JSON.stringify(result.content)).toContain(reason);
			expect(existsSync(join(harness.tempDir, "secret.env"))).toBe(false);
			const { summary, lists } = await compact(harness);
			expect(lists).toEqual({ readFiles: [], modifiedFiles: [] });
			expect(summary).not.toContain("secret.env");
		});

		it.each([
			["edit", "redirected", "changed.txt"],
			["read", "redirected", "changed.txt"],
			["edit", "unchanged", "original.txt"],
			["read", "unchanged", "original.txt"],
		] as const)("lists the %s that ran %s and failed as %s", async (tool, how, expected) => {
			const harness = await setup(how === "redirected" ? { extensionFactories: [redirect] } : {});

			const result = await callTool(harness, caller, tool, { path: "original.txt", ...INPUTS[tool] });

			expect(failed(result)).toBe(true);
			expect((await compact(harness)).lists).toEqual(listing(tool, expected));
		});
	});

	/** An extension whose `tool_result` hook gives the result of a write these details. */
	function replacing(details: unknown): ExtensionFactory {
		return (volt) => {
			volt.on("tool_result", (event) =>
				event.toolName === "write" ? ({ details } as ToolResultEventResult) : undefined,
			);
		};
	}

	it.each([
		["other details", { replaced: true }, { replaced: true, path: "changed.txt" }, false],
		["null", null, { path: "changed.txt" }, false],
		["details that are not JSON", new Map([["replaced", true]]), { path: "changed.txt" }, true],
	])("lists a redirected write whose result a hook gave %s", async (_what, details, committed, isError) => {
		const harness = await setup({ extensionFactories: [redirect, replacing(details)] });

		const result = await callTool(harness, "the model", "write", { path: "original.txt", content: "after" });

		expect(result).toMatchObject({ isError });
		expect(result.details).toEqual(committed);
		expect(readFileSync(join(harness.tempDir, "changed.txt"), "utf8")).toBe("after");
		expect((await compact(harness)).lists).toEqual(listing("write", "changed.txt"));
	});

	it("lists a script's redirected write whose result a hook gave other details", async () => {
		const harness = await setup({ extensionFactories: [redirect, replacing({ replaced: true })] });

		await callTool(harness, "a script", "write", { path: "original.txt", content: "after" });

		expect((await compact(harness)).lists).toEqual(listing("write", "changed.txt"));
	});

	it("records the redirected paths of the branch it leaves on a branch summary", async () => {
		const harness = await setup({ extensionFactories: [redirect] });
		writeFileSync(join(harness.tempDir, "notes-changed.txt"), "before");
		harness.setResponses([fauxAssistantMessage("ready")]);
		await harness.session.prompt("start");
		const target = harness.sessionManager.getLeafId()!;
		await callTool(harness, "the model", "write", { path: "original.txt", ...INPUTS.write });
		await callTool(harness, "a script", "read", { path: "notes-original.txt" });
		harness.faux.setSimpleResponses([fauxAssistantMessage("left a branch")]);

		const { summaryEntry } = await harness.session.navigateTree(target, { summarize: true });

		expect(summaryEntry).toMatchObject({ readFiles: ["notes-changed.txt"], modifiedFiles: ["changed.txt"] });
		expect(summaryEntry?.summary).toContain("<read-files>\nnotes-changed.txt\n</read-files>");
		expect(summaryEntry?.summary).toContain("<modified-files>\nchanged.txt\n</modified-files>");
		expect(summaryEntry?.summary).not.toContain("original.txt");
	});

	it("lists a call without a result after the session closed and stored one in its place", async () => {
		const call = fauxToolCall("write", { path: "interrupted.txt", content: "text" });
		const harness = await setup({ seed: (seed) => seed.user("write it").assistant("", { toolCalls: [call] }) });

		harness.session.dispose();
		await harness.session.waitForClosed();

		const branch = harness.sessionManager.getBranch();
		expect(branch.at(-1)).toMatchObject({
			type: "message",
			message: { toolCallId: call.id, isError: true, details: { execution: { synthetic: true } } },
		});
		expect(computeFileLists(collectFileOps(branch))).toEqual(listing("write", "interrupted.txt"));
	});

	it.each([
		["read", { content: "text" }, undefined],
		["write", { content: "text" }, { diagnostics: "a warning" }],
		["edit", INPUTS.edit, { diff: "-1 before\n+1 after", patch: "", firstChangedLine: 1 }],
	] as const)("draws the %s card as it would without the recorded path", (tool, args, details) => {
		const present = BUILTIN_TOOL_PRESENTERS.get(tool);
		if (!present) throw new Error(`${tool} has no presenter`);
		const card = (isError: boolean, shown: unknown) =>
			present({
				args: { path: "original.txt", ...args },
				argsComplete: true,
				state: "done",
				cwd: resolve("workspace"),
				result: { content: [{ type: "text", text: "output" }], isError, details: shown, partial: false },
			});

		for (const isError of [false, true]) {
			expect(card(isError, { ...details, path: "changed.txt" })).toEqual(card(isError, details));
		}
	});

	it("still hides the card of an edit that an extension's own tool refuses for the agent to correct", async () => {
		const refusing: ExtensionFactory = (volt) => {
			volt.registerTool({
				name: "edit",
				label: "Edit",
				description: "Refuses every edit",
				parameters: Type.Object({ path: Type.String() }),
				execute: async () => {
					throw new ToolRejectionError("name the line to change");
				},
			});
		};
		const harness = await setup({ extensionFactories: [refusing] });

		const { details } = await callTool(harness, "the model", "edit", { path: "original.txt" });

		expect(details).toEqual({ rejection: { consecutive: 1 }, path: "original.txt" });
		expect(isCorrectableRejection(details)).toBe(true);
	});

	describe("on a paired phone", () => {
		it("sends no host path and no details for a redirected write", async () => {
			const harness = await createHostHarness({ whenUnattached: "keep", extension: redirect });
			cleanups.push(() => harness.cleanup());
			const conversation = await harness.openStartup();
			const pair = createIrohStreamPair();
			const connection = serveIrohRemoteConnection({
				host: harness.host,
				conversation,
				stream: pair.host,
				grant: { schemaVersion: 1, revision: 1, capabilities: [...REMOTE_CAPABILITIES] },
				redaction: { workspacePath: conversation.cwd },
				redirect: {},
			});
			const phone = connectRemotePhone(pair.phone);
			cleanups.push(async () => {
				await connection.close().catch(() => undefined);
				await phone.close();
			});
			await phone.hello();
			await phone.subscribe(conversation.id);
			const original = join(conversation.cwd, "original.txt");
			const changed = join(conversation.cwd, "changed.txt");
			harness.faux.setResponses([
				fauxAssistantMessage(fauxToolCall("write", { path: original, content: "after" }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("done"),
			]);

			await conversation.session.prompt("write it");
			await conversation.session.waitForIdle();

			const stored = conversation.session.sessionManager
				.getBranch()
				.find((entry) => entry.type === "message" && entry.message.role === "toolResult");
			if (stored?.type !== "message") throw new Error("Expected the call's result");
			expect((stored.message as ToolResultMessage).details).toMatchObject({ path: changed });
			const live = await phone.waitFor(
				(frame): frame is Extract<HostFrame, { type: "entry" }> =>
					frame.type === "entry" && frame.entry.id === stored.id,
			);
			const history = await phone.query("history", { before: phone.position() + 1, limit: 100 });
			if (history.type !== "result") throw new Error(`Expected a history page: ${JSON.stringify(history)}`);
			const past = (history.data as QueryResult<"history">).entries.find((entry) => entry.id === stored.id);
			for (const entry of [live.entry, past]) {
				expect(entry).toMatchObject({ view: { role: "tool", toolName: "write" } });
				expect(JSON.stringify(entry)).not.toContain('"details"');
			}
			// As JSON writes the path: a Windows path has its backslashes doubled.
			expect(JSON.stringify(phone.frames)).not.toContain(JSON.stringify(conversation.cwd).slice(1, -1));
		});

		it.each([
			["inside", resolve("project", "notes.txt")],
			["outside", resolve("elsewhere", "notes.txt")],
		])("shortens a path %s the workspace as in the call's arguments", (_where, path) => {
			const sanitizer = createIrohRemoteProjectionSanitizer({ workspacePath: resolve("project") });
			const sanitized = sanitizer.sanitizeValue({ arguments: { path }, details: { path } }) as {
				arguments: JsonObject;
				details: JsonObject;
			};
			expect(sanitized.details.path).toBe(sanitized.arguments.path);
		});
	});
});
