import { visibleWidth } from "@hansjm10/volt-tui";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { initTheme } from "../src/core/theme/runtime.ts";
import {
	BRAILLE_BOLT_MARK_ROWS,
	BRAILLE_BOLT_MARK_WIDTH,
	BRAILLE_LOCKUP_ROWS,
	BRAILLE_LOCKUP_WIDTH,
	renderBrailleBoltMark,
	renderBrailleLockup,
} from "../src/modes/interactive/components/art/volt-wordmark.ts";
import { renderLogo, StartupHeaderComponent } from "../src/modes/interactive/components/logo.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

function createHeader(terminalRows: number, expanded = false): StartupHeaderComponent {
	return new StartupHeaderComponent({
		version: "1.2.3",
		compactInstructions: "escape interrupt · ctrl+c/ctrl+d clear/exit · / commands · ! bash · ctrl+o more",
		expandedInstructions: "Expanded help",
		expansionHint: "Press ctrl+o for resources.",
		onboarding: "Ask Volt for help.",
		expanded,
		getTerminalRows: () => terminalRows,
	});
}

describe("Braille wordmark and bolt primitives", () => {
	const originalNoColor = process.env.NO_COLOR;

	beforeAll(() => {
		initTheme(undefined, false);
	});

	afterEach(() => {
		if (originalNoColor === undefined) delete process.env.NO_COLOR;
		else process.env.NO_COLOR = originalNoColor;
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

	it("omits ANSI color sequences under NO_COLOR", () => {
		process.env.NO_COLOR = "1";
		const lockup = renderBrailleLockup();
		const bolt = renderBrailleBoltMark();

		for (const line of [...lockup.lines, ...bolt.lines]) {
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

	it("renders the full 2x4 Braille lockup on standard and wide terminals", () => {
		const lines = createHeader(36).render(120).lines;
		const plain = lines.map(stripAnsi);
		const lockup = plain.slice(0, BRAILLE_LOCKUP_ROWS);

		expect(lockup).toHaveLength(BRAILLE_LOCKUP_ROWS);
		for (const line of lockup) {
			expect(line).toMatch(/^[ \u2801-\u28ff]+( {2}v1\.2\.3)?$/);
		}
		expect(lockup[lockup.length - 1]).toContain("v1.2.3");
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
		const header = createHeader(36, true);
		const lines = header.render(120).lines;
		const text = lines.map(stripAnsi).join("\n");

		expect(text).toContain("VOLT v1.2.3");
		expect(text).toContain("Expanded help");
		expect(text).not.toMatch(/[\u2801-\u28ff]/);
	});
});
