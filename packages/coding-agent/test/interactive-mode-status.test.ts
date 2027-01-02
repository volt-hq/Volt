import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import * as path from "node:path";
import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import type { Resources } from "@hansjm10/volt-protocol";
import { type Component, createRenderFrame, type RenderFrame, type TuiMode } from "@hansjm10/volt-tui";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import type { PlanningState } from "../src/core/planning.ts";
import { getCurrentThemeName, initTheme } from "../src/core/theme/runtime.ts";
import type { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import type { PlanInspectorComponent } from "../src/modes/interactive/components/plan-inspector.ts";
import type { PlanDetailsComponent } from "../src/modes/interactive/components/plan-status.ts";
import { formatLoadedResources } from "../src/modes/interactive/interactive-mode.ts";
import {
	choose,
	createTuiHarness,
	renderedScreen,
	type TuiHarness,
	type TuiModeFixture,
	waitForScreen,
} from "./suite/tui-harness.ts";

interface ModeControl {
	renderer: { getFocusedComponent(): Component | null };
	defaultEditor: CustomEditor;
	planDetails: PlanDetailsComponent | undefined;
	planInspector: PlanInspectorComponent;
	handlePlanDetailsAction(action: "close" | "discard"): Promise<void>;
}

const ALT_P = "\x1bp";
const ESCAPE = "\x1b";
const CTRL_O = "\x0f";
const CTRL_T = "\x14";
const KITTY_ALT_P_PRESS = "\x1b[112;3u";
const KITTY_ALT_P_RELEASE = "\x1b[112;3:3u";
const KITTY_CTRL_SHIFT_F = "\x1b[102;6u";

const harnesses: TuiHarness[] = [];

afterEach(async () => {
	vi.useRealTimers();
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	vi.restoreAllMocks();
});

function normalizeAnsi(text: string): string {
	return text
		.replace(/\u001b\[[0-9;]*m/g, "")
		.replace(/\\/g, "/")
		.split("\n")
		.map((line) => line.replace(/\s+$/g, ""))
		.join("\n")
		.trim();
}

function controlOf(tui: TuiModeFixture): ModeControl {
	return tui.mode as unknown as ModeControl;
}

async function seedPlan(
	harness: TuiHarness,
	phase: "draft" | "ready" | "active" | "completed" | "handed_off",
	id = "plan-1",
): Promise<void> {
	const session = harness.startup.session;
	const state: PlanningState = {
		mode: phase === "draft" || phase === "ready" ? "plan" : "build",
		plan: {
			id,
			revision: 7,
			phase,
			title: "Test plan",
			summary: "Summary",
			steps: [
				{
					id: "step-1",
					text: "First step",
					status: phase === "completed" ? "completed" : phase === "active" ? "in_progress" : "pending",
				},
			],
			...(phase === "active" || phase === "completed" || phase === "handed_off"
				? {
						execution: {
							id: "exec-1",
							approvedRevision: 7,
							strategy: "retain_context",
							sourceSessionId: session.sessionId,
							targetSessionId: session.sessionId,
						},
					}
				: {}),
		},
	};
	await session.sessionWriter.appendPlanningState(state);
}

async function startPlanMode(
	options: {
		phase?: "draft" | "ready" | "active" | "completed" | "handed_off";
		tuiMode?: TuiMode;
		columns?: number;
		rows?: number;
		keybindings?: Record<string, string>;
	} = {},
): Promise<{ harness: TuiHarness; tui: TuiModeFixture; control: ModeControl }> {
	const harness = await createTuiHarness({ globalSettings: { theme: "dark", quietStartup: true } });
	harnesses.push(harness);
	if (options.keybindings) {
		writeFileSync(path.join(harness.tempDir, "keybindings.json"), JSON.stringify(options.keybindings));
	}
	if (options.phase) {
		await seedPlan(harness, options.phase);
	}
	const tui = await harness.startMode({
		tuiMode: options.tuiMode ?? "regular",
		columns: options.columns ?? 160,
		rows: options.rows ?? 36,
	});
	if (options.phase) {
		await vi.waitFor(() => expect(tui.store.state.planning?.plan?.phase).toBe(options.phase), { timeout: 5_000 });
		await renderedScreen(tui);
	}
	return { harness, tui, control: controlOf(tui) };
}

describe("InteractiveMode status messages", () => {
	test("coalesces back-to-back status lines and appends a new one after chat output", async () => {
		const harness = await createTuiHarness({
			globalSettings: { theme: "dark", quietStartup: true },
			responses: ["first reply"],
		});
		harnesses.push(harness);
		const tui = await harness.startMode({ columns: 100, rows: 30 });

		await tui.submit("/plan-close");
		await waitForScreen(tui, "No plan to close");

		tui.terminal.sendInput(CTRL_T);
		const afterCoalesce = await waitForScreen(tui, "Thinking blocks: hidden");
		expect(afterCoalesce).not.toContain("No plan to close");

		await tui.submit("hello");
		await waitForScreen(tui, "first reply");

		await tui.submit("/plan-close");
		const afterMessage = await waitForScreen(tui, "first reply", "No plan to close");
		expect(afterMessage).toContain("Thinking blocks: hidden");
	});
});

describe("InteractiveMode work summary", () => {
	const startTime = Date.UTC(2026, 8, 23, 20, 26, 48);

	test("records work duration and finish time after a minute idle", async () => {
		const harness = await createTuiHarness({ globalSettings: { theme: "dark", quietStartup: true } });
		harnesses.push(harness);
		const tui = await harness.startMode({ columns: 100, rows: 30 });

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: startTime });
		harness.faux.setResponses([
			() => {
				vi.setSystemTime(startTime + 192_000);
				return fauxAssistantMessage("done work");
			},
		]);

		await tui.submit("run task");
		await harness.startup.session.waitForIdle();
		await tui.store.client.caughtUp();
		await vi.advanceTimersByTimeAsync(100);
		expect(tui.screen()).toContain("done work");

		await vi.advanceTimersByTimeAsync(59_899);
		expect(tui.screen()).not.toContain("Worked for");

		await vi.advanceTimersByTimeAsync(1);
		tui.ui.requestRender();
		await vi.advanceTimersByTimeAsync(50);
		const doneAt = new Date(startTime + 192_000).toLocaleTimeString(undefined, {
			hour: "numeric",
			minute: "2-digit",
		});
		expect(tui.screen()).toContain(`Worked for 3m 12s · done ${doneAt}`);
	});

	test("skips aborted runs and runs superseded by new work", async () => {
		const harness = await createTuiHarness({ globalSettings: { theme: "dark", quietStartup: true } });
		harnesses.push(harness);
		const tui = await harness.startMode({ columns: 100, rows: 30 });

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: startTime });
		const secondGate = Promise.withResolvers<void>();
		const secondStarted = Promise.withResolvers<void>();
		harness.faux.setResponses([
			() => {
				vi.setSystemTime(startTime + 5_000);
				return fauxAssistantMessage("first reply");
			},
			async () => {
				secondStarted.resolve();
				await secondGate.promise;
				return fauxAssistantMessage("second reply");
			},
		]);

		await tui.submit("first");
		await harness.startup.session.waitForIdle();
		await tui.store.client.caughtUp();

		// Start a second run after 30s (superseding the first summary) and abort it with Escape.
		await vi.advanceTimersByTimeAsync(30_000);
		const secondRun = tui.submit("second");
		await secondStarted.promise;
		await tui.store.client.caughtUp();
		tui.terminal.sendInput(ESCAPE);
		secondGate.resolve();
		await secondRun;
		await harness.startup.session.waitForIdle();
		await tui.store.client.caughtUp();

		await vi.advanceTimersByTimeAsync(120_000);
		tui.ui.requestRender();
		await vi.advanceTimersByTimeAsync(50);
		expect(tui.screen()).not.toContain("Worked for");
	});
});

describe("InteractiveMode tool and resource expansion", () => {
	test("toggles resource listing expansion with Ctrl+O", async () => {
		const harness = await createTuiHarness({ globalSettings: { theme: "dark", quietStartup: false } });
		harnesses.push(harness);
		const tui = await harness.startMode({ columns: 120, rows: 30 });

		const collapsed = await waitForScreen(tui, "RESOURCES  1 extension");
		expect(collapsed).not.toContain("EXTENSIONS");

		tui.terminal.sendInput(CTRL_O);
		await waitForScreen(tui, "EXTENSIONS");

		tui.terminal.sendInput(CTRL_O);
		const recollapsed = await waitForScreen(tui, "RESOURCES  1 extension");
		expect(recollapsed).not.toContain("EXTENSIONS");
	});
});

describe("InteractiveMode themes extensions ask for", () => {
	test("shows the theme without saving it, and keeps it across a new session", async () => {
		const harness = await createTuiHarness({
			globalSettings: { theme: "dark", quietStartup: true },
			extension: (volt) => {
				volt.registerCommand("set-ext-theme", {
					handler: async (args, ctx) => {
						ctx.ui.setTheme(args.trim());
					},
				});
			},
		});
		harnesses.push(harness);
		const tui = await harness.startMode({ columns: 100, rows: 30 });
		expect(getCurrentThemeName()).toBe("dark");

		await tui.submit("/set-ext-theme light");
		await vi.waitFor(() => expect(getCurrentThemeName()).toBe("light"), { timeout: 5_000 });
		const saved = JSON.parse(readFileSync(path.join(harness.tempDir, "settings.json"), "utf8")) as {
			theme?: string;
		};
		expect(saved.theme).toBe("dark");

		const other = await harness.storeSession("other");
		expect(await tui.resume(other)).toMatchObject({ cancelled: false });
		expect(getCurrentThemeName()).toBe("light");
	});

	test("keeps a theme the user picked in this TUI", async () => {
		const harness = await createTuiHarness({
			globalSettings: { theme: "dark", quietStartup: true },
			extension: (volt) => {
				volt.registerCommand("set-ext-theme", {
					handler: async (args, ctx) => {
						ctx.ui.setTheme(args.trim());
					},
				});
			},
		});
		harnesses.push(harness);
		const tui = await harness.startMode({ columns: 100, rows: 30 });

		await tui.submit("/settings");
		await waitForScreen(tui, "Auto-compact");
		tui.terminal.sendInput("Theme");
		await waitForScreen(tui, "Theme");
		tui.terminal.sendInput("\r");
		await choose(tui, "dark");
		tui.terminal.sendInput(ESCAPE);
		await waitForScreen(tui, "ASK VOLT");

		await tui.submit("/set-ext-theme light");
		await renderedScreen(tui);
		expect(getCurrentThemeName()).toBe("dark");
	});

	test("keeps the current theme for a theme the TUI does not have", async () => {
		const harness = await createTuiHarness({
			globalSettings: { theme: "light", quietStartup: true },
			extension: (volt) => {
				volt.registerCommand("set-ext-theme", {
					handler: async (args, ctx) => {
						ctx.ui.setTheme(args.trim());
					},
				});
			},
		});
		harnesses.push(harness);
		const tui = await harness.startMode({ columns: 100, rows: 30 });
		expect(getCurrentThemeName()).toBe("light");

		await tui.submit("/set-ext-theme __missing_theme__");
		await renderedScreen(tui);
		expect(getCurrentThemeName()).toBe("light");
	});
});

describe("InteractiveMode plan pane integration", () => {
	test("routes a customized pane key before editor input", async () => {
		const { tui, control } = await startPlanMode({
			phase: "active",
			keybindings: { "app.plan.togglePane": "alt+x" },
		});

		tui.terminal.sendInput("\x1bx");
		await renderedScreen(tui);
		expect(control.renderer.getFocusedComponent()).toBe(control.planInspector);
		expect(control.defaultEditor.getText()).toBe("");
	});

	test("handles a Kitty pane shortcut without retriggering on release", async () => {
		const { tui, control } = await startPlanMode({ phase: "active" });

		tui.terminal.sendInput(KITTY_ALT_P_PRESS);
		await renderedScreen(tui);
		expect(control.renderer.getFocusedComponent()).toBe(control.planInspector);

		tui.terminal.sendInput(KITTY_ALT_P_RELEASE);
		await renderedScreen(tui);
		expect(control.renderer.getFocusedComponent()).toBe(control.planInspector);
		expect(control.defaultEditor.getText()).toBe("");
	});

	test("leaves the pane shortcut and ready autofocus with a focused overlay", async () => {
		const { harness, tui, control } = await startPlanMode({ phase: "draft" });
		const overlayInputs: string[] = [];
		const overlay: Component & { focused: boolean } = {
			focused: false,
			handleInput: (data) => overlayInputs.push(data),
			render: (): RenderFrame => createRenderFrame(["CAPTURING_OVERLAY"]),
			invalidate: () => {},
		};
		const handle = tui.ui.showOverlay(overlay);
		await renderedScreen(tui);

		tui.terminal.sendInput(ALT_P);
		await renderedScreen(tui);
		expect(overlayInputs).toEqual([ALT_P]);
		expect(control.renderer.getFocusedComponent()).toBe(overlay);

		await seedPlan(harness, "ready");
		await vi.waitFor(() => expect(tui.store.state.planning?.plan?.phase).toBe("ready"), { timeout: 5_000 });
		await renderedScreen(tui);
		expect(overlay.focused).toBe(true);
		expect(control.renderer.getFocusedComponent()).toBe(overlay);

		tui.terminal.sendInput("\r");
		await renderedScreen(tui);
		expect(overlayInputs).toEqual([ALT_P, "\r"]);
		handle.hide();
	});

	test("does not steal focus from a dedicated view when a ready plan arrives", async () => {
		const { harness, tui, control } = await startPlanMode({ phase: "draft" });
		await tui.submit("/settings");
		await waitForScreen(tui, "Auto-compact");
		const settingsFocus = control.renderer.getFocusedComponent();

		await seedPlan(harness, "ready");
		await vi.waitFor(() => expect(tui.store.state.planning?.plan?.phase).toBe("ready"), { timeout: 5_000 });
		await renderedScreen(tui);
		expect(control.renderer.getFocusedComponent()).toBe(settingsFocus);
		expect(control.renderer.getFocusedComponent()).not.toBe(control.planInspector);
	});

	test("restores search focus to the inspector when a resize replaces compact Plan Details", async () => {
		const { tui, control } = await startPlanMode({ phase: "active", tuiMode: "fullscreen", columns: 100, rows: 30 });
		tui.terminal.sendInput(ALT_P);
		await waitForScreen(tui, "── ⠭⠭ PLAN · EXECUTING ─");
		expect(control.renderer.getFocusedComponent()).toBe(control.planDetails);

		tui.terminal.sendInput(KITTY_CTRL_SHIFT_F);
		await waitForScreen(tui, "Find transcript");
		expect(control.renderer.getFocusedComponent()).not.toBe(control.planDetails);

		tui.terminal.resize(160, 30);
		await vi.waitFor(() => expect(control.planDetails).toBeUndefined(), { timeout: 5_000 });
		expect(control.renderer.getFocusedComponent()).not.toBe(control.planInspector);

		tui.terminal.sendInput(ESCAPE);
		await renderedScreen(tui);
		expect(control.renderer.getFocusedComponent()).toBe(control.planInspector);
	});

	test("retargets overlay restoration when wide resize replaces compact Plan Details", async () => {
		const { tui, control } = await startPlanMode({ phase: "active", tuiMode: "regular", columns: 100, rows: 30 });
		tui.terminal.sendInput(ALT_P);
		await waitForScreen(tui, "── ⠭⠭ PLAN · EXECUTING ─");
		expect(control.renderer.getFocusedComponent()).toBe(control.planDetails);

		const overlay: Component & { focused: boolean } = {
			focused: false,
			render: () => createRenderFrame(["OVERLAY"]),
			invalidate: () => {},
		};
		const overlayHandle = tui.ui.showOverlay(overlay);
		await renderedScreen(tui);
		expect(overlay.focused).toBe(true);

		tui.terminal.resize(160, 30);
		await vi.waitFor(() => expect(control.planDetails).toBeUndefined(), { timeout: 5_000 });
		expect(overlay.focused).toBe(true);

		overlayHandle.hide();
		await renderedScreen(tui);
		expect(control.renderer.getFocusedComponent()).toBe(control.planInspector);
	});

	test("restores search focus to the editor when a resize hides the selected inspector", async () => {
		const { tui, control } = await startPlanMode({ phase: "active", tuiMode: "fullscreen", columns: 160, rows: 30 });
		tui.terminal.sendInput(ALT_P);
		await renderedScreen(tui);
		expect(control.renderer.getFocusedComponent()).toBe(control.planInspector);

		tui.terminal.sendInput(KITTY_CTRL_SHIFT_F);
		await waitForScreen(tui, "Find transcript");

		tui.terminal.resize(100, 30);
		await renderedScreen(tui);
		expect(control.planDetails).toBeUndefined();

		tui.terminal.sendInput(ESCAPE);
		await renderedScreen(tui);
		expect(control.renderer.getFocusedComponent()).toBe(control.defaultEditor);
		tui.terminal.sendInput("x");
		expect(control.defaultEditor.getText()).toBe("x");
	});

	test("keeps search active while a compact ready plan replaces the inspector", async () => {
		const { tui, control } = await startPlanMode({ phase: "ready", tuiMode: "fullscreen", columns: 160, rows: 30 });
		expect(control.renderer.getFocusedComponent()).toBe(control.planInspector);

		tui.terminal.sendInput(KITTY_CTRL_SHIFT_F);
		await waitForScreen(tui, "Find transcript");

		tui.terminal.resize(100, 30);
		await vi.waitFor(() => expect(control.planDetails).toBeDefined(), { timeout: 5_000 });
		expect(control.renderer.getFocusedComponent()).not.toBe(control.planDetails);

		tui.terminal.sendInput("find");
		await waitForScreen(tui, "Find transcript", "find");

		tui.terminal.sendInput(ESCAPE);
		await renderedScreen(tui);
		expect(control.renderer.getFocusedComponent()).toBe(control.planDetails);
	});
});

describe("InteractiveMode plan closing", () => {
	test.each(["completed", "handed_off"] as const)("discards %s plans cleanly via /plan-close", async (phase) => {
		const { harness, tui } = await startPlanMode({ phase });

		await tui.submit("/plan-close");
		await waitForScreen(tui, "Plan closed");
		await vi.waitFor(() => expect(harness.startup.session.planningState.plan).toBeNull(), { timeout: 5_000 });
	});

	test("refuses discarding a draft when the draft or conversation changed while confirming", async () => {
		// Case 1: draft revision changes while confirmation is open.
		const changed = await startPlanMode({ phase: "draft" });
		const closingChanged = changed.tui.submit("/plan-close");
		await waitForScreen(changed.tui, "Discard Draft");
		await changed.harness.startup.session.sessionWriter.appendPlanningState({
			mode: "plan",
			plan: {
				id: "plan-1",
				revision: 8,
				phase: "draft",
				title: "Updated plan",
				summary: "Summary",
				steps: [{ id: "step-1", text: "First step", status: "pending" }],
			},
		});
		await vi.waitFor(() => expect(changed.tui.store.state.planning?.plan?.revision).toBe(8), { timeout: 5_000 });
		await choose(changed.tui, "Discard Draft");
		await closingChanged;
		await waitForScreen(changed.tui, "The conversation or draft changed");
		expect(changed.harness.startup.session.planningState.plan?.revision).toBe(8);

		// Case 2: switching conversations while confirmation is open cancels without discarding.
		const switched = await startPlanMode({ phase: "draft" });
		const other = await switched.harness.storeSession("other");
		const closingSwitched = switched.tui.submit("/plan-close");
		await waitForScreen(switched.tui, "Discard Draft");
		await switched.tui.resume(other);
		await closingSwitched;
		expect(switched.harness.startup.session.planningState.plan?.phase).toBe("draft");
	});

	test("refuses ready, active, streaming, and missing plans without discarding", async () => {
		const empty = await startPlanMode();
		await empty.tui.submit("/plan-close");
		await waitForScreen(empty.tui, "No plan to close");

		const ready = await startPlanMode({ phase: "ready" });
		await ready.tui.submit("/plan-close");
		await waitForScreen(ready.tui, "Execute Plan or Change Plan");
		expect(ready.harness.startup.session.planningState.plan?.phase).toBe("ready");

		const active = await startPlanMode({ phase: "active" });
		await active.tui.submit("/plan-close");
		await waitForScreen(active.tui, "returns it to draft");
		expect(active.harness.startup.session.planningState.plan?.phase).toBe("active");

		const streaming = await startPlanMode({ phase: "completed" });
		const gate = Promise.withResolvers<void>();
		streaming.harness.faux.setResponses([
			async () => {
				await gate.promise;
				return fauxAssistantMessage("done");
			},
		]);
		void streaming.tui.submit("hold turn");
		await vi.waitFor(() => expect(streaming.tui.store.phase?.busy).toBe(true), { timeout: 5_000 });
		await streaming.tui.submit("/plan-close");
		await waitForScreen(streaming.tui, "Wait for the current run to finish");
		expect(streaming.harness.startup.session.planningState.plan?.phase).toBe("completed");
		gate.resolve();
		await vi.waitFor(() => expect(streaming.tui.store.phase?.busy).toBe(false), { timeout: 5_000 });
	});

	test("names configured keys in unfinished-plan warnings", async () => {
		const keybindings = { "app.mode.toggle": "alt+m", "app.plan.togglePane": "alt+x" };

		const active = await startPlanMode({ phase: "active", keybindings });
		await active.tui.submit("/plan-close");
		await vi.waitFor(async () => expect(await renderedScreen(active.tui)).toMatch(/(alt|option)\+m/), {
			timeout: 5_000,
		});

		const ready = await startPlanMode({ phase: "ready", keybindings });
		await ready.tui.submit("/plan-close");
		await vi.waitFor(async () => expect(await renderedScreen(ready.tui)).toMatch(/(alt|option)\+x/), {
			timeout: 5_000,
		});
	});

	test("reports discard failures as errors", async () => {
		const { tui } = await startPlanMode({ phase: "completed" });
		vi.spyOn(tui.store.client, "intent").mockRejectedValueOnce(new Error("Plan revision is stale"));

		await tui.submit("/plan-close");
		const screen = await waitForScreen(tui, "Plan revision is stale");
		expect(screen).not.toContain("Plan closed");
	});

	test("routes Plan Details close and discard actions to /plan-close", async () => {
		const completed = await startPlanMode({ phase: "completed" });
		await completed.control.handlePlanDetailsAction("close");
		await waitForScreen(completed.tui, "Plan closed");

		const draft = await startPlanMode({ phase: "draft" });
		const action = draft.control.handlePlanDetailsAction("discard");
		await waitForScreen(draft.tui, "Discard Draft");
		await choose(draft.tui, "Discard Draft");
		await action;
		await waitForScreen(draft.tui, "Draft discarded");
	});

	test("announces completion once for a live active-to-completed transition", async () => {
		// Startup on an already-completed plan must not announce.
		const alreadyCompleted = await startPlanMode({ phase: "completed" });
		expect(await renderedScreen(alreadyCompleted.tui)).not.toContain("Plan complete");

		// A mismatched id transition must not announce; a live same-id active->completed transition announces once.
		const { harness, tui } = await startPlanMode({ phase: "active", columns: 160, rows: 36 });
		await seedPlan(harness, "completed", "different-plan");
		await vi.waitFor(() => expect(tui.store.state.planning?.plan?.id).toBe("different-plan"), { timeout: 5_000 });
		expect(await renderedScreen(tui)).not.toContain("Plan complete");

		await seedPlan(harness, "active", "plan-live");
		await vi.waitFor(() => expect(tui.store.state.planning?.plan?.id).toBe("plan-live"), { timeout: 5_000 });
		await seedPlan(harness, "completed", "plan-live");
		const shown = await waitForScreen(tui, "Plan complete", "/plan-details");
		expect(shown.match(/Plan complete/g)).toHaveLength(1);
	});
});

describe("formatLoadedResources and startup quiet/diagnostics", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	function resourcesFixture(partial: Partial<Resources>): Resources {
		return {
			skills: [],
			promptTemplates: [],
			themes: [],
			extensions: [],
			contextFiles: [],
			diagnostics: [],
			notices: [],
			...partial,
		};
	}

	function extensionFixtures(): Resources["extensions"] {
		return [
			{
				id: "ext-0",
				path: "/tmp/project/.volt/extensions/answer.ts",
				source: {
					source: "local",
					scope: "project",
					origin: "top-level",
					baseDir: "/tmp/project/.volt/extensions",
				},
			},
			{
				id: "ext-1",
				path: "/tmp/project/.volt/extensions/local-index/index.ts",
				source: {
					source: "local",
					scope: "project",
					origin: "top-level",
					baseDir: "/tmp/project/.volt/extensions",
				},
			},
			{
				id: "ext-2",
				path: "/tmp/agent/extensions/user-index/index.ts",
				source: {
					source: "local",
					scope: "user",
					origin: "top-level",
					baseDir: "/tmp/agent/extensions",
				},
			},
			{
				id: "ext-3",
				path: "/tmp/project/.volt/npm/node_modules/volt-markdown-preview/extensions/index.ts",
				source: {
					source: "npm:volt-markdown-preview",
					scope: "project",
					origin: "package",
					baseDir: "/tmp/project/.volt/npm/node_modules/volt-markdown-preview",
				},
			},
			{
				id: "ext-4",
				path: "/tmp/project/.volt/npm/node_modules/@scope/volt-scoped/extensions/index.ts",
				source: {
					source: "npm:@scope/volt-scoped",
					scope: "project",
					origin: "package",
					baseDir: "/tmp/project/.volt/npm/node_modules/@scope/volt-scoped",
				},
			},
			{
				id: "ext-5",
				path: "/tmp/project/.volt/git/github.com/HazAT/volt-interactive-subagents/extensions/index.ts",
				source: {
					source: "git:github.com/HazAT/volt-interactive-subagents",
					scope: "project",
					origin: "package",
					baseDir: "/tmp/project/.volt/git/github.com/HazAT/volt-interactive-subagents",
				},
			},
			{
				id: "ext-6",
				path: "/tmp/project/.volt/git/github.com/HazAT/volt-interactive-subagents/extensions/subagents/index.ts",
				source: {
					source: "git:github.com/HazAT/volt-interactive-subagents",
					scope: "project",
					origin: "package",
					baseDir: "/tmp/project/.volt/git/github.com/HazAT/volt-interactive-subagents",
				},
			},
			{
				id: "ext-7",
				path: "/tmp/temp/cli-extension.ts",
				source: {
					source: "cli",
					scope: "temporary",
					origin: "top-level",
					baseDir: "/tmp/temp",
				},
			},
		];
	}

	test("formats compact counts and expanded details for skills", () => {
		const formatted = formatLoadedResources(
			resourcesFixture({ skills: [{ name: "commit", path: "/tmp/skill/SKILL.md" }] }),
		);
		expect(formatted).toBeDefined();
		expect(normalizeAnsi(formatted!.summary)).toBe("RESOURCES  1 skill");
		expect(normalizeAnsi(formatted!.details)).toContain("SKILLS");
		expect(normalizeAnsi(formatted!.details)).toContain("/tmp/skill/SKILL.md");
	});

	test("formats mixed extension layouts in compact and expanded views", () => {
		const formatted = formatLoadedResources(resourcesFixture({ extensions: extensionFixtures() }));
		expect(formatted).toBeDefined();
		expect(normalizeAnsi(formatted!.summary)).toBe("RESOURCES  8 extensions");
		expect(normalizeAnsi(formatted!.details)).toMatchInlineSnapshot(`
"EXTENSIONS
  project
    /tmp/project/.volt/extensions/answer.ts
    /tmp/project/.volt/extensions/local-index
    git:github.com/HazAT/volt-interactive-subagents
      extensions
      extensions/subagents
    npm:@scope/volt-scoped
      extensions
    npm:volt-markdown-preview
      extensions
  user
    /tmp/agent/extensions/user-index
  path
    /tmp/temp/cli-extension.ts"`);
	});

	test("formats context files by count and shortens home paths in details", () => {
		const home = homedir();
		const cwd = path.join(home, "Development", "volt");
		const formatted = formatLoadedResources(
			resourcesFixture({
				contextFiles: [
					{ path: path.join(home, ".volt", "agent", "AGENTS.md") },
					{ path: path.join(cwd, "AGENTS.md") },
				],
			}),
		);
		expect(formatted).toBeDefined();
		expect(normalizeAnsi(formatted!.summary)).toBe("RESOURCES  2 context");
		const details = normalizeAnsi(formatted!.details);
		expect(details).toContain("CONTEXT");
		expect(details).toContain("~/.volt/agent/AGENTS.md");
		expect(details).toContain("~/Development/volt/AGENTS.md");
	});

	test("suppresses resource listing on quiet startup while still showing skill conflict diagnostics", async () => {
		const skillRoot = mkdtempSync(path.join(tmpdir(), "volt-dup-skills-"));
		try {
			const dirA = path.join(skillRoot, "a", "dup");
			const dirB = path.join(skillRoot, "b", "dup");
			mkdirSync(dirA, { recursive: true });
			mkdirSync(dirB, { recursive: true });
			const skillMd = "---\nname: dup\ndescription: Duplicate skill\n---\nBody\n";
			writeFileSync(path.join(dirA, "SKILL.md"), skillMd);
			writeFileSync(path.join(dirB, "SKILL.md"), skillMd);

			const colliding = await createTuiHarness({
				globalSettings: { theme: "dark", quietStartup: true },
				skillPaths: [path.join(dirA, "SKILL.md"), path.join(dirB, "SKILL.md")],
			});
			harnesses.push(colliding);
			const tui = await colliding.startMode({ columns: 120, rows: 30 });

			const screen = await waitForScreen(tui, "[Skill conflicts]", '"dup" collision');
			expect(screen).not.toContain("RESOURCES");
		} finally {
			rmSync(skillRoot, { recursive: true, force: true });
		}
	});
});
