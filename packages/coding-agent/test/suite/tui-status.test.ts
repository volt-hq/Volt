/**
 * The TUI's status from its store (architecture rewrite §10, Phase 6 slice
 * 6): the footer, the working, retry, and compaction indicators, the
 * turn-done alert, and the plan come from the client fold and the live lane;
 * a goal alerts once, at its end, and counts as working until then;
 * the host's notices and its extensions' errors show as they arrive; the work
 * inspector reads the conversation's work and opens the conversations it
 * links, closed ones and their own children included, and shows a background
 * subagent and its job as one subagent; extension panels take
 * the keyboard from an empty editor and send their actions as intents.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall, type JsonObject } from "@hansjm10/volt-ai";
import type { GoalStatus, PlanningState } from "@hansjm10/volt-protocol";
import type { TerminalProgress } from "@hansjm10/volt-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { APP_NAME } from "../../src/config.ts";
import type { AgentSession } from "../../src/core/agent-session.ts";
import type { ExtensionDefinition } from "../../src/core/extensions/index.ts";
import { reviewWorkInput } from "../../src/core/review-work.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import type { WorkExecution } from "../../src/core/work/registry.ts";
import { confirmation, delegating, heldChildren, scout } from "./delegated-subagents.ts";
import { createTuiHarness, type TuiHarness, type TuiHarnessOptions, type TuiModeFixture } from "./tui-harness.ts";

type ModeAccess = {
	editor: { setText(text: string): void; getText(): string };
	handleCompactCommand(customInstructions?: string): Promise<void>;
	showWorkInspector(workId?: string): void;
};

const SETTINGS = { theme: "dark", quietStartup: true, lsp: { enabled: false }, compaction: { enabled: false } };
const ESCAPE = "\x1b";
const ENTER = "\r";
const TAB = "\t";
const CTRL_K = "\x0b";
const CTRL_SHIFT_T = "\x1b[116;6u";

const harnesses: TuiHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

async function start(
	options: TuiHarnessOptions & {
		tuiMode?: "regular" | "fullscreen";
		columns?: number;
		programResumeToken?: string;
	} = {},
): Promise<{ harness: TuiHarness; tui: TuiModeFixture; access: ModeAccess; session: AgentSession }> {
	const { tuiMode, columns, globalSettings, programResumeToken, ...harnessOptions } = options;
	const harness = await createTuiHarness({ globalSettings: { ...SETTINGS, ...globalSettings }, ...harnessOptions });
	harnesses.push(harness);
	const tui = await harness.startMode({
		tuiMode: tuiMode ?? "regular",
		columns: columns ?? 110,
		rows: 40,
		...(programResumeToken === undefined ? {} : { programResumeToken }),
	});
	return { harness, tui, access: tui.mode as unknown as ModeAccess, session: harness.startup.session };
}

/** The screen once the TUI rendered what it holds now. */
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
		{ timeout: 10_000 },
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
		{ timeout: 10_000 },
	);
	return shown;
}

/** A faux response that waits until released. */
function held(text: string): { step: FauxResponseFactory; started: Promise<void>; release(): void } {
	const started = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	return {
		step: async () => {
			started.resolve();
			await released.promise;
			return fauxAssistantMessage(text);
		},
		started: started.promise,
		release: () => released.resolve(),
	};
}

describe("the TUI's status from its store", () => {
	it("shows the footer from the client fold, the live lane, and the catalogs", async () => {
		const { harness, tui, session } = await start({
			extensions: [
				{
					manifest: { id: "status-ext", displayName: "Status" },
					factory: (volt) => {
						volt.on("session_start", (_event, ctx) => ctx.ui.setStatus("build", "build passing"));
					},
				},
			],
		});
		await session.prompt("hello");
		await tui.store.client.intent("set_session_name", { name: "Footer test" });

		const shown = await waitForScreen(tui, "faux-1", "Footer test", "build passing", "context");
		expect(shown).not.toContain("📱");

		// Paired devices attached to the conversation show from its live `presence`.
		harness.startup.liveState.set("presence", { kind: "presence", remote: 2 });
		await waitForScreen(tui, "📱 2");
		harness.startup.liveState.set("presence", { kind: "presence", remote: 0 });
		await waitForScreenWithout(tui, "📱");
	});

	it.each(["regular", "fullscreen"] as const)(
		"times a run in the working indicator until it settles, then rings the terminal (%s)",
		async (tuiMode) => {
			const { harness, tui, session } = await start({
				tuiMode,
				globalSettings: { terminal: { turnDoneAlert: "bell" } },
			});
			const alert = vi.spyOn(tui.terminal, "alert");
			const reply = held("finished the work");
			harness.faux.setResponses([reply.step]);

			const run = session.prompt("work for a while");
			await reply.started;
			await waitForScreen(tui, "Working... (", "to interrupt)");
			expect(alert).not.toHaveBeenCalled();

			reply.release();
			await run;
			await waitForScreen(tui, "finished the work");
			await waitForScreenWithout(tui, "Working...");
			await vi.waitFor(() => expect(alert).toHaveBeenCalledOnce());
		},
	);

	it("notifies an unfocused terminal when idle prompt-cache keepalive ends", async () => {
		const { harness, tui } = await start({ globalSettings: { terminal: { turnDoneAlert: "notify" } } });
		tui.terminal.setFocus(false);
		const notify = vi.spyOn(tui.terminal, "notify");
		const alert = vi.spyOn(tui.terminal, "alert");
		const now = Date.now();
		harness.startup.liveState.set("prompt_cache", {
			kind: "prompt_cache",
			promptCache: { kind: "retained", lastRequestAt: now, keepAliveUntil: now, expiresAt: now + 90_000 },
		});

		const message = `Prompt cache expires in 2m · ${basename(harness.startup.cwd)}`;
		await vi.waitFor(() => expect(notify).toHaveBeenCalledExactlyOnceWith("Volt", message));
		expect(alert).not.toHaveBeenCalled();
	});

	it("moves the working color on through a change of the thinking level, which leaves the color as it is", async () => {
		vi.stubEnv("NO_COLOR", "");
		vi.stubEnv("REDUCE_MOTION", "");
		const { harness, tui, session } = await start({ models: [{ id: "faux-1", reasoning: true }] });
		const reply = held("finished the work");
		harness.faux.setResponses([reply.step]);
		// The clock stands still where the test puts it.
		let now = performance.now();
		vi.spyOn(performance, "now").mockImplementation(() => now);
		/** The color of each letter of "Working". */
		const letters = async () => {
			const rows = (await screen(tui)).split("\n");
			const row = rows.findIndex((line) => line.includes("Working... ("));
			const column = rows[row]!.indexOf("Working");
			return Array.from("Working", (_, index) => tui.terminal.getCellStyle(column + index, row).foreground);
		};

		const run = session.prompt("work for a while");
		await reply.started;
		await waitForScreen(tui, "Working... (");
		expect(new Set(await letters()).size).toBe(1);
		now += 1000;
		await vi.waitFor(async () => expect(new Set(await letters()).size).toBeGreaterThan(1));
		const colors = await letters();

		const before = tui.store.state.thinkingLevel;
		tui.terminal.sendInput(CTRL_SHIFT_T);
		await vi.waitFor(() => expect(tui.store.state.thinkingLevel).not.toBe(before));
		await waitForScreen(tui, `Thinking level: ${tui.store.state.thinkingLevel}`);
		expect(await letters()).toEqual(colors);

		reply.release();
		await run;
	});

	it("counts down to a retry's attempt, and Escape stops the retry", async () => {
		const { harness, tui, session } = await start({
			globalSettings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 30_000 } },
		});
		harness.faux.setResponses([
			fauxAssistantMessage("", {
				stopReason: "error",
				error: { kind: "overloaded", retryable: true, message: "overloaded_error" },
			}),
			fauxAssistantMessage("recovered"),
		]);

		const run = session.prompt("try it");
		await waitForScreen(tui, "Retrying (1/3) in", "to cancel)");
		expect(tui.store.phase?.retry).toMatchObject({ attempt: 1, maxAttempts: 3, error: "overloaded_error" });

		tui.terminal.sendInput(ESCAPE);
		await run;
		await waitForScreenWithout(tui, "Retrying (");
		expect(harness.faux.state.callCount).toBe(1);
	});

	it("shows a running compaction, and the host's notice when Escape cancelled it", async () => {
		const { harness, tui, access, session } = await start({ responses: ["first reply", "second reply"] });
		await session.prompt("first prompt");
		await session.prompt("second prompt");
		const summary = held("The conversation so far, summarized.");
		harness.faux.setResponses([summary.step]);

		const compacting = access.handleCompactCommand();
		await summary.started;
		await waitForScreen(tui, "Compacting context...");

		tui.terminal.sendInput(ESCAPE);
		summary.release();
		await compacting;
		await session.waitForIdle();
		await waitForScreen(tui, "Error: Compaction cancelled");
		await waitForScreenWithout(tui, "Compacting context...");
	});

	it("shows an extension's runtime error with its stack", async () => {
		const failing: ExtensionDefinition = {
			manifest: { id: "failing-ext", displayName: "Failing" },
			factory: (volt) => {
				volt.on("agent_start", () => {
					throw new Error("the handler broke");
				});
			},
		};
		const { tui, session } = await start({ extensions: [failing] });
		await session.prompt("trigger it");

		// The stack's frames carry absolute paths: by the checkout's path they wrap
		// and push the header above the visible rows, so read the scrollback too.
		let shown = "";
		await vi.waitFor(
			async () => {
				await screen(tui);
				shown = tui.terminal.getScrollBuffer().join("\n");
				expect(shown).toContain('Extension "failing-ext" error: agent_start: the handler broke');
			},
			{ timeout: 10_000 },
		);
		expect(shown).toMatch(/\n\s+at /);
	});

	it.each([
		{ tuiMode: "regular", columns: 110 },
		{ tuiMode: "regular", columns: 160 },
		{ tuiMode: "fullscreen", columns: 110 },
		{ tuiMode: "fullscreen", columns: 160 },
	] as const)("closes the completed plan view without discarding it ($tuiMode, $columns columns)", async (layout) => {
		const { tui, access, session } = await start(layout);
		const editor = tui.ui.getFocusedComponent();
		const execution = {
			id: "execution-1",
			approvedRevision: 1,
			strategy: "retain_context" as const,
			sourceSessionId: session.sessionId,
			targetSessionId: session.sessionId,
		};
		const plan = (phase: "active" | "completed"): PlanningState => ({
			mode: "build",
			plan: {
				id: "plan-status",
				revision: phase === "active" ? 1 : 2,
				phase,
				title: "Status from the store",
				summary: "The plan pane reads the client fold.",
				steps: [{ id: "step-1", text: "Read the plan", status: phase === "active" ? "in_progress" : "completed" }],
				execution,
			},
		});

		await session.sessionWriter.appendPlanningState(plan("active"));
		await waitForScreen(tui, "PLAN · EXECUTING", "Read the plan");
		await tui.submit("/plan-details");
		expect(tui.ui.getFocusedComponent()).not.toBe(editor);
		access.editor.setText("Draft follow-up");

		await session.sessionWriter.appendPlanningState(plan("completed"));
		const completed = await waitForScreen(tui, "Plan complete · /plan-details to view", "Draft follow-up");
		expect(completed).not.toContain("PLAN · COMPLETE");
		expect(completed).not.toContain("Read the plan");
		expect(tui.ui.getFocusedComponent()).toBe(editor);
		expect(access.editor.getText()).toBe("Draft follow-up");
		expect(tui.store.state.planning?.plan).toEqual(plan("completed").plan);

		tui.terminal.sendInput("\x1bp"); // Alt+P reopens the completed plan.
		await waitForScreen(tui, "PLAN · COMPLETE", "Read the plan");
		expect(tui.ui.getFocusedComponent()).not.toBe(editor);

		await tui.submit("/plan-close");
		await vi.waitFor(() => expect(tui.store.state.planning?.plan ?? null).toBeNull());
		await waitForScreen(tui, "Plan closed");
	});
});

/** A conversation whose model started `call` as a background subagent call, its children held. */
async function delegated(call: JsonObject, tasks: readonly string[], options: Parameters<typeof start>[0] = {}) {
	const started = await start({ subagents: [scout()], whenUnattached: "keep", ...options });
	const children = heldChildren(tasks);
	started.harness.faux.setResponses(Array.from({ length: 30 }, () => delegating(call, children)));
	await started.session.prompt("Delegate it");
	const work = (kind: string) => started.session.work.list().filter((record) => record.kind === kind);
	return { ...started, children, work };
}

describe("the work inspector from the store", () => {
	it("shows a background subagent and its job as one row, which opens the subagent during its run and after", async () => {
		const task = "look into the chat scroll that sticks";
		const title = "Investigate the stuck chat scroll";
		const { tui, access, children, work } = await delegated({ agent: "scout", task, description: title }, [task]);
		await waitForScreen(tui, `Work · ⠊⠱ running · subagent · ${title}`);
		access.showWorkInspector();
		const list = await waitForScreen(tui, "│ 1 running ", "→ ⠊⠱ running · subagent · ", title);
		expect(list.match(/⠊⠱ running · subagent · /g)).toHaveLength(1);
		expect(list).not.toContain("⠊⠱ running · job · ");

		tui.terminal.sendInput(ENTER);
		await waitForScreen(tui, "subagent · ⠊⠱ running", title);
		tui.terminal.sendInput(ENTER);
		await waitForScreen(tui, " · read-only", `› ${task}`);

		children.release(task);
		await vi.waitFor(
			() =>
				expect([...work("job"), ...work("subagent")].map((record) => record.outcome)).toEqual([
					"completed",
					"completed",
				]),
			{ timeout: 10_000 },
		);
		tui.terminal.sendInput(ESCAPE);
		await waitForScreen(tui, "subagent · ⠰⠆ completed", title);
		tui.terminal.sendInput(ENTER);
		await waitForScreen(tui, "closed, read-only", `Report of ${task}`);
	});

	it.each(["regular", "fullscreen"] as const)(
		"says why a background subagent failed in the conversation it opens (%s)",
		async (tuiMode) => {
			const task = "look into the chat scroll that sticks";
			const { tui, access, children, work } = await delegated({ agent: "scout", task }, [task], { tuiMode });
			children.fail(task);
			await vi.waitFor(() => expect(work("subagent").map((record) => record.outcome)).toEqual(["failed"]), {
				timeout: 10_000,
			});
			access.showWorkInspector();
			await waitForScreen(tui, "→ ⡱⢎ failed · subagent · ");
			tui.terminal.sendInput(ENTER);
			await waitForScreen(tui, "subagent · ⡱⢎ failed");
			tui.terminal.sendInput(ENTER);
			const shown = await waitForScreen(tui, "closed, read-only", `› ${task}`, `[failure] No answer for ${task}`);
			expect(shown.indexOf("[failure]")).toBeGreaterThan(shown.indexOf(`› ${task}`));
		},
	);

	it("cancels a background subagent and its job as one, without a notice to the agent", async () => {
		const task = "look into the chat scroll that sticks";
		const title = "Investigate the stuck chat scroll";
		const { harness, tui, access, session, work } = await delegated({ agent: "scout", task, description: title }, [
			task,
		]);
		await waitForScreen(tui, `Work · ⠊⠱ running · subagent · ${title}`);
		// The parent's three requests and the child's one.
		await vi.waitFor(() => expect(harness.faux.state.callCount).toBe(4), { timeout: 10_000 });
		access.showWorkInspector();
		await waitForScreen(tui, "→ ⠊⠱ running · subagent · ");
		tui.terminal.sendInput(CTRL_K);
		await waitForScreen(tui, "Cancel this work?", title);
		tui.terminal.sendInput(ENTER);
		await waitForScreen(tui, "subagent · ⠒⠒ cancelled", title);

		await session.work.waitForIdle();
		await session.waitForIdle();
		expect(work("job").map((record) => record.outcome)).toEqual(["cancelled"]);
		expect(work("subagent").map((record) => record.outcome)).toEqual(["cancelled"]);
		expect(session.messages.filter((message) => message.role === "custom")).toEqual([]);
		expect(harness.faux.state.callCount).toBe(4);
	});

	it("shows three background subagents as a row each beside their job, and cancels one of them alone", async () => {
		const tasks = ["audit package one", "audit package two", "audit package three"];
		const title = "Audit the three packages";
		const { tui, access, work } = await delegated(
			{ tasks: tasks.map((task) => ({ agent: "scout", task })), description: title },
			tasks,
		);
		const footer = (shown: string) => shown.split("\n").filter((line) => line.startsWith("Work · "));
		expect(footer(await waitForScreen(tui, "· +2 "))).toEqual([
			expect.stringMatching(new RegExp(`^Work · ⠊⠱ running · subagent · ${title} · .*\\+2 `)),
		]);

		access.showWorkInspector();
		const list = await waitForScreen(tui, "│ 4 running ", "→ ⠊⠱ running · subagent · ");
		expect(list.match(/⠊⠱ running · subagent · /g)).toHaveLength(3);
		expect(list.match(/⠊⠱ running · job · /g)).toHaveLength(1);

		tui.terminal.sendInput(CTRL_K);
		await waitForScreen(tui, "Cancel this work?");
		tui.terminal.sendInput(ENTER);
		await waitForScreen(tui, "subagent · ⠒⠒ cancelled");
		expect(
			work("subagent")
				.map((record) => record.outcome ?? "open")
				.sort(),
		).toEqual(["cancelled", "open", "open"]);
		expect(work("job").map((record) => record.outcome)).toEqual([undefined]);

		tui.terminal.sendInput(ESCAPE);
		await waitForScreen(tui, "3 running · 1 cancelled");
		tui.terminal.sendInput(ESCAPE);
		expect(footer(await waitForScreen(tui, "· +1 "))).toEqual([
			expect.stringMatching(new RegExp(`^Work · ⠊⠱ running · subagent · ${title} · .*\\+1 `)),
		]);
	});

	it("opens a subagent's closed conversation, and from its work the closed grandchild", async () => {
		const { harness, tui, access } = await start({ subagents: [scout()], whenUnattached: "keep" });
		const spawn = { agent: "scout", task: "dig deeper" };
		harness.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("subagent", spawn), { stopReason: "toolUse" }),
			(context) =>
				fauxAssistantMessage(fauxToolCall("subagent", { ...spawn, confirm: confirmation(context) }), {
					stopReason: "toolUse",
				}),
			fauxAssistantMessage("grand result"),
			fauxAssistantMessage("child result"),
		]);
		const started = await tui.store.client.intent("start_subagent", { agent: "scout", prompt: "inspect auth" });
		const { workId } = started.result as { workId: string };
		await vi.waitFor(() => expect(tui.store.state.work.get(workId)?.outcome).toBe("completed"), {
			timeout: 10_000,
		});

		access.showWorkInspector();
		await waitForScreen(tui, "─ Work ", "⠰⠆ completed", "subagent");
		tui.terminal.sendInput(ENTER);
		await waitForScreen(tui, workId);
		// The child closed: it opens read-only from its log, with its own work.
		tui.terminal.sendInput(ENTER);
		await waitForScreen(tui, "closed, read-only", "child result", "its work (1)");
		tui.terminal.sendInput(ENTER);
		await waitForScreen(tui, "─ Work · ", "dig deeper");
		tui.terminal.sendInput(ENTER);
		tui.terminal.sendInput(ENTER);
		await waitForScreen(tui, "closed, read-only", "grand result");

		// Back up: the grandchild, its parent's work, the child, the item, the list.
		for (let index = 0; index < 5; index++) tui.terminal.sendInput(ESCAPE);
		await waitForScreen(tui, "─ Work ", "inspect auth");
		tui.terminal.sendInput(ESCAPE);
		await waitForScreenWithout(tui, "─ Work ");
	});
});

describe("extension panels from the store", () => {
	it.each(["regular", "fullscreen"] as const)(
		"take the keyboard from an empty editor with Tab and send their actions as intents (%s)",
		async (tuiMode) => {
			const pressed: string[] = [];
			const panel: ExtensionDefinition = {
				manifest: { id: "panel-ext", displayName: "Panel" },
				factory: (volt) => {
					volt.registerIntent("go", { label: "Go", handler: () => void pressed.push("go") });
					volt.registerIntent("stop", { label: "Stop", handler: () => void pressed.push("stop") });
					volt.on("session_start", (_event, ctx) => {
						ctx.ui.setPanel("ops", {
							title: "Operations",
							placement: "sidebar",
							node: {
								type: "actions",
								key: "ops",
								actions: [
									{ id: "go", label: "Go now", intent: { type: "extension.intent.panel-ext.go" } },
									{ id: "stop", label: "Stop it", intent: { type: "extension.intent.panel-ext.stop" } },
								],
							},
						});
					});
				},
			};
			const { tui, access } = await start({ tuiMode, columns: 120, extensions: [panel] });
			await waitForScreen(tui, "Operations", "Go now", "Stop it");
			const editor = tui.ui.getFocusedComponent();

			// With text in the editor, Tab stays with the editor.
			access.editor.setText("draft");
			tui.terminal.sendInput(TAB);
			expect(tui.ui.getFocusedComponent()).toBe(editor);
			access.editor.setText("");

			tui.terminal.sendInput(TAB);
			expect(tui.ui.getFocusedComponent()).not.toBe(editor);
			tui.terminal.sendInput(ENTER);
			await vi.waitFor(() => expect(pressed).toEqual(["go"]));
			tui.terminal.sendInput("\x1b[C");
			tui.terminal.sendInput(ENTER);
			await vi.waitFor(() => expect(pressed).toEqual(["go", "stop"]));

			// Past the last action, the keyboard goes back to the editor.
			tui.terminal.sendInput(TAB);
			expect(tui.ui.getFocusedComponent()).toBe(editor);
			tui.terminal.sendInput(TAB);
			expect(tui.ui.getFocusedComponent()).not.toBe(editor);
			tui.terminal.sendInput(ESCAPE);
			expect(tui.ui.getFocusedComponent()).toBe(editor);
		},
	);
});

type FatalAccess = { handleFatalRuntimeError(prefix: string, error: unknown): Promise<never> };

/** The root OSC 7501 record the terminal holds, as one following the protocol's drop rule at OSC 133 A keeps it. */
async function waitForProgramStatus(tui: TuiModeFixture, expected: Record<string, string> | undefined): Promise<void> {
	await vi.waitFor(async () => expect(await tui.terminal.programStatus()).toEqual(expected), { timeout: 10_000 });
}

describe("the TUI's program status (OSC 7501)", () => {
	const app = "volt";

	it("reports idle once the conversation shows, working through a run that draws prompt marks, then done", async () => {
		const { harness, tui, session } = await start();
		await waitForProgramStatus(tui, { state: "idle", app });

		const reply = held("finished the work");
		harness.faux.setResponses([reply.step]);
		const run = session.prompt("work for a while");
		await reply.started;
		await waitForProgramStatus(tui, { state: "working", app });

		// A full redraw draws every visible prompt mark again; a terminal drops working at each unless the status follows.
		const reportedWorking = tui.terminal.programStatusEvents.length;
		tui.ui.requestRender(true);
		await tui.terminal.waitForRender();
		expect(tui.terminal.programStatusEvents.slice(reportedWorking)).toContainEqual({ type: "prompt" });
		expect(await tui.terminal.programStatus()).toEqual({ state: "working", app });

		reply.release();
		await run;
		await waitForProgramStatus(tui, { state: "done", app });
	});

	it("reports idle after an interrupted run and error after a failed one", async () => {
		const { harness, tui, session } = await start({ globalSettings: { retry: { enabled: false } } });
		const reply = held("never shown");
		harness.faux.setResponses([reply.step]);
		const run = session.prompt("work for a while");
		await reply.started;
		await waitForProgramStatus(tui, { state: "working", app });
		tui.terminal.sendInput(ESCAPE);
		reply.release();
		await run;
		await waitForProgramStatus(tui, { state: "idle", app });

		harness.faux.setResponses([
			fauxAssistantMessage("", {
				stopReason: "error",
				error: { kind: "overloaded", retryable: false, message: "overloaded_error" },
			}),
		]);
		await session.prompt("fail now");
		await waitForProgramStatus(tui, { state: "error", app });
	});

	it("reports blocked on a question while request_user_input asks, then done", async () => {
		const { harness, tui, session } = await start();
		const question = {
			questions: [
				{
					id: "scope",
					header: "Scope",
					question: "Which clients should this cover?",
					options: [
						{ label: "CLI first", description: "Keep the first change focused." },
						{ label: "All clients", description: "Include phone and RPC." },
					],
				},
			],
		};
		harness.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("request_user_input", question), { stopReason: "toolUse" }),
			fauxAssistantMessage("Proceeding with CLI first."),
		]);
		const run = session.prompt("Ask me something");
		await waitForScreen(tui, "Which clients should this cover?");
		await waitForProgramStatus(tui, { state: "blocked", kind: "question", app });

		tui.terminal.sendInput(ENTER);
		await run;
		await waitForProgramStatus(tui, { state: "done", app });
	});

	it("reports blocked on permission while an approval or an extension's confirmation waits", async () => {
		const confirming: ExtensionDefinition = {
			manifest: { id: "confirm-ext", displayName: "Confirm" },
			factory: (volt) => {
				volt.registerCommand("proceed", {
					handler: async (_args, ctx) => {
						await ctx.ui.confirm("Proceed?", "Continue with the change?");
					},
				});
			},
		};
		const { harness, tui, session } = await start({ extensions: [confirming] });
		await waitForProgramStatus(tui, { state: "idle", app });

		const approval = harness.startup.session.hostActions.run(
			{ action: "test.action", title: "Approve the action?" },
			async () => ({ outcome: "completed" }),
		);
		await waitForScreen(tui, "Approve the action?");
		await waitForProgramStatus(tui, { state: "blocked", kind: "permission", app });
		tui.terminal.sendInput(ENTER);
		await approval;
		// The approved action is the conversation's work, and it completed.
		await waitForProgramStatus(tui, { state: "done", app });

		const proceeding = session.prompt("/proceed");
		await waitForScreen(tui, "Continue with the change?");
		await waitForProgramStatus(tui, { state: "blocked", kind: "permission", app });
		tui.terminal.sendInput(ENTER);
		await proceeding;
		await waitForProgramStatus(tui, { state: "done", app });
	});

	it.each([
		["a review", "review", reviewWorkInput("review.uncommitted", "changes")],
		["a background subagent", "subagent", null],
	] as const)(
		"reports working while %s runs beside the conversation, then how it ended",
		async (_name, kind, input) => {
			const { tui, session } = await start(kind === "subagent" ? { subagents: [scout()] } : {});
			await waitForProgramStatus(tui, { state: "idle", app });

			const work = async (outcome: WorkExecution["outcome"]): Promise<void> => {
				const release = Promise.withResolvers<void>();
				const record = await session.work.start(kind, input, async () => {
					await release.promise;
					// No notice: a turn it wakes would report its own outcome.
					return { outcome, deliver: false };
				});
				await waitForProgramStatus(tui, { state: "working", app });
				release.resolve();
				await session.work.settled(record.workId);
			};
			await work("completed");
			await waitForProgramStatus(tui, { state: "done", app });
			await work("failed");
			await waitForProgramStatus(tui, { state: "error", app });
			await work("cancelled");
			await waitForProgramStatus(tui, { state: "idle", app });
		},
	);

	it("reports idle in the conversation the TUI moves to, not the outcome of the one it left", async () => {
		const { harness, tui, session } = await start({ responses: ["first reply"] });
		await session.prompt("first prompt");
		await waitForProgramStatus(tui, { state: "done", app });

		const ref = await harness.storeSession();
		expect(await tui.resume(ref)).toMatchObject({ cancelled: false });
		await waitForProgramStatus(tui, { state: "idle", app });
	});

	it("clears the status when the TUI quits", async () => {
		const { tui } = await start();
		await waitForProgramStatus(tui, { state: "idle", app });
		tui.mode.stop("resume-hint");
		await waitForProgramStatus(tui, undefined);
		expect(tui.terminal.programStatusEvents.at(-1)).toEqual({ type: "report", body: "state=clear" });
	});

	it("leaves error when the TUI exits on a fatal error", async () => {
		const { tui, access } = await start();
		await waitForProgramStatus(tui, { state: "idle", app });
		vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		await (access as unknown as FatalAccess).handleFatalRuntimeError("Volt lost its conversation", new Error("gone"));
		await waitForProgramStatus(tui, { state: "error", app });
		expect(process.exit).toHaveBeenCalledWith(1);
	});

	it("writes no program status when terminal.programStatus is off", async () => {
		const { tui, session } = await start({ globalSettings: { terminal: { programStatus: false } } });
		await session.prompt("hello");
		await waitForScreen(tui, "faux-1");
		tui.mode.stop("resume-hint");
		await tui.terminal.flush();
		expect(tui.terminal.programStatusEvents.filter((event) => event.type === "report")).toEqual([]);
	});
});

describe("a goal's alert and program status", () => {
	const app = "volt";
	const GOAL_WAITS = "GOAL · waiting · Escape stop";
	const GOAL_STOPPED = "GOAL · stopped · /goal resumes";

	async function startGoalTui(mode: "bell" | "notify", options: Parameters<typeof start>[0] = {}) {
		const started = await start({
			...options,
			globalSettings: { retry: { enabled: false }, ...options.globalSettings, terminal: { turnDoneAlert: mode } },
		});
		const { tui, session, harness } = started;
		await waitForProgramStatus(tui, { state: "idle", app });
		/** What each alert said, and how the goal was then. */
		const alerts: Array<{ goal: GoalStatus | undefined; text?: string }> = [];
		vi.spyOn(tui.terminal, "alert").mockImplementation(() => {
			alerts.push({ goal: session.planningState.goal?.status });
		});
		vi.spyOn(tui.terminal, "notify").mockImplementation((_title, text) => {
			alerts.push({ goal: session.planningState.goal?.status, text });
		});
		const directory = basename(harness.startup.cwd);
		return {
			...started,
			alerts,
			directory,
			/** Commit the goal as `status`, a new one when there is none: what ends it here is not what the test is about. */
			async setGoal(status: GoalStatus): Promise<void> {
				const goal = session.planningState.goal ?? {
					id: "goal-1",
					sessionId: "any-session",
					objective: "Complete the CSV export",
					items: [],
					assumptions: [],
					checks: 0,
				};
				await session.sessionWriter.appendPlanningState({ mode: "build", plan: null, goal: { ...goal, status } });
				await vi.waitFor(() => expect(tui.store.state.planning?.goal?.status).toBe(status));
			},
			/** Run a prompt after the goal. Its own alert comes after any the goal still had to give, and is told from them. */
			async promptAfterwards(): Promise<void> {
				const before = alerts.length;
				harness.faux.setResponses([fauxAssistantMessage("You are welcome")]);
				await session.prompt("Thanks");
				await vi.waitFor(() => expect(alerts.length).toBeGreaterThan(before));
				await waitForScreen(tui, "You are welcome");
			},
			/** The states reported from report `from` on, each run of equal ones once. */
			async reported(from = 0): Promise<string[]> {
				await tui.terminal.flush();
				return tui.terminal.programStatusEvents
					.slice(from)
					.flatMap((event) => (event.type === "report" ? (/state=(\w+)/.exec(event.body)?.[1] ?? []) : []))
					.filter((state, index, states) => state !== states[index - 1]);
			},
		};
	}

	it("rings once for a goal of five turns, when it ended between them, and is working until then", async () => {
		const { tui, harness, alerts, reported, promptAfterwards } = await startGoalTui("bell", {
			responses: Array.from({ length: 5 }, () => "Nothing changed"),
		});
		const from = tui.terminal.programStatusEvents.length;
		await tui.submit("/goal Complete the CSV export");
		await waitForScreen(
			tui,
			"GOAL · incomplete · /goal resumes",
			"goal · INCOMPLETE",
			"no progress in 5 turns in a row",
		);
		await waitForProgramStatus(tui, { state: "done", app });
		await vi.waitFor(() => expect(alerts).toHaveLength(1));
		expect(harness.faux.state.callCount).toBe(5);
		expect((await reported(from)).filter((state) => state !== "idle")).toEqual(["working", "done"]);

		await promptAfterwards();
		expect(alerts).toEqual([{ goal: "incomplete" }, { goal: "incomplete" }]);
	});

	it("says that a goal is complete once the turn it completed in ended, and nothing of it afterwards", async () => {
		const { tui, harness, alerts, directory, setGoal, promptAfterwards } = await startGoalTui("notify");
		const report = held("Here is the report");
		harness.faux.setResponses([report.step]);
		await tui.submit("/goal Complete the CSV export");
		await report.started;
		await setGoal("complete");
		await waitForScreen(tui, "ASK VOLT · BUILD");
		await waitForProgramStatus(tui, { state: "working", app });
		expect(alerts).toEqual([]);

		report.release();
		await vi.waitFor(() => expect(alerts).toHaveLength(1));
		await waitForProgramStatus(tui, { state: "done", app });
		await promptAfterwards();
		expect(alerts.map(({ text }) => text)).toEqual([
			`Goal complete · ${directory}`,
			`Finished responding · ${directory}`,
		]);
	});

	it("alerts for no turn of a goal that waits, and for its end even when an extension aborted the last one", async () => {
		const { tui, harness, session, alerts, directory, setGoal, promptAfterwards } = await startGoalTui("notify");
		await setGoal("active");
		await waitForScreen(tui, GOAL_WAITS);
		await waitForProgramStatus(tui, { state: "working", app });
		harness.faux.setResponses([
			fauxAssistantMessage("A turn that ends"),
			fauxAssistantMessage("", { stopReason: "aborted" }),
		]);
		await session.prompt("one");
		await session.prompt("two");
		await waitForScreen(tui, GOAL_WAITS, "A turn that ends");
		await waitForProgramStatus(tui, { state: "working", app });

		await setGoal("incomplete");
		await waitForProgramStatus(tui, { state: "done", app });
		await promptAfterwards();
		expect(alerts.map(({ text }) => text)).toEqual([
			`Goal incomplete · ${directory}`,
			`Finished responding · ${directory}`,
		]);
	});

	it.each<{ when: string; turn: "runs" | "ended"; retry?: true; committed?: true }>([
		{ when: "during its turn", turn: "runs" },
		{ when: "between its turns", turn: "ended" },
		{ when: "while a failed request waits to be retried", turn: "runs", retry: true },
		{ when: "so, with the stop recorded before the run ends", turn: "runs", retry: true, committed: true },
	])("alerts for no goal the user stopped $when, and reports idle", async ({ turn, retry, committed }) => {
		const { tui, harness, session, alerts, setGoal, promptAfterwards } = await startGoalTui("bell", {
			globalSettings: { retry: { enabled: retry === true, maxRetries: 3, baseDelayMs: 30_000 } },
		});
		const running = held("Never shown");
		if (turn === "ended") {
			await setGoal("active");
			harness.faux.setResponses([fauxAssistantMessage("A turn that ends")]);
			await session.prompt("one");
			await waitForScreen(tui, GOAL_WAITS, "A turn that ends");
		} else {
			harness.faux.setResponses([
				retry
					? fauxAssistantMessage("", {
							stopReason: "error",
							error: { kind: "overloaded", retryable: true, message: "overloaded_error" },
						})
					: running.step,
			]);
			await tui.submit("/goal Complete the CSV export");
			if (retry) await waitForScreen(tui, "Retrying (1/3) in");
			else await running.started;
		}
		if (committed) await setGoal("stopped");
		await waitForProgramStatus(tui, { state: "working", app });
		tui.terminal.sendInput(ESCAPE);
		running.release();
		await waitForScreen(tui, GOAL_STOPPED);
		await session.waitForIdle();
		await waitForProgramStatus(tui, { state: "idle", app });
		await promptAfterwards();
		expect(alerts).toHaveLength(1);
	});

	it("alerts for no goal whose last turn the user aborted after it was complete", async () => {
		const { tui, harness, session, alerts, setGoal, promptAfterwards } = await startGoalTui("bell");
		const report = held("Never shown");
		harness.faux.setResponses([report.step]);
		await tui.submit("/goal Complete the CSV export");
		await report.started;
		await setGoal("complete");
		tui.terminal.sendInput(ESCAPE);
		report.release();
		await session.waitForIdle();
		await waitForProgramStatus(tui, { state: "idle", app });
		await promptAfterwards();
		expect(alerts).toHaveLength(1);
	});
});

/** The window title (OSC 0) the terminal holds. */
async function waitForTitle(tui: TuiModeFixture, expected: string): Promise<void> {
	await vi.waitFor(
		async () => {
			await tui.terminal.flush();
			expect(tui.terminal.titles.at(-1)).toBe(expected);
		},
		{ timeout: 10_000 },
	);
}

describe("the TUI's terminal title", () => {
	it("marks a run working under the conversation's name, then a failed run, writing each title once", async () => {
		const { harness, tui, session } = await start({ globalSettings: { retry: { enabled: false } } });
		const directory = basename(harness.startup.cwd);
		await waitForTitle(tui, `○ ${directory}`);

		await tui.store.client.intent("set_session_name", { name: "Fix auth flow" });
		await waitForTitle(tui, `○ Fix auth flow · ${directory}`);

		const reply = held("finished the work ".repeat(50));
		harness.faux.setResponses([reply.step]);
		const run = session.prompt("work for a while");
		await reply.started;
		await waitForTitle(tui, `● Fix auth flow · ${directory}`);
		reply.release();
		await run;
		await waitForTitle(tui, `○ Fix auth flow · ${directory}`);

		harness.faux.setResponses([
			fauxAssistantMessage("", {
				stopReason: "error",
				error: { kind: "overloaded", retryable: false, message: "overloaded_error" },
			}),
		]);
		await session.prompt("fail now");
		await waitForTitle(tui, `✗ Fix auth flow · ${directory}`);

		// Each store change recomputes the title; only a changed one reaches the terminal.
		const titles = tui.terminal.titles;
		expect(titles.filter((title, index) => index > 0 && title === titles[index - 1])).toEqual([]);
	});

	it("says what a running review reviews, and what an approval waits on", async () => {
		const { harness, tui, session } = await start();
		const directory = basename(harness.startup.cwd);
		await waitForTitle(tui, `○ ${directory}`);

		const release = Promise.withResolvers<void>();
		const record = await session.work.start("review", reviewWorkInput("review.pr", "PR #482"), async () => {
			await release.promise;
			return { outcome: "completed", deliver: false };
		});
		await waitForTitle(tui, `● Reviewing PR #482 · ${directory}`);
		release.resolve();
		await session.work.settled(record.workId);
		await waitForTitle(tui, `○ ${directory}`);

		const approval = session.hostActions.run({ action: "test.action", title: "Approve the action?" }, async () => ({
			outcome: "completed",
		}));
		await waitForScreen(tui, "Approve the action?");
		await waitForTitle(tui, `? Needs approval · ${directory}`);
		tui.terminal.sendInput(ENTER);
		await approval;
		await waitForTitle(tui, `○ ${directory}`);
	});

	it("keeps terminal controls in a conversation's name out of the title sequence", async () => {
		const { harness, tui } = await start();
		const directory = basename(harness.startup.cwd);
		await waitForTitle(tui, `○ ${directory}`);

		await tui.store.client.intent("set_session_name", { name: "Fix\x07\x1b]0;injected\x07 auth\nflow" });
		await waitForTitle(tui, `○ Fix auth flow · ${directory}`);
		expect(tui.terminal.titles.filter((title) => title.includes("injected"))).toEqual([]);
	});
});

/** The OSC 9;4 progress state the terminal shows. */
async function waitForTerminalProgress(tui: TuiModeFixture, expected: TerminalProgress | undefined): Promise<void> {
	await vi.waitFor(async () => expect(await tui.terminal.terminalProgress()).toBe(expected), { timeout: 10_000 });
}

describe("the TUI's terminal progress (OSC 9;4)", () => {
	const progressOn = { terminal: { showTerminalProgress: true } };
	const failure = () =>
		fauxAssistantMessage("", {
			stopReason: "error",
			error: { kind: "overloaded", retryable: false, message: "overloaded_error" },
		});

	it("shows indeterminate through a run and clears once it finishes", async () => {
		const { harness, tui, session } = await start({ globalSettings: progressOn });
		const reply = held("finished the work");
		harness.faux.setResponses([reply.step]);
		const run = session.prompt("work for a while");
		await reply.started;
		await waitForTerminalProgress(tui, "indeterminate");

		reply.release();
		await run;
		await waitForTerminalProgress(tui, undefined);
		expect(tui.terminal.terminalProgressEvents.at(-1)).toBe("0;");
	});

	it("clears after an interrupt, shows error after a failed turn, and indeterminate for the next run", async () => {
		const { harness, tui, session } = await start({ globalSettings: { retry: { enabled: false }, ...progressOn } });
		const interrupted = held("never shown");
		harness.faux.setResponses([interrupted.step]);
		const run = session.prompt("work for a while");
		await interrupted.started;
		await waitForTerminalProgress(tui, "indeterminate");
		tui.terminal.sendInput(ESCAPE);
		interrupted.release();
		await run;
		await waitForTerminalProgress(tui, undefined);

		harness.faux.setResponses([failure()]);
		await session.prompt("fail now");
		await waitForTerminalProgress(tui, "error");

		const next = held("recovered");
		harness.faux.setResponses([next.step]);
		const retry = session.prompt("try again");
		await next.started;
		await waitForTerminalProgress(tui, "indeterminate");
		next.release();
		await retry;
		await waitForTerminalProgress(tui, undefined);
	});

	it("shows paused while request_user_input asks or an approval waits", async () => {
		const { harness, tui, session } = await start({ globalSettings: progressOn });
		const question = {
			questions: [
				{
					id: "scope",
					header: "Scope",
					question: "Which clients should this cover?",
					options: [
						{ label: "CLI first", description: "Keep the first change focused." },
						{ label: "All clients", description: "Include phone and RPC." },
					],
				},
			],
		};
		harness.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("request_user_input", question), { stopReason: "toolUse" }),
			fauxAssistantMessage("Proceeding with CLI first."),
		]);
		const run = session.prompt("Ask me something");
		await waitForScreen(tui, "Which clients should this cover?");
		await waitForTerminalProgress(tui, "paused");
		const paused = tui.terminal.terminalProgressEvents.length;
		tui.terminal.sendInput(ENTER);
		await run;
		await waitForTerminalProgress(tui, undefined);
		expect(tui.terminal.terminalProgressEvents.slice(paused), "the answered run works again").toContain("3");

		const approval = harness.startup.session.hostActions.run(
			{ action: "test.action", title: "Approve the action?" },
			async () => ({ outcome: "completed" }),
		);
		await waitForScreen(tui, "Approve the action?");
		await waitForTerminalProgress(tui, "paused");
		tui.terminal.sendInput(ENTER);
		await approval;
		await waitForTerminalProgress(tui, undefined);
	});

	it("clears the bar when the TUI quits, even after a failed turn", async () => {
		const { harness, tui, session } = await start({ globalSettings: { retry: { enabled: false }, ...progressOn } });
		harness.faux.setResponses([failure()]);
		await session.prompt("fail now");
		await waitForTerminalProgress(tui, "error");

		tui.mode.stop("resume-hint");
		await waitForTerminalProgress(tui, undefined);
		expect(tui.terminal.terminalProgressEvents.at(-1)).toBe("0;");
	});

	it("writes no progress when terminal.showTerminalProgress is off", async () => {
		const { tui, session } = await start();
		await session.prompt("hello");
		await waitForScreen(tui, "faux-1");
		tui.mode.stop("resume-hint");
		await tui.terminal.flush();
		expect(tui.terminal.terminalProgressEvents).toEqual([]);
	});

	it("clears the bar when the setting is turned off during a run", async () => {
		const { harness, tui, session } = await start({ globalSettings: progressOn });
		const reply = held("finished the work");
		harness.faux.setResponses([reply.step]);
		const run = session.prompt("work for a while");
		await reply.started;
		await waitForTerminalProgress(tui, "indeterminate");

		// (A space would change the highlighted setting: the search is typed without one.)
		void tui.submit("/settings");
		await waitForScreen(tui, "Personality");
		tui.terminal.sendInput("Terminalprogress");
		await waitForScreen(tui, "Terminal progress");
		tui.terminal.sendInput(ENTER);
		await waitForTerminalProgress(tui, undefined);
		expect(tui.terminal.terminalProgressEvents.at(-1)).toBe("0;");
		tui.terminal.sendInput(ESCAPE);

		reply.release();
		await run;
		expect(tui.terminal.terminalProgressEvents.at(-1)).toBe("0;");
	});
});

/** An OSC 7577 report the terminal received, its mac verified: the command and directory, or a clear. */
type ResumeReport = { readonly argv: string[]; readonly cwd: string } | { readonly clear: true };

/** The OSC 7577 reports the terminal received so far, each mac verified against `token`. */
async function resumeReports(tui: TuiModeFixture, token: string): Promise<ResumeReport[]> {
	await tui.terminal.flush();
	return tui.terminal.programResumeReports.map((body) => {
		const separator = body.lastIndexOf(":mac=");
		const mac = createHash("sha256")
			.update(`${body.slice(0, separator)}:${token}`)
			.digest("hex");
		expect(body.slice(separator + ":mac=".length)).toBe(mac);
		const fields = new Map(
			body
				.slice(0, separator)
				.split(":")
				.map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)] as const),
		);
		const decode = (value: string) => Buffer.from(value, "base64").toString("utf8");
		if (fields.get("clear") === "1") return { clear: true };
		return { argv: (fields.get("argv") ?? "").split(",").map(decode), cwd: decode(fields.get("cwd") ?? "") };
	});
}

async function waitForResumeReport(tui: TuiModeFixture, token: string, expected: ResumeReport): Promise<void> {
	await vi.waitFor(async () => expect((await resumeReports(tui, token)).at(-1)).toEqual(expected), {
		timeout: 10_000,
	});
}

describe("the TUI's program resume (OSC 7577)", () => {
	const token = "resume-token-for-tests-0123";

	it("reports the conversation's resume command once it shows, and stopping leaves it", async () => {
		const { harness, tui } = await start({ programResumeToken: token });
		await waitForResumeReport(tui, token, {
			argv: [APP_NAME, "--session", harness.startup.session.sessionId],
			cwd: harness.startup.cwd,
		});

		// Stopping without a quit (a signal, a fatal error) leaves the record for the terminal to resume.
		const reported = tui.terminal.programResumeReports.length;
		tui.mode.stop("resume-hint");
		await tui.terminal.flush();
		expect(tui.terminal.programResumeReports.length).toBe(reported);
	});

	it("reports the conversation the TUI moves to", async () => {
		const { harness, tui } = await start({ programResumeToken: token });
		await waitForResumeReport(tui, token, {
			argv: [APP_NAME, "--session", harness.startup.session.sessionId],
			cwd: harness.startup.cwd,
		});

		const ref = await harness.storeSession();
		expect(await tui.resume(ref)).toMatchObject({ cancelled: false });
		await waitForResumeReport(tui, token, { argv: [APP_NAME, "--session", ref.sessionId], cwd: harness.startup.cwd });
	});

	it("names the profile the conversation switches to", async () => {
		const { harness, tui } = await start({ programResumeToken: token });
		const id = harness.startup.session.sessionId;
		await waitForResumeReport(tui, token, { argv: [APP_NAME, "--session", id], cwd: harness.startup.cwd });

		await tui.store.client.intent("set_profile", { name: "work", create: true });
		await waitForResumeReport(tui, token, {
			argv: [APP_NAME, "--profile", "work", "--session", id],
			cwd: harness.startup.cwd,
		});
	});

	it("reports nothing without the terminal's token", async () => {
		const { tui } = await start();
		await waitForProgramStatus(tui, { state: "idle", app: "volt" });
		await waitForScreen(tui, "faux-1");
		expect(tui.terminal.programResumeReports).toEqual([]);
	});
});

describe("the TUI's working directory (OSC 7)", () => {
	/** The local path each OSC 7 report names; every report names this host. */
	function reportedPaths(tui: TuiModeFixture): string[] {
		const prefix = `file://${hostname()}/`;
		return tui.terminal.workingDirectoryReports.map((href) => {
			expect(href.startsWith(prefix)).toBe(true);
			return fileURLToPath(`file:///${href.slice(prefix.length)}`);
		});
	}

	it("reports the conversation's directory once it shows, and the process's own as it stops", async () => {
		const { harness, tui } = await start();
		await vi.waitFor(() => expect(reportedPaths(tui)).toEqual([harness.startup.cwd]), { timeout: 10_000 });

		tui.mode.stop("resume-hint");
		await tui.terminal.flush();
		expect(reportedPaths(tui)).toEqual([harness.startup.cwd, process.cwd()]);
	});

	it("follows the agent's worktree moves in the footer, the terminal title, and the report", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "volt-tui-wt-")));
		try {
			const home = join(root, "repo");
			const worktree = join(root, "repo-feature");
			mkdirSync(home);
			const git = (...args: string[]) => execFileSync("git", args, { cwd: home, stdio: "ignore" });
			git("init", "-q", "-b", "main");
			writeFileSync(join(home, "README.md"), "home\n");
			git("add", ".");
			git("-c", "user.name=Volt Test", "-c", "user.email=test@volt.invalid", "commit", "-q", "-m", "init");
			git("worktree", "add", "-q", "-b", "feature", worktree);
			// The footer names directories under the home directory with `~`.
			vi.stubEnv("HOME", root);
			vi.stubEnv("USERPROFILE", root);

			const { harness, tui } = await start({ startup: { cwd: home } });
			const titles: string[] = [];
			const setTitle = tui.terminal.setTitle.bind(tui.terminal);
			vi.spyOn(tui.terminal, "setTitle").mockImplementation((title) => {
				titles.push(title);
				setTitle(title);
			});
			await vi.waitFor(() => expect(reportedPaths(tui)).toEqual([home]), { timeout: 10_000 });
			await waitForScreen(tui, "~/repo");

			const move = async (args: { action: "enter" | "exit"; path?: string }) => {
				harness.faux.setResponses([
					fauxAssistantMessage(fauxToolCall("worktree", args), { stopReason: "toolUse" }),
					fauxAssistantMessage("moved"),
				]);
				await harness.startup.session.prompt("move");
			};

			await move({ action: "enter", path: worktree });
			await vi.waitFor(() => expect(reportedPaths(tui).at(-1)).toBe(worktree), { timeout: 10_000 });
			await waitForScreen(tui, "~/repo-feature (worktree of ~/repo)");
			expect(titles.at(-1)).toMatch(/ repo-feature$/);

			await move({ action: "exit" });
			await vi.waitFor(() => expect(reportedPaths(tui).at(-1)).toBe(home), { timeout: 10_000 });
			await waitForScreenWithout(tui, "worktree of");
			expect(titles.at(-1)).toMatch(/ repo$/);
		} finally {
			// The session still runs in `home`. Close it first: Windows cannot remove a directory in use.
			for (const harness of harnesses.splice(0)) await harness.cleanup();
			rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	it("reports nothing when terminal.reportWorkingDirectory is off", async () => {
		const { tui } = await start({ globalSettings: { terminal: { reportWorkingDirectory: false } } });
		await waitForScreen(tui, "faux-1");
		tui.mode.stop("resume-hint");
		await tui.terminal.flush();
		expect(tui.terminal.workingDirectoryReports).toEqual([]);
	});

	it("follows terminal.reportWorkingDirectory into a project whose settings turn it off", async () => {
		const { harness, tui } = await start();
		await vi.waitFor(() => expect(reportedPaths(tui)).toEqual([harness.startup.cwd]), { timeout: 10_000 });

		const other = mkdtempSync(join(tmpdir(), "volt-tui-osc7-"));
		try {
			mkdirSync(join(other, ".volt"));
			writeFileSync(
				join(other, ".volt", "settings.json"),
				JSON.stringify({ terminal: { reportWorkingDirectory: false } }),
			);
			const manager = await SessionManager.create(other, harness.sessionDir);
			await manager.logWriter.appendSessionInfo("there");
			const ref = manager.getSessionRef();
			if (!ref) throw new Error("The session is not stored");
			await manager.closePersistence();
			expect(await tui.resume(ref)).toMatchObject({ cancelled: false });

			// Off there: the process's own directory stands in place of a report.
			await vi.waitFor(() => expect(reportedPaths(tui).at(-1)).toBe(process.cwd()), { timeout: 10_000 });
		} finally {
			rmSync(other, { recursive: true, force: true });
		}
	});
});
