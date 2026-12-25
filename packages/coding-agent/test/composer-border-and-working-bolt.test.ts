import { ANIMATION_INTERVAL_MS, type TUI, visibleWidth } from "@hansjm10/volt-tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { getEditorTheme, initTheme, theme } from "../src/core/theme/runtime.ts";
import {
	COMPOSER_WIPE_DURATION_MS,
	ComposerBorderAnimator,
	perimeterPosition,
} from "../src/modes/interactive/components/art/composer-border.ts";
import {
	createWorkingBoltIndicator,
	renderWorkingBoltFrames,
	WORKING_BOLT_COLS,
	WORKING_BOLT_CYCLE_MS,
	WORKING_BOLT_FRAME_COUNT,
	WORKING_BOLT_INTERVAL_MS,
	workingBoltSeparationAt,
} from "../src/modes/interactive/components/art/working-bolt.ts";
import { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

describe("ComposerBorderAnimator", () => {
	const originalNoColor = process.env.NO_COLOR;
	const originalReduceMotion = process.env.REDUCE_MOTION;

	beforeAll(() => {
		initTheme(undefined, false);
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
		if (originalNoColor === undefined) delete process.env.NO_COLOR;
		else process.env.NO_COLOR = originalNoColor;
		if (originalReduceMotion === undefined) delete process.env.REDUCE_MOTION;
		else process.env.REDUCE_MOTION = originalReduceMotion;
	});

	it("stays idle with no timer until mode switches or a turn starts", () => {
		vi.stubEnv("NO_COLOR", "");
		vi.useFakeTimers();
		let now = 1000;
		const requestRender = vi.fn();
		const animator = new ComposerBorderAnimator(requestRender, {
			reducedMotion: false,
			now: () => now,
		});

		animator.setMode("thinkingHigh", false);
		expect(animator.isAnimating).toBe(false);
		expect(animator.renderSide("left", 0, 1)).toBeUndefined();
		expect(animator.renderLine("╭─ ASK VOLT · BUILD ───╮")).toBe(
			theme.fg("thinkingHigh", "╭─ ASK VOLT · BUILD ───╮"),
		);

		vi.advanceTimersByTime(ANIMATION_INTERVAL_MS * 5);
		expect(requestRender).not.toHaveBeenCalled();

		// Switching Build -> Plan triggers a temporary left-to-right wipe then settles automatically.
		animator.setMode("planMode", false);
		expect(animator.isAnimating).toBe(true);
		now += 220;
		const midWipe = animator.renderLine("╭─ PLAN · READ-ONLY ─────────────╮");
		expect(stripAnsi(midWipe)).toBe("╭─ PLAN · READ-ONLY ─────────────╮");
		expect(midWipe).not.toBe(theme.fg("planMode", "╭─ PLAN · READ-ONLY ─────────────╮"));
		expect(animator.renderSide("left", 0, 1)).toBeDefined();

		vi.advanceTimersByTime(ANIMATION_INTERVAL_MS * 2);
		expect(requestRender).toHaveBeenCalled();

		now += COMPOSER_WIPE_DURATION_MS;
		vi.advanceTimersByTime(ANIMATION_INTERVAL_MS);
		expect(animator.isAnimating).toBe(false);
		expect(animator.renderSide("left", 0, 1)).toBeUndefined();
		expect(animator.renderLine("╰────────────────────╯")).toBe(theme.fg("planMode", "╰────────────────────╯"));
	});

	it("orbits a perimeter glint while working and stops cleanly when idle", () => {
		vi.stubEnv("NO_COLOR", "");
		vi.useFakeTimers();
		let now = 5000;
		const requestRender = vi.fn();
		const animator = new ComposerBorderAnimator(requestRender, {
			reducedMotion: false,
			now: () => now,
		});

		animator.setMode("planMode", true);
		expect(animator.isAnimating).toBe(true);
		const frameA = animator.renderLine("╭─ PLAN · READ-ONLY ─────────────╮");
		now += 600;
		const frameB = animator.renderLine("╭─ PLAN · READ-ONLY ─────────────╮");
		expect(frameA).not.toBe(frameB);
		expect(animator.renderSide("right", 0, 1)).toContain("│");

		animator.setMode("planMode", false);
		expect(animator.isAnimating).toBe(false);
		const calls = requestRender.mock.calls.length;
		vi.advanceTimersByTime(ANIMATION_INTERVAL_MS * 4);
		expect(requestRender).toHaveBeenCalledTimes(calls);
	});

	it("schedules no timer under REDUCE_MOTION=1 or NO_COLOR=1", () => {
		vi.useFakeTimers();
		const requestRender = vi.fn();

		const reduced = new ComposerBorderAnimator(requestRender, { reducedMotion: true });
		reduced.setMode("thinkingHigh", true);
		reduced.setMode("planMode", true);
		expect(reduced.isAnimating).toBe(false);
		expect(requestRender).not.toHaveBeenCalled();

		process.env.NO_COLOR = "1";
		const noColor = new ComposerBorderAnimator(requestRender, { reducedMotion: false });
		noColor.setMode("thinkingHigh", true);
		expect(noColor.isAnimating).toBe(false);
		expect(noColor.renderSide("left", 0, 1)).toBeUndefined();
	});

	it("maps perimeter edges clockwise in [0, 1)", () => {
		expect(perimeterPosition("top", 0)).toBe(0);
		expect(perimeterPosition("top", 1)).toBeLessThan(perimeterPosition("right", 0.5));
		expect(perimeterPosition("right", 0.5)).toBeLessThan(perimeterPosition("bottom", 1));
		expect(perimeterPosition("bottom", 0)).toBeLessThan(perimeterPosition("left", 0.5));
	});
});

describe("CustomEditor borderSideRenderer", () => {
	beforeAll(() => {
		initTheme(undefined, false);
	});

	it("re-styles left and right border bars without altering user text containing │", () => {
		const fakeTui = { requestRender: vi.fn(), terminal: { rows: 24, columns: 80 } } as unknown as TUI;
		const editor = new CustomEditor(fakeTui, getEditorTheme(), new KeybindingsManager(), {
			topBorderLabel: "ASK VOLT · BUILD",
		});
		editor.setText("a │ b");
		editor.borderSideRenderer = (side) =>
			side === "left" ? "\x1b[38;2;1;2;3m│\x1b[39m" : "\x1b[38;2;4;5;6m│\x1b[39m";

		const lines = editor.render(40).lines;
		expect(lines).toHaveLength(3);
		expect(lines[1]!.startsWith("\x1b[38;2;1;2;3m│\x1b[39m")).toBe(true);
		expect(lines[1]!.endsWith("\x1b[38;2;4;5;6m│\x1b[39m")).toBe(true);
		expect(stripAnsi(lines[1]!)).toContain("a │ b");
	});
});

describe("Working Braille bolt indicator", () => {
	const originalNoColor = process.env.NO_COLOR;
	const originalReduceMotion = process.env.REDUCE_MOTION;

	beforeAll(() => {
		initTheme(undefined, false);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		if (originalNoColor === undefined) delete process.env.NO_COLOR;
		else process.env.NO_COLOR = originalNoColor;
		if (originalReduceMotion === undefined) delete process.env.REDUCE_MOTION;
		else process.env.REDUCE_MOTION = originalReduceMotion;
	});

	it("emits 24 single-cell 3-column Braille frames that snap apart and together", () => {
		const indicator = createWorkingBoltIndicator({ reducedMotion: false });
		expect(indicator.intervalMs).toBe(WORKING_BOLT_INTERVAL_MS);
		expect(indicator.frames).toHaveLength(WORKING_BOLT_FRAME_COUNT);

		const plainFrames = indicator.frames!.map(stripAnsi);
		for (const frame of indicator.frames!) {
			const plain = stripAnsi(frame);
			expect(plain).toMatch(/^[ \u2801-\u28ff]+$/);
			expect(visibleWidth(frame)).toBe(WORKING_BOLT_COLS);
			for (const ch of plain) {
				expect(visibleWidth(ch)).toBe(1);
			}
		}
		expect(new Set(plainFrames).size).toBeGreaterThan(2);
		expect(workingBoltSeparationAt(0)).toBe(1);
		expect(workingBoltSeparationAt(WORKING_BOLT_CYCLE_MS * 0.55)).toBe(0);
	});

	it("tints frames differently for Build, Plan, and Bash modes", () => {
		vi.stubEnv("NO_COLOR", "");
		const build = renderWorkingBoltFrames({ reducedMotion: true });
		const plan = renderWorkingBoltFrames({ modeToken: "planMode", reducedMotion: true });
		const bash = renderWorkingBoltFrames({ modeToken: "bashMode", reducedMotion: true });

		expect(build).toHaveLength(1);
		expect(plan).toHaveLength(1);
		expect(bash).toHaveLength(1);
		expect(build[0]).not.toBe(plan[0]);
		expect(plan[0]).not.toBe(bash[0]);
	});

	it("returns a single static joined frame under REDUCE_MOTION=1 and omits ANSI color under NO_COLOR=1", () => {
		process.env.REDUCE_MOTION = "1";
		const reduced = renderWorkingBoltFrames();
		expect(reduced).toHaveLength(1);
		delete process.env.REDUCE_MOTION;

		process.env.NO_COLOR = "1";
		const plain = renderWorkingBoltFrames({ reducedMotion: false });
		expect(plain).toHaveLength(WORKING_BOLT_FRAME_COUNT);
		for (const frame of plain) {
			expect(frame).not.toContain("\x1b[38;");
			expect(frame).not.toContain("\x1b[48;");
			expect(frame).toMatch(/^[ \u2801-\u28ff]+$/);
		}
	});
});
