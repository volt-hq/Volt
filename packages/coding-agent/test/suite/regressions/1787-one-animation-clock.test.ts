/**
 * What moves on the screen while Volt works moves on one clock (#1787): all parts change in the same drawn frame, one
 * timer drives them, and each keeps its speed.
 */

import type { ClientWorkItem } from "@hansjm10/volt-protocol";
import { type Component, createRenderFrame, Loader, type TUI, TuiAltScreen, VStack } from "@hansjm10/volt-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import { initTheme, theme } from "../../../src/core/theme/runtime.ts";
import {
	COMPOSER_GLINT_CYCLE_MS,
	ComposerBorderAnimator,
} from "../../../src/modes/interactive/components/art/composer-border.ts";
import { createWorkingBoltIndicator } from "../../../src/modes/interactive/components/art/working-bolt.ts";
import { ToolCallRow } from "../../../src/modes/interactive/components/tool-call-row.ts";
import type { WorkItemView } from "../../../src/modes/interactive/components/work-inspector.ts";
import { MAIN_WORK_TAB, WorkTabStrip } from "../../../src/modes/interactive/components/work-tab-strip.ts";

const BORDER = `╭${"─".repeat(58)}╮`;

/** Ends every part. The clock outlives a case, so none may still listen when the fake timers go. */
const disposals: Array<() => void> = [];

beforeEach(() => {
	vi.stubEnv("NO_COLOR", "");
	vi.stubEnv("REDUCE_MOTION", "");
	initTheme("dark");
	vi.useFakeTimers({ now: 0 });
});
afterEach(() => {
	for (const dispose of disposals.splice(0)) dispose();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

/** A turn at work on `ui`: the glint, the bolt, three running tool calls, and the tab of a running job. */
function turnAtWork(ui: TUI, call: { startedAt?: number } = {}) {
	const rows = [1, 2, 3].map(() => new ToolCallRow("probe", ui));
	for (const row of rows) row.update({ state: "running", ...call });

	const loader = new Loader(ui, String, String, "Working...", createWorkingBoltIndicator());

	const job: ClientWorkItem = {
		workId: "job-1",
		kind: "job",
		title: "npm test",
		cancellable: true,
		delivery: "wake",
		resume: false,
		state: "running",
		startedOrdinal: 1,
		updatedOrdinal: 1,
	};
	let work: WorkItemView[] = [{ item: job, suspended: false, actions: { cancel: true, resume: false, open: false } }];
	const unused = () => Promise.reject(new Error("The strip only lists work"));
	const strip = new WorkTabStrip({
		source: () => ({
			items: () => work,
			subscribe: () => () => undefined,
			output: unused,
			cancel: unused,
			resume: unused,
			open: unused,
		}),
		activeTab: () => MAIN_WORK_TAB,
		callReturned: () => false,
		requestRender: () => ui.requestRender(),
		onSelect: () => undefined,
		onDismiss: () => undefined,
		onOpenInspector: () => undefined,
	});

	const border = new ComposerBorderAnimator(() => ui.requestRender());
	border.setMode("thinkingHigh", true);
	const composer: Component = {
		render: () => createRenderFrame([border.renderLine(BORDER)]),
		invalidate: () => undefined,
	};

	const parts = [...rows, loader, strip, composer];
	/** Each ends one part, the strip last. */
	const end = [
		...rows.map((row) => () => row.update({ state: "done" })),
		() => border.setMode("thinkingHigh", false),
		() => loader.stop(),
		() => {
			work = [];
			strip.render(60);
		},
	];
	const dispose = [
		...rows.map((row) => () => row.dispose()),
		() => border.stop(),
		() => loader.stop(),
		() => strip.dispose(),
	];
	disposals.push(...dispose);
	const draw = () => {
		for (const part of parts) part.render(60);
	};
	return { parts, loader, end, dispose, draw };
}

describe("a turn at work", () => {
	it("draws at most 16 frames a second with everything on the screen that moves", async () => {
		const tui = new TuiAltScreen(new VirtualTerminal(60, 24), false);
		const { parts, loader } = turnAtWork(tui, { startedAt: Date.now() });
		// The working line counts the seconds beside the bolt.
		const elapsed = setInterval(() => loader.setMessage(`Working... ${Math.floor(Date.now() / 1000)}s`), 1000);
		tui.setLayoutRoot(new VStack(parts.map((component) => ({ component, shrink: 0 }))));
		tui.start();
		disposals.push(() => {
			clearInterval(elapsed);
			tui.stop();
		});
		tui.renderNow();

		const before = tui.getRenderMetrics().frames;
		await vi.advanceTimersByTimeAsync(1000);
		const frames = tui.getRenderMetrics().frames - before;
		expect(frames).toBeGreaterThan(0);
		expect(frames).toBeLessThanOrEqual(16);
	});

	/** The parts on a stub TUI that draws them each time one asks. */
	function onStub() {
		const requestRender = vi.fn();
		const turn = turnAtWork({ requestRender } as unknown as TUI);
		turn.draw();
		requestRender.mockReset();
		requestRender.mockImplementation(turn.draw);
		return { ...turn, requestRender };
	}

	it.each([
		{ how: "the turn and its work ended", ending: "end" as const },
		{ how: "the parts are disposed", ending: "dispose" as const },
	])("has one timer until the last part stops, and none once $how", ({ ending }) => {
		const turn = onStub();
		for (const stop of turn[ending]) {
			vi.advanceTimersByTime(400);
			expect(vi.getTimerCount()).toBe(1);
			stop();
		}
		expect(vi.getTimerCount()).toBe(0);
		turn.requestRender.mockClear();
		vi.advanceTimersByTime(1000);
		expect(turn.requestRender).not.toHaveBeenCalled();
	});

	it("has no timer under REDUCE_MOTION", () => {
		vi.stubEnv("REDUCE_MOTION", "1");
		const { draw, requestRender } = onStub();
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(1000);
		draw();
		expect(vi.getTimerCount()).toBe(0);
		expect(requestRender).not.toHaveBeenCalled();
	});
});

describe("the speeds on the shared clock", () => {
	function createBorder() {
		const requestRender = vi.fn();
		const border = new ComposerBorderAnimator(requestRender);
		disposals.push(() => border.stop());
		return { border, requestRender };
	}

	it("takes the glint around the composer in 3.2 seconds", () => {
		expect(COMPOSER_GLINT_CYCLE_MS).toBe(3200);
		const { border } = createBorder();
		border.setMode("thinkingHigh", true);
		const first = border.renderLine(BORDER);
		vi.advanceTimersByTime(1600);
		expect(border.renderLine(BORDER)).not.toBe(first);
		vi.advanceTimersByTime(1600);
		expect(border.renderLine(BORDER)).toBe(first);
	});

	it("ends the wipe of a mode switch with the first tick after 0.55 seconds", () => {
		const { border, requestRender } = createBorder();
		border.setMode("thinkingHigh", false);
		border.setMode("planMode", false);
		vi.advanceTimersByTime(400);
		const earlier = border.renderLine(BORDER);
		vi.advanceTimersByTime(80);
		expect(border.renderLine(BORDER)).not.toBe(earlier);
		expect(border.renderLine(BORDER)).not.toBe(theme.fg("planMode", BORDER));
		requestRender.mockClear();

		vi.advanceTimersByTime(80);
		expect(requestRender).toHaveBeenCalledTimes(1);
		expect(border.renderLine(BORDER)).toBe(theme.fg("planMode", BORDER));
		expect(vi.getTimerCount()).toBe(0);
	});

	it("takes the mark of a running call around in 0.8 seconds", () => {
		const row = new ToolCallRow("probe", { requestRender: vi.fn() } as unknown as TUI);
		disposals.push(() => row.dispose());
		row.update({ state: "running" });
		const first = row.render(60).lines;
		vi.advanceTimersByTime(400);
		expect(row.render(60).lines).not.toEqual(first);
		vi.advanceTimersByTime(400);
		expect(row.render(60).lines).toEqual(first);
	});
});
