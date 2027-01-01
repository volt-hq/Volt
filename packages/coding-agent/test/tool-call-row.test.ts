import { join } from "node:path";
import type { JsonValue } from "@hansjm10/volt-ai";
import { type MessagePresentation, PRESENTATION_MAX_SERIALIZED_BYTES } from "@hansjm10/volt-protocol";
import { resetCapabilitiesCache, setCapabilities, setCellDimensions, type TUI, visibleWidth } from "@hansjm10/volt-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CustomMessage } from "../src/core/messages.ts";
import { initTheme, theme } from "../src/core/theme/runtime.ts";
import { type JobSummary, jobResult, jobWaitResult } from "../src/core/tools/jobs.ts";
import {
	presentBackground,
	presentBash,
	presentDisplayImage,
	presentEdit,
	presentRead,
	presentVideoRead,
	presentWrite,
} from "../src/core/tools/presenters.ts";
import { presentFind, presentGrep, presentLs } from "../src/core/tools/query-presenters.ts";
import type { RunCodeDetails, RunCodeProgress } from "../src/core/tools/run-code.ts";
import { presentRunCode } from "../src/core/tools/run-code-presenter.ts";
import { presentJobs } from "../src/core/tools/work-presenters.ts";
import {
	HOST_UI_POLICY,
	presentToolCall,
	type ToolPresenter,
	type ToolPresentInput,
} from "../src/core/ui/presentation.ts";
import { PresentedMessageComponent } from "../src/modes/interactive/components/presented-message.ts";
import { ToolCallRow, type ToolCallRowOptions } from "../src/modes/interactive/components/tool-call-row.ts";
import type { ToolCardWork } from "../src/modes/interactive/ui-node/tool-card.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const WEBP = "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";

/** Supply one complete host presentation snapshot; the helper owns no call lifecycle or clock. */
function update(
	component: ToolCallRow,
	present: ToolPresenter | undefined,
	input: Omit<ToolPresentInput, "cwd">,
): void {
	component.update({
		presentation: presentToolCall(
			present === undefined ? undefined : { present, policy: HOST_UI_POLICY },
			component.toolName,
			{ ...input, cwd: process.cwd() },
			PRESENTATION_MAX_SERIALIZED_BYTES,
		),
		state: input.state,
		isError: input.result?.isError === true,
		...(input.result === undefined ? {} : { content: input.result.content }),
	});
}

function row(
	toolName: string,
	present: ToolPresenter | undefined,
	input: Omit<ToolPresentInput, "cwd">,
	options: ToolCallRowOptions = {},
) {
	const requestRender = vi.fn();
	const component = new ToolCallRow(toolName, { requestRender } as unknown as TUI, options);
	update(component, present, input);
	return { component, requestRender };
}

function customMessage(customType: string, content: string, details?: JsonValue): CustomMessage<JsonValue> {
	return {
		role: "custom",
		customType,
		content,
		display: true,
		...(details === undefined ? {} : { details }),
		timestamp: 0,
	};
}

function text(component: ToolCallRow, width = 80): string {
	const lines = component.render(width).lines;
	for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
	return lines.map(stripAnsi).join("\n");
}

beforeAll(() => initTheme("dark"));
afterEach(() => {
	vi.useRealTimers();
	resetCapabilitiesCache();
});

// Running marks hold still, so a test can name the one it expects.
beforeEach(() => {
	vi.stubEnv("REDUCE_MOTION", "1");
});
afterEach(() => {
	vi.unstubAllEnvs();
});

describe("host-presented tool rows", () => {
	it.each([
		{
			name: "read",
			present: presentRead,
			output: "secret\nsecond\n\n[8 more lines in file. Use offset=3 to continue.]",
			count: "2 lines · [8 more lines in file]",
			detail: "secret",
		},
		{ name: "write", present: presentWrite, output: "", count: "2 lines", detail: "secret" },
		{ name: "edit", present: presentEdit, output: "", count: "+1 -1", detail: "added" },
		{ name: "grep", present: presentGrep, output: "a.ts:1: secret", count: "1 match", detail: "secret" },
		{ name: "find", present: presentFind, output: "a.ts\nb.ts", count: "2 files", detail: "b.ts" },
		{ name: "ls", present: presentLs, output: "a.ts\nb.ts", count: "2 entries", detail: "b.ts" },
		{
			name: "ls",
			present: presentLs,
			output: Array.from({ length: 30 }, (_, i) => `file-${i}`).join("\n"),
			count: "30 entries",
			detail: "file-29",
		},
		{ name: "read", present: presentRead, output: "secret\n".repeat(25), count: "25 lines", detail: "secret" },
	])("folds $name to $count and restores its payload on demand", ({ name, present, output, count, detail }) => {
		const { component } = row(name, present, {
			args: { path: "src", pattern: "*.ts", content: "secret\nsecond" },
			argsComplete: true,
			state: "done",
			result: {
				content: [{ type: "text", text: output }],
				details: { diff: "-1 removed\n+1 added" },
				isError: false,
				partial: false,
			},
		});
		const collapsed = text(component, 120);
		expect(collapsed).not.toContain("\n");
		expect(collapsed).toContain(count);
		expect(collapsed).not.toContain(detail);
		expect(component.expandable).toBe(true);
		component.setExpanded(true);
		expect(text(component)).toContain(detail);
		component.setExpanded(false);
		expect(text(component, 120)).toBe(collapsed);
		component.dispose();
	});

	it("keeps diagnostics, empty search counts, truncation and replacement summaries visible", () => {
		const input = {
			args: { path: "file", content: "payload", pattern: "absent" },
			argsComplete: true,
			state: "done",
			result: {
				content: [{ type: "text", text: "No matches found" }],
				details: { diagnostics: "Check types", searchIncomplete: true },
				isError: false,
				partial: false,
			},
		} as const;
		const { component } = row("grep", presentGrep, input);
		expect(text(component)).toContain("No matches found");
		expect(text(component)).toContain("some files could not be searched");
		expect(component.expandable).toBe(false);
		component.dispose();
		const write = row("write", presentWrite, input).component;
		expect(text(write)).toContain("Check types");
		expect(text(write)).not.toContain("payload");
		update(write, () => ({ title: "Replacement", summary: [{ type: "code", key: "code", code: "custom" }] }), input);
		expect(text(write)).toContain("custom");
		expect(write.expandable).toBe(false);
		write.dispose();
	});

	it.each([
		{ name: "edit", present: presentEdit },
		{ name: "write", present: presentWrite },
	])("folds automatic diagnostics with the $name but keeps the report on expansion", ({ name, present }) => {
		const input = { args: { path: "src/a.ts", content: "abc" }, argsComplete: true, state: "done" } as const;
		const { component } = row(name, present, input);
		for (const [diagnostics, preview] of [
			[
				"src\\a.ts: 2 previously reported diagnostics no longer reported (fresh snapshot; not a build check).",
				"2 cleared",
			],
			[
				"src/a.ts: 3 pre-existing diagnostics not shown (present before this edit; use lsp diagnostics for the full list).",
				"3 pre-existing",
			],
			["New diagnostics (fresh):\nsrc/a.ts(2,3): error: Missing type [ts 2304]", "Missing type"],
		] as const) {
			update(component, present, {
				...input,
				result: { content: [], details: { diff: "+1 abc", diagnostics }, isError: false, partial: false },
			});
			const collapsed = text(component, 120);
			expect(collapsed).toContain(preview);
			expect(collapsed).not.toMatch(/snapshot|build check|present before|use lsp|New diagnostics/);
			expect(collapsed.match(/a\.ts/g)).toHaveLength(1);
			expect(component.expandable).toBe(true);
			component.setExpanded(true);
			const expanded = text(component, 140);
			for (const line of diagnostics.split("\n")) expect(expanded).toContain(line);
			component.setExpanded(false);
		}
		component.dispose();
	});

	it("labels a growing write preview as generation until execution begins", () => {
		const args = { path: "story.txt", content: "First line\nSecond line" };
		const { component } = row("write", presentWrite, { args, argsComplete: false, state: "pending" });
		try {
			const preview = text(component);
			expect(preview).toContain("2 lines");
			expect(preview).toContain("⢎⡱ write story.txt Generating content");
			for (const phase of [
				{ status: "⢎⡱ write story.txt Waiting to run", state: "pending" },
				{ status: "⠊⠱ write story.txt Writing file", state: "running" },
			] as const) {
				update(component, presentWrite, { args, argsComplete: true, state: phase.state });
				for (const width of [20, 32, 80, 140]) {
					const rendered = text(component, width).replace(/\s+/g, " ");
					if (width >= 32) expect(rendered).toContain("story.txt");
					if (width >= 80) expect(rendered).toContain(phase.status);
				}
			}
		} finally {
			component.dispose();
		}
	});

	it("collapses to the summary and expands to the body", () => {
		const { component } = row("read", presentRead, {
			args: { path: join(process.cwd(), ".volt", "AGENTS.md") },
			argsComplete: true,
			state: "done",
			result: { content: [{ type: "text", text: "Hidden resource instructions" }], isError: false, partial: false },
		});
		const collapsed = text(component);
		expect(collapsed).toContain("read resource .volt/AGENTS.md");
		expect(collapsed).toContain("to expand");
		expect(collapsed).not.toContain("Hidden resource instructions");
		component.setExpanded(true);
		expect(text(component)).toContain("Hidden resource instructions");
		component.dispose();
	});

	it("colors what a call acts on in its title apart from the accent", () => {
		const { component } = row("read", presentRead, {
			args: { path: "src/app.ts" },
			argsComplete: true,
			state: "pending",
		});
		try {
			const header = component.render(80).lines.find((line) => stripAnsi(line).includes("read src/app.ts")) ?? "";
			expect(header).toContain(`${theme.getFgAnsi("toolTarget")} src/app.ts`);
			expect(header).not.toContain(theme.getFgAnsi("accent"));
		} finally {
			component.dispose();
		}
	});

	it("highlights a shell call's command in its title, and other code as inline code", () => {
		const input = { args: { command: "npm test" }, argsComplete: true, state: "pending" } as const;
		const header = (toolName: string): string => {
			const { component } = row(toolName, presentBash, input);
			try {
				return component.render(80).lines.find((line) => stripAnsi(line).includes("$ npm test")) ?? "";
			} finally {
				component.dispose();
			}
		};
		const shell = header("bash");
		expect(shell).toContain(`${theme.getFgAnsi("syntaxFunction")}npm`);
		expect(shell).not.toContain(theme.getFgAnsi("mdCode"));
		expect(header("other")).toContain(`${theme.getFgAnsi("mdCode")}npm test`);
	});

	it("shows the result's images only while images are shown", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
		const { component } = row("read", presentRead, {
			args: { path: "pixel.png" },
			argsComplete: true,
			state: "done",
			result: {
				content: [
					{ type: "text", text: "Read image file [image/png]" },
					{ type: "image", data: PNG, mimeType: "image/png" },
				],
				isError: false,
				partial: false,
			},
		});
		expect(component.render(80).images.length).toBe(1);
		component.setShowImages(false);
		expect(component.render(80).images.length).toBe(0);
		component.dispose();
	});

	it("expands video timestamps without a gallery and previews only isolated frames", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
		const frames = (timestamps: number[]): Omit<ToolPresentInput, "cwd"> => ({
			args: { path: "flash.webm", start_seconds: 0, end_seconds: 0.05 },
			argsComplete: true,
			state: "done",
			result: {
				content: timestamps.flatMap((s, i) => [
					{ type: "text" as const, text: `Frame ${i + 1} at ${s} s (1x1)` },
					{ type: "image" as const, data: PNG, mimeType: "image/png" },
				]),
				details: { metadata: {}, width: 1, height: 1, timestamps },
				isError: false,
				partial: false,
			},
		});
		const multiple = frames([0, 0.033]);
		const { component } = row("video_read", presentVideoRead, multiple);
		expect(text(component)).toContain("[0, 0.05) s · every frame · 2 frames · 1x1");
		expect(text(component)).not.toContain("Frame 2");
		expect(component.render(80).images).toHaveLength(0);
		component.setExpanded(true);
		expect(text(component)).toContain("Frame 2 at 0.033 s");
		expect(component.render(80).images).toHaveLength(0);
		update(component, presentVideoRead, frames([0.033]));
		expect(component.render(80).images).toHaveLength(1);
		component.setShowImages(false);
		expect(component.render(80).images).toHaveLength(0);
		component.dispose();
		const display = row("display_image", presentDisplayImage, {
			...multiple,
			args: { paths: ["a.png", "b.png"] },
		}).component;
		expect(display.render(80).images).toHaveLength(2);
		display.dispose();
	});

	it("shows multiple images from a replacement named video_read with its own or generic presentation", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
		const custom: ToolPresenter = () => ({
			title: "Comparison",
			body: [{ type: "text", key: "timestamps", text: "Before and after" }],
		});
		// A replacement without its own presenter can inherit presentVideoRead, including during replay.
		for (const present of [custom, undefined, presentVideoRead]) {
			const { component } = row("video_read", present, {
				args: {},
				argsComplete: true,
				state: "done",
				result: {
					content: [PNG, PNG].map((data) => ({ type: "image", data, mimeType: "image/png" })),
					details: { metadata: { name: "comparison" }, timestamps: [0, 0.5] },
					isError: false,
					partial: false,
				},
			});
			expect(component.render(80).images).toHaveLength(2);
			component.setExpanded(true);
			expect(component.render(80).images).toHaveLength(2);
			component.setShowImages(false);
			expect(component.render(80).images).toHaveLength(0);
			component.dispose();
		}
	});

	it("shows the work its call started, live, and its output", () => {
		let work: ToolCardWork[] = [];
		const { component } = row(
			"bash",
			presentBackground(presentBash),
			{
				args: { command: "npm test", background: true },
				argsComplete: true,
				state: "done",
				result: {
					content: [{ type: "text", text: "Background job job_1: running (bash)." }],
					details: {
						job: { id: "job_1", tool: "bash", toolCallId: "call", label: "npm test", status: "running" },
					},
					isError: false,
					partial: false,
				},
			},
			{ work: () => work },
		);
		expect(text(component)).toContain("$ npm test");
		work = [
			{
				workId: "job_1",
				title: "npm test",
				status: "running",
				elapsedMs: 18_000,
				text: "Tests 12 passed",
				output: "old line\nPASS one\nPASS two\nTests 12 passed\n",
			},
		];
		component.invalidate();
		let rendered = text(component);
		expect(rendered).toContain("Running · npm test · 18s");
		expect(rendered).toContain("Tests 12 passed");
		expect(rendered).not.toContain("old line");
		component.setExpanded(true);
		expect(text(component)).toContain("old line");
		component.setExpanded(false);
		work = [{ workId: "job_1", title: "npm test", status: "failed", elapsedMs: 20_000, output: "FAIL one" }];
		component.invalidate();
		rendered = text(component);
		expect(rendered).toContain("Failed · npm test · 20.0s");
		expect(rendered).toContain("FAIL one");
		component.dispose();
	});

	it("does not list again the work its presentation shows with an action", () => {
		const present: ToolPresenter = () => ({
			title: "Subagents",
			summary: [
				{
					type: "card",
					key: "child",
					title: "worker",
					actions: [{ id: "open", label: "Open", intent: { type: "open_work", input: { workId: "sa_1" } } }],
				},
			],
		});
		const work: ToolCardWork[] = [
			{ workId: "sa_1", title: "child task", status: "running" },
			{ workId: "job_2", title: "other job", status: "running" },
		];
		const { component } = row(
			"subagent",
			present,
			{ args: {}, argsComplete: true, state: "done" },
			{ work: () => work },
		);
		const rendered = text(component);
		expect(rendered).not.toContain("child task");
		expect(rendered).toContain("Running · other job");
		component.dispose();
	});

	it("shows how long each timed step ran, and how long an active one runs so far", () => {
		vi.useFakeTimers();
		vi.setSystemTime(10_000);
		const present: ToolPresenter = () => ({
			title: "steps",
			summary: [
				{
					type: "progress",
					kind: "steps",
					steps: [
						{ label: "first", status: "done", startedAt: 1_000, endedAt: 3_500 },
						{ label: "second", status: "active", detail: "busy", startedAt: 8_000 },
						{ label: "third", status: "pending" },
					],
				},
			],
		});
		const { component } = row("steps", present, { args: {}, argsComplete: true, state: "running" });
		let rendered = text(component);
		expect(rendered).toContain("first  2.5s");
		expect(rendered).toContain("second  2s · busy");
		vi.setSystemTime(13_000);
		rendered = text(component);
		expect(rendered).toContain("second  5s · busy");
		component.dispose();
	});

	it("hides a call whose presentation is hidden", () => {
		const present = () => ({ title: "quiet", hidden: true });
		const { component } = row("quiet", present, { args: {}, argsComplete: false, state: "pending" });
		expect(component.render(120).lines).toEqual([]);
		update(component, present, { args: {}, argsComplete: true, state: "done" });
		expect(component.render(120).lines).toEqual([]);
		component.dispose();
	});

	it("presents a call without a presenter generically: its output collapsed to ten lines", () => {
		const { component } = row("custom_tool", undefined, {
			args: {},
			argsComplete: true,
			state: "done",
			result: {
				content: [{ type: "text", text: Array.from({ length: 30 }, (_, i) => `line-${i + 1}`).join("\n") }],
				isError: false,
				partial: false,
			},
		});
		const collapsed = text(component, 120);
		expect(collapsed).toContain("line-10");
		expect(collapsed).not.toContain("line-11");
		expect(collapsed).toContain("to expand");
		component.setExpanded(true);
		const expanded = text(component, 120);
		expect(expanded).toContain("line-11");
		expect(expanded).toContain("line-30");

		const short = row("custom_tool", undefined, {
			args: {},
			argsComplete: true,
			state: "done",
			result: { content: [{ type: "text", text: "short-1\nshort-2" }], isError: false, partial: false },
		}).component;
		expect(text(short, 120)).toContain("short-2");
		expect(text(short, 120)).not.toContain("to expand");
		component.dispose();
		short.dispose();
	});

	it.each(["", "one line", "one\ntwo\nthree\nfour\nfive\nsix"])(
		"folds the command only after success and restores retained output: %j",
		(output) => {
			const args = { command: "echo hello", description: "Check greeting" };
			const { component } = row("bash", presentBash, {
				args,
				argsComplete: true,
				state: "running",
				result: { isError: false, partial: true, content: [{ type: "text", text: "in progress" }] },
			});
			expect(text(component)).toContain("$ echo hello");
			expect(text(component)).toContain("in progress");
			expect(text(component)).not.toContain("passed");
			update(component, presentBash, {
				args,
				argsComplete: true,
				state: "done",
				result: { isError: false, partial: false, content: [{ type: "text", text: output }] },
			});
			const final = {
				presentation: component.presentation,
				state: "done",
				isError: false,
				durationMs: 15_700,
			} as const;
			component.update(final);
			const collapsed = text(component);
			expect(collapsed).toMatch(/^⠰⠆ Check greeting \(15\.7s\) · passed.*to expand$/);
			expect(collapsed).not.toContain("echo hello");
			expect(collapsed).not.toContain("one");
			expect(component.expandable).toBe(true);
			component.setExpanded(true);
			expect(text(component)).toContain("$ echo hello");
			for (const line of output.split("\n")) expect(text(component)).toContain(line);
			component.dispose();
			const replay = new ToolCallRow("bash", { requestRender: vi.fn() } as unknown as TUI);
			replay.update(final);
			expect(text(replay)).toBe(collapsed);
			replay.dispose();
		},
	);

	it("keeps a failed command visible above its last three nonempty diagnostic rows", () => {
		const long = `${"error ".repeat(70)}last`;
		const { component } = row("bash", presentBash, {
			args: { command: "make", description: "Check build" },
			argsComplete: true,
			state: "done",
			result: {
				isError: true,
				partial: false,
				content: [{ type: "text", text: `early\nsecond\nthird\n\n${long}\n\nCommand exited with code 2` }],
			},
		});
		const narrow = text(component, 40).split("\n");
		expect(narrow[0]).toContain("exit 2");
		expect(narrow[1]).toContain("$ make");
		expect(narrow).toHaveLength(5);
		expect(narrow.at(-1)).toContain("last");
		const wide = text(component, 600);
		expect(wide).not.toContain("early");
		expect(wide).toContain("second\n   third\n   error");
		component.setExpanded(true);
		expect(text(component)).toContain("early");
		component.dispose();
	});

	it.each([
		["Command aborted", "aborted"],
		["Command timed out after 30 seconds", "timed out after 30s"],
	])("preserves a silent failure: %s", (output, status) => {
		const { component } = row("bash", presentBash, {
			args: { command: "make" },
			argsComplete: true,
			state: "done",
			result: { isError: true, partial: false, content: [{ type: "text", text: output }] },
		});
		expect(text(component, 24)).toContain(status);
		expect(text(component)).toContain("$ make");
		expect(text(component)).not.toContain("passed");
		component.dispose();
	});

	it.each([false, true])("hides the Bash byte-limit notice in both views (isError: %s)", (isError) => {
		const output = "first\nlast\n\n[Showing lines 9-10 of 10 (50.0KB limit). Full output: build.log]";
		const { component } = row("bash", presentBash, {
			args: { command: "make", description: "Check build" },
			argsComplete: true,
			state: "done",
			result: {
				isError,
				partial: false,
				details: {
					fullOutputPath: "build.log",
					truncation: { truncated: true, truncatedBy: "bytes", outputLines: 2, totalLines: 10 },
				},
				content: [{ type: "text", text: isError ? `${output}\n\nCommand exited with code 2` : output }],
			},
		});
		const collapsed = text(component);
		expect(collapsed).toContain(isError ? "exit 2" : "passed");
		if (isError) expect(collapsed).toContain("last");
		else expect(collapsed).not.toContain("\n");
		component.setExpanded(true);
		const expanded = text(component);
		expect(expanded).toContain("$ make");
		expect(expanded).toContain("last");
		for (const rendered of [collapsed, expanded]) {
			expect(rendered).not.toMatch(/Full output:|build\.log|Truncated:|50\.0KB/);
		}
		component.dispose();
	});

	it("does not report a background handoff as passed and keeps standalone log paths", () => {
		const args = { command: "make", description: "Check build" };
		const { component } = row("bash", presentBash, {
			args,
			argsComplete: true,
			state: "done",
			result: {
				isError: false,
				partial: false,
				details: { job: { id: "job_1", tool: "bash", status: "running" } },
				content: [
					{
						type: "text",
						text: "Command produced no output for 300 seconds and is still running as background job job_1.",
					},
				],
			},
		});
		expect(text(component)).toContain("moved to background");
		expect(text(component)).not.toContain("passed");
		update(component, presentBash, {
			args,
			argsComplete: true,
			state: "done",
			result: {
				isError: false,
				partial: false,
				details: { fullOutputPath: "log.txt" },
				content: [{ type: "text", text: "secret" }],
			},
		});
		expect(text(component)).toContain("Full output: log.txt");
		expect(text(component)).not.toContain("secret");
		component.dispose();
	});

	it.each([
		{ name: "write", present: presentWrite },
		{ name: "grep", present: presentGrep },
	])("previews the start of a $name failure, not its payload", ({ name, present }) => {
		const { component } = row(name, present, {
			args: { content: "payload", path: "a", pattern: "test" },
			argsComplete: true,
			state: "done",
			result: { isError: true, partial: false, content: [{ type: "text", text: "first\n\nsecond\nthird\nfourth" }] },
		});
		expect(text(component).split("\n").slice(1)).toEqual(["   first", "   second", "   third"]);
		component.setExpanded(true);
		expect(text(component)).toContain("fourth");
		if (name === "write") expect(text(component)).toContain("payload");
		component.dispose();
	});

	it("shows a silent failed write without showing the rejected payload", () => {
		const { component } = row("write", presentWrite, {
			args: { path: "config", content: "rejected" },
			argsComplete: true,
			state: "done",
			result: { isError: true, partial: false, content: [] },
		});
		expect(text(component)).toContain("failed");
		expect(text(component)).not.toContain("rejected");
		component.setExpanded(true);
		expect(text(component)).toContain("rejected");
		component.dispose();
	});

	it("hides a sub-second host duration once the call ended", () => {
		const { component } = row("bash", presentBash, {
			args: { command: "true" },
			argsComplete: true,
			state: "done",
			result: { content: [], isError: false, partial: false },
		});
		expect(text(component)).toContain("$ true · passed");
		component.update({ presentation: component.presentation, state: "done", durationMs: 400 });
		expect(text(component)).not.toContain("passed");
		expect(text(component)).toContain("⠰⠆ $ true");
		expect(text(component)).not.toContain("0.4s");
		component.dispose();
	});

	it("shows a host-presented failure immediately", () => {
		const { component } = row("preview", undefined, { args: {}, argsComplete: true, state: "running" });
		update(component, undefined, {
			args: {},
			argsComplete: true,
			state: "done",
			result: { content: [{ type: "text", text: "Stopped" }], isError: true, partial: false },
		});
		expect(text(component)).toContain("⡱⢎ preview");
		expect(text(component)).toContain("Stopped");
		component.dispose();
	});

	it("renders a non-PNG result image directly in Sixel", () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		const { component } = row("custom_tool", undefined, {
			args: {},
			argsComplete: true,
			state: "done",
			result: {
				content: [
					{ type: "image", mimeType: "image/gif", data: "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" },
				],
				isError: false,
				partial: false,
			},
		});
		try {
			const frame = component.render(120);
			expect(frame.images).toHaveLength(1);
			const placement = frame.images[0]!;
			expect(placement.protocol).toBe("sixel");
			expect(placement.renderSequence(0, placement.rows)).toContain("\x1bP0;1;0q");
		} finally {
			component.dispose();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("renders WebP inline and describes an unrenderable image", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		const { component } = row("custom_tool", undefined, {
			args: {},
			argsComplete: true,
			state: "done",
			result: {
				content: [
					{ type: "image", mimeType: "image/png", data: PNG },
					{ type: "image", mimeType: "image/webp", data: WEBP },
					{ type: "image", mimeType: "image/webp", data: Buffer.from("not-a-valid-webp").toString("base64") },
				],
				isError: false,
				partial: false,
			},
		});
		try {
			expect(component.settled).toBe(true);
			expect(component.render(80).images).toHaveLength(2);
			expect(text(component)).toContain("[Image: [image/webp]]");
		} finally {
			component.dispose();
		}
	});

	it("renders empty after disposal", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		const { component, requestRender } = row("custom_tool", undefined, {
			args: {},
			argsComplete: true,
			state: "done",
			result: {
				content: [{ type: "image", mimeType: "image/gif", data: "R0lGODlhAQABAIAAAAAAAP8=" }],
				isError: false,
				partial: false,
			},
		});
		requestRender.mockClear();
		component.dispose();
		expect(requestRender).not.toHaveBeenCalled();
		expect(component.render(80).lines).toEqual([]);
	});
});

describe("compact job cards", () => {
	const command: JobSummary = { id: "job_1", tool: "bash", label: "Run repository checks", status: "running" };
	const agent: JobSummary = { id: "job_2", tool: "subagent", label: "Review docs", status: "running" };

	it("keeps a timed wait on one line plus one width-bounded line per job", () => {
		const other = { ...command, id: "job_2", label: "Check revised documentation and release file sets" };
		const { component } = row("jobs", presentJobs, {
			args: { action: "wait", ids: [command.id, other.id], mode: "all" },
			argsComplete: true,
			state: "running",
			result: { content: [], details: { jobs: [command, other] }, partial: true, isError: false },
		});
		component.update({ presentation: component.presentation, state: "running", durationMs: 66_000 });
		expect(text(component).split("\n")).toEqual([
			"⠊⠱ wait for 2 jobs (1m 6s)",
			`   ● ${command.label}`,
			`   ● ${other.label}`,
		]);
		expect(component.render(80).lines[1]).toContain(`${theme.getFgAnsi("warning")}●`);
		const narrow = text(component, 32).split("\n");
		expect(narrow).toHaveLength(3);
		expect(narrow[2]).toMatch(/Check revised.*…$/);
		component.setExpanded(true);
		expect(text(component, 100)).toMatch(/Running\s+Command\s+Run repository checks/);
		component.dispose();
	});

	it("marks only subagents, keeps the wait reason and warnings, and expands the original result", () => {
		const ids = [command.id, agent.id];
		const args = { action: "wait", ids };
		const { component } = row("jobs", presentJobs, {
			args,
			argsComplete: true,
			state: "running",
			result: { content: [], details: { jobs: [command, agent] }, partial: true, isError: false },
		});
		expect(text(component).split("\n")).toEqual([
			"⠊⠱ wait for first of 2 jobs",
			"   ● Run repository checks",
			"   ● subagent: Review docs",
		]);
		const result = jobWaitResult({
			id: "wait_1",
			ids,
			mode: "all",
			reason: "timeout",
			startedAt: 1,
			endedAt: 2,
			results: [{ ...command, status: "failed", output: "worker diagnostics", outputTruncated: true }],
			pending: [agent],
		});
		update(component, presentJobs, {
			args: { ...args, mode: "all" },
			argsComplete: true,
			state: "done",
			result: { ...result, partial: false, isError: true },
		});
		const collapsed = text(component);
		expect(collapsed).toContain("timeout · 1 failed · 1 pending");
		expect(collapsed).toContain("Output truncated");
		expect(collapsed).not.toMatch(/worker diagnostics|job_1/);
		expect(component.render(80).lines[1]).toContain(`${theme.getFgAnsi("error")}●`);
		component.setExpanded(true);
		const expanded = text(component, 120);
		expect(expanded).toContain("job_1");
		expect(expanded).toContain("Cancel Review docs");
		expect(expanded).toContain("worker diagnostics");
		component.dispose();
	});

	it("distinguishes a steered wait from the cancellation still in progress", () => {
		const ids = [command.id];
		const result = jobWaitResult({
			id: "wait_1",
			ids,
			mode: "any",
			reason: "steered",
			startedAt: 1,
			endedAt: 2,
			results: [],
			pending: [{ ...command, status: "cancelling" }],
		});
		const { component } = row("jobs", presentJobs, {
			args: { action: "wait", ids },
			argsComplete: true,
			state: "done",
			result: { ...result, partial: false, isError: false },
		});
		expect(text(component, 120)).toContain("wait for job · Run repository checks · steered · 1 pending · Cancelling");
		component.dispose();
	});

	it("keeps list counts and distinguishes stopped jobs without a type column", () => {
		const jobs = [
			{ ...command, status: "completed" },
			{ ...agent, status: "cancelled" },
		];
		const output = jobs
			.map((job) => `${job.id}: ${job.status} (${job.tool}) ${JSON.stringify(job.label)}`)
			.join("\n");
		const { component } = row("jobs", presentJobs, {
			args: { action: "list" },
			argsComplete: true,
			state: "done",
			result: { content: [{ type: "text", text: output }], details: { jobs }, partial: false, isError: false },
		});
		expect(text(component).split("\n")).toEqual([
			expect.stringContaining("list background jobs · 1 completed · 1 cancelled"),
			"   ● Run repository checks",
			"   ● Cancelled · subagent: Review docs",
		]);
		expect(component.render(80).lines[1]).toContain(`${theme.getFgAnsi("success")}●`);
		component.dispose();
	});

	it.each(["read", "cancel"])("shows a %s result once and never folds replacement text", (action) => {
		const input = { args: { action, id: agent.id }, argsComplete: true, state: "done" } as const;
		const result = { ...jobResult(agent), partial: false, isError: false };
		const { component } = row("jobs", presentJobs, { ...input, result });
		expect(text(component)).toMatch(/subagent: Review docs · Running.*to expand$/);
		expect(text(component)).not.toContain("\n");
		update(component, presentJobs, {
			...input,
			result: { ...result, content: [{ type: "text", text: "Extension replacement" }] },
		});
		expect(text(component)).toContain("Extension replacement");
		expect(text(component)).not.toContain("Review docs");
		component.dispose();
	});
});

describe("host-presented custom messages", () => {
	it("draws a presented custom message: its summary collapsed, its body expanded", () => {
		const message = new PresentedMessageComponent(customMessage("deploy-note", "deployed"), () => ({
			title: "Deploy finished",
			summary: [{ type: "text", text: "3 services" }],
			body: [{ type: "keyValue", items: [{ label: "api", value: "ok" }] }],
		}));
		const collapsed = message.render(60).lines.map(stripAnsi).join("\n");
		expect(collapsed).toContain("Deploy finished");
		expect(collapsed).toContain("3 services");
		expect(collapsed).toContain("to expand");
		message.setExpanded(true);
		const expanded = message.render(60).lines.map(stripAnsi).join("\n");
		expect(expanded).toContain("api: ok");
		expect(expanded).not.toContain("3 services");
		const untitled = new PresentedMessageComponent(customMessage("deploy-note", "deployed"), () => ({
			body: [{ type: "text", text: "body" }],
		}));
		expect(untitled.render(60).lines.map(stripAnsi).join("\n")).toContain("deploy-note");
		message.dispose();
		untitled.dispose();
	});

	it("draws a custom message without a presentation as its label and Markdown text", () => {
		const message = new PresentedMessageComponent(customMessage("note", "**Bold** text"), () => undefined);
		const rendered = message.render(60).lines.map(stripAnsi).join("\n");
		expect(rendered).toContain("note");
		expect(rendered).toContain("Bold text");
		expect(rendered).not.toContain("**Bold**");
		message.dispose();
	});

	it("refreshes a custom message whose host projection no longer has a presentation", () => {
		let presentation: MessagePresentation | undefined = { body: [{ type: "text", text: "styled by ext" }] };
		const message = new PresentedMessageComponent(customMessage("deploy-note", "plain text"), () => presentation);
		expect(message.render(60).lines.map(stripAnsi).join("\n")).toContain("styled by ext");
		presentation = undefined;
		message.refreshPresentation();
		const plain = message.render(60).lines.map(stripAnsi).join("\n");
		expect(plain).toContain("plain text");
		expect(plain).not.toContain("styled by ext");
		message.dispose();
	});
});

describe("a running script's first second", () => {
	const NOW = 1_000_000;
	const CODE = "const text = await tools.read({ path: 'a.ts' });\nreturn text.length;";
	const WIDTHS = [20, 32, 80, 140];
	/** What the card says only of a script that runs. */
	const RUN_DETAILS = /Running|\d+s\)|tool call|a\.ts"|first line/;

	const present = (input: Omit<ToolPresentInput, "cwd" | "args">) =>
		presentToolCall(
			{ present: presentRunCode, policy: HOST_UI_POLICY },
			"run_code",
			{ args: { code: CODE, description: "Measure a file" }, cwd: process.cwd(), ...input },
			PRESENTATION_MAX_SERIALIZED_BYTES,
		);
	/** The script made two calls, one of which still runs, and wrote a line. */
	const progress = () =>
		present({
			argsComplete: true,
			state: "running",
			result: {
				content: [{ type: "text", text: "first line" }],
				details: {
					status: "running",
					language: "javascript",
					calls: [
						{
							seq: 1,
							tool: "read",
							argsPreview: 'path="a.ts"',
							status: "completed",
							startedAt: NOW + 10,
							endedAt: NOW + 20,
						},
						{ seq: 2, tool: "wait", argsPreview: "", status: "running", startedAt: NOW + 30 },
					],
					callTotals: { running: 1, completed: 1, failed: 0, cancelled: 0 },
					outputLines: 1,
				} satisfies RunCodeProgress,
				isError: false,
				partial: true,
			},
		});
	const result = (status: "completed" | "failed", wallMs: number) =>
		present({
			argsComplete: true,
			state: "done",
			result: {
				content: [{ type: "text", text: "Return value: 7" }],
				details: {
					status,
					...(status === "failed" ? { failureKind: "aborted" } : {}),
					language: "javascript",
					wallMs,
					calls: [],
					callTotals: { completed: 0, failed: 0, cancelled: 0, unsettled: 0 },
					complete: true,
					output: { truncated: false, items: 0, characters: 0 },
					images: { shown: [], unshown: [] },
				} satisfies RunCodeDetails,
				isError: status === "failed",
				partial: false,
			},
		});
	/** The card at every width, collapsed or expanded, on one line each. */
	const shown = (component: ToolCallRow) => WIDTHS.map((width) => text(component, width).replace(/\s+/g, " ").trim());

	/** A script written in full, which the host then started at `startedAt`. */
	function started(expanded: boolean, startedAt = NOW) {
		const requestRender = vi.fn();
		const component = new ToolCallRow("run_code", { requestRender } as unknown as TUI);
		component.setExpanded(expanded);
		component.update({ presentation: present({ argsComplete: false, state: "pending" }), state: "pending" });
		for (const card of shown(component)) expect(card).toContain("Writing");
		component.update({
			presentation: present({ argsComplete: true, state: "running" }),
			state: "running",
			startedAt,
		});
		return { component, requestRender };
	}

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
	});

	describe.each([false, true])("expanded: %s", (expanded) => {
		it("goes from the script straight to the result of a fast run", () => {
			const { component } = started(expanded);
			const opened = shown(component);
			for (const card of opened) expect(card).not.toMatch(/Writing|Waiting|Running/);

			vi.advanceTimersByTime(300);
			component.update({ presentation: progress(), state: "running", startedAt: NOW });
			// Its first calls and output change nothing yet.
			expect(shown(component)).toStrictEqual(opened);

			vi.advanceTimersByTime(100);
			component.update({
				presentation: result("completed", 400),
				state: "done",
				startedAt: NOW,
				endedAt: NOW + 400,
			});
			expect(text(component, 80).split("\n")[0]).toContain("Measure a file (0.4s)");
			expect(text(component, 20)).toContain("Measure a file\n   (0.4s)");
			for (const card of shown(component)) {
				expect(card).toContain(expanded ? "Return value: 7" : "0 tool calls");
				expect(card.match(/0\.4s/g)).toHaveLength(1);
			}
			expect(vi.getTimerCount()).toBe(0);
			vi.advanceTimersByTime(5_000);
			for (const card of shown(component)) expect(card).not.toContain("Running");
			component.dispose();
		});

		it("says what a slower run does from one second on", () => {
			const { component, requestRender } = started(expanded);
			const opened = shown(component);
			vi.advanceTimersByTime(500);
			component.update({ presentation: progress(), state: "running", startedAt: NOW });
			vi.advanceTimersByTime(499);
			expect(shown(component)).toStrictEqual(opened);
			for (const card of opened) expect(card).not.toMatch(RUN_DETAILS);

			requestRender.mockClear();
			vi.advanceTimersByTime(1);
			expect(requestRender).toHaveBeenCalled();
			for (const [index, card] of shown(component).entries()) {
				expect(card).toContain("Running");
				expect(card).toContain("wait");
				if (WIDTHS[index]! < 80) continue;
				expect(card).toContain("Measure a file (1s) Running script: 2 calls, 1 running");
				expect(card).toContain('read path="a.ts"');
				if (expanded) expect(card).toContain("first line");
			}
			vi.advanceTimersByTime(2_000);
			expect(shown(component)[2]).toContain("(3s)");
			component.dispose();
			expect(vi.getTimerCount()).toBe(0);
		});

		it("says at once what a script runs that started over a second ago, or at a time the host does not say", () => {
			for (const startedAt of [NOW - 3_000, NOW - 1_000, undefined]) {
				const component = new ToolCallRow("run_code", { requestRender: vi.fn() } as unknown as TUI);
				component.setExpanded(expanded);
				component.update({
					presentation: progress(),
					state: "running",
					...(startedAt === undefined ? {} : { startedAt }),
				});
				expect(shown(component)[2]).toContain("Running script: 2 calls, 1 running");
				component.dispose();
			}
			expect(vi.getTimerCount()).toBe(0);
		});
	});

	it("waits a second at most, whatever the host's clock says", () => {
		const { component } = started(false, NOW + 60_000);
		vi.advanceTimersByTime(1_000);
		expect(shown(component)[2]).toContain("Running script");
		component.dispose();
	});

	it("shows an aborted script's outcome at once, and leaves no timer when it ends or its row goes", () => {
		const aborted = started(false).component;
		vi.advanceTimersByTime(200);
		aborted.update({ presentation: result("failed", 200), state: "done", isError: true });
		expect(shown(aborted)[2]).toContain("Aborted · 0 tool calls");
		expect(vi.getTimerCount()).toBe(0);
		aborted.dispose();

		const dropped = started(false).component;
		expect(vi.getTimerCount()).toBeGreaterThan(0);
		dropped.dispose();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("holds back nothing of another tool", () => {
		const component = new ToolCallRow("write", { requestRender: vi.fn() } as unknown as TUI);
		component.update({
			presentation: { title: "write a.ts", activity: "Writing file", showsDuration: true },
			state: "running",
			startedAt: NOW,
		});
		expect(text(component)).toContain("write a.ts (0s) Writing file");
		component.dispose();
	});
});
