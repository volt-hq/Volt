import type { TUI } from "@hansjm10/volt-tui";
import { visibleWidth } from "@hansjm10/volt-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initTheme } from "../src/core/theme/runtime.ts";
import {
	RUNNING_ORBIT_INTERVAL_MS,
	renderRunningOrbit,
} from "../src/modes/interactive/components/art/running-orbit.ts";
import { ToolCallRow } from "../src/modes/interactive/components/tool-call-row.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const ORBIT = Array.from({ length: 8 }, (_, frame) => frame * RUNNING_ORBIT_INTERVAL_MS);
const STILL = "⠊⠱";

beforeEach(() => {
	initTheme("dark");
	vi.stubEnv("REDUCE_MOTION", "");
	vi.stubEnv("NO_COLOR", "");
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

describe("renderRunningOrbit", () => {
	it("goes around once in eight frames of two cells each, and starts over", () => {
		const frames = ORBIT.map((now) => stripAnsi(renderRunningOrbit(now)));
		expect(new Set(frames).size).toBe(8);
		expect(frames).toContain(STILL);
		for (const frame of frames) expect(visibleWidth(frame)).toBe(2);
		expect(renderRunningOrbit(8 * RUNNING_ORBIT_INTERVAL_MS)).toBe(renderRunningOrbit(0));
	});

	it("flashes the cell the arc's head enters", () => {
		const cellColors = (frame: number) => renderRunningOrbit(ORBIT[frame]!).match(/\x1b\[38;[\d;]+m/g);
		// The head enters the right cell in frame 1 and the left one in frame 5: the flash changes sides.
		const [leftAtOne, rightAtOne] = cellColors(1)!;
		const [leftAtFive, rightAtFive] = cellColors(5)!;
		expect(rightAtOne).not.toBe(leftAtOne);
		expect(leftAtFive).toBe(rightAtOne);
		expect(rightAtFive).toBe(leftAtOne);
	});

	it("moves in one color under NO_COLOR, and holds still under REDUCE_MOTION", () => {
		vi.stubEnv("NO_COLOR", "1");
		expect(new Set(ORBIT.map((now) => stripAnsi(renderRunningOrbit(now)))).size).toBe(8);
		expect(new Set(ORBIT.flatMap((now) => renderRunningOrbit(now).match(/\x1b\[38;[\d;]+m/g) ?? [])).size).toBe(1);
		vi.stubEnv("REDUCE_MOTION", "1");
		expect(new Set(ORBIT.map((now) => stripAnsi(renderRunningOrbit(now))))).toEqual(new Set([STILL]));
	});
});

describe("a running tool call's mark", () => {
	const presentation = {
		title: "probe",
		summary: [{ type: "terminal" as const, key: "out", lines: ["output"] }],
	};

	function row() {
		const requestRender = vi.fn();
		const onChange = vi.fn();
		const component = new ToolCallRow("probe", { requestRender } as unknown as TUI, { onChange });
		const shown = () => component.render(40).lines.map((line) => stripAnsi(line).trimEnd());
		return { component, requestRender, onChange, shown };
	}

	it("orbits over the content while the call runs, and stops when it ends", () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const { component, requestRender, onChange, shown } = row();
		component.update({ presentation, state: "running" });
		const first = shown();
		requestRender.mockClear();
		onChange.mockClear();

		vi.advanceTimersByTime(RUNNING_ORBIT_INTERVAL_MS);
		// The transcript keeps a row's height until the row says it changed.
		expect(onChange).toHaveBeenCalledTimes(1);
		expect(requestRender).toHaveBeenCalledTimes(1);
		const second = shown();
		expect(second[1]).not.toBe(first[1]);
		expect(second[1]!.slice(2)).toBe(" probe");
		expect(second.slice(2)).toEqual(["   output"]);
		expect(second.slice(2)).toEqual(first.slice(2));

		component.update({ presentation, state: "done" });
		expect(shown()[1]).toBe("⢾⡷ probe");
		expect(vi.getTimerCount()).toBe(0);
		component.dispose();
	});

	it("leaves no timer behind when the row is disposed, and none under REDUCE_MOTION", () => {
		vi.useFakeTimers();
		const { component } = row();
		component.update({ presentation, state: "running" });
		expect(vi.getTimerCount()).toBe(1);
		component.dispose();
		expect(vi.getTimerCount()).toBe(0);

		vi.stubEnv("REDUCE_MOTION", "1");
		const still = row();
		still.component.update({ presentation, state: "running" });
		expect(vi.getTimerCount()).toBe(0);
		expect(still.shown()[1]).toBe(`${STILL} probe`);
		still.component.dispose();
	});
});
