import { createRenderFrame, inlineButtonAt, Text, TuiAltScreen, VStack, visibleWidth } from "@hansjm10/volt-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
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

describe("agent count", () => {
	it("only replaces spare strokes and binds clicks strictly to each rendered frame's exact span", () => {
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
			const frame = editor.render(width);
			const { lines } = frame;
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
				const button = inlineButtonAt(frame, x, 0);
				expect(button !== undefined).toBe(placed && x >= start && x < start + visibleWidth(badge));
				button?.onPress();
			}
			expect(inlineButtonAt(frame, start, 1)).toBeUndefined();
		}
		expect(render).toHaveBeenCalledTimes(59);
		expect(open).toHaveBeenCalled();
	});

	it("keeps the committed border badge clickable across uncommitted editor renders and badge relocation", async () => {
		vi.useRealTimers();
		const count = new AgentCount();
		const editor = new WorkEditorContainer(count);
		const prefix = "╭─ ASK VOLT · PLAN ";
		editor.addChild({
			render: (width) =>
				createRenderFrame([`${prefix}${"─".repeat(Math.max(0, width - visibleWidth(prefix) - 1))}╮`, "│ text"]),
			invalidate() {},
		});
		const open = vi.fn();
		count.onOpen = open;
		const terminal = new VirtualTerminal(60, 4);
		const tui = new TuiAltScreen(terminal);
		const otherHost = new Text("strip", 0, 0);
		tui.setLayoutRoot(
			new VStack([
				{ component: otherHost, basis: 1 },
				{ component: editor, basis: 2 },
			]),
		);
		expect(editor.placeCount(60, [agent(1)])).toBe(true);
		tui.start();
		try {
			tui.renderNow();
			await terminal.waitForRender();
			const top = stripAnsi(terminal.getViewport()[1]!);
			const badge = "⠊⠱ 1 agent ▴";
			const start = top.indexOf(badge);
			expect(start).toBeGreaterThan(0);

			// Uncommitted plain editor renders and relocating the count to another host must not break the painted badge.
			const lease = tui.suspendRendering();
			editor.render(60);
			count.place(otherHost, [agent(1)], 20, 0);
			expect(count.anchor).toBe(otherHost);
			terminal.sendInput(`\x1b[<1;${start + 1};2M`); // middle press ignored
			terminal.sendInput(`\x1b[<1;${start + 1};2m`);
			expect(open).not.toHaveBeenCalled();
			terminal.sendInput(`\x1b[<0;${start + 1};3M`); // row y=1 ignored (starts selection until release)
			terminal.sendInput(`\x1b[<0;${start + 1};3m`);
			expect(open).not.toHaveBeenCalled();
			terminal.sendInput(`\x1b[<0;${start + 1};2M`);
			terminal.sendInput(`\x1b[<0;${start + 1};2m`);
			expect(open).toHaveBeenCalledTimes(1);
			lease.release();
		} finally {
			tui.stop({ preserveScreen: true });
		}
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
		let currentFrame = picker.render(52);
		const render = () => {
			currentFrame = picker.render(52);
			return currentFrame.lines.map(stripAnsi);
		};
		expect(currentFrame.lines.map(stripAnsi)[1]).toContain("Task 0");
		picker.scroll(1);
		expect(render()[1]).toContain("Task 1");
		picker.handleInput("\x1b[6~");
		expect(render().at(-1)).toContain("10/12");
		picker.handleInput("\x1b[5~");
		expect(render().at(-1)).toContain("2/12");
		inlineButtonAt(currentFrame, 10, 2)?.onHover?.();
		expect(render()[2]).toContain("› ⠊⠱ Task 2");
		agents = agents.slice(3);
		inlineButtonAt(currentFrame, 10, 2)?.onPress();
		picker.handleInput("\r");
		expect(onSelect).not.toHaveBeenCalled();
		inlineButtonAt(currentFrame, 10, 3)?.onPress();
		expect(onSelect).toHaveBeenCalledExactlyOnceWith("sa-3");
	});

	it("activates the painted work ID when agents reorder or vanish before a popup repaint commits", async () => {
		vi.useRealTimers();
		let agents = [agent(1, "scout: Alpha"), agent(2, "scout: Beta"), agent(3, "scout: Gamma")];
		const onSelect = vi.fn();
		const terminal = new VirtualTerminal(40, 8);
		const tui = new TuiAltScreen(terminal);
		const anchor = new Text("anchor", 0, 0);
		tui.setLayoutRoot(
			new VStack([
				{ component: new Text("body", 0, 0), basis: 0, grow: 1 },
				{ component: anchor, basis: 1 },
			]),
		);
		const picker = new SubagentPicker({
			agents: () => agents,
			requestRender: () => tui.requestRender(),
			onSelect,
			onCancel: () => tui.hideOverlay(),
		});
		tui.start();
		try {
			const handle = tui.showOverlay(picker, {
				width: 32,
				popup: {
					anchor: () => anchor,
					onHeight: (rows) => picker.setHeight(rows),
					onDismiss: () => handle.hide(),
				},
			});
			tui.renderNow();
			await terminal.waitForRender();
			const popupTop = terminal.getViewport().findIndex((line) => line.includes("╭"));
			expect(popupTop).toBeGreaterThanOrEqual(0);
			expect(terminal.getViewport()[popupTop + 2]).toContain("Beta");

			// Reorder and drop sa-1 while rendering is suspended, and even run an uncommitted picker.render().
			const lease = tui.suspendRendering();
			agents = [agent(3, "scout: Gamma"), agent(2, "scout: Beta")];
			picker.render(32);
			// Painted row 1 was Alpha (removed) -> ignored; painted row 2 was Beta (now index 1) -> selects sa-2!
			terminal.sendInput(`\x1b[<0;15;${popupTop + 2}M`);
			terminal.sendInput(`\x1b[<0;15;${popupTop + 2}m`);
			expect(onSelect).not.toHaveBeenCalled();
			terminal.sendInput(`\x1b[<0;15;${popupTop + 3}M`);
			terminal.sendInput(`\x1b[<0;15;${popupTop + 3}m`);
			expect(onSelect).toHaveBeenCalledExactlyOnceWith("sa-2");

			lease.release();
			tui.renderNow();
			await terminal.waitForRender();
			const nextTop = terminal.getViewport().findIndex((line) => line.includes("╭"));
			expect(terminal.getViewport()[nextTop + 1]).toContain("Gamma");
			expect(terminal.getViewport()[nextTop + 2]).toContain("Beta");
			// 1-based SGR row (nextTop + 2) is 0-based row (nextTop + 1), which now paints Gamma (sa-3).
			terminal.sendInput(`\x1b[<0;15;${nextTop + 2}M`);
			terminal.sendInput(`\x1b[<0;15;${nextTop + 2}m`);
			expect(onSelect).toHaveBeenCalledTimes(2);
			expect(onSelect).toHaveBeenLastCalledWith("sa-3");
		} finally {
			tui.stop({ preserveScreen: true });
		}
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
