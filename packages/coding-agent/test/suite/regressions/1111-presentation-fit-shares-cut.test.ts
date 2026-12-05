/**
 * Regression #1111: fitting a presentation to its bound cut its largest leaf
 * by the whole excess before it touched the next one. A `run_code` card whose
 * listed calls took half of a paired device's bound reached the phone with
 * its script cut to a lone `…` when the script was the larger leaf, and
 * without output when the output was; a few more lines of script flipped
 * which. A bash card with a long heredoc lost its output the same way.
 *
 * The leaves now share the cut. Beside terminal output, code keeps a whole
 * number of steps of the bound, so the updates of a streaming call still reach
 * a client as appended lines and not as its code again. Code whose first line
 * is longer than its share keeps the start of that line: sharing cuts code
 * that used to stay whole beside a larger output, and a line that could only
 * go whole would then be a lone `…` too.
 */

import {
	diffUiTree,
	PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES,
	type ToolPresentation,
	type UiNode,
} from "@hansjm10/volt-protocol";
import { describe, expect, it } from "vitest";
import { presentBash } from "../../../src/core/tools/presenters.ts";
import type { RunCodeDetails, RunCodeProgress } from "../../../src/core/tools/run-code.ts";
import { presentRunCode } from "../../../src/core/tools/run-code-presenter.ts";
import {
	fitPresentation,
	HOST_UI_POLICY,
	presentToolCall,
	serializedBytes,
	type ToolPresenter,
	type ToolPresentInput,
} from "../../../src/core/ui/presentation.ts";

const REMOTE = PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES;

/** `count` lines of 80 characters, numbered. */
function outputLines(count: number): string[] {
	return Array.from({ length: count }, (_, index) => `${String(index).padStart(3, "0")} ${"x".repeat(76)}`);
}

function toolInput(
	args: Record<string, unknown>,
	state: ToolPresentInput["state"],
	text: string,
	details?: unknown,
): ToolPresentInput {
	return {
		args,
		argsComplete: true,
		state,
		result: {
			content: [{ type: "text", text }],
			...(details === undefined ? {} : { details }),
			isError: false,
			partial: state === "running",
		},
		cwd: "/",
	};
}

/** The call as a paired device receives it. */
function forPairedDevice(present: ToolPresenter, toolName: string, input: ToolPresentInput): ToolPresentation {
	const presented = presentToolCall({ present, policy: HOST_UI_POLICY }, toolName, input, REMOTE);
	expect(serializedBytes(presented)).toBeLessThanOrEqual(REMOTE);
	return presented;
}

function leaf<T extends "code" | "terminal">(presentation: ToolPresentation, key: string, type: T) {
	const found = presentation.body?.find((node) => node.key === key);
	expect(found?.type, key).toBe(type);
	return found as Extract<UiNode, { type: T }>;
}

/** A script of `lines` lines of 57 characters. */
function script(lines: number): string {
	return Array.from(
		{ length: lines },
		(_, index) => `const value${String(index).padStart(4, "0")} = await tools.read({ path: "src/a.ts" });`,
	).join("\n");
}

const CALLS = Array.from({ length: 60 }, (_, index) => ({
	seq: index + 1,
	tool: "mcp.github.search_code",
	argsPreview: `path="src/some/long/directory/name/file-${String(index).padStart(4, "0")}.ts"`,
	status: "completed" as const,
}));

/** A `run_code` call with 60 completed calls and 120 lines of output, as a paired device receives it. */
function runCode(state: "running" | "done", lines: number): ToolPresentation {
	const details =
		state === "done"
			? ({
					status: "completed",
					language: "javascript",
					wallMs: 1200,
					calls: CALLS.map((call, index) => ({ ...call, readOnly: true, startMs: index, durationMs: 12 })),
					callTotals: { completed: CALLS.length, failed: 0, cancelled: 0, unsettled: 0 },
					complete: true,
					output: { truncated: false, items: 0, characters: 0 },
					images: { shown: [], unshown: [] },
				} satisfies RunCodeDetails)
			: ({
					status: "running",
					language: "javascript",
					calls: CALLS.slice(-50).map((call) => ({ ...call, startedAt: 1, endedAt: 2 })),
					callTotals: { running: 0, completed: CALLS.length, failed: 0, cancelled: 0 },
					outputLines: 120,
				} satisfies RunCodeProgress);
	// A partial result holds the newest 100 lines of output and counts the rest; the final one holds them all.
	const output = outputLines(120).slice(state === "done" ? 0 : -100);
	return forPairedDevice(
		presentRunCode,
		"run_code",
		toolInput({ code: script(lines) }, state, output.join("\n"), details),
	);
}

/** A bash call whose command is a heredoc of `lines` lines, as a paired device receives it. */
function bash(lines: number, output: string, state: "running" | "done" = "done"): ToolPresentation {
	const body = Array.from(
		{ length: lines },
		(_, index) => `value_${String(index).padStart(4, "0")} = compute(${index})  # step`,
	);
	const command = `python3 - <<'EOF'\n${body.join("\n")}\nEOF`;
	return forPairedDevice(presentBash, "bash", toolInput({ command }, state, output));
}

/** A finished `run_code` call with 60 calls and 120 lines of output, as a paired device receives it. */
function ranCode(code: string): ToolPresentation {
	const details = {
		status: "completed",
		language: "javascript",
		wallMs: 1200,
		calls: CALLS.map((call, index) => ({ ...call, readOnly: true, startMs: index, durationMs: 12 })),
		callTotals: { completed: CALLS.length, failed: 0, cancelled: 0, unsettled: 0 },
		complete: true,
		output: { truncated: false, items: 0, characters: 0 },
		images: { shown: [], unshown: [] },
	} satisfies RunCodeDetails;
	return forPairedDevice(
		presentRunCode,
		"run_code",
		toolInput({ code }, "done", outputLines(120).join("\n"), details),
	);
}

function codeLines(node: Extract<UiNode, { type: "code" }>): number {
	return node.code.split("\n").length;
}

describe("regression #1111: fitting shares a cut between a presentation's leaves", () => {
	for (const state of ["done", "running"] as const) {
		it(`keeps the start of a long run_code script and its newest output (${state})`, () => {
			// The two scripts of the report: the shorter reached the phone whole, the longer as a lone `…`.
			const shorter = runCode(state, 106);
			const longer = runCode(state, 140);
			for (const presented of [shorter, longer]) {
				const code = leaf(presented, "script", "code");
				expect(code.code.startsWith("const value0000 = ")).toBe(true);
				expect(code.code.endsWith("\n…")).toBe(true);
				expect(codeLines(code)).toBeGreaterThan(40);
				const output = leaf(presented, "output", "terminal");
				expect(output.lines.length).toBeGreaterThan(40);
				expect(output.lines.at(-1)).toBe(outputLines(120).at(-1));
				expect(output.lines.length + (output.omittedLines ?? 0)).toBe(120);
				const calls = presented.body?.find((node) => node.key === "calls");
				expect(calls?.type === "progress" && calls.kind === "steps" ? calls.steps.length : 0).toBe(50);
			}
			// A longer script changes neither what the phone sees of it nor of the output.
			expect(leaf(longer, "script", "code").code).toBe(leaf(shorter, "script", "code").code);
			expect(leaf(longer, "output", "terminal").lines).toStrictEqual(leaf(shorter, "output", "terminal").lines);
		});
	}

	it("gives a growing run_code script more room at the output's cost, never all of it", () => {
		let scriptKept = 0;
		let outputKept = Number.POSITIVE_INFINITY;
		for (let lines = 20; lines <= 280; lines += 4) {
			const presented = runCode("done", lines);
			const code = leaf(presented, "script", "code");
			const output = leaf(presented, "output", "terminal");
			expect(code.code.startsWith("const value0000 = "), `${lines} lines`).toBe(true);
			expect(output.lines.at(-1), `${lines} lines`).toBe(outputLines(120).at(-1));
			// One more line of script never flips which of the two survives.
			expect(codeLines(code), `${lines} lines`).toBeGreaterThanOrEqual(scriptKept);
			expect(output.lines.length, `${lines} lines`).toBeLessThanOrEqual(outputKept);
			expect(output.lines.length, `${lines} lines`).toBeGreaterThan(40);
			scriptKept = codeLines(code);
			outputKept = output.lines.length;
		}
		expect(scriptKept).toBeGreaterThan(40);
	});

	it("keeps the start of a long bash command and its newest output", () => {
		const output = outputLines(300);
		// A 15 KB heredoc used to reach the phone whole, and without a line of its output.
		const presented = [300, 420, 460, 600].map((lines) => bash(lines, output.join("\n")));
		for (const card of presented) {
			const command = leaf(card, "command", "code");
			expect(command.code.startsWith("python3 - <<'EOF'\nvalue_0000 = ")).toBe(true);
			expect(command.code.endsWith("\n…")).toBe(true);
			expect(codeLines(command)).toBeGreaterThan(100);
			const terminal = leaf(card, "output", "terminal");
			expect(terminal.lines.length).toBeGreaterThan(50);
			expect(terminal.lines.at(-1)).toBe(output.at(-1));
			expect(terminal.lines.length + (terminal.omittedLines ?? 0)).toBe(300);
			expect(leaf(card, "command", "code").code).toBe(
				leaf(presented[0] as ToolPresentation, "command", "code").code,
			);
		}
	});

	it("leaves small leaves whole and cuts the larger ones to one size", () => {
		const terminal = (key: string, lines: number): UiNode => ({
			type: "terminal",
			key,
			lines: outputLines(lines).map((line) => `${key} ${line}`),
		});
		const code = (key: string, lines: number): UiNode => ({ type: "code", key, code: script(lines) });
		const size = (node: UiNode | undefined) =>
			node?.type === "terminal"
				? serializedBytes(node.lines)
				: node?.type === "code"
					? serializedBytes(node.code)
					: 0;

		// Terminals alone, and code alone, share the bound to the line.
		for (const body of [
			[terminal("small", 10), terminal("large", 400), terminal("larger", 900)],
			[code("small", 10), code("large", 400), code("larger", 900)],
		]) {
			const fitted = fitPresentation({ title: "t", body }, REMOTE);
			expect(fitted).toBeDefined();
			expect(serializedBytes(fitted)).toBeLessThanOrEqual(REMOTE);
			expect(REMOTE - serializedBytes(fitted)).toBeLessThan(512);
			const [small, large, larger] = fitted?.body ?? [];
			expect(small).toStrictEqual(body[0]);
			expect(Math.abs(size(large) - size(larger))).toBeLessThan(128);
			expect(size(large)).toBeGreaterThan(REMOTE / 3);
		}

		// Code beside a terminal keeps its share rounded down, and the terminal takes what that leaves.
		const mixed = fitPresentation({ title: "t", body: [code("script", 900), terminal("output", 900)] }, REMOTE);
		const [kept, output] = mixed?.body ?? [];
		expect(size(kept)).toBeGreaterThan(REMOTE / 3);
		expect(size(output)).toBeGreaterThanOrEqual(size(kept));
		expect(REMOTE - serializedBytes(mixed)).toBeLessThan(256);
	});

	it("keeps the start of a command or script that is one long line", () => {
		const output = outputLines(300);
		// Each of these reached the phone whole before the leaves shared the cut, at the cost of the output.
		for (const size of [7_500, 9_000, 15_000, 20_000]) {
			const command = `curl -s https://example.test/api -d '${"a".repeat(size)}'`;
			const card = forPairedDevice(presentBash, "bash", toolInput({ command }, "done", output.join("\n")));
			const code = leaf(card, "command", "code").code;
			expect(code.startsWith("curl -s https://example.test/api -d 'aaaa"), `${size} bytes`).toBe(true);
			expect(code.endsWith("a…"), `${size} bytes`).toBe(true);
			expect(code.length, `${size} bytes`).toBeGreaterThan(6_000);
			const terminal = leaf(card, "output", "terminal");
			expect(terminal.lines.length, `${size} bytes`).toBeGreaterThan(50);
			expect(terminal.lines.at(-1), `${size} bytes`).toBe(output.at(-1));
		}

		for (const code of [
			// One line.
			`return await Promise.all([${"tools.read({ path: 'a' }), ".repeat(220)}]);`,
			// A long first line, then ordinary ones.
			`const data = "${"d".repeat(5_000)}";\n${script(80)}`,
		]) {
			const card = ranCode(code);
			const kept = leaf(card, "script", "code").code;
			expect(kept.startsWith(code.slice(0, 40))).toBe(true);
			expect(kept.endsWith("…")).toBe(true);
			expect(kept).not.toContain("\n");
			expect(kept.length).toBeGreaterThan(2_000);
			const terminal = leaf(card, "output", "terminal");
			expect(terminal.lines.length).toBeGreaterThan(40);
			expect(terminal.lines.at(-1)).toBe(outputLines(120).at(-1));
		}
	});

	it("cuts a long line at a character, to the byte", () => {
		for (const [unit, whole] of [
			["x", /^x+…$/u],
			// Three bytes each.
			["字", /^字+…$/u],
			// A surrogate pair each: a cut between its halves would leave half a character.
			["😀", /^(?:😀)+…$/u],
			// Two bytes each once escaped.
			['"', /^"+…$/u],
			["\\", /^\\+…$/u],
		] as const) {
			const fitted = fitPresentation(
				{ title: "t", body: [{ type: "code", key: "code", code: unit.repeat(40_000) }] },
				REMOTE,
			);
			const node = fitted?.body?.[0];
			const code = node?.type === "code" ? node.code : "";
			expect(code, unit).toMatch(whole);
			expect(serializedBytes(fitted), unit).toBeLessThanOrEqual(REMOTE);
			expect(REMOTE - serializedBytes(fitted), unit).toBeLessThan(16);
		}
		// A bound with room for the mark and nothing of the line: the mark alone, as before.
		const marked: ToolPresentation = { title: "t", body: [{ type: "code", key: "code", code: "…" }] };
		const tiny = fitPresentation(
			{ title: "t", body: [{ type: "code", key: "code", code: "x".repeat(400) }] },
			serializedBytes(marked),
		);
		expect(tiny).toStrictEqual(marked);
	});

	it("does not send a streaming command again with every update of its output", () => {
		const resent: number[] = [];
		let text = "";
		let before: ToolPresentation | undefined;
		for (let index = 0; index < 400; index++) {
			// Lines of 15 to 124 characters, and every other update ends in a line the command has not finished.
			text += `${String(index).padStart(4, "0")} ${"x".repeat(10 + ((index * 37) % 110))}\n`;
			const shown = index % 2 === 0 ? text : `${text}partial ${"y".repeat((index * 13) % 60)}`;
			const after = bash(420, shown, "running");
			const ops = before === undefined ? [] : diffUiTree(before.body ?? [], after.body ?? []);
			const command = ops.some(
				(op) =>
					(op.op === "replace" || op.op === "insert") && (op.path[0] === "command" || op.node.key === "command"),
			);
			if (command) resent.push(index);
			before = after;
		}
		// While the output grows into its share the command gives way a step at a time; then it stays as it is,
		// and only the output changes.
		expect(resent.length).toBeLessThanOrEqual(16);
		expect(resent.filter((index) => index >= 150)).toStrictEqual([]);
		expect(leaf(before as ToolPresentation, "command", "code").code.endsWith("\n…")).toBe(true);
	});
});
