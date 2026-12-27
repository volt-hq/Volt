/**
 * The TUI's work rendering: the work inspector over a work source, the
 * footer's work line, work notices, and the `UiNode` mapping they render
 * kind detail with.
 */

import { fauxAssistantMessage, fauxText, fauxToolCall, type ProviderError } from "@hansjm10/volt-ai";
import type { ClientWorkItem, WorkNoticeDetails } from "@hansjm10/volt-protocol";
import { getKeybindings, setKeybindings, visibleWidth } from "@hansjm10/volt-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { initTheme, theme } from "../src/core/theme/runtime.ts";
import {
	conversationLines,
	type WorkConversation,
	WorkInspector,
	type WorkItemView,
	type WorkOpenResult,
	type WorkOutputTail,
	type WorkSource,
} from "../src/modes/interactive/components/work-inspector.ts";
import { queuedWorkNoticeLine, workOutcomeLine } from "../src/modes/interactive/components/work-notice.ts";
import { WorkStatus, WorkTabStatus } from "../src/modes/interactive/components/work-status.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const previousBindings = getKeybindings();
const disposals: Array<() => void> = [];

beforeEach(() => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
});
afterEach(() => {
	for (const dispose of disposals.splice(0)) dispose();
	setKeybindings(previousBindings);
	vi.useRealTimers();
});

const ENTER = "\r";
const ESCAPE = "\x1b";
const CTRL_K = "\x0b";
const CTRL_R = "\x12";
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const HOME = "\x1b[H";
const END = "\x1b[F";

function item(workId: string, overrides: Partial<ClientWorkItem> = {}): ClientWorkItem {
	return {
		workId,
		kind: "job",
		title: `Work ${workId}`,
		cancellable: true,
		delivery: "wake",
		resume: false,
		state: "running",
		startedOrdinal: 1,
		updatedOrdinal: 1,
		...overrides,
	};
}

function view(workItem: ClientWorkItem, overrides: Partial<WorkItemView> = {}): WorkItemView {
	return {
		item: workItem,
		suspended: false,
		actions: { cancel: workItem.outcome === undefined, resume: false, open: false },
		...overrides,
	};
}

/** A work source over a fixed list of items the test changes. */
class FakeSource implements WorkSource {
	views: WorkItemView[];
	outputs = new Map<string, WorkOutputTail>();
	readonly cancel = vi.fn(async (_workId: string) => {});
	readonly resume = vi.fn(async (_workId: string) => {});
	readonly open = vi.fn(async (_workId: string): Promise<WorkOpenResult> => ({ kind: "moved" }));
	private readonly listeners = new Set<() => void>();

	constructor(views: WorkItemView[]) {
		this.views = views;
	}

	items(): readonly WorkItemView[] {
		return this.views;
	}

	newestOutputTail(workId: string): WorkOutputTail | undefined {
		return this.outputs.get(workId);
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	get subscribers(): number {
		return this.listeners.size;
	}

	changed(): void {
		for (const listener of this.listeners) listener();
	}
}

function inspector(source: WorkSource, height = 24, workId?: string) {
	const requestRender = vi.fn();
	const onClose = vi.fn();
	const component = new WorkInspector(source, {
		getHeight: () => height,
		requestRender,
		onClose,
		...(workId === undefined ? {} : { workId }),
	});
	disposals.push(() => component.dispose());
	return { component, requestRender, onClose };
}

function text(component: { render(width: number): { lines: readonly string[] } }, width = 80): string {
	const frame = component.render(width);
	for (const line of frame.lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
	return frame.lines.map(stripAnsi).join("\n");
}

describe("work inspector", () => {
	it("lists open work first with its state and kind, and fits narrow and wide terminals", () => {
		const source = new FakeSource([
			view(item("job-1", { title: "npm run check" })),
			view(item("agent-1", { kind: "subagent", title: "scout: inspect auth", resume: true }), {
				suspended: true,
				actions: { cancel: true, resume: true, open: true },
			}),
			view(item("action-1", { kind: "host_action", title: "Install rust-analyzer", state: "awaiting_approval" })),
			view(item("review-1", { kind: "review", title: "Review uncommitted changes", outcome: "completed" }), {
				actions: { cancel: false, resume: false, open: true },
			}),
			view(item("ext-1", { kind: "ext:swarm-review/run", title: "Swarm review", outcome: "failed", error: "boom" })),
		]);
		const { component } = inspector(source);
		const rendered = text(component);
		expect(rendered).toContain("1 running · 1 suspended · 1 awaiting approval · 1 completed · 1 failed");
		expect(rendered).toContain("⠊⠱ running · job");
		expect(rendered).toContain("⡇⢸ suspended · subagent");
		expect(rendered).toContain("? awaiting approval · host_action");
		expect(rendered).toContain("⢾⡷ completed · review");
		expect(rendered).toContain("⡱⢎ failed · ext:swarm-review/run");
		for (const width of [20, 40, 80, 120]) {
			text(component, width);
			expect(component.render(width).lines.length).toBeLessThanOrEqual(24);
		}
		expect(rendered).toContain("Ctrl+K cancel");
		expect(rendered).not.toContain("resume");
	});

	it("shows an item's progress, kind detail, result, and output tail, following new output", async () => {
		const running = view(
			item("job-1", {
				title: "vitest --run",
				progress: { text: "Checkpointed phase" },
			}),
			{
				live: {
					kind: "work",
					workId: "job-1",
					progress: {
						text: "Discovery pass: read",
						value: 1,
						max: 4,
						steps: [
							{ key: "a", label: "Wave 1", status: "done" },
							{ key: "b", label: "Wave 2", status: "active" },
						],
					},
					detail: {
						type: "keyValue",
						key: "review-usage",
						items: [{ key: "requests", label: "Requests", value: "3 (1 pending)" }],
					},
					output: { bytes: 10 },
				},
			},
		);
		const source = new FakeSource([running]);
		source.outputs.set("job-1", {
			text: Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\n"),
			truncated: true,
			partial: false,
			final: false,
		});
		const { component } = inspector(source);
		component.handleInput(ENTER);
		await vi.waitFor(() => expect(text(component)).toContain("line 39"));
		const rendered = text(component);
		// The live value wins over the last checkpoint while the work runs here.
		expect(rendered).toContain("Discovery pass: read");
		expect(rendered).not.toContain("Checkpointed phase");
		expect(rendered).toContain("25%");
		expect(rendered).toContain("⢾⡷ Wave 1");
		expect(rendered).toContain("Requests: 3 (1 pending)");
		expect(rendered).toContain("Following latest · older output dropped");
		component.handleInput(PAGE_UP);
		expect(text(component)).toContain("Scroll paused");
		expect(text(component)).not.toContain("line 39");
		component.handleInput(END);
		expect(text(component)).toContain("Following latest");
		expect(text(component)).toContain("line 39");

		// More output: the inspector reads it again.
		source.views = [{ ...running, live: { ...running.live!, output: { bytes: 20 } } }];
		source.outputs.set("job-1", { text: "line 40", truncated: false, partial: false, final: false });
		source.changed();
		await vi.waitFor(() => expect(text(component)).toContain("line 40"));

		// Finished: the result's summary and error show.
		source.views = [
			view(
				item("job-1", {
					title: "vitest --run",
					outcome: "failed",
					error: "exit 1",
					result: { summary: "3 failed" },
				}),
			),
		];
		source.outputs.set("job-1", { text: "", truncated: false, partial: false, final: true });
		source.changed();
		await vi.waitFor(() => expect(text(component)).toContain("No output was produced"));
		expect(text(component)).toContain("⡱⢎ failed");
		expect(text(component)).toContain("3 failed");
		expect(text(component)).toContain("exit 1");
	});

	it.each([
		["", true, false, "older output dropped"],
		[" \n\t", false, true, "newest part"],
		["", true, true, "older output dropped"],
		["", false, false, "No output was produced"],
	] as const)("explains an empty tail (text %j, truncated %s, partial %s)", (output, truncated, partial, expected) => {
		const source = new FakeSource([view(item("one", { outcome: "completed" }))]);
		source.outputs.set("one", { text: output, truncated, partial, final: true });
		const { component } = inspector(source, 24, "one");
		const shown = text(component);
		expect(shown.match(/older output dropped|newest part|No output was produced/g)).toEqual([expected]);
		expect(shown).not.toContain(" · lines ");
	});

	it("keeps the paused range and page size when completion shortens the footer", () => {
		const job = item("one", { progress: { text: "last step" } });
		const source = new FakeSource([view(job)]);
		const output = Array.from({ length: 50 }, (_, i) => `entry ${i + 1}`).join("\n");
		source.outputs.set("one", { text: output, truncated: false, partial: false, final: false });
		const { component } = inspector(source, 22, "one");
		expect(text(component, 64)).toContain("Ctrl+K cancel");
		component.handleInput(PAGE_UP);
		const before = text(component, 64);
		expect(before).toContain("Scroll paused · lines 33-41 / 50");
		source.views = [view({ ...job, outcome: "completed" })];
		source.outputs.set("one", { text: output, truncated: false, partial: false, final: true });
		source.changed();
		const after = text(component, 64);
		expect(after).toContain("completed");
		expect(after).not.toContain("Ctrl+K cancel");
		const paused = (screen: string) => screen.split("\n").filter((line) => /Scroll paused|entry \d+/.test(line));
		expect(paused(after)).toEqual(paused(before));
		component.handleInput(PAGE_UP);
		expect(text(component, 64)).toContain("Scroll paused · lines 24-32 / 50");
		component.handleInput(PAGE_DOWN);
		expect(paused(text(component, 64))).toEqual(paused(before));
		component.handleInput(PAGE_DOWN);
		expect(text(component, 64)).toContain("Following latest · lines 41-50 / 50");
	});

	it.each([
		["End", HOME, END],
		["Page Down", PAGE_UP, PAGE_DOWN],
		["Down", UP, DOWN],
	])(
		"keeps the displayed output but updates progress and state until %s resumes following",
		(_name, pause, resume) => {
			const running = view(item("one"), { live: { kind: "work", workId: "one", progress: { text: "starting" } } });
			const source = new FakeSource([running]);
			const first = {
				text: Array.from({ length: 50 }, (_, i) => `original ${i}`).join("\n"),
				truncated: false,
				partial: true,
				final: false,
			};
			source.outputs.set("one", first);
			const { component } = inspector(source, 24, "one");
			expect(text(component)).toContain("original 49");
			// The live tail can change between a draw and the key that pauses that frame.
			source.outputs.set("one", { ...first, text: "replacement", truncated: true });
			source.changed();
			component.handleInput(pause);
			const before = text(component);
			expect(before).toContain("Scroll paused · newest part · lines");
			expect(before).toContain("original ");
			source.views = [
				view(item("one", { state: "cancelling" }), {
					live: { kind: "work", workId: "one", progress: { text: `stopping ${"a long command ".repeat(9)}` } },
				}),
			];
			source.outputs.set("one", { ...first, text: "last while paused", truncated: true });
			source.changed();
			const after = text(component);
			expect(after).toContain("cancelling");
			expect(after).toContain("stopping");
			expect(after.slice(after.indexOf("Scroll paused"))).toBe(before.slice(before.indexOf("Scroll paused")));
			component.handleInput(resume);
			expect(text(component)).toContain("Following latest · older output dropped · lines 1-1 / 1");
			expect(text(component)).toContain("last while paused");
			source.views = [view(item("one", { outcome: "cancelled" }))];
			source.outputs.set("one", { ...first, text: "recorded output", partial: false, final: true });
			source.changed();
			expect(text(component)).toContain("Following latest · lines 1-1 / 1");
			expect(text(component)).toContain("recorded output");
		},
	);

	it.each([
		[false, false, ""],
		[false, true, " · newest part"],
		[true, false, " · older output dropped"],
		[true, true, " · older output dropped"],
	] as const)("keeps the notice at 80 columns (truncated %s, partial %s)", (truncated, partial, notice) => {
		const source = new FakeSource([view(item("one", { title: "a long description ".repeat(10) }))]);
		source.outputs.set("one", {
			text: Array.from({ length: 40 }, (_, i) => `${i}${"x".repeat(90)}`).join("\n"),
			truncated,
			partial,
			final: false,
		});
		const { component } = inspector(source, 24, "one");
		const initial = text(component);
		expect(initial).toContain(`Following latest${notice} · lines `);
		expect(initial).toContain("-80 / 80");
		component.handleInput(HOME);
		const top = text(component);
		expect(top).toContain(`Scroll paused${notice} · lines 1-`);
		expect(top).toContain("0xxxxxxxx");
		source.outputs.set("one", { text: "final", truncated: false, partial: false, final: true });
		source.changed();
		expect(text(component)).toBe(top);
		source.views = [
			view(source.views[0]!.item, { live: { kind: "work", workId: "one", progress: { text: "first progress" } } }),
		];
		source.changed();
		const updated = text(component);
		expect(updated).toContain("first progress");
		expect(updated.slice(updated.indexOf("Scroll paused"))).toBe(top.slice(top.indexOf("Scroll paused")));
		component.handleInput(END);
		expect(text(component)).toContain("Following latest · lines 1-1 / 1");
	});

	it("clears paused rows and their notice before the next item's first output arrives", () => {
		const source = new FakeSource([view(item("one")), view(item("two"))]);
		source.outputs.set("one", { text: "old text\n".repeat(40), truncated: true, partial: false, final: false });
		const { component } = inspector(source, 24, "one");
		expect(text(component)).toContain("old text");
		component.handleInput(HOME);
		expect(text(component)).toContain("Scroll paused · older output dropped");
		component.handleInput(ESCAPE);
		text(component);
		component.handleInput(DOWN);
		component.handleInput(ENTER);
		const pending = text(component);
		expect(pending).toContain("Work two");
		expect(pending).not.toMatch(/old text|older output dropped|Scroll paused| · lines /);
		source.outputs.set("two", { text: "new text", truncated: false, partial: false, final: false });
		source.changed();
		expect(text(component)).toContain("Following latest · lines 1-1 / 1");
		expect(text(component)).toContain("new text");
	});

	it("cancels only the selected work, after confirmation, when its kind allows it", async () => {
		const source = new FakeSource([
			view(item("first", { title: "First work" })),
			view(item("pinned", { title: "Pinned work", cancellable: false }), {
				actions: { cancel: false, resume: false, open: false },
			}),
		]);
		const { component, onClose } = inspector(source);
		text(component);
		component.handleInput(CTRL_K);
		expect(text(component)).toContain("Cancel this work?");
		expect(text(component)).toContain("First work");
		component.handleInput(ESCAPE);
		expect(source.cancel).not.toHaveBeenCalled();
		component.handleInput(CTRL_K);
		component.handleInput(ENTER);
		expect(source.cancel).toHaveBeenCalledExactlyOnceWith("first");
		// The kind keeps the other item from clients: no cancel is offered.
		component.handleInput(ESCAPE);
		component.handleInput("\x1b[B");
		expect(text(component)).not.toContain("Ctrl+K cancel");
		component.handleInput(CTRL_K);
		expect(text(component)).not.toContain("Cancel this work?");
		expect(source.cancel).toHaveBeenCalledOnce();
		component.handleInput(ESCAPE);
		expect(onClose).toHaveBeenCalledOnce();
	});

	it("resumes suspended work and reports a refusal", async () => {
		const suspended = view(item("agent-1", { kind: "subagent", resume: true }), {
			suspended: true,
			actions: { cancel: true, resume: true, open: false },
		});
		const source = new FakeSource([suspended, view(item("job-1"))]);
		const { component } = inspector(source, 24, "agent-1");
		expect(text(component)).toContain("Ctrl+R resume");
		component.handleInput(CTRL_R);
		expect(source.resume).toHaveBeenCalledExactlyOnceWith("agent-1");
		source.resume.mockRejectedValueOnce(new Error("Work agent-1 cannot resume: its log no longer exists"));
		component.handleInput(CTRL_R);
		await vi.waitFor(() => expect(text(component)).toContain("its log no longer exists"));
		// Running work offers no resume.
		component.handleInput(ESCAPE);
		text(component);
		component.handleInput("\x1b[B");
		component.handleInput(CTRL_R);
		expect(source.resume).toHaveBeenCalledTimes(2);
	});

	it("opens the conversation work runs in read-only, live or closed, and returns to the detail", async () => {
		const listeners = new Set<() => void>();
		let messages: unknown[] = [{ role: "user", content: "inspect auth" }];
		const disposed = vi.fn();
		const live: WorkConversation = {
			title: "scout: inspect auth",
			live: true,
			messages: () => messages,
			subscribe: (listener) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			dispose: disposed,
		};
		const source = new FakeSource([
			view(item("agent-1", { kind: "subagent", title: "scout: inspect auth" }), {
				actions: { cancel: true, resume: false, open: true },
			}),
			view(item("job-1"), { actions: { cancel: true, resume: false, open: false } }),
		]);
		source.open.mockResolvedValueOnce({ kind: "view", conversation: live });
		const { component } = inspector(source, 24, "agent-1");
		expect(text(component)).toContain("Enter open");
		component.handleInput(ENTER);
		await vi.waitFor(() => expect(text(component)).toContain("read-only"));
		expect(text(component)).toContain("› inspect auth");
		messages = [
			...messages,
			{
				role: "assistant",
				content: [
					{ type: "text", text: "Reading the **auth** module." },
					{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "src/auth.ts" } },
				],
			},
		];
		for (const listener of listeners) listener();
		expect(text(component)).toContain("Reading the auth module.");
		expect(text(component)).toContain("⠊⠱ read  src/auth.ts");
		component.handleInput(ESCAPE);
		expect(disposed).toHaveBeenCalledOnce();
		expect(text(component)).toContain("subagent · ⠊⠱ running");

		source.open.mockResolvedValueOnce({
			kind: "view",
			conversation: {
				title: "scout: inspect auth",
				live: false,
				messages: () => [{ role: "assistant", content: [{ type: "text", text: "Final report." }] }],
				subscribe: () => () => undefined,
				dispose: () => undefined,
			},
		});
		component.handleInput(ENTER);
		await vi.waitFor(() => expect(text(component)).toContain("closed, read-only"));
		expect(text(component)).toContain("Final report.");
		component.handleInput(ESCAPE);

		// A kind that opens nothing offers no open.
		component.handleInput(ESCAPE);
		text(component);
		component.handleInput("\x1b[B");
		component.handleInput(ENTER);
		expect(text(component)).not.toContain("Enter open");
		component.handleInput(ENTER);
		expect(source.open).toHaveBeenCalledTimes(2);
	});

	it("releases its timer and subscription when disposed", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const source = new FakeSource([view(item("job-1"))]);
		const { component, requestRender } = inspector(source);
		expect(source.subscribers).toBe(1);
		component.dispose();
		expect(source.subscribers).toBe(0);
		requestRender.mockClear();
		source.changed();
		await vi.advanceTimersByTimeAsync(3000);
		expect(requestRender).not.toHaveBeenCalled();
	});
});

describe("conversation transcript lines", () => {
	it("shows user and assistant text, tool calls with their outcome, and keeps controls literal", () => {
		const lines = conversationLines(
			[
				{ role: "user", content: [{ type: "text", text: "task \x1b[31mred\x1b[0m" }] },
				{
					role: "assistant",
					content: [
						{ type: "toolCall", id: "ok", name: "bash", arguments: { command: "ls" } },
						{ type: "toolCall", id: "bad", name: "read", arguments: { path: "missing" } },
					],
				},
				{ role: "toolResult", toolCallId: "ok", isError: false, content: [] },
				{ role: "toolResult", toolCallId: "bad", isError: true, content: [] },
			],
			60,
		)
			.map(stripAnsi)
			.join("\n");
		expect(lines).toContain("› task red");
		expect(lines).toContain("⢾⡷ bash  ls");
		expect(lines).toContain("⡱⢎ read  missing");
		expect(lines).not.toContain("\x1b");
	});

	it("leaves out a call the tool rejected for the agent to correct, until it has rejected enough in a row", () => {
		const rejected = (id: string, consecutive: number) => ({
			role: "toolResult",
			toolCallId: id,
			isError: true,
			content: [{ type: "text", text: "rewrite the call" }],
			details: { rejection: { consecutive } },
		});
		const lines = conversationLines(
			[
				{
					role: "assistant",
					content: [
						{ type: "toolCall", id: "first", name: "bash", arguments: { command: "echo first" } },
						{ type: "toolCall", id: "second", name: "bash", arguments: { command: "echo second" } },
						{ type: "toolCall", id: "third", name: "bash", arguments: { command: "echo third" } },
						{ type: "toolCall", id: "fixed", name: "bash", arguments: { command: "echo fixed" } },
					],
				},
				rejected("first", 1),
				rejected("second", 2),
				rejected("third", 3),
				{ role: "toolResult", toolCallId: "fixed", isError: false, content: [] },
			],
			60,
		)
			.map(stripAnsi)
			.join("\n");
		expect(lines).not.toContain("echo first");
		expect(lines).not.toContain("echo second");
		expect(lines).toContain("⡱⢎ bash  echo third");
		expect(lines).toContain("⢾⡷ bash  echo fixed");
	});

	/** Why the provider layer says a response failed. */
	const because = (message: string): ProviderError => ({ kind: "server", retryable: false, message });
	const plainLines = (messages: readonly unknown[], width = 60) =>
		conversationLines(messages, width).map((line) => stripAnsi(line).trimEnd());

	it("says why a response failed below the task, and below what the response said and called", () => {
		const task = { role: "user", content: "inspect auth" };
		const failure = { stopReason: "error", error: because("The stream broke off.") } as const;
		expect(plainLines([task, fauxAssistantMessage([], failure)])).toEqual([
			"",
			"› inspect auth",
			"",
			"[failure] The stream broke off.",
		]);
		expect(
			plainLines([
				task,
				fauxAssistantMessage(
					[fauxText("Halfway there."), fauxToolCall("read", { path: "README.md" }), fauxToolCall("ls", {})],
					failure,
				),
				fauxAssistantMessage("A retry that worked."),
			]),
		).toEqual([
			"",
			"› inspect auth",
			"",
			"Halfway there.",
			"⡱⢎ read  README.md",
			"⡱⢎ ls",
			"",
			"[failure] The stream broke off.",
			"",
			"A retry that worked.",
		]);
	});

	it.each([
		{ stopReason: "toolUse", unanswered: "⠊⠱" },
		{ stopReason: "error", unanswered: "⡱⢎" },
		{ stopReason: "aborted", unanswered: "⡱⢎" },
	] as const)("marks a call without a result $unanswered in a response that ends with $stopReason", (response) => {
		const lines = plainLines([
			fauxAssistantMessage(
				[
					fauxToolCall("bash", { command: "ls" }, { id: "answered" }),
					fauxToolCall("read", { path: "README.md" }, { id: "unanswered" }),
				],
				{ stopReason: response.stopReason },
			),
			{ role: "toolResult", toolCallId: "answered", isError: false, content: [] },
		]);
		expect(lines.slice(0, 2)).toEqual(["⢾⡷ bash  ls", `${response.unanswered} read  README.md`]);
	});

	it.each([
		["error", undefined, "[failure] Unknown error"],
		["error", "", "[failure] Unknown error"],
		["aborted", undefined, "[aborted] Operation aborted"],
		["aborted", "Request was aborted", "[aborted] Operation aborted"],
		["aborted", "The host closed.", "[aborted] The host closed."],
	] as const)("ends a response that stopped with %s and %j with %s", (stopReason, reason, expected) => {
		const error = reason === undefined ? undefined : because(reason);
		expect(plainLines([fauxAssistantMessage([], { stopReason, error })])).toEqual(["", expected]);
	});

	it("wraps a long reason, keeps its lines, and lets its control codes have no effect", () => {
		const failed = (message: string) => [fauxAssistantMessage([], { stopReason: "error", error: because(message) })];
		const second = `Second line: ${"sign in again and retry ".repeat(12).trim()}`;
		const message = `\x1b[32mKey refused.\x1b[0m\x1b[2J\x07\r\n\x1b[5;1H\x1b]0;title\x07${second}`;
		for (const width of [22, 40, 80]) {
			const lines = conversationLines(failed(message), width);
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			const shown = lines.map(stripAnsi);
			expect(shown.slice(0, 2)).toEqual(["", "[failure] Key refused."]);
			expect(shown.length).toBeGreaterThan(3);
			expect(shown.slice(2).join(" ").split(/\s+/)).toEqual(second.split(" "));
			for (const code of ["\x1b[32m", "\x1b[0m", "\x1b[2J", "\x1b[5;1H", "\x1b]0;", "\x07", "\r", "title"]) {
				expect(lines.join("\n")).not.toContain(code);
			}
		}
		expect(conversationLines(failed("Key refused."), 80)).toEqual(["", theme.fg("error", "[failure] Key refused.")]);
	});
});

describe("work status list", () => {
	const HINT = /(?:Alt|Option)\+J$/;
	const live = (workId: string, progress: string): Pick<WorkItemView, "live"> => ({
		live: { kind: "work", workId, progress: { text: progress } },
	});

	/** Every line fits each width, and the work keeps its number of lines. */
	function expectFits(status: WorkStatus, lines: number): void {
		for (const width of [1, 10, 20, 40, 120]) {
			text(status, width);
			expect(status.render(width).lines).toHaveLength(lines);
		}
	}

	it("shows nothing without open work", () => {
		const status = new WorkStatus(() => new FakeSource([view(item("done", { outcome: "completed" }))]));
		expect(status.render(80).lines).toEqual([]);
		expect(new WorkStatus(() => undefined).render(80).lines).toEqual([]);
	});

	it("shows one item's state, kind, title, elapsed time, and progress on one line", () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(100_000);
		const source = new FakeSource([
			view(item("job-1", { title: "npm run check" }), { startedAt: 88_000, ...live("job-1", "PASS 12 of 40") }),
		]);
		const status = new WorkStatus(() => source);
		expect(text(status)).toMatch(
			/^Work · ⠊⠱ running · job · npm run check · 12s · PASS 12 of 40\s+(?:Alt|Option)\+J$/,
		);
		vi.setSystemTime(101_000);
		expect(text(status)).toContain("npm run check · 13s · PASS 12 of 40");
		// Past a minute, minutes and hours instead of seconds.
		vi.setSystemTime(88_000 + 2_832_000);
		expect(text(status)).toContain("npm run check · 47m 12s · PASS 12 of 40");
		vi.setSystemTime(88_000 + 3_725_000);
		expect(text(status)).toContain("npm run check · 1h 2m · PASS 12 of 40");
		// Suspended work shows no elapsed time; checkpointed progress shows without a live value.
		source.views = [
			view(item("agent-1", { kind: "subagent", title: "scout", resume: true, progress: { text: "grep auth" } }), {
				startedAt: 50_000,
				suspended: true,
			}),
		];
		expect(text(status)).toMatch(/^Work · ⡇⢸ suspended · subagent · scout · grep auth\s+(?:Alt|Option)\+J$/);
		expectFits(status, 1);
	});

	it("shows the work one tool call started as one group: its subagent under the job's title, and its newest progress", () => {
		const source = new FakeSource([
			view(
				item("agent-1", {
					kind: "subagent",
					title: "general: audit",
					toolCallId: "call-1",
					startedOrdinal: 3,
				}),
				live("agent-1", "read src/auth.ts"),
			),
			view(item("job-1", { title: "audit", toolCallId: "call-1", startedOrdinal: 2 }), live("job-1", "partial")),
		]);
		const status = new WorkStatus(() => source);
		const single = text(status);
		expect(single).toMatch(/^Work · ⠊⠱ running · subagent · audit · read src\/auth\.ts\s+(?:Alt|Option)\+J$/);
		expect(single).not.toContain("· +");
		expectFits(status, 1);
		// Past two items, the group says how many more it holds.
		source.views = [1, 2, 3, 4].map((n) =>
			view(
				item(`agent-${n}`, { kind: "subagent", title: `scout ${n}`, toolCallId: "call-p", startedOrdinal: n }),
				n === 4 ? {} : live(`agent-${n}`, `step ${n}`),
			),
		);
		expect(text(status)).toMatch(/^Work · ⠊⠱ running · subagent · scout 1 · step 3 · \+3\s+(?:Alt|Option)\+J$/);
		expectFits(status, 1);
	});

	it("shows a group's most active state and its elapsed time, whichever item started first", () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(100_000);
		const child = (
			n: number,
			workOverrides: Partial<ClientWorkItem> = {},
			viewOverrides: Partial<WorkItemView> = {},
		) =>
			view(
				item(`agent-${n}`, {
					kind: "subagent",
					title: `scout ${n}`,
					resume: true,
					toolCallId: "call-p",
					startedOrdinal: n,
					...workOverrides,
				}),
				{ startedAt: 90_000 + n * 1_000, ...viewOverrides },
			);
		// A parallel call's children after a restart, the newer one resumed.
		const source = new FakeSource([
			child(1, {}, { suspended: true }),
			child(2, {}, live("agent-2", "read a.ts")),
			child(3, {}, { suspended: true }),
		]);
		const status = new WorkStatus(() => source, { terminalRows: () => 24 });
		expect(text(status)).toMatch(
			/^Work · ⠊⠱ running · subagent · scout 1 · 8s · read a\.ts · \+2\s+(?:Alt|Option)\+J$/,
		);
		// The counts and the rows take the same state.
		source.views.push(view(item("job-1", { title: "npm test", startedOrdinal: 4 })));
		expect(text(status).split("\n")).toEqual([
			expect.stringMatching(/^Work · 2 running\s+(?:Alt|Option)\+J$/),
			"  ⠊⠱ · subagent · scout 1 · 8s · read a.ts · +2",
			"  ⠊⠱ · job · npm test",
		]);
		// Cancelling only the oldest child leaves the group running.
		source.views = [child(1, { state: "cancelling" }), child(2)];
		expect(text(status)).toMatch(/^Work · ⠊⠱ running · subagent · scout 1 · 8s\s+(?:Alt|Option)\+J$/);
		// Cancelling counts before suspended.
		source.views = [child(1, {}, { suspended: true }), child(2, { state: "cancelling" })];
		expect(text(status)).toMatch(/^Work · ⢎⡱ cancelling · subagent · scout 1 · 8s\s+(?:Alt|Option)\+J$/);
	});

	it("shows several groups as counts per state, then one row each", () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(100_000);
		const source = new FakeSource([
			view(item("job-2", { title: "sleep 120", startedOrdinal: 5 }), { startedAt: 95_000 }),
			view(
				item("agent-1", { kind: "subagent", title: "general: audit", toolCallId: "call-1", startedOrdinal: 4 }),
				live("agent-1", "grep TODO"),
			),
			view(item("job-1", { title: "audit", toolCallId: "call-1", startedOrdinal: 3 })),
			view(
				item("action-1", {
					kind: "host_action",
					title: "Install rust-analyzer",
					state: "awaiting_approval",
					startedOrdinal: 2,
				}),
			),
		]);
		const status = new WorkStatus(() => source, { terminalRows: () => 24 });
		const lines = text(status).split("\n");
		expect(lines).toHaveLength(4);
		expect(lines[0]).toMatch(/^Work · 2 running · 1 awaiting approval\s+/);
		expect(lines[0]).toMatch(HINT);
		expect(lines.slice(1)).toEqual([
			"  ⠊⠱ · job · sleep 120 · 5s",
			"  ⠊⠱ · subagent · audit · grep TODO",
			"  ? awaiting approval · host_action · Install rust-analyzer",
		]);
		expectFits(status, 4);
		// Without the terminal's height, several groups show as rows too.
		expect(new WorkStatus(() => source).render(80).lines).toHaveLength(4);
	});

	it("shows two rows and how many more groups there are past three", () => {
		const source = new FakeSource(
			[5, 4, 3, 2, 1].map((n) => view(item(`job-${n}`, { title: `job ${n}`, startedOrdinal: n }))),
		);
		const status = new WorkStatus(() => source, { terminalRows: () => 24 });
		const lines = text(status).split("\n");
		expect(lines[0]).toMatch(/^Work · 5 running\s+(?:Alt|Option)\+J$/);
		expect(lines.slice(1)).toEqual(["  ⠊⠱ · job · job 5", "  ⠊⠱ · job · job 4", "  +3 more"]);
		expectFits(status, 4);
	});

	it("shows only the counts on a terminal shorter than the list needs", () => {
		let rows = 19;
		const source = new FakeSource([
			view(item("job-1", { title: "npm test", startedOrdinal: 2 })),
			view(item("agent-1", { kind: "subagent", title: "scout", resume: true, startedOrdinal: 1 }), {
				suspended: true,
			}),
		]);
		const status = new WorkStatus(() => source, { terminalRows: () => rows });
		expect(text(status)).toMatch(/^Work · 1 running · 1 suspended\s+(?:Alt|Option)\+J$/);
		expectFits(status, 1);
		rows = 20;
		expect(text(status).split("\n")).toEqual([
			expect.stringMatching(/^Work · 1 running · 1 suspended\s+(?:Alt|Option)\+J$/),
			"  ⠊⠱ · job · npm test",
			"  ⡇⢸ suspended · subagent · scout",
		]);
	});

	it.each(["f6", "none"] as const)("right-aligns the configured shortcut or /work: %s", (binding) => {
		setKeybindings(new KeybindingsManager({ "app.work.open": binding === "f6" ? "f6" : [] }));
		const status = new WorkStatus(() => new FakeSource([view(item("job-1", { title: "x".repeat(200) }))]));
		const hint = binding === "f6" ? "F6" : "/work";
		for (const width of [40, 80, 120]) {
			const rendered = text(status, width);
			expect(visibleWidth(rendered)).toBe(width);
			expect(rendered.endsWith(hint)).toBe(true);
		}
	});
});

describe("fullscreen's footer line on Main", () => {
	const works = (["subagent", "job", "subagent", "host_action", "ext:swarm-review/run"] as const).map((kind, index) =>
		view(item(`work-${index}`, { kind })),
	);
	const ALT = "(?:Alt|Option)";

	it("counts the open work of each kind, with the keys to the next tab and to the inspector at the right", () => {
		const line = text(
			new WorkTabStatus(
				() => works,
				() => true,
			),
			140,
		);
		expect(line).toMatch(
			new RegExp(
				`^Viewing Main conversation · 2 subagents, 1 job, 1 action, 1 work item +${ALT}\\+J next tab · ${ALT}\\+Shift\\+J work list$`,
			),
		);
		expect(visibleWidth(line)).toBe(140);
	});

	it("drops the labels of the keys, then the keys, on a narrower terminal, and always fits", () => {
		const status = new WorkTabStatus(
			() => works.slice(0, 2),
			() => true,
		);
		const content = "Viewing Main conversation · 1 subagent, 1 job";
		const shown = Array.from({ length: 120 }, (_, index) => text(status, index + 1));
		for (const [index, line] of shown.entries()) expect(visibleWidth(line)).toBeLessThanOrEqual(index + 1);
		const forms = shown
			.filter((line) => line.startsWith(content))
			.map((line) =>
				line
					.slice(content.length)
					.trim()
					.replace(/Option/g, "Alt"),
			);
		expect([...new Set(forms)]).toEqual(["", "Alt+J · Alt+Shift+J", "Alt+J next tab · Alt+Shift+J work list"]);
	});

	it("names the tab key only while it switches tabs, and /work where no key opens the inspector", () => {
		const status = new WorkTabStatus(
			() => works.slice(1, 2),
			() => false,
		);
		expect(text(status)).toMatch(new RegExp(`^Viewing Main conversation · 1 job +${ALT}\\+J work list$`));
		setKeybindings(new KeybindingsManager({ "app.work.open": [], "app.work.tab.next": "f6" }));
		expect(text(status)).toMatch(/ \/work$/);
		expect(
			text(
				new WorkTabStatus(
					() => works.slice(1, 2),
					() => true,
				),
			),
		).toMatch(/ F6 next tab · \/work$/);
	});

	it("shows nothing without open work", () => {
		expect(
			new WorkTabStatus(
				() => [],
				() => false,
			).render(80).lines,
		).toEqual([]);
	});
});

describe("a background subagent call", () => {
	const TITLE = "Investigate the scroll";

	/** The job the call runs as. */
	function job(overrides: Partial<ClientWorkItem> = {}, viewOverrides: Partial<WorkItemView> = {}): WorkItemView {
		return view(
			item("job-1", { title: TITLE, toolCallId: "call-1", startedOrdinal: 1, ...overrides }),
			viewOverrides,
		);
	}

	/** The call's subagent `n`, in the order they start. */
	function agent(
		n: number,
		overrides: Partial<ClientWorkItem> = {},
		viewOverrides: Partial<WorkItemView> = {},
	): WorkItemView {
		const workItem = item(`agent-${n}`, {
			kind: "subagent",
			title: `general: task ${n}`,
			toolCallId: "call-1",
			resume: true,
			startedOrdinal: n + 1,
			...overrides,
		});
		return view(workItem, {
			actions: { cancel: workItem.outcome === undefined, resume: false, open: true },
			...viewOverrides,
		});
	}

	const activity = (n: number, progress: string): Partial<WorkItemView> => ({
		live: { kind: "work", workId: `agent-${n}`, progress: { text: progress } },
	});

	/** The footer's lines, without the inspector's key. */
	function footer(source: WorkSource): string[] {
		return text(new WorkStatus(() => source))
			.split("\n")
			.map((line) => line.replace(/\s+(?:Alt|Option)\+J$/, ""));
	}

	/** The rows of the list the inspector shows. */
	function rows(component: WorkInspector): string[] {
		return text(component)
			.split("\n")
			.flatMap((line) => /^│\s+(?:→ )?((?:⠊⠱|⢎⡱|⡇⢸|⢾⡷|⡱⢎|⠒⠒|\?) .*?)\s*│$/.exec(line)?.[1] ?? []);
	}

	const conversation = (work?: WorkSource): WorkConversation => ({
		title: "general: task 1",
		live: true,
		...(work === undefined ? {} : { work }),
		messages: () => [{ role: "user", content: "task 1" }],
		subscribe: () => () => undefined,
		dispose: () => undefined,
	});

	it("shows a subagent and its job as one subagent row that opens the subagent", () => {
		const source = new FakeSource([agent(1, {}, activity(1, "read src/auth.ts")), job()]);
		expect(footer(source)).toEqual([`Work · ⠊⠱ running · subagent · ${TITLE} · read src/auth.ts`]);
		const { component } = inspector(source);
		expect(rows(component)).toEqual([`⠊⠱ running · subagent · ${TITLE}`]);
		expect(text(component)).toMatch(/│ 1 running\s+│/);
		source.outputs.set("agent-1", { text: "agent output", truncated: false, partial: false, final: false });
		component.handleInput(ENTER);
		expect(text(component)).toContain("subagent · ⠊⠱ running");
		expect(text(component)).toContain(TITLE);
		expect(text(component)).toContain("agent output");
		component.handleInput(ENTER);
		expect(source.open).toHaveBeenCalledExactlyOnceWith("agent-1");
	});

	it("cancels the job of the row, which ends its subagent with it", () => {
		const source = new FakeSource([agent(1), job()]);
		const { component } = inspector(source);
		text(component);
		component.handleInput(CTRL_K);
		expect(text(component)).toContain("Cancel this work?");
		expect(text(component)).toContain(TITLE);
		component.handleInput(ENTER);
		expect(source.cancel).toHaveBeenCalledExactlyOnceWith("job-1");
	});

	it("shows parallel subagents and their job as a row each, and as one footer line beside a job of its own", () => {
		const source = new FakeSource([
			view(item("job-2", { title: "npm test", toolCallId: "call-2", startedOrdinal: 9 })),
			agent(3),
			agent(2, {}, activity(2, "grep TODO")),
			agent(1),
			job(),
		]);
		expect(footer(source)).toEqual([
			"Work · 2 running",
			"  ⠊⠱ · job · npm test",
			`  ⠊⠱ · subagent · ${TITLE} · grep TODO · +2`,
		]);
		const { component } = inspector(source);
		expect(text(component)).toContain("5 running");
		expect(rows(component)).toEqual([
			"⠊⠱ running · job · npm test",
			"⠊⠱ running · subagent · general: task 3",
			"⠊⠱ running · subagent · general: task 2",
			"⠊⠱ running · subagent · general: task 1",
			`⠊⠱ running · job · ${TITLE}`,
		]);
		// A subagent's row cancels that subagent alone, the job's row the whole batch.
		const down = "\x1b[B";
		component.handleInput(down);
		component.handleInput(CTRL_K);
		component.handleInput(ENTER);
		expect(source.cancel).toHaveBeenLastCalledWith("agent-3");
		component.handleInput(ESCAPE);
		for (let index = 0; index < 3; index++) {
			text(component);
			component.handleInput(down);
		}
		component.handleInput(CTRL_K);
		component.handleInput(ENTER);
		expect(source.cancel).toHaveBeenLastCalledWith("job-1");
		// The footer counts the subagents still open after the first.
		source.views = [agent(2), agent(1), job(), agent(3, { outcome: "cancelled" })];
		expect(footer(source)).toEqual([`Work · ⠊⠱ running · subagent · ${TITLE} · +1`]);
		source.views = [agent(2), job(), agent(1, { outcome: "completed" }), agent(3, { outcome: "cancelled" })];
		expect(footer(source)).toEqual([`Work · ⠊⠱ running · subagent · ${TITLE}`]);
	});

	it("keeps the count of further subagents on a line too long for the terminal", () => {
		const source = new FakeSource([agent(3), agent(2), agent(1, {}, activity(1, "read ".repeat(40))), job()]);
		const line = text(new WorkStatus(() => source));
		expect(line).toMatch(
			/^Work · ⠊⠱ running · subagent · Investigate the scroll · read .*\.\.\. · \+2 +(?:Alt|Option)\+J$/,
		);
		expect(visibleWidth(line)).toBe(80);
		source.views.push(view(item("job-2", { title: "npm test", startedOrdinal: 9 })));
		expect(footer(source)).toEqual([
			"Work · 2 running",
			expect.stringMatching(/^ {2}⠊⠱ · subagent · Investigate the scroll · read .*\.\.\. · \+2$/),
			"  ⠊⠱ · job · npm test",
		]);
		// Narrower than the count itself, the lines still fit.
		for (const width of [1, 4, 10]) text(new WorkStatus(() => source), width);
	});

	it("shows a job that awaits approval before its suspended subagent", () => {
		const source = new FakeSource([
			agent(1, {}, { suspended: true, actions: { cancel: true, resume: true, open: true } }),
			job({ state: "awaiting_approval" }),
		]);
		expect(footer(source)).toEqual([`Work · ? awaiting approval · subagent · ${TITLE}`]);
		const { component } = inspector(source);
		expect(rows(component)).toEqual([`? awaiting approval · subagent · ${TITLE}`]);
		expect(text(component)).toMatch(/│ 1 awaiting approval\s+│/);
	});

	it("shows a finished pair as the subagent ended, under the job's title, and nothing in the footer", () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(100_000);
		const source = new FakeSource([
			job({ outcome: "completed" }, { startedAt: 10_000, finishedAt: 20_000 }),
			agent(
				1,
				{ outcome: "completed", result: { summary: "The scroll follows again." } },
				{ startedAt: 11_000, finishedAt: 16_500 },
			),
		]);
		expect(footer(source)).toEqual([""]);
		const { component } = inspector(source);
		expect(rows(component)).toEqual([`⢾⡷ completed · subagent · 5.5s · ${TITLE}`]);
		expect(text(component)).toMatch(/│ 1 completed\s+│/);
		expect(text(component)).toContain("The scroll follows again.");
		// Cancelled by itself, the subagent fails its job: the row says what happened to the subagent.
		source.views = [
			job({ outcome: "failed", error: "Subagent cancelled" }, { startedAt: 10_000, finishedAt: 20_000 }),
			agent(1, { outcome: "cancelled" }, { startedAt: 11_000, finishedAt: 13_000 }),
		];
		expect(rows(component)).toEqual([`⠒⠒ cancelled · subagent · 2.0s · ${TITLE}`]);
	});

	it("takes the state and the elapsed time from the job while only the job runs", () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(100_000);
		const source = new FakeSource([
			job({}, { startedAt: 70_000 }),
			agent(1, { outcome: "completed" }, { startedAt: 80_000, finishedAt: 90_000 }),
		]);
		expect(footer(source)).toEqual([`Work · ⠊⠱ running · subagent · ${TITLE} · 30s`]);
		const { component } = inspector(source);
		expect(rows(component)).toEqual([`⠊⠱ running · subagent · 30s · ${TITLE}`]);
	});

	it("resumes and cancels the suspended subagent itself once a restart interrupted its job", () => {
		const source = new FakeSource([
			agent(1, {}, { suspended: true, actions: { cancel: true, resume: true, open: true } }),
			job({ outcome: "interrupted" }),
		]);
		expect(footer(source)).toEqual([`Work · ⡇⢸ suspended · subagent · ${TITLE}`]);
		const { component } = inspector(source);
		expect(rows(component)).toEqual([`⡇⢸ suspended · subagent · ${TITLE}`]);
		component.handleInput(CTRL_R);
		expect(source.resume).toHaveBeenCalledExactlyOnceWith("agent-1");
		component.handleInput(CTRL_K);
		component.handleInput(ENTER);
		expect(source.cancel).toHaveBeenCalledExactlyOnceWith("agent-1");
	});

	it("shows a chain as a subagent in every step and between them", () => {
		const source = new FakeSource([agent(1), job()]);
		const { component } = inspector(source);
		expect(footer(source)).toEqual([`Work · ⠊⠱ running · subagent · ${TITLE}`]);
		expect(rows(component)).toEqual([`⠊⠱ running · subagent · ${TITLE}`]);
		// The first step ended, the second has not started: only the job runs.
		const first = agent(1, { outcome: "completed" });
		source.views = [job(), first];
		expect(footer(source)).toEqual([`Work · ⠊⠱ running · subagent · ${TITLE}`]);
		expect(rows(component)).toEqual([`⠊⠱ running · subagent · ${TITLE}`]);
		source.views = [agent(2), job(), first];
		expect(footer(source)).toEqual([`Work · ⠊⠱ running · subagent · ${TITLE}`]);
		expect(rows(component)).toEqual([
			"⠊⠱ running · subagent · general: task 2",
			`⠊⠱ running · job · ${TITLE}`,
			"⢾⡷ completed · subagent · general: task 1",
		]);
	});

	it.each(["workId", "show"] as const)("shows the row when it opens on the job's id: %s", async (how) => {
		const source = new FakeSource([view(item("other")), agent(1), job()]);
		source.open.mockResolvedValueOnce({ kind: "view", conversation: conversation() });
		const { component } = inspector(source, 24, how === "workId" ? "job-1" : undefined);
		if (how === "show") component.show("job-1");
		// Opened before anything rendered.
		component.handleInput(ENTER);
		expect(source.open).toHaveBeenCalledExactlyOnceWith("agent-1");
		expect(text(component)).toContain("subagent · ⠊⠱ running");
		expect(text(component)).toContain(TITLE);
		await vi.waitFor(() => expect(text(component)).toContain("› task 1"));
		source.changed();
		expect(text(component)).toContain("read-only");
	});

	it("counts the row once in an opened conversation's own work", async () => {
		const source = new FakeSource([agent(1)]);
		source.open.mockResolvedValueOnce({
			kind: "view",
			conversation: conversation(new FakeSource([agent(1), job()])),
		});
		const { component } = inspector(source, 24, "agent-1");
		component.handleInput(ENTER);
		await vi.waitFor(() => expect(text(component)).toContain("its work (1)"));
	});
});

describe("work notices", () => {
	const details: WorkNoticeDetails = {
		workId: "ext-1",
		kind: "ext:swarm-review/run",
		title: "Swarm **review**",
		outcome: "completed",
		summary: "2 findings",
	};

	it("names queued notices and the end of work that delivers none in one line", () => {
		expect(stripAnsi(queuedWorkNoticeLine(details))).toBe("Notice for the next turn: Swarm **review** completed");
		expect(
			workOutcomeLine(item("a", { title: "Install", outcome: "completed", result: { summary: "ok\nmore" } })),
		).toEqual({
			text: "Install completed: ok",
			warning: false,
		});
		expect(workOutcomeLine(item("a", { title: "Install", outcome: "failed", error: "denied" }))).toEqual({
			text: "Install failed: denied",
			warning: true,
		});
		expect(workOutcomeLine(item("a", { title: "Install", outcome: "cancelled" }))).toEqual({
			text: "Install cancelled",
			warning: false,
		});
	});
});
