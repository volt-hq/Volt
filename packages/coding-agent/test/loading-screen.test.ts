import { type TUI, visibleWidth } from "@hansjm10/volt-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { initTheme, theme } from "../src/core/theme/runtime.ts";
import { TIER_DIMENSIONS } from "../src/modes/interactive/components/art/braille-canvas.ts";
import { snapPulseText } from "../src/modes/interactive/components/art/pulse.ts";
import {
	ANIMATION_CYCLE_MS,
	ANIMATION_FRAME_COUNT,
	APART_HOLD_MS,
	renderCompactVoltMark,
	SNAP_PULSE_END_MS,
	SNAP_PULSE_START_MS,
	snapImpactAt,
	snapPulseProgressAt,
	VoltBoltAnimation,
} from "../src/modes/interactive/components/art/volt-bolt.ts";
import {
	boltSeparation,
	LoadingScreenComponent,
	rasterizeBolt,
} from "../src/modes/interactive/components/loading-screen.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

/** The loop's phases, as the app times them: apart, the snap, joined, and the drift apart. */
const SNAP_START_MS = 350;
const JOINED_MS = 350 + 1150;
const DRIFT_START_MS = 350 + 1150 + 1100;
const CYCLE_MS = 3150;
const BRAILLE_GLYPH = /[\u2801-\u28ff]/;
const ONLY_BRAILLE_OR_SPACE = /^[ \u2801-\u28ff]+$/;

function screenOf(rows: number): { ui: TUI; requestRender: ReturnType<typeof vi.fn> } {
	const requestRender = vi.fn();
	return { ui: { terminal: { rows }, requestRender } as unknown as TUI, requestRender };
}

/** The columns a half's pixels span in a pixel map. */
function columnsOf(pixels: readonly string[], pixel: string): { first: number; last: number } {
	const columns = pixels.flatMap((row) => [...row].flatMap((cell, column) => (cell === pixel ? [column] : [])));
	return { first: Math.min(...columns), last: Math.max(...columns) };
}

describe("the loading screen's bolt", () => {
	it("holds its halves apart, snaps them together past joined, holds, and eases apart again", () => {
		expect(boltSeparation(0)).toBe(1);
		expect(boltSeparation(SNAP_START_MS - 1)).toBe(1);

		const snap = Array.from({ length: 115 }, (_, index) => boltSeparation(SNAP_START_MS + index * 10));
		expect(snap[0]).toBe(1);
		// The spring overshoots: the halves press together before they settle.
		expect(Math.min(...snap)).toBeLessThan(-0.03);
		expect(Math.min(...snap)).toBeGreaterThan(-0.1);
		expect(boltSeparation(JOINED_MS)).toBeCloseTo(0, 1);
		expect(boltSeparation(DRIFT_START_MS - 1)).toBeCloseTo(0, 2);

		const drift = Array.from({ length: 56 }, (_, index) => boltSeparation(DRIFT_START_MS + index * 10));
		expect(drift[0]).toBeCloseTo(0, 2);
		for (let index = 1; index < drift.length; index++) {
			expect(drift[index]!).toBeGreaterThanOrEqual(drift[index - 1]!);
		}
		expect(boltSeparation(CYCLE_MS - 1)).toBeCloseTo(1, 2);
		// It loops.
		expect(boltSeparation(CYCLE_MS + 900)).toBe(boltSeparation(900));
	});

	it("draws both halves, further from each other the more they part", () => {
		const joined = rasterizeBolt(0, 40);
		const apart = rasterizeBolt(1, 40);
		for (const pixels of [joined, apart]) {
			expect(pixels).toHaveLength(40);
			expect(new Set(pixels.map((row) => row.length)).size).toBe(1);
			expect(pixels.join("")).toMatch(/d/);
			expect(pixels.join("")).toMatch(/l/);
		}
		// The dark half moves right and up, the light half left and down.
		expect(columnsOf(apart, "d").last).toBeGreaterThan(columnsOf(joined, "d").last);
		expect(columnsOf(apart, "l").first).toBeLessThan(columnsOf(joined, "l").first);
		expect(apart.findIndex((row) => row.includes("d"))).toBeLessThan(joined.findIndex((row) => row.includes("d")));
		// Apart, no row holds both halves: joined, they meet on one.
		expect(apart.some((row) => row.includes("d") && row.includes("l"))).toBe(false);
		expect(joined.some((row) => row.includes("d") && row.includes("l"))).toBe(true);
	});
});

describe("VoltBoltAnimation", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("renders strictly single-cell-wide Braille frames that loop deterministically across all tiers", () => {
		const anim = new VoltBoltAnimation({ reducedMotion: false });
		expect(anim.frameCount).toBe(ANIMATION_FRAME_COUNT);

		for (const tier of ["compact", "medium", "large"] as const) {
			const dims = TIER_DIMENSIONS[tier];
			const first = anim.render(0, dims.cols, dims.rows);
			const mid = anim.render(ANIMATION_CYCLE_MS / 2, dims.cols, dims.rows);
			const looped = anim.render(ANIMATION_CYCLE_MS, dims.cols, dims.rows);

			expect(first.width).toBe(dims.cols);
			expect(first.lines).toHaveLength(dims.rows);
			expect(first.lines).toEqual(looped.lines);
			expect(first.frameIndex).toBe(looped.frameIndex);
			expect(mid.lines).not.toEqual(first.lines);

			for (const line of first.lines) {
				const plain = stripAnsi(line);
				expect(visibleWidth(line)).toBe(dims.cols);
				expect(plain).toMatch(ONLY_BRAILLE_OR_SPACE);
				for (const ch of plain) {
					expect(visibleWidth(ch)).toBe(1);
				}
			}
			expect(stripAnsi(first.lines.join("\n"))).not.toMatch(/[▀▄█]/);
		}
	});

	it("holds a deterministic static hero frame when reduced motion is active via option or REDUCE_MOTION", () => {
		const byOption = new VoltBoltAnimation({ reducedMotion: true });
		expect(byOption.reducedMotion).toBe(true);
		const a = byOption.render(0, 80, 20);
		const b = byOption.render(1400, 80, 20);
		expect(a.lines).toEqual(b.lines);
		expect(a.frameIndex).toBe(b.frameIndex);
		expect(byOption.snapImpactAt(920)).toBe(0);

		vi.stubEnv("REDUCE_MOTION", "1");
		const byEnv = new VoltBoltAnimation();
		expect(byEnv.reducedMotion).toBe(true);
		expect(byEnv.render(200, 80, 20).lines).toEqual(byEnv.render(2100, 80, 20).lines);
	});

	it("fires snapImpactAt only inside the snap impact window (~640ms-1320ms)", () => {
		expect(snapImpactAt(0)).toBe(0);
		expect(snapImpactAt(SNAP_START_MS)).toBe(0);
		expect(snapImpactAt(SNAP_PULSE_START_MS - 1)).toBe(0);
		expect(snapImpactAt(920)).toBeGreaterThan(0.95);
		expect(snapImpactAt(SNAP_PULSE_END_MS + 1)).toBe(0);
		expect(snapImpactAt(2000)).toBe(0);
		expect(snapImpactAt(ANIMATION_CYCLE_MS + 920)).toBeCloseTo(snapImpactAt(920), 6);
	});

	it("renders a 6-row single-cell Braille compact Volt mark and respects NO_COLOR", () => {
		const colored = renderCompactVoltMark();
		expect(colored).toHaveLength(6);
		for (const line of colored) {
			const plain = stripAnsi(line);
			expect(plain).toMatch(ONLY_BRAILLE_OR_SPACE);
			for (const ch of plain) {
				expect(visibleWidth(ch)).toBe(1);
			}
		}

		vi.stubEnv("NO_COLOR", "1");
		const plainMark = renderCompactVoltMark();
		expect(plainMark).toHaveLength(6);
		for (const line of plainMark) {
			expect(line).not.toContain("\x1b[");
		}
	});
});

describe("snapPulseText", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("stays calm in muted when impact is 0 or reduced motion is enabled", () => {
		vi.stubEnv("NO_COLOR", "");
		const calm = snapPulseText("Starting Volt", 0);
		expect(calm).toBe(theme.fg("muted", "Starting Volt"));
		expect(snapPulseText("Starting Volt", 1, { reducedMotion: true })).toBe(theme.fg("muted", "Starting Volt"));
	});

	it("pulses outward from the center while preserving visible text and width", () => {
		const early = snapPulseText("Starting Volt", 0.9, { progress: 0.2 });
		const peak = snapPulseText("Starting Volt", 1, { progress: 0.45 });
		expect(stripAnsi(early)).toBe("Starting Volt");
		expect(visibleWidth(early)).toBe("Starting Volt".length);
		expect(stripAnsi(peak)).toBe("Starting Volt");
		expect(visibleWidth(peak)).toBe("Starting Volt".length);
		expect(early).not.toBe(theme.fg("muted", "Starting Volt"));
		expect(peak).not.toBe(early);
	});

	it("falls back to dim, normal, and bold SGR styling under NO_COLOR", () => {
		vi.stubEnv("NO_COLOR", "1");
		const pulsing = snapPulseText("Starting Volt", 1, { progress: 0.35 });
		expect(stripAnsi(pulsing)).toBe("Starting Volt");
		expect(pulsing).not.toContain("\x1b[38;");
		expect(pulsing).toContain("\x1b[1m");
		expect(pulsing).toContain("\x1b[2m");

		const calmStatic = snapPulseText("Starting Volt", 1, { reducedMotion: true });
		expect(calmStatic).toBe("Starting Volt");
	});
});

describe("LoadingScreenComponent", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
	});

	describe.each([
		{ noColor: false, reducedMotion: false },
		{ noColor: true, reducedMotion: false },
		{ noColor: false, reducedMotion: true },
	])("#2049: noColor=$noColor, reducedMotion=$reducedMotion", ({ noColor, reducedMotion }) => {
		const reload = "Reloading keybindings, extensions, skills, prompts, themes...";

		beforeEach(() => {
			vi.stubEnv("NO_COLOR", noColor ? "1" : undefined);
			vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
		});

		it.each(["Starting Volt", "Starting a new session", "Switching conversations", reload])(
			"keeps the centered prefix of '%s' through the pulse and resizing",
			(message) => {
				const screen = new LoadingScreenComponent(screenOf(16).ui, { reducedMotion });
				const checkWidths = (elapsed: number) => {
					for (const width of [80, 60, 80, 1, message.length - 1, message.length, message.length + 1]) {
						const lines = screen.render(width).lines;
						expect(lines).toHaveLength(16);
						for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);

						// The labels are ASCII: each character occupies one terminal column.
						const prefix = message.slice(0, width);
						const padding = " ".repeat(Math.floor((width - prefix.length) / 2));
						const label = lines.findLast(Boolean)!;
						expect(stripAnsi(label)).toBe(padding + prefix);
						const pulse = snapPulseText(prefix, snapImpactAt(elapsed), {
							progress: snapPulseProgressAt(elapsed),
							noColor,
							reducedMotion,
						});
						expect(label).toBe(padding + pulse);
					}
				};

				screen.start(message);
				try {
					checkWidths(APART_HOLD_MS);
					vi.advanceTimersByTime(1000 - APART_HOLD_MS);
					checkWidths(1000);
					vi.advanceTimersByTime(SNAP_PULSE_END_MS + 1 - 1000);
					checkWidths(SNAP_PULSE_END_MS + 1);
				} finally {
					screen.stop();
				}
			},
		);

		it.each([80, 60])("keeps the bolt and reload message centered above a detail at %i columns", (width) => {
			const screen = new LoadingScreenComponent(screenOf(16).ui, { reducedMotion });
			screen.start(reload);
			try {
				const initial = screen.render(width).lines;
				vi.advanceTimersByTime(1000 - APART_HOLD_MS);
				const lines = screen.render(width).lines;
				const label = lines[12]!;
				expect(visibleWidth(label)).toBeLessThanOrEqual(width);
				expect(stripAnsi(label).trimStart()).toBe(reload.slice(0, width));
				if (reducedMotion) {
					expect(lines).toEqual(initial);
				} else {
					expect(label).not.toBe(initial[12]);
					expect(label).toContain(noColor ? "\x1b[1m" : "\x1b[38;");
				}

				// At 16 rows the compact bolt occupies rows 2–10, followed by one blank row.
				const bolt = new VoltBoltAnimation({ reducedMotion }).render(1000, width, TIER_DIMENSIONS.compact.rows);
				const padding = " ".repeat((width - bolt.width) / 2);
				expect(lines.slice(2, 11)).toEqual(bolt.lines.map((line) => padding + line));
				expect(lines[11]).toBe("");

				const detail = "Waiting on daemon...";
				screen.setDetail(detail);
				const withDetail = screen.render(width).lines;
				expect(withDetail.slice(0, 13)).toEqual(lines.slice(0, 13));
				expect(stripAnsi(withDetail[13]!)).toBe(" ".repeat(Math.floor((width - detail.length) / 2)) + detail);
			} finally {
				screen.stop();
			}
		});
	});

	it("fills the terminal's rows with Braille art over its message and what the TUI waits for", () => {
		const { ui } = screenOf(30);
		const screen = new LoadingScreenComponent(ui);
		screen.start("Starting Volt");
		try {
			screen.setDetail("Starting daemon... (3s)");
			const lines = screen.render(100).lines;
			expect(lines).toHaveLength(30);
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(100);
			const text = lines.map(stripAnsi);
			const message = text.findIndex((line) => line.includes("Starting Volt"));
			expect(text[message + 1]).toContain("Starting daemon... (3s)");
			// The Braille bolt is above the message, and both are centered.
			const art = text.slice(0, message).filter((line) => BRAILLE_GLYPH.test(line));
			expect(art.length).toBeGreaterThanOrEqual(9);
			expect(text.join("\n")).not.toMatch(/[▀▄█]/);
			expect(text[message]!.indexOf("Starting Volt")).toBe(Math.floor((100 - "Starting Volt".length) / 2));
		} finally {
			screen.stop();
		}
	});

	it("shows its message alone where the terminal is too low for the art", () => {
		const { ui } = screenOf(6);
		const screen = new LoadingScreenComponent(ui);
		screen.start("Starting a new session");
		try {
			const text = screen.render(40).lines.map(stripAnsi);
			expect(text).toHaveLength(6);
			expect(text.join("\n")).toContain("Starting a new session");
			expect(text.join("\n")).not.toMatch(BRAILLE_GLYPH);
		} finally {
			screen.stop();
		}
	});

	it("animates smoothly across frames and stops requesting renders once stopped", () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
		const { ui, requestRender } = screenOf(30);
		const screen = new LoadingScreenComponent(ui);
		screen.start("Starting Volt");
		const initial = screen.render(100).lines;

		vi.advanceTimersByTime(350);
		expect(requestRender).toHaveBeenCalled();
		const next = screen.render(100).lines;
		expect(next).not.toEqual(initial);

		screen.stop();
		requestRender.mockClear();
		vi.advanceTimersByTime(3000);
		expect(requestRender).not.toHaveBeenCalled();
	});

	it("does not schedule an animation timer when reduced motion is active", () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
		const { ui, requestRender } = screenOf(30);
		const screen = new LoadingScreenComponent(ui, { reducedMotion: true });
		screen.start("Starting Volt");
		requestRender.mockClear();

		const frameA = screen.render(100).lines;
		vi.advanceTimersByTime(1500);
		expect(requestRender).not.toHaveBeenCalled();
		expect(screen.render(100).lines).toEqual(frameA);

		screen.setDetail("Waiting on daemon...");
		expect(requestRender).toHaveBeenCalledTimes(1);
		screen.stop();
	});
});
