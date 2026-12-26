import { ANIMATION_INTERVAL_MS, type TUI } from "@hansjm10/volt-tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { getEditorTheme, initTheme, theme } from "../src/core/theme/runtime.ts";
import {
	COMPOSER_WIPE_DURATION_MS,
	ComposerBorderAnimator,
} from "../src/modes/interactive/components/art/composer-border.ts";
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

	it("has no timer except while the color of a mode switch wipes across the border", () => {
		vi.stubEnv("NO_COLOR", "");
		vi.useFakeTimers();
		let now = 1000;
		const requestRender = vi.fn();
		const animator = new ComposerBorderAnimator(requestRender, {
			reducedMotion: false,
			now: () => now,
		});

		animator.setMode("thinkingHigh");
		expect(animator.isAnimating).toBe(false);
		expect(animator.renderSide("left")).toBeUndefined();
		expect(animator.renderLine("╭─ ASK VOLT · BUILD ───╮")).toBe(
			theme.fg("thinkingHigh", "╭─ ASK VOLT · BUILD ───╮"),
		);

		vi.advanceTimersByTime(ANIMATION_INTERVAL_MS * 5);
		expect(requestRender).not.toHaveBeenCalled();

		// Switching Build -> Plan triggers a temporary left-to-right wipe then settles automatically.
		animator.setMode("planMode");
		expect(animator.isAnimating).toBe(true);
		now += 220;
		const midWipe = animator.renderLine("╭─ PLAN · READ-ONLY ─────────────╮");
		expect(stripAnsi(midWipe)).toBe("╭─ PLAN · READ-ONLY ─────────────╮");
		expect(midWipe).not.toBe(theme.fg("planMode", "╭─ PLAN · READ-ONLY ─────────────╮"));
		// The wipe has passed the left side and not reached the right one.
		expect(animator.renderSide("left")).toBeDefined();
		expect(animator.renderSide("right")).toBe(theme.fg("thinkingHigh", "│"));

		vi.advanceTimersByTime(ANIMATION_INTERVAL_MS * 2);
		expect(requestRender).toHaveBeenCalled();

		now += COMPOSER_WIPE_DURATION_MS;
		vi.advanceTimersByTime(ANIMATION_INTERVAL_MS);
		expect(animator.isAnimating).toBe(false);
		expect(animator.renderSide("left")).toBeUndefined();
		expect(animator.renderLine("╰────────────────────╯")).toBe(theme.fg("planMode", "╰────────────────────╯"));
	});

	it("schedules no timer under REDUCE_MOTION=1 or NO_COLOR=1", () => {
		vi.useFakeTimers();
		const requestRender = vi.fn();

		const reduced = new ComposerBorderAnimator(requestRender, { reducedMotion: true });
		reduced.setMode("thinkingHigh");
		reduced.setMode("planMode");
		expect(reduced.isAnimating).toBe(false);
		expect(requestRender).not.toHaveBeenCalled();

		process.env.NO_COLOR = "1";
		const noColor = new ComposerBorderAnimator(requestRender, { reducedMotion: false });
		noColor.setMode("thinkingHigh");
		noColor.setMode("planMode");
		expect(noColor.isAnimating).toBe(false);
		expect(noColor.renderSide("left")).toBeUndefined();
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
