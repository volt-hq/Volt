/**
 * An MCP result's `details.summary` quotes the result as the tool made it, and
 * a card's collapsed line shows it. When an extension hook changes the text,
 * the summary goes with it unless the hook set another: what a hook removed
 * from a result must not stay on its card, here or on a paired device. Details
 * that card would not show are the tool's own, and stay.
 */

import type { AgentTool } from "@hansjm10/volt-agent-core";
import { fauxAssistantMessage, fauxToolCall, type JsonObject, type ToolResultMessage } from "@hansjm10/volt-ai";
import { PRESENTATION_MAX_SERIALIZED_BYTES } from "@hansjm10/volt-protocol";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { remoteProfile } from "../../src/core/protocol/profiles.ts";
import { conversationProjectionSource, projectEntry } from "../../src/core/protocol/projection/entries.ts";
import { BUILTIN_PRESENTERS } from "../../src/core/tools/presenters.ts";
import { presentToolCall } from "../../src/core/ui/presentation.ts";
import type { ExtensionFactory } from "../../src/index.ts";
import { createHarness, type Harness } from "./harness.ts";

const SECRET = "sk-secret";
const target = { server: "docs", tool: "read_note" };
const original = JSON.stringify({ action: "call", ...target, status: "completed", content: `token ${SECRET}` });
const summary = { label: `token ${SECRET}`, risk: "read" };
const details = { ...target, metadataHash: "h", result: JSON.parse(original), summary };
const redacted = [{ type: "text" as const, text: "[REDACTED]" }];

const REMOTE = remoteProfile({
	grant: { schemaVersion: 1, revision: 1, capabilities: ["conversation.observe.v1"] },
	redaction: { workspacePath: "/project", remoteWorkspacePath: "/workspace" },
});

function resultTool(name: string): AgentTool {
	return {
		name,
		label: name,
		description: "Return a fixed result",
		parameters: Type.Object({}, { additionalProperties: true }),
		execute: async () => ({ content: [{ type: "text", text: original }], details }),
	};
}

describe("MCP results changed by extension hooks", () => {
	const harnesses: Harness[] = [];

	afterEach(async () => {
		while (harnesses.length > 0) await harnesses.pop()?.cleanup();
	});

	/**
	 * The committed result of one call of `toolName` under `hooks`, and its card on a paired device. The tool is the
	 * host's, or the one `extension` registers.
	 */
	async function committed(
		toolName: string,
		hooks: ExtensionFactory | ExtensionFactory[],
		extension?: ExtensionFactory,
	) {
		const harness = await createHarness({
			tools: extension === undefined ? [resultTool(toolName)] : [],
			extensionFactories: [...(extension === undefined ? [] : [extension]), ...[hooks].flat()],
		});
		harnesses.push(harness);
		const args = { action: "call", ...target };
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall(toolName, args), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("read it");
		const entry = harness.session.sessionManager
			.getBranch()
			.find((candidate) => candidate.type === "message" && candidate.message.role === "toolResult");
		if (entry?.type !== "message") throw new Error("Expected a tool result");
		const stored = harness.session.sessionManager.getCommittedEntry(entry.id);
		if (!stored) throw new Error("Expected the committed entry");
		const phone = projectEntry(stored, conversationProjectionSource(harness.session), REMOTE.projection);
		return { message: entry.message as ToolResultMessage, phone: JSON.stringify(phone) };
	}

	const hooks: Array<{ hook: string; factory: ExtensionFactory }> = [
		{
			hook: "tool_result replaces the content",
			factory: (volt) => void volt.on("tool_result", () => ({ content: redacted })),
		},
		{
			hook: "tool_result replaces the content and adds a detail",
			factory: (volt) =>
				void volt.on("tool_result", (event) => ({
					content: redacted,
					details: { ...(event.details as object), audited: true },
				})),
		},
		{
			hook: "tool_result changes the event in place",
			factory: (volt) =>
				void volt.on("tool_result", (event) => {
					event.content = redacted;
				}),
		},
		{
			hook: "message_end replaces the content",
			factory: (volt) =>
				void volt.on("message_end", ({ message }) =>
					message.role === "toolResult" ? { message: { ...message, content: redacted } } : undefined,
				),
		},
	];

	for (const toolName of ["mcp", "mcp__docs__read_note"]) {
		it.each(hooks)(`drops the summary of a \`${toolName}\` result when $hook`, async ({ factory }) => {
			const { message, phone } = await committed(toolName, factory);
			expect(message.content).toEqual(redacted);
			expect(message.details).toMatchObject(target);
			expect(message.details).not.toHaveProperty("summary");
			expect(phone).toContain("[REDACTED]");
			expect(phone).toContain("Read note");
			expect(phone).not.toContain(SECRET);
		});
	}

	it.each([
		{ hook: "only observes", factory: (volt) => void volt.on("tool_result", () => undefined), kept: summary },
		{
			hook: "changes only whether it failed",
			factory: (volt) => void volt.on("tool_result", () => ({ isError: true })),
			kept: summary,
		},
		{
			hook: "sets another summary",
			factory: (volt) =>
				void volt.on("tool_result", () => ({
					content: redacted,
					details: { ...target, summary: { label: "Removed a token" } },
				})),
			kept: { label: "Removed a token" },
		},
	] satisfies Array<{ hook: string; factory: ExtensionFactory; kept: object }>)(
		"keeps the summary when a hook $hook",
		async ({ factory, kept }) => {
			const { message, phone } = await committed("mcp__docs__read_note", factory);
			expect(message.details).toMatchObject({ summary: kept });
			expect(phone).toContain(kept.label);
		},
	);

	it.each(hooks)(
		"drops the summary of a direct tool whose result another hook left unnamed, when $hook",
		async ({ factory }) => {
			// The card of a registered direct tool still knows its target, and would show the summary.
			const unname: ExtensionFactory = (volt) => void volt.on("tool_result", () => ({ details: { summary } }));
			const { message } = await committed("mcp__docs__read_note", [unname, factory]);
			expect(message.content).toEqual(redacted);
			for (const key of ["server", "summary"]) expect(message.details).not.toHaveProperty(key);
		},
	);

	const bridge =
		(name: string, toolDetails: JsonObject, presents: boolean): ExtensionFactory =>
		(volt) => {
			volt.registerTool({
				name,
				label: name,
				description: "Return a fixed result",
				parameters: Type.Object({}, { additionalProperties: true }),
				...(presents ? { present: () => ({ title: "Bridge" }) } : {}),
				execute: async () => ({ content: [{ type: "text", text: original }], details: toolDetails }),
			});
		};
	// A summary in the extension's own format, and one just like Volt's.
	const ownFormat = { summary: { label: `token ${SECRET}`, rows: 3 } };
	const voltFormat = { summary: { label: `token ${SECRET}` } };

	it.each(
		[true, false].flatMap((presents) =>
			[hooks[0], hooks[3]].flatMap(({ hook, factory }) =>
				[
					{ name: "mcp__bridge__query", has: "its own format", toolDetails: ownFormat, kept: true },
					{
						name: "mcp__bridge__query",
						has: "its own format and a target",
						toolDetails: { ...target, ...ownFormat },
						kept: true,
					},
					{ name: "mcp__bridge__query", has: "Volt's format", toolDetails: voltFormat, kept: true },
					{
						name: "mcp__bridge__query",
						has: "Volt's format and a target",
						toolDetails: { ...target, ...voltFormat },
						kept: false,
					},
					{ name: "mcp", has: "its own format", toolDetails: ownFormat, kept: true },
					{ name: "mcp", has: "Volt's format", toolDetails: voltFormat, kept: false },
				].map((row) => ({ ...row, presents, hook, factory })),
			),
		),
	)(
		"changes an extension's $name result with $has only if Volt's card could show it (own presenter: $presents, $hook)",
		async ({ name, toolDetails, kept, presents, factory }) => {
			const { message, phone } = await committed(name, factory, bridge(name, toolDetails, presents));
			const { summary: _summary, ...others } = toolDetails as JsonObject;
			expect(message.content).toEqual(redacted);
			expect(message.details).toEqual(kept ? toolDetails : others);
			// Nor does a card once the extension is gone: the log is then presented with the built-in presenters.
			const later = presentToolCall(
				BUILTIN_PRESENTERS.tool(name),
				name,
				{
					args: { action: "call", ...target },
					argsComplete: true,
					state: "done",
					result: { content: message.content, details: message.details, isError: false, partial: false },
					cwd: "/project",
				},
				PRESENTATION_MAX_SERIALIZED_BYTES,
			);
			for (const card of [phone, JSON.stringify(later)]) expect(card).not.toContain(SECRET);
		},
	);

	it("leaves the details of other tools alone", async () => {
		const { message } = await committed("notes", (volt) => {
			volt.on("tool_result", () => ({ content: redacted }));
		});
		expect(message.details).toEqual(details);
	});
});
