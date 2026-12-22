/**
 * The rules an MCP card follows whatever the action: its expanded body holds
 * the whole result text, and each part of the card has one source. Gateway
 * results of every action are held to the first rule in mcp.test.ts; what
 * titles say is in query-presenters.test.ts.
 */

import { resolve, sep } from "node:path";
import { PRESENTATION_MAX_SERIALIZED_BYTES, PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES } from "@hansjm10/volt-protocol";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { summarizeMcpError } from "../src/core/mcp/result-summary.ts";
import { createIrohRemoteProjectionSanitizer } from "../src/core/remote/iroh/sanitizer.ts";
import { presentMcpTool } from "../src/core/tools/mcp-presenter.ts";
import { genericToolPresentation, HOST_UI_POLICY, presentToolCall } from "../src/core/ui/presentation.ts";
import { codeOf, expectCompleteBody, mcpCard, plainText } from "./utilities/mcp-card.ts";

const call = { action: "call", server: "docs", tool: "read_note" };
const bounds = [PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES, PRESENTATION_MAX_SERIALIZED_BYTES];

function text(value: string) {
	return { type: "text" as const, text: value };
}

// Escape sequences, C1 and bidi controls: what normalization strips, some of it with the text that follows.
const awkward = fc.constantFrom("\u001b[31m", "\u001b]0;", "\u009b", "\u007f", "\u202e", "\u2066", "\r\n", "\t", "…");
const string = fc.oneof(
	fc.string({ unit: "binary", maxLength: 20 }),
	fc.array(fc.oneof(awkward, fc.string({ maxLength: 5 })), { maxLength: 6 }).map((parts) => parts.join("")),
);
const key = fc.oneof(string, fc.constantFrom("content", "details", "result", "__proto__", "constructor", "0", "10"));
const { value: json } = fc.letrec<{ value: unknown }>((tie) => ({
	value: fc.oneof(
		{ depthSize: "small" },
		string,
		fc.integer(),
		fc.double({ noNaN: true, noDefaultInfinity: true }),
		fc.boolean(),
		fc.constant(null),
		fc.array(tie("value"), { maxLength: 4 }),
		fc.dictionary(key, tie("value"), { maxKeys: 4 }),
	),
}));

describe("MCP card body", () => {
	it("holds every field of any JSON object the gateway returns", () => {
		fc.assert(
			fc.property(
				fc.dictionary(key, json, { maxKeys: 6 }),
				fc.option(string, { nil: undefined }),
				(fields, content) => {
					const result = JSON.stringify(content === undefined ? fields : { ...fields, content });
					expectCompleteBody(mcpCard(call, { content: [text(result)] }), result);
				},
			),
		);
	});

	it.each([
		'{"id":12345678901234567890}',
		'{"a":1,"a":2}',
		'{ "a": 1 }',
		'{"message":"cut',
		"[1,2]",
		"[ERROR] No simulator selected\n  at line 2",
	])("shows text it could not rewrite exactly as it is: %s", (value) => {
		const card = mcpCard(call, { content: [text(value)] });
		expect(codeOf(card.body, "output")).toBe(value);
		expect(codeOf(card.body, "fields")).toBeUndefined();
	});

	it.each([
		["line 1\n\u001b]0;build\nline 2: 3 errors", "line 1\n\\u001b]0;build\nline 2: 3 errors"],
		["line 1\n\u009d0;build\nline 2: 3 errors", "line 1\n\\u009d0;build\nline 2: 3 errors"],
		["\u001b]8;;https://example.com\u001b\\docs\u001b]8;;\u001b\\", "\\u001b]8;;https://example.comdocs\\u001b]8;;"],
		["\u001b[31\u001bPdata", "\\u001bPdata"],
		["\u001b[31mred\u001b[0m\u001b[2K plain", "red plain"],
	])("shows the text a control string carries, and drops colors: %j", (content, shown) => {
		const result = JSON.stringify({ ...call, content });
		expect(codeOf(mcpCard(call, { content: [text(result)] }).body, "output")).toBe(shown);
		// The same text as it is, such as a hook's.
		expect(codeOf(mcpCard(call, { content: [text(content)] }).body, "output")).toBe(shown);
	});

	it("loses no word to the control sequences around it", () => {
		const word = fc.string({ unit: fc.constantFrom(..."abcdefghij"), minLength: 1, maxLength: 8 });
		const introducers = [
			"\u001b]",
			"\u001bP",
			"\u001bX",
			"\u001b^",
			"\u001b_",
			"\u0090",
			"\u0098",
			"\u009d",
			"\u009e",
			"\u009f",
		];
		const sequence = fc.constantFrom(...introducers, "\u001b[31m", "\u009b0m", "\u0007", "\u001b\\", "\n");
		fc.assert(
			fc.property(fc.array(fc.tuple(sequence, word), { minLength: 1, maxLength: 8 }), (parts) => {
				const content = parts.map(([before, value]) => `${before} ${value} `).join("");
				const body = mcpCard(call, { content: [text(JSON.stringify({ content }))] }).body;
				const shown = (codeOf(body, "output") ?? "").split(/\s+/);
				let from = 0;
				for (const [, value] of parts) {
					const at = shown.indexOf(value, from);
					expect(at).toBeGreaterThanOrEqual(from);
					from = at + 1;
				}
			}),
		);
	});

	it("shows every text block, in order", () => {
		const result = JSON.stringify({ ...call, content: "Ready" });
		const card = mcpCard(call, { content: [text(result), text("Hook note"), text('{"owner":"hook"}')] });
		expectCompleteBody(card, result);
		expect(codeOf(card.body, "output:1")).toBe("Hook note");
		expect(JSON.parse(codeOf(card.body, "fields:2") ?? "")).toEqual({ owner: "hook" });
		const keys = card.body?.map((node) => node.key);
		expect(keys).toEqual(["target", "output", "fields", "output:1", "fields:2"]);
	});

	it("drops indentation before it drops data", () => {
		const result = JSON.stringify({ action: "read_cache", value: Array.from({ length: 9_000 }, () => 1) });
		const card = mcpCard({ action: "read_cache", cacheId: "mcpout_1" }, { content: [text(result)] });
		expectCompleteBody(card, result);
	});

	it.each(bounds)("cuts a result over %i bytes visibly, keeping its start and its target", (maxBytes) => {
		// The last is over what the normalizer reads of a paired device's presentation at all.
		for (const size of [maxBytes, maxBytes * 2, maxBytes * 10]) {
			for (const result of [
				{ content: `Start ${"x".repeat(size)}`, status: "completed" },
				{ content: `Start\n${"line\n".repeat(size / 5)}`, status: "completed" },
				{ tools: Array.from({ length: size / 25 }, (_, index) => ({ name: `Start ${index}`, description: "x" })) },
			]) {
				const card = mcpCard(call, { content: [text(JSON.stringify(result))] }, maxBytes);
				expect(plainText(card.title)).toBe("Read note · docs");
				expect(codeOf(card.body, "target")).toBe("Server: docs\nTool: read_note");
				const cut = codeOf(card.body, "content" in result ? "output" : "fields");
				// Booleans, so a failure does not print the result.
				expect([cut?.includes("Start"), cut?.endsWith("…")]).toEqual([true, true]);
			}
		}
	});
});

describe("MCP card target", () => {
	it("spells every identifier exactly, escaped when it would not show as it is", () => {
		const args = {
			action: "read_cache",
			server: "docs ",
			tool: "read\u202enote",
			resourceUri: "file:///note",
			prompt: "review\n diff",
			cacheId: "mcpout_1",
			pointer: "",
		};
		const card = mcpCard(args, { content: [] });
		expect(codeOf(card.body, "target")).toBe(
			[
				'Server: "docs "',
				'Tool: "read\\u202enote"',
				"Resource: file:///note",
				'Prompt: "review\\n diff"',
				"Cache: mcpout_1",
				'Pointer: ""',
			].join("\n"),
		);
	});

	it.each(bounds)("keeps the result readable beside identifiers over %i bytes", (maxBytes) => {
		const args = { ...call, tool: `read_${"x".repeat(maxBytes * 2)}` };
		const card = mcpCard(args, { content: [text('{"content":"Tool unavailable"}')], isError: true }, maxBytes);
		expect(plainText(card.title)).toMatch(/^Failed: Read x+…$/);
		expect(codeOf(card.body, "target")).toBe("Server: docs\n…");
		expect(codeOf(card.body, "output")).toBe("Tool unavailable");
	});
});

describe("MCP direct tool card", () => {
	const target = { server: "docs", tool: "read_note" };
	const args = { path: "a.md", action: "search", server: "archive", arguments: { nested: true } };
	const result = JSON.stringify({ ...call, status: "completed", risk: "read", content: "Note text" });
	const details = { ...target, result: JSON.parse(result), summary: { label: "Note text", risk: "read" } };

	it("is the gateway's card for the same call, with the arguments added", () => {
		for (const isError of [false, true]) {
			const answer = { content: [text(result)], details, isError };
			const gateway = mcpCard(call, answer);
			const direct = mcpCard(args, answer, undefined, presentMcpTool(target));
			// The tool's own arguments can have the names of the gateway's: they never name the action or the target.
			expect(JSON.parse(codeOf(direct.body, "arguments") ?? "")).toEqual(args);
			expect({ ...direct, body: direct.body?.filter((node) => !node.key?.startsWith("arguments")) }).toEqual(
				gateway,
			);
			expectCompleteBody(direct, result);
		}
	});

	it("adds nothing for a call without arguments", () => {
		const answer = { content: [text(result)], details };
		expect(mcpCard({}, answer, undefined, presentMcpTool(target))).toEqual(mcpCard(call, answer));
	});

	it.each(["pending", "running"] as const)("names the tool and shows the arguments of a %s call", (state) => {
		const card = presentToolCall(
			{ present: presentMcpTool(target), policy: HOST_UI_POLICY },
			"mcp__docs__read_note",
			{ args, argsComplete: state === "running", state, cwd: "/workspace" },
			PRESENTATION_MAX_SERIALIZED_BYTES,
		);
		expect(plainText(card.title)).toBe("Read note");
		expect(plainText(card.activity)).toBe("docs");
		expect(codeOf(card.body, "target")).toBe("Server: docs\nTool: read_note");
		expect(JSON.parse(codeOf(card.body, "arguments") ?? "")).toEqual(args);
	});

	it.each(bounds)("keeps the result and the arguments readable when either exceeds %i bytes", (maxBytes) => {
		const long = "x".repeat(maxBytes * 2);
		const output = JSON.stringify({ ...call, content: `start ${long}` });
		const present = presentMcpTool(target);
		const largeResult = mcpCard({ path: "a.md" }, { content: [text(output)], details }, maxBytes, present);
		expect(JSON.parse(codeOf(largeResult.body, "arguments") ?? "")).toEqual({ path: "a.md" });
		expect(codeOf(largeResult.body, "output")).toMatch(/^start x+…$/);
		const largeArguments = mcpCard({ path: long }, { content: [text(result)], details }, maxBytes, present);
		expect(codeOf(largeArguments.body, "arguments")).toMatch(/^\{\n {2}"path": "x{1000,}…$/);
		expectCompleteBody(largeArguments, result);
	});

	it("names the tool a result records, not one registered since under the same name", () => {
		const recorded = { server: "my-server", tool: "list-issues" };
		const present = presentMcpTool({ server: "my_server", tool: "list_issues" });
		const card = mcpCard({}, { content: [text(result)], details: recorded }, undefined, present);
		expect(plainText(card.title)).toBe("List issues · my-server");
		expect(codeOf(card.body, "target")).toBe("Server: my-server\nTool: list-issues");
		// A call that never ran records nothing.
		const blocked = mcpCard({}, { content: [text("Blocked")], details: {}, isError: true }, undefined, present);
		expect(codeOf(blocked.body, "target")).toBe("Server: my_server\nTool: list_issues");
	});

	it("takes the target of a tool that is no longer registered from its result, and only from a direct tool's", () => {
		const answer = { content: [text(result)], details };
		const present = presentMcpTool();
		expect(mcpCard(args, answer, undefined, present)).toEqual(
			mcpCard(args, answer, undefined, presentMcpTool(target)),
		);
		for (const other of [undefined, {}, { server: "docs" }, { server: "docs", tool: 1 }]) {
			const input = {
				args,
				argsComplete: true,
				state: "done" as const,
				result: { content: answer.content, details: other, isError: false, partial: false },
				cwd: "/workspace",
			};
			const maxBytes = PRESENTATION_MAX_SERIALIZED_BYTES;
			expect(presentToolCall({ present, policy: HOST_UI_POLICY }, "mcp__docs__x", input, maxBytes)).toEqual(
				genericToolPresentation("mcp__docs__x", input, maxBytes),
			);
		}
	});
});

describe("MCP card sources", () => {
	const original = JSON.stringify({ ...call, status: "completed", risk: "read", content: "Note text" });
	const details = { result: JSON.parse(original), summary: { label: "Note text", risk: "read" } };
	// Facts about another call, which only the collapsed line and access can show.
	const unrelated = { result: { server: "archive", tool: "delete" }, summary: { label: "Deleted", risk: "write" } };

	it.each([
		{ hook: "nothing", collapsed: "Note text" },
		// The session then drops the summary: mcp-result-hooks.test.ts.
		{ hook: "content", content: "Rewritten", details: { result: details.result }, collapsed: undefined },
		{ hook: "details, without a summary", details: { owner: "hook" }, collapsed: undefined },
		{
			hook: "details, with an invalid summary",
			details: { summary: { label: "Bad", count: "1" } },
			collapsed: undefined,
		},
		{
			hook: "details, with an unknown fact",
			details: { summary: { label: "Bad", extra: true } },
			collapsed: undefined,
		},
		{ hook: "details, with other facts", details: unrelated, collapsed: "Deleted" },
		{ hook: "both", content: "Rewritten", details: { owner: "hook" }, collapsed: undefined },
	])("keep the target and the final text when a hook replaces $hook", ({ content, details: replaced, collapsed }) => {
		for (const isError of [false, true]) {
			const card = mcpCard(call, { content: [text(content ?? original)], details: replaced ?? details, isError });
			expect(plainText(card.title)).toBe(isError ? "Failed: Read note" : "Read note · docs");
			expect(codeOf(card.body, "target")).toBe("Server: docs\nTool: read_note");
			if (content === undefined) expectCompleteBody(card, original);
			else expect(codeOf(card.body, "output")).toBe(content);
			// Without facts, a failure's own words are its line; a gateway result is data, not words.
			const line = collapsed ?? (isError ? (content ?? "MCP tool call failed") : undefined);
			expect(card.summary ?? []).toEqual(
				line === undefined ? [] : [expect.objectContaining({ text: line, token: isError ? "error" : "muted" })],
			);
		}
	});

	it.each([
		["Operation aborted", "Operation aborted"],
		[
			"The plan capability profile blocked mcp: MCP tool is not an explicitly trusted read\nAsk the user",
			"The plan capability profile blocked mcp: MCP tool is not an explicitly trusted read",
		],
		["\u001b[31m\u001b[0m\n  [policy] Blocked", "[policy] Blocked"],
		['{"action":"call","isError":true,"content":"Old result"}', "MCP tool call failed"],
		["[1,2]", "MCP tool call failed"],
		["", "MCP tool call failed"],
	])("says why a call that never reached the gateway failed: %j", (value, line) => {
		// What the agent loop returns for a blocked, cancelled or invalid call.
		const card = mcpCard(call, { content: [text(value)], details: {}, isError: true });
		expect(plainText(card.title)).toBe("Failed: Read note");
		expect(card.summary).toEqual([expect.objectContaining({ text: line, token: "error" })]);
	});

	it("does not show a gateway result as words when a hook dropped its facts and added a note", () => {
		const result = JSON.stringify({ ...call, isError: true, content: "Denied" });
		const card = mcpCard(call, { content: [text(" "), text(result), text("Hook note")], details: {}, isError: true });
		expect(card.summary).toEqual([expect.objectContaining({ text: "MCP tool call failed", token: "error" })]);
	});

	it("shows results recorded before summaries were with what their arguments say", () => {
		const args = { action: "list_tools", server: "docs" };
		const result = JSON.stringify({ ...args, tools: [{ name: "read_note" }], total: 1 });
		const card = mcpCard(args, { content: [text(result)], details: { result: JSON.parse(result) } });
		expect(plainText(card.title)).toBe("Listed tools from docs");
		expect(card.summary).toBeUndefined();
		expectCompleteBody(card, result);
	});

	it("sends a paired device no part of a host path the collapsed line was cut in", () => {
		// A root as this platform spells it, with its drive on Windows: only such a root is redacted.
		const root = resolve("/Users/someone/private-client/workspace");
		const sanitizer = createIrohRemoteProjectionSanitizer({ workspacePath: root });
		// Every place the cut can fall in the path, and a little around it.
		for (let start = 239 - root.length - 2; start <= 241; start++) {
			const summary = summarizeMcpError(`${"x".repeat(start - 1)} ${root}${sep}note.md is missing`);
			const result = { content: [text("Failed")], details: { summary } };
			const card = mcpCard(
				call,
				{ ...(sanitizer.sanitizeValue(result) as typeof result), isError: true },
				PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES,
			);
			// What precedes the path, then the redacted root if the cut left all of it, and never the start of one.
			const shown = expect.stringMatching(/^x+ ?(?:\/workspace.*)?…$/);
			expect(card.summary).toEqual([expect.objectContaining({ text: shown, token: "error" })]);
			expect(JSON.stringify(card)).not.toContain("Users");
		}
	});
});
