import { visibleWidth } from "@hansjm10/volt-tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { initTheme } from "../src/core/theme/runtime.ts";
import {
	BRAILLE_BOLT_MARK_ROWS,
	BRAILLE_BOLT_MARK_WIDTH,
	BRAILLE_LOCKUP_ROWS,
	BRAILLE_LOCKUP_WIDTH,
	renderBrailleBoltMark,
	renderBrailleLockup,
	START_ANIMATION_INTERVAL_MS,
	START_IDLE_CYCLE_MS,
	START_REVEAL_MS,
	startAnimationStateAt,
} from "../src/modes/interactive/components/art/volt-wordmark.ts";
import { renderLogo, StartupHeaderComponent } from "../src/modes/interactive/components/logo.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

function createHeader(
	terminalRows: number,
	overrides: Partial<ConstructorParameters<typeof StartupHeaderComponent>[0]> = {},
): StartupHeaderComponent {
	return new StartupHeaderComponent({
		version: "1.2.3",
		compactInstructions: "escape interrupt · ctrl+c/ctrl+d clear/exit · / commands · ! bash · ctrl+o more",
		expandedInstructions: "Expanded help",
		expansionHint: "Press ctrl+o for resources.",
		onboarding: "Ask Volt for help.",
		getTerminalRows: () => terminalRows,
		...overrides,
	});
}

describe("Braille wordmark and bolt primitives", () => {
	const originalNoColor = process.env.NO_COLOR;
	const originalReduceMotion = process.env.REDUCE_MOTION;

	beforeAll(() => {
		initTheme(undefined, false);
	});

	afterEach(() => {
		if (originalNoColor === undefined) delete process.env.NO_COLOR;
		else process.env.NO_COLOR = originalNoColor;
		if (originalReduceMotion === undefined) delete process.env.REDUCE_MOTION;
		else process.env.REDUCE_MOTION = originalReduceMotion;
	});

	it("emits strictly single-cell Braille glyphs for both lockup and side bolt mark", () => {
		const lockup = renderBrailleLockup();
		const bolt = renderBrailleBoltMark();

		expect(lockup.width).toBe(BRAILLE_LOCKUP_WIDTH);
		expect(lockup.lines).toHaveLength(BRAILLE_LOCKUP_ROWS);
		expect(bolt.width).toBe(BRAILLE_BOLT_MARK_WIDTH);
		expect(bolt.lines).toHaveLength(BRAILLE_BOLT_MARK_ROWS);

		for (const art of [lockup, bolt]) {
			for (const line of art.lines) {
				const plain = stripAnsi(line);
				expect(plain).toMatch(/^[ \u2801-\u28ff]+$/);
				expect(visibleWidth(line)).toBe(art.width);
				for (const ch of plain) {
					expect(visibleWidth(ch)).toBe(1);
				}
			}
		}
	});

	it("computes reveal snap, reveal sheen, and calm idle sheen phases deterministically", () => {
		const start = startAnimationStateAt(0);
		expect(start.separation).toBeGreaterThan(0.5);
		expect(start.wordmarkWake).toBeLessThan(1);
		expect(start.sheenStrength).toBe(0);

		const revealMid = startAnimationStateAt(600);
		expect(revealMid.sheenStrength).toBeGreaterThan(0.5);
		expect(revealMid.sheenPos).toBeGreaterThan(0);
		expect(revealMid.sheenPos).toBeLessThan(1);

		const idleCalm = startAnimationStateAt(START_REVEAL_MS + 400);
		expect(idleCalm.separation).toBe(0);
		expect(idleCalm.wordmarkWake).toBe(1);
		expect(idleCalm.sheenStrength).toBe(0);

		const idleSheen = startAnimationStateAt(START_REVEAL_MS + 2700);
		expect(idleSheen.separation).toBe(0);
		expect(idleSheen.sheenStrength).toBeGreaterThan(0);

		const nextCycleSheen = startAnimationStateAt(START_REVEAL_MS + 2700 + START_IDLE_CYCLE_MS);
		expect(nextCycleSheen.sheenPos).toBeCloseTo(idleSheen.sheenPos, 6);
	});

	it("keeps single-cell Braille width across reveal and idle animation frames", () => {
		const staticLockup = renderBrailleLockup();
		const revealStart = renderBrailleLockup({ elapsedMs: 0, reducedMotion: false });
		expect(revealStart.lines.map(stripAnsi)).not.toEqual(staticLockup.lines.map(stripAnsi));

		for (const elapsedMs of [0, 200, 600, START_REVEAL_MS + 400, START_REVEAL_MS + 2700]) {
			for (const art of [
				renderBrailleLockup({ elapsedMs, reducedMotion: false }),
				renderBrailleBoltMark({ elapsedMs, reducedMotion: false }),
			]) {
				for (const line of art.lines) {
					const plain = stripAnsi(line);
					expect(plain).toMatch(/^[ \u2801-\u28ff]+$/);
					expect(visibleWidth(line)).toBe(art.width);
					for (const ch of plain) {
						expect(visibleWidth(ch)).toBe(1);
					}
				}
			}
		}
	});

	it("renders the exact static settled frame when REDUCE_MOTION=1", () => {
		const settled = renderBrailleLockup();
		process.env.REDUCE_MOTION = "1";

		const reduced = renderBrailleLockup({ elapsedMs: 0 });
		expect(reduced.lines).toEqual(settled.lines);
	});

	it("omits ANSI color sequences under NO_COLOR in both static and animated frames", () => {
		process.env.NO_COLOR = "1";
		const lockup = renderBrailleLockup();
		const animated = renderBrailleLockup({ elapsedMs: 600, reducedMotion: false });
		const bolt = renderBrailleBoltMark({ elapsedMs: 0, reducedMotion: false });

		for (const line of [...lockup.lines, ...animated.lines, ...bolt.lines]) {
			expect(line).not.toContain("\x1b[38;");
			expect(line).not.toContain("\x1b[48;");
			expect(stripAnsi(line)).toMatch(/^[ \u2801-\u28ff]+$/);
		}
	});

	it("renders the Braille lockup with version via renderLogo", () => {
		const lines = renderLogo("1.2.3").split("\n").map(stripAnsi);
		expect(lines).toHaveLength(BRAILLE_LOCKUP_ROWS);
		expect(lines[lines.length - 1]).toMatch(/ {2}v1\.2\.3$/);
		expect(lines.join("\n")).not.toMatch(/[▀▄█]/);
	});
});

describe("StartupHeaderComponent", () => {
	beforeAll(() => {
		initTheme(undefined, false);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("renders the full 2x4 Braille lockup on standard and wide terminals", () => {
		const lines = createHeader(36).render(120).lines;
		const plain = lines.map(stripAnsi);
		const lockup = plain.slice(0, BRAILLE_LOCKUP_ROWS);

		expect(lockup).toHaveLength(BRAILLE_LOCKUP_ROWS);
		for (const line of lockup) {
			expect(line).toMatch(/^[ \u2801-\u28ff]+( {2}v1\.2\.3)?$/);
		}
		expect(lockup[lockup.length - 1]).toMatch(/[\u2801-\u28ff] {2}v1\.2\.3$/);
		expect(plain.join("\n")).not.toMatch(/[▀▄█]/);
		expect(plain[BRAILLE_LOCKUP_ROWS + 1]?.trim()).toMatch(/^─+$/);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(120);
	});

	it("renders the side-by-side Braille bolt hero on medium or short terminals without orphaning shortcuts", () => {
		const lines = createHeader(24).render(80).lines;
		const plain = lines.map(stripAnsi);
		const text = plain.join("\n");

		expect(text).toContain("VOLT");
		expect(text).toContain("v1.2.3");
		expect(text).toMatch(/[\u2801-\u28ff]/);
		expect(text).not.toMatch(/[▀▄█]/);
		expect(plain.some((line) => line.trim() === "more")).toBe(false);
		expect(text).toContain("ctrl+o more");
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(80);
	});

	it("also uses the side-by-side Braille bolt hero when width is 60-79 cols", () => {
		const lines = createHeader(36).render(72).lines;
		const plain = lines.map(stripAnsi);
		const text = plain.join("\n");

		expect(text).toContain("VOLT");
		expect(text).toContain("v1.2.3");
		expect(text).toMatch(/[\u2801-\u28ff]/);
		expect(plain.some((line) => line.trim() === "more")).toBe(false);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(72);
	});

	it("falls back to the single-line text header on narrow or very short viewports", () => {
		const narrow = createHeader(30).render(56).lines;
		const short = createHeader(14).render(120).lines;

		for (const [lines, maxWidth] of [
			[narrow, 56],
			[short, 120],
		] as const) {
			const text = lines.map(stripAnsi).join("\n");
			expect(text).toContain("VOLT v1.2.3");
			expect(text).not.toMatch(/[\u2801-\u28ff]/);
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(maxWidth);
		}
	});

	it("switches to the compact single-line header when expanded", () => {
		const header = createHeader(36, { expanded: true });
		const lines = header.render(120).lines;
		const text = lines.map(stripAnsi).join("\n");

		expect(text).toContain("VOLT v1.2.3");
		expect(text).toContain("Expanded help");
		expect(text).not.toMatch(/[\u2801-\u28ff]/);
	});

	it("animates while live and settles cleanly onto the static frame once chat rows arrive or expanded", () => {
		vi.useFakeTimers();
		let live = true;
		const requestRender = vi.fn();
		const staticLines = createHeader(36).render(120).lines;

		const header = createHeader(36, {
			requestRender,
			shouldAnimate: () => live,
			reducedMotion: false,
		});

		header.startAnimation();
		expect(header.isAnimating).toBe(true);
		expect(requestRender).toHaveBeenCalledTimes(1);

		const revealLines = header.render(120).lines;
		expect(revealLines.map(stripAnsi)).not.toEqual(staticLines.map(stripAnsi));

		vi.advanceTimersByTime(START_ANIMATION_INTERVAL_MS * 3);
		expect(requestRender).toHaveBeenCalledTimes(4);

		// First message arrives: next render stops animation and emits the settled static frame.
		live = false;
		const settledLines = header.render(120).lines;
		expect(header.isAnimating).toBe(false);
		expect(settledLines).toEqual(staticLines);

		const callsAfterStop = requestRender.mock.calls.length;
		vi.advanceTimersByTime(START_ANIMATION_INTERVAL_MS * 5);
		expect(requestRender).toHaveBeenCalledTimes(callsAfterStop);
	});

	it("stops animating when expanded and schedules no timer under reduced motion", () => {
		vi.useFakeTimers();
		const requestRender = vi.fn();

		const reduced = createHeader(36, {
			requestRender,
			shouldAnimate: () => true,
			reducedMotion: true,
		});
		reduced.startAnimation();
		expect(reduced.isAnimating).toBe(false);
		expect(requestRender).not.toHaveBeenCalled();

		const active = createHeader(36, {
			requestRender,
			shouldAnimate: () => true,
			reducedMotion: false,
		});
		active.startAnimation();
		expect(active.isAnimating).toBe(true);
		active.setExpanded(true);
		expect(active.isAnimating).toBe(false);
	});
});
