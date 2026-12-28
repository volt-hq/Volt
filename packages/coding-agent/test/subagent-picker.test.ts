import { createRenderFrame, type MouseEvent, visibleWidth } from "@hansjm10/volt-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initTheme } from "../src/core/theme/runtime.ts";
import {
	AgentCount,
	SubagentPicker,
	WorkEditorContainer,
} from "../src/modes/interactive/components/subagent-picker.ts";
import type { WorkItemView } from "../src/modes/interactive/components/work-inspector.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

function agent(n: number, title = `general: Task ${n}`): WorkItemView {
	return {
		item: {
			workId: `sa-${n}`,
			kind: "subagent",
			title,
			cancellable: true,
			delivery: "wake",
			resume: false,
			state: "running",
			startedOrdinal: n,
			updatedOrdinal: n,
		},
		startedAt: Date.now() - 12000,
		suspended: false,
		actions: { cancel: true, resume: false, open: true },
	};
}

beforeEach(() => {
	initTheme("dark");
	vi.useFakeTimers();
	vi.stubEnv("REDUCE_MOTION", "1");
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

function mouse(x: number, y = 0): MouseEvent {
	return { kind: "down", button: "left", x, y, screenX: x, screenY: y, ctrl: false, shift: false, alt: false };
}

describe("agent count", () => {
	it("only replaces spare strokes and only handles clicks inside its exact span", () => {
		const count = new AgentCount();
		const editor = new WorkEditorContainer(count);
		const prefix = "╭─ ASK VOLT · PLAN · ↑ 3 more ";
		const render = vi.fn((width: number) =>
			createRenderFrame([
				`\x1b[31m${prefix}\x1b[34m${"─".repeat(width - visibleWidth(prefix) - 1)}╮\x1b[39m`,
				"│ Draft 修复",
				"╰──╯",
			]),
		);
		editor.addChild({ render, invalidate() {} });
		const open = vi.fn();
		count.onOpen = open;
		for (let width = 32; width <= 90; width++) {
			const placed = editor.placeCount(width, [agent(1)]);
			const { lines } = editor.render(width);
			const top = stripAnsi(lines[0]!);
			expect(visibleWidth(top)).toBe(width);
			expect(top.startsWith(prefix)).toBe(true);
			expect(lines.slice(1)).toEqual(["│ Draft 修复", "╰──╯"]);
			expect(lines[0]).toMatch(/\x1b\[34m─+╮\x1b\[39m$/u);
			expect(count.anchor === editor).toBe(placed);
			const badge = width > 55 || top.includes("agent") ? "⠊⠱ 1 agent ▴" : "1 ▴";
			const start = top.indexOf(badge);
			expect(start >= 0).toBe(placed);
			for (let x = 0; x <= width; x++) {
				expect(editor.handleMouse(mouse(x))).toBe(placed && x >= start && x < start + visibleWidth(badge));
			}
			expect(editor.handleMouse(mouse(start, 1))).toBe(false);
			expect(editor.handleMouse({ ...mouse(start), button: "middle" })).toBe(false);
		}
		expect(render).toHaveBeenCalledTimes(59);
		expect(open).toHaveBeenCalled();
	});
});

describe("subagent picker", () => {
	const actions = { requestRender: vi.fn(), onSelect: vi.fn(), onCancel: vi.fn() };

	it("distinguishes long paths, strips controls and shows status, role and time when they fit", () => {
		const first = agent(1, "scout: Inspect /packages/coding-agent/components/alpha.ts");
		const second = agent(2, "general: Inspect packages\\coding-agent\\components\\beta.ts");
		second.item.state = "awaiting_approval";
		const agents = [first, second, { ...agent(3, "scout: 修复\r\n\x1b[31m渲染\u202e"), suspended: true }];
		const picker = new SubagentPicker({ agents: () => agents, ...actions });
		const lines = picker.render(52).lines.map(stripAnsi);
		expect(lines[1]).toMatch(/› ⠊⠱ alpha.ts +scout {2}12s│$/u);
		expect(lines[2]).toMatch(/\? beta.ts +general {2}12s│$/u);
		expect(lines[3]).toMatch(/⡇⢸ 修复 渲染 +scout│$/u);
		expect(picker.render(16).lines.map(stripAnsi)[1]).toContain("alpha.ts");
		expect(picker.render(16).lines.map(stripAnsi)[1]).not.toMatch(/scout|12s/u);
	});

	it("scrolls a long list, supporting paging, hover and stale clicks by work ID", () => {
		let agents = Array.from({ length: 12 }, (_, i) => agent(i));
		const onSelect = vi.fn();
		const picker = new SubagentPicker({ ...actions, agents: () => agents, onSelect });
		const render = () => picker.render(52).lines.map(stripAnsi);
		expect(render()[1]).toContain("Task 0");
		picker.scroll(1);
		expect(render()[1]).toContain("Task 1");
		picker.handleInput("\x1b[6~");
		expect(render().at(-1)).toContain("10/12");
		picker.handleInput("\x1b[5~");
		expect(render().at(-1)).toContain("2/12");
		picker.handleMouse({ ...mouse(10, 2), kind: "move", button: "none" });
		expect(render()[2]).toContain("› ⠊⠱ Task 2");
		agents = agents.slice(3);
		picker.handleMouse(mouse(10, 2));
		picker.handleInput("\r");
		expect(onSelect).not.toHaveBeenCalled();
		picker.handleMouse(mouse(10, 3));
		expect(onSelect).toHaveBeenCalledExactlyOnceWith("sa-3");
	});

	it("bounds the window, fits wide characters, follows the selection and clears at zero", () => {
		let agents = Array.from({ length: 12 }, (_, i) => agent(i, `scout: 模块${i} ${"解析器".repeat(12)}`));
		const picker = new SubagentPicker({ agents: () => agents, ...actions }, "sa-10");
		for (const height of [1, 2, 3, 6, 10, 24]) {
			picker.setHeight(height);
			for (let width = 1; width <= 52; width++) {
				const lines = picker.render(width).lines;
				expect(lines.length).toBeLessThanOrEqual(Math.min(10, height));
				for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
				if (width >= 24) expect(lines.map(stripAnsi).join("\n")).toContain("› ⠊⠱ 模块10");
			}
		}
		expect(picker.render(52).lines.map(stripAnsi).at(-1)).toContain("11/12");
		agents = [];
		expect(picker.render(52).lines).toEqual([]);
	});
});
