import { visibleWidth } from "@hansjm10/volt-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadThemeJson } from "../src/core/theme/discovery.ts";
import { initTheme, setThemeInstance, theme } from "../src/core/theme/runtime.ts";
import { createThemeFromJson } from "../src/core/theme/theme.ts";
import { createWorkingSweep } from "../src/modes/interactive/components/art/working-sweep.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const LABEL = "Working...";

/** The color escape in effect at each letter of `frame`. */
function letterColors(frame: string): string[] {
	const colors: string[] = [];
	let active = "";
	for (const [token] of frame.matchAll(/\x1b\[[\d;]+m|./g)) {
		if (token.startsWith("\x1b")) active = token;
		else colors.push(active);
	}
	return colors;
}

describe("createWorkingSweep", () => {
	beforeEach(() => {
		vi.stubEnv("NO_COLOR", "");
		vi.stubEnv("REDUCE_MOTION", "");
		initTheme("dark");
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("changes only the colors of the label", () => {
		const { frames = [] } = createWorkingSweep(LABEL, "accent");
		expect(new Set(frames.map(stripAnsi))).toEqual(new Set([LABEL]));
		expect(new Set(frames.map(visibleWidth))).toEqual(new Set([LABEL.length]));
	});

	it("moves the color through the letters from left to right, and starts and ends without it", () => {
		const { frames = [] } = createWorkingSweep(LABEL, "accent");
		const colors = frames.map(letterColors);
		const still = colors[0]!;
		expect(new Set(still).size).toBe(1);
		expect(colors.at(-1)).toEqual(still);

		const reachedAt = still.map((muted, letter) => colors.findIndex((frame) => frame[letter] !== muted));
		expect(reachedAt).not.toContain(-1);
		expect(reachedAt).toEqual([...reachedAt].sort((a, b) => a - b));
		expect(reachedAt.at(-1)).toBeGreaterThan(reachedAt[0]!);
		// The first letter is muted again while the color is in the last ones.
		const inLast = colors.findLast((frame) => frame.at(-1) !== still.at(-1))!;
		expect(inLast[0]).toBe(still[0]);
	});

	it("takes the color of the mode", () => {
		const sweeps = (["accent", "planMode", "bashMode"] as const).map((color) =>
			createWorkingSweep(LABEL, color).frames!.join(""),
		);
		expect(new Set(sweeps).size).toBe(3);
	});

	it.each(["dark", "light"])("keeps the modes apart in a %s theme that names no color for them", (name) => {
		const named = loadThemeJson(name);
		const colors = { ...named.colors, accent: "", planMode: "", bashMode: "" };
		setThemeInstance(createThemeFromJson({ ...named, colors }, "truecolor"));
		for (const reduceMotion of ["", "1"]) {
			vi.stubEnv("REDUCE_MOTION", reduceMotion);
			const sweeps = (["accent", "planMode", "bashMode"] as const).map((color) =>
				createWorkingSweep(LABEL, color).frames!.join(""),
			);
			expect(new Set(sweeps).size).toBe(3);
		}
	});

	it("stands still under REDUCE_MOTION, and without color under NO_COLOR", () => {
		vi.stubEnv("REDUCE_MOTION", "1");
		expect(createWorkingSweep(LABEL, "planMode").frames).toEqual([theme.fg("planMode", LABEL)]);
		vi.stubEnv("NO_COLOR", "1");
		expect(createWorkingSweep(LABEL, "planMode").frames).toEqual([LABEL]);
	});
});
