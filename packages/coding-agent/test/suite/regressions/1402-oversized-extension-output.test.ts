import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { boundExtensionToolOutput } from "../../../src/core/session/extension-tool-output.ts";
import { getScratchDirectoryName, getScratchSessionsDirectory } from "../../../src/core/session-scratch.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "../../../src/core/tools/truncate.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

let harness: Harness | undefined;
afterEach(async () => {
	await harness?.cleanup();
	harness = undefined;
});

const probe = { name: "build_sim", label: "Build", description: "Build", parameters: Type.Object({}) };

describe("#1402 oversized extension tool output", () => {
	it("continues after a warning-heavy build without compacting or losing the full log", async () => {
		const log = `Warnings (2709):\n${`Stale file ${"x".repeat(298)}\n`.repeat(2709)}Build succeeded`;
		harness = await createHarness({
			models: [{ id: "model", contextWindow: 272_000 }],
			extensionFactories: [
				(volt) => {
					volt.registerTool({
						...probe,
						execute: async () => ({ content: [{ type: "text", text: log }], details: { warnings: 2709 } }),
					});
				},
			],
		});
		const call = fauxToolCall(probe.name, {});
		const request = fauxAssistantMessage([call], { stopReason: "toolUse" });
		request.usage = { ...request.usage, input: 92_349, totalTokens: 92_349 };
		let received = "";
		harness.setResponses([
			request,
			(context) => {
				received = getMessageText(context.messages.at(-1));
				return fauxAssistantMessage("Done");
			},
		]);
		await harness.session.prompt("Build");
		expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
		const result = harness.session.messages.find((m) => m.role === "toolResult");
		expect(result).toMatchObject({ toolCallId: call.id, isError: false, details: { warnings: 2709 } });
		expect(received).toBe(getMessageText(result));
		expect(Buffer.byteLength(received)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
		expect(received.split("\n").length).toBeLessThanOrEqual(DEFAULT_MAX_LINES);
		expect(received.startsWith("Warnings (2709):")).toBe(true);
		expect(received.endsWith("Build succeeded")).toBe(true);
		const path = /Full output: (.+)\]/.exec(received)?.[1];
		expect(path).toBeDefined();
		expect(dirname(path!)).toBe(
			join(
				getScratchSessionsDirectory(harness.scratchRoot),
				getScratchDirectoryName(harness.session.sessionId),
				"output",
			),
		);
		expect(await readFile(path!, "utf8")).toBe(log);
		if (process.platform !== "win32") expect((await stat(path!)).mode & 0o777).toBe(0o600);
	});

	it("bounds the reviewed result across blocks, preserving errors, image order and UTF-8", async () => {
		const image = { type: "image" as const, mimeType: "image/png", data: "AA==" };
		const line = "界".repeat(12_000);
		harness = await createHarness({
			extensionFactories: [
				(volt) => {
					volt.registerTool({
						...probe,
						execute: async () => ({ content: [{ type: "text", text: "original" }], details: {} }),
					});
					volt.on("tool_result", () => ({
						content: [{ type: "text", text: `begin${line}` }, image, { type: "text", text: `${line}end` }],
						isError: true,
					}));
				},
			],
		});
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall(probe.name, {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("Done"),
		]);
		await harness.session.prompt("Build");
		const result = harness.session.messages.find((m) => m.role === "toolResult");
		expect(result?.isError).toBe(true);
		expect(result?.content[1]).toEqual(image);
		const text = getMessageText(result);
		expect(text.startsWith("begin")).toBe(true);
		expect(text.endsWith("end")).toBe(true);
		expect(text).not.toContain("\uFFFD");
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
		const path = /Full output: (.+)\]/.exec(text)?.[1];
		expect(await readFile(path!, "utf8")).toBe(`begin${line}\n${line}end`);
	});

	it("passes through a result at the limit and bounds extra lines even without scratch storage", async () => {
		const message = {
			role: "toolResult" as const,
			toolName: probe.name,
			toolCallId: "build",
			content: [{ type: "text" as const, text: "line\n".repeat(DEFAULT_MAX_LINES) }],
			isError: false,
			timestamp: 1,
		};
		expect(await boundExtensionToolOutput(message, undefined)).toEqual(message);
		message.content[0].text += "Final status\n";
		const result = await boundExtensionToolOutput(message, undefined);
		const text = getMessageText(result);
		expect(text).toContain("Full output unavailable");
		expect(text.endsWith("Final status\n")).toBe(true);
		expect(text.trimEnd().split("\n").length).toBeLessThanOrEqual(DEFAULT_MAX_LINES);
		expect(result.isError).toBe(false);
	});
});
