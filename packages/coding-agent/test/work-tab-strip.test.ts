/** The strip of work tabs: what it shows, how it fits the terminal, its clicks, and its spinner's timer. */

import type { ClientWorkItem } from "@hansjm10/volt-protocol";
import {
	ANIMATION_INTERVAL_MS,
	createRenderFrame,
	inlineButtonAt,
	LOADER_FRAMES,
	LOADER_INTERVAL_MS,
	type RenderFrame,
	sliceByColumn,
	Text,
	TuiAltScreen,
	VStack,
	visibleWidth,
	withTerminalContext,
} from "@hansjm10/volt-tui";
import chalk from "chalk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { initTheme, theme } from "../src/core/theme/runtime.ts";
import { SubagentPicker, WorkEditorContainer } from "../src/modes/interactive/components/subagent-picker.ts";
import type { WorkItemView, WorkSource } from "../src/modes/interactive/components/work-inspector.ts";
import { MAIN_WORK_TAB, WorkTabStrip } from "../src/modes/interactive/components/work-tab-strip.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

/** A time at which the spinner shows its first frame. */
const NOW = LOADER_INTERVAL_MS * LOADER_FRAMES.length * 2_000_000_000;
/** What a probed column of the badge stands for; no work has this id. */
const BADGE = "+N";

const disposals: Array<() => void> = [];

beforeEach(() => {
	initTheme("dark");
	vi.stubEnv("REDUCE_MOTION", "");
});
afterEach(() => {
	for (const dispose of disposals.splice(0)) dispose();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

/** A work item; `seconds` is how long ago it started, when the log has it. */
function work(
	workId: string,
	startedOrdinal: number,
	{
		seconds,
		suspended = false,
		...overrides
	}: Partial<ClientWorkItem> & { seconds?: number; suspended?: boolean } = {},
): WorkItemView {
	const item: ClientWorkItem = {
		workId,
		kind: "job",
		title: `Work ${workId}`,
		cancellable: true,
		delivery: "wake",
		resume: false,
		state: "running",
		startedOrdinal,
		updatedOrdinal: startedOrdinal,
		...overrides,
	};
	return {
		item,
		suspended,
		...(seconds === undefined ? {} : { startedAt: Date.now() - seconds * 1000 }),
		actions: { cancel: item.outcome === undefined, resume: false, open: false },
	};
}

/** `view` once it ended, after `seconds`. */
function ended(
	view: WorkItemView,
	seconds = 5,
	outcome: NonNullable<ClientWorkItem["outcome"]> = "completed",
): WorkItemView {
	return {
		...view,
		item: { ...view.item, outcome },
		...(view.startedAt === undefined ? {} : { finishedAt: view.startedAt + seconds * 1000 }),
	};
}

/**
 * A strip over `views`, newest first as the client lists them.
 */
function createStrip(views: readonly WorkItemView[] | undefined, activeTab: string = MAIN_WORK_TAB) {
	const state = { views, activeTab };
	const onSelect = vi.fn<(tabId: string) => void>();
	const onOpenInspector = vi.fn<() => void>();
	const requestRender = vi.fn<() => void>();
	const unused = () => Promise.reject(new Error("The strip only lists work"));
	let editor: WorkEditorContainer;
	const strip = new WorkTabStrip({
		editor: () => editor,
		source: (): WorkSource | undefined =>
			state.views && {
				items: () => state.views ?? [],
				subscribe: () => () => undefined,
				newestOutputTail: () => undefined,
				cancel: unused,
				resume: unused,
				open: unused,
			},
		activeTab: () => state.activeTab,
		requestRender,
		onSelect,
		onOpenInspector,
	});
	editor = new WorkEditorContainer(strip.count);
	editor.addChild({
		render: (width) => ({ lines: [`╭${"─".repeat(Math.max(0, width - 2))}╮`], images: [] }),
		invalidate() {},
	});
	disposals.push(() => strip.dispose());
	let lastFrame: RenderFrame = createRenderFrame([]);
	/** The row as plain text; undefined when the strip takes none. */
	const row = (width = 200): string | undefined => {
		lastFrame = strip.render(width);
		const { lines } = lastFrame;
		expect(lines.length).toBeLessThanOrEqual(1);
		return lines[0] === undefined ? undefined : stripAnsi(lines[0]);
	};
	return { strip, editor, state, onSelect, onOpenInspector, requestRender, row, frame: () => lastFrame };
}

/** The tabs a left press reaches in the row last drawn, with their first and last column. */
function probe({ frame, onSelect, onOpenInspector }: ReturnType<typeof createStrip>, width: number) {
	const current = frame();
	const tabs: { id: string; first: number; last: number }[] = [];
	for (let x = 0; x < width + 3; x++) {
		onSelect.mockClear();
		onOpenInspector.mockClear();
		const button = inlineButtonAt(current, x, 0);
		button?.onPress();
		const handled = button !== undefined;
		const ids = [...onSelect.mock.calls.map(([id]) => id), ...onOpenInspector.mock.calls.map(() => BADGE)];
		if (ids.length !== (handled ? 1 : 0)) throw new Error(`Column ${x} of ${width}: ${handled}, ${ids.join(", ")}`);
		const [id] = ids;
		if (id === undefined) continue;
		const previous = tabs.at(-1);
		if (previous?.id === id && previous.last === x - 1) previous.last = x;
		else tabs.push({ id, first: x, last: x });
	}
	return tabs;
}

/** The bracketed parts of a row, with their first and last column; the terminal's edge can cut off the last one. */
function bracketed(row: string): { text: string; first: number; last: number }[] {
	return [...row.matchAll(/\[[^\]]*\]?/g)].map((match) => {
		const first = visibleWidth(row.slice(0, match.index));
		return { text: match[0], first, last: first + visibleWidth(match[0]) - 1 };
	});
}

describe("work tab strip content", () => {
	beforeEach(() => {
		vi.useFakeTimers({ now: NOW });
	});

	it("shows Main, then open work oldest first with its state, kind, title and time", () => {
		const { row } = createStrip([
			work("ext-1", 7, { kind: "ext:swarm-review/run", title: "Swarm review", suspended: true, seconds: 5 }),
			work("action-1", 6, { kind: "host_action", title: "Install rust-analyzer", state: "awaiting_approval" }),
			work("review-1", 5, { kind: "review", title: "Review\nchanges", seconds: 184 }),
			work("job-1", 4, { title: "npm test", state: "cancelling", seconds: 3 }),
			work("agent-1", 3, { kind: "subagent", title: "scout: inspect auth", seconds: 12 }),
			ended(work("job-0", 2, { title: "npm ci", seconds: 60 })),
		]);
		expect(row()).toBe(
			"[ Main ] [ ⢎⡱ Job: npm test 3s ] [ ⠋ Review: Review changes 3m 4s ]" +
				" [ ? Action: Install rust-analyzer ] [ ⡇⢸ Work: Swarm review ]",
		);
	});

	const call = { toolCallId: "call-1" };
	const agent = (n: number) => work(`agent-${n}`, n + 1, { ...call, kind: "subagent", title: `general: task ${n}` });
	const job = (title = "Investigate the scroll") => work("job-1", 1, { ...call, title });

	it("uses only the border for a background agent and stops the spinner when it ends", () => {
		const { strip, state, row, editor } = createStrip([agent(1), job()]);
		expect(row(60)).toBeUndefined();
		expect(stripAnsi(editor.render(60).lines[0]!)).toContain("⠋ 1 agent ▴");
		expect(vi.getTimerCount()).toBe(1);
		state.views = [ended(agent(1)), ended(job())];
		expect(row(60)).toBeUndefined();
		expect(editor.render(60).lines[0]).not.toContain("agent");
		expect(strip.count.anchor).toBeUndefined();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("keeps unrelated jobs and counts only open members of the call", () => {
		const { row, editor } = createStrip([
			// Started later than the call's job, and before its last subagent.
			work("job-2", 3, { title: "npm test" }),
			agent(3),
			agent(1),
			job(),
			ended(agent(2)),
		]);
		expect(row()).toBe("[ Main ] [ ⠋ Job: npm test ]");
		expect(stripAnsi(editor.render(200).lines[0]!)).toContain("⠋ 2 agents ▴");
	});

	it("uses the strip in a read-only view or with no border, keeping Main and job overflow clickable", () => {
		const { row, frame, state, strip, editor, onSelect, onOpenInspector } = createStrip(
			[agent(1), agent(2), work("job-2", 3, { title: "Long task for the queue" })],
			"agent-1",
		);
		const toggle = vi.fn();
		strip.count.onOpen = toggle;
		for (const active of ["agent-1", MAIN_WORK_TAB]) {
			state.activeTab = active;
			editor.clear();
			const line = row(36)!;
			const current = frame();
			expect(line).toMatch(/^\[ Main \] \[ \+1 \] +⠋ 2 agents ▴$/u);
			expect(strip.count.anchor).toBe(strip);
			inlineButtonAt(current, 4, 0)?.onPress();
			expect(onSelect).toHaveBeenCalledWith(MAIN_WORK_TAB);
			inlineButtonAt(current, line.indexOf("+"), 0)?.onPress();
			expect(onOpenInspector).toHaveBeenCalled();
			for (let x = 16; x < 38; x++) {
				const button = inlineButtonAt(current, x, 0);
				expect(button !== undefined).toBe(x >= line.indexOf("⠋") && x < 36);
				button?.onPress();
			}
		}
		expect(toggle).toHaveBeenCalledTimes(2 * visibleWidth("⠋ 2 agents ▴"));
		state.activeTab = "agent-1";
		state.views = [ended(agent(1))];
		expect(row()).toBe("[ Main ]");
		expect(inlineButtonAt(frame(), 35, 0)).toBeUndefined();
	});

	it("shows the running wrapper alone between steps, then hands off to the next open child", () => {
		const { strip, row, state } = createStrip([job("Fix the build"), ended(agent(2)), ended(agent(1))], "job-1");
		expect(row()).toBe("[ Main ] [ ⠋ Job: Fix the build ]");
		expect(strip.agents()).toEqual([]);
		state.views = [agent(3), job("Fix the build"), ended(agent(2)), ended(agent(1))];
		expect(strip.works()).toEqual([agent(3)]);
		expect(strip.agents()).toEqual([agent(3)]);
	});

	it("keeps the pill of a job active that was clicked before its subagent was recorded", () => {
		const strip = createStrip([job()], "job-1");
		expect(strip.row()).toBe("[ Main ] [ ⠋ Job: Investigate the scroll ]");
		strip.state.views = [agent(1), job()];
		expect(strip.strip.works().map(({ item }) => item.workId)).toEqual(["agent-1"]);
		expect(strip.strip.agents()).toEqual([agent(1)]);
		strip.state.activeTab = "agent-1";
		strip.state.views = [ended(agent(1)), ended(job())];
		expect(strip.strip.works()[0]?.item.outcome).toBe("completed");
		expect(strip.strip.agents()).toEqual([]);
	});

	it("lists the work of every pill in row order, those the badge stands for included", () => {
		const { strip, row, state } = createStrip([
			work("job-9", 9, { title: "npm test" }),
			agent(3),
			agent(1),
			job(),
			ended(agent(2)),
			ended(work("job-0", 0)),
		]);
		const ids = () => strip.works().map(({ item }) => item.workId);
		expect(row(40)).toBe("[ Main ] [ ⠋ Job: npm test ]");
		expect(ids()).toEqual(["agent-1", "agent-3", "job-9"]);
		// The group's only subagent stands under its job's title, as on its pill.
		state.views = [agent(1), job()];
		expect(strip.works().map(({ item }) => item.title)).toEqual(["Investigate the scroll"]);
		state.activeTab = "agent-1";
		state.views = [ended(agent(1)), ended(job())];
		expect(ids()).toEqual(["agent-1"]);
		state.activeTab = MAIN_WORK_TAB;
		expect(ids()).toEqual([]);
	});

	it("keeps the active pill, in its place, after its work ended until another tab is active", () => {
		const first = work("job-1", 1, { title: "npm ci", seconds: 20 });
		const second = work("job-2", 2, { title: "npm test", seconds: 10 });
		const strip = createStrip([second, first], "job-1");
		const { row, state } = strip;
		expect(row()).toBe("[ Main ] [ ⠋ Job: npm ci 20s ] [ ⠋ Job: npm test 10s ]");
		state.views = [second, ended(first)];
		expect(row()).toBe("[ Main ] [ ⠰⠆ Job: npm ci 5.0s ] [ ⠋ Job: npm test 10s ]");
		expect(probe(strip, 200)).toEqual([
			{ id: "main", first: 0, last: 7 },
			{ id: "job-1", first: 9, last: 31 },
			{ id: "job-2", first: 33, last: 55 },
		]);
		// The client keeps only the newest finished work.
		state.views = [second];
		expect(row()).toBe("[ Main ] [ ⠰⠆ Job: npm ci 5.0s ] [ ⠋ Job: npm test 10s ]");
		state.views = [];
		expect(row()).toBe("[ Main ] [ ⠰⠆ Job: npm ci 5.0s ]");
		state.activeTab = MAIN_WORK_TAB;
		expect(row()).toBeUndefined();
		state.activeTab = "job-1";
		expect(row()).toBeUndefined();
	});

	it("takes no row without open work", () => {
		const finished = ended(work("job-1", 1));
		for (const views of [undefined, [], [finished]]) {
			const strip = createStrip(views);
			expect(strip.row()).toBeUndefined();
			expect(probe(strip, 200)).toEqual([]);
		}
		// Nor are the tabs it showed before clickable.
		const strip = createStrip([work("job-1", 1)]);
		strip.row();
		strip.state.views = [finished];
		strip.row();
		expect(probe(strip, 200)).toEqual([]);
	});
});

describe("live work navigation", () => {
	const agent = (n: number, overrides: Partial<ClientWorkItem> = {}) =>
		work(`agent-${n}`, n + 1, { kind: "subagent", title: `task ${n}`, ...overrides });

	it.each(["completed", "failed", "cancelled", "interrupted"] as const)(
		"drops a %s child immediately, keeping a selected transcript only until left",
		(outcome) => {
			const { strip, state } = createStrip([agent(2), agent(1)], "agent-2");
			expect(strip.agents()).toEqual([agent(1), agent(2)]);
			state.views = [agent(2), ended(agent(1), 5, outcome)];
			expect(strip.works()).toEqual([agent(2)]);
			expect(strip.agents()).toEqual([agent(2)]);
			state.views = [ended(agent(2), 5, outcome), ended(agent(1), 5, outcome)];
			expect(strip.works()).toEqual([ended(agent(2), 5, outcome)]);
			expect(strip.agents()).toEqual([]);
			state.activeTab = MAIN_WORK_TAB;
			expect(strip.works()).toEqual([]);
		},
	);

	it("keeps member states and call ordering independently of a running job", () => {
		const call = { toolCallId: "batch" };
		const job = work("wrapper", 1, call);
		const waiting = agent(3, { ...call, state: "awaiting_approval" });
		const suspended = { ...agent(4, call), suspended: true };
		const { strip, state } = createStrip([suspended, waiting, agent(1), job]);
		expect(strip.agents()).toEqual([waiting, suspended, agent(1)]);
		state.views = [waiting, job];
		expect(strip.agents()).toEqual([waiting]);
		expect(strip.works()[0]?.item.state).toBe("awaiting_approval");
		state.views = [job, ended(waiting)];
		expect(strip.agents()).toEqual([]);
		expect(strip.works()).toEqual([job]);
	});

	it.each(["job", "review", "host_action", "ext:swarm-review/run"] as const)("drops %s work once it ended", (kind) => {
		const { row, state } = createStrip([work("work-1", 1, { kind })]);
		expect(row()).toContain("Work work-1");
		for (const outcome of ["completed", "failed"] as const) {
			state.views = [work("work-1", 1, { kind })];
			row();
			state.views = [ended(work("work-1", 1, { kind }), 5, outcome)];
			expect(row(), outcome).toBeUndefined();
		}
	});
});

describe("work tab strip width", () => {
	beforeEach(() => {
		vi.useFakeTimers({ now: NOW });
	});

	const LOWER = "abcdefghijklmnopqrstuvwxyz";
	const lower = work("lower", 1, { title: LOWER });
	const upper = work("upper", 2, { title: LOWER.toUpperCase() });
	const short = work("short", 3, { title: "short" });
	const views = [short, upper, lower];

	it("cuts long titles to one width and leaves a short one whole", () => {
		const { row } = createStrip(views);
		expect(row(101)).toBe(`[ Main ] [ ⠋ Job: ${LOWER} ] [ ⠋ Job: ${LOWER.toUpperCase()} ] [ ⠋ Job: short ]`);
		expect(row(80)).toBe("[ Main ] [ ⠋ Job: abcdefghijklmn… ] [ ⠋ Job: ABCDEFGHIJKLMN… ] [ ⠋ Job: short ]");
		expect(row(73)).toBe("[ Main ] [ ⠋ Job: abcdefghijk… ] [ ⠋ Job: ABCDEFGHIJK… ] [ ⠋ Job: short ]");
	});

	it("moves the last inactive pills into the badge once titles would get shorter than 12 cells", () => {
		const { row, state } = createStrip(views);
		// The titles left over take the room the hidden pill gives.
		expect(row(72)).toBe("[ Main ] [ ⠋ Job: abcdefghijklmno… ] [ ⠋ Job: ABCDEFGHIJKLMNO… ] [ +1 ]");
		expect(row(40)).toBe("[ Main ] [ ⠋ Job: abcdefghijkl… ] [ +2 ]");
		expect(row(38)).toBe("[ Main ] [ +3 ]");
		state.activeTab = "short";
		expect(row(72)).toBe(`[ Main ] [ ⠋ Job: ${LOWER} ] [ ⠋ Job: short ] [ +1 ]`);
	});

	it("cuts the active pill, then drops the badge, when even they do not fit", () => {
		const { row, state } = createStrip([short, upper, work("lower", 1, { title: LOWER, seconds: 12 })], "lower");
		expect(row(43)).toBe("[ Main ] [ ⠋ Job: abcdefghijk… 12s ] [ +2 ]");
		expect(row(42)).toBe("[ Main ] [ ⠋ Job: abcdefghijklmn… ] [ +2 ]");
		expect(row(30)).toBe("[ Main ] [ ⠋ Job: ab… ] [ +2 ]");
		expect(row(21)).toBe("[ Main ] [ ⠋ ] [ +2 ]");
		expect(row(20)).toBe("[ Main ] [ ⠋ Job:… ]");
		expect(row(14)).toBe("[ Main ] [ ⠋ ]");
		expect(row(12)).toBe("[ Main ] [ ⠋");
		expect(row(5)).toBe("[ Mai");
		state.activeTab = MAIN_WORK_TAB;
		expect(row(15)).toBe("[ Main ] [ +3 ]");
		expect(row(14)).toBe("[ Main ]");
	});

	const KINDS: readonly ClientWorkItem["kind"][] = ["job", "review", "host_action", "ext:swarm-review/run"];
	const TITLES = [
		"npm test",
		"scout: inspect the authentication flow of the daemon",
		"修复终端中的滚动问题 🚀 然后部署",
		"👩‍💻 pair",
	];
	const STATES: readonly Parameters<typeof work>[2][] = [
		{ state: "cancelling" },
		{ state: "running" },
		{ suspended: true },
		{ state: "awaiting_approval" },
	];

	it.each(["", "1"])("fits one row at every width, with every pill either shown or counted (%j)", (reduceMotion) => {
		vi.stubEnv("REDUCE_MOTION", reduceMotion);
		for (const count of [0, 1, 3, 12]) {
			const items = Array.from({ length: count }, (_, index) =>
				work(`work-${index}`, index + 1, {
					kind: KINDS[index % KINDS.length]!,
					title: TITLES[index % TITLES.length]!,
					...STATES[index % STATES.length],
					...(index % 3 === 0 ? {} : { seconds: index * 50 }),
				}),
			).reverse();
			for (const activeTab of new Set([MAIN_WORK_TAB, ...(count > 0 ? ["work-0", `work-${count - 1}`] : [])])) {
				const strip = createStrip(items, activeTab);
				for (let width = 1; width <= 200; width++) {
					const where = `${count} items, ${activeTab} active, ${width} columns`;
					const row = strip.row(width);
					const tabs = probe(strip, width);
					if (count === 0) {
						expect(row, where).toBeUndefined();
						expect(tabs, where).toEqual([]);
						continue;
					}
					expect(visibleWidth(row!), where).toBeLessThanOrEqual(width);
					// Every tab drawn is clickable, over the columns it is drawn in.
					const drawn = bracketed(row!);
					expect(tabs, where).toMatchObject(drawn.map(({ first, last }) => ({ first, last })));
					const hidden = count - tabs.filter(({ id }) => id.startsWith("work-")).length;
					const badge = tabs.some(({ id }) => id === BADGE);
					expect(row!.includes("+"), where).toBe(badge);
					if (badge) expect(drawn.at(-1)?.text, where).toBe(`[ +${hidden} ]`);
					else if (width >= 23) expect(hidden, where).toBe(0);
					if (width !== 80 && width !== 160) continue;
					expect(tabs[0]?.id, where).toBe(MAIN_WORK_TAB);
					const active = tabs.find(({ id }) => id === activeTab);
					expect(active, where).toBeDefined();
					expect(sliceByColumn(row!, active!.last, 1), where).toBe("]");
				}
			}
		}
	});
});

describe("work tab strip style", () => {
	const level = chalk.level;
	afterEach(() => {
		chalk.level = level;
	});

	beforeEach(() => {
		chalk.level = 3;
		vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
	});

	/** The styles of the row's characters, by the text they are in, and those of the theme's colours. */
	async function styles({ strip }: ReturnType<typeof createStrip>) {
		const terminal = new VirtualTerminal(80, 3);
		const colors = (["accent", "muted", "dim", "warning"] as const).map((color) => theme.fg(color, "x")).join("");
		terminal.write(`\x1b[2J\x1b[H${strip.render(80).lines[0]}\r\n${colors}`);
		const row = (await terminal.flushAndGetViewport())[0]!;
		const [accent, muted, dim, warning] = [0, 1, 2, 3].map((x) => ({ ...terminal.getCellStyle(x, 1) }));
		const of = (text: string, from = 0) => {
			const start = row.indexOf(text, from);
			expect(start, `${text} in ${row}`).toBeGreaterThanOrEqual(0);
			return Array.from(text, (_, index) => terminal.getCellStyle(start + index, 0));
		};
		return { row, of, active: { ...accent, bold: true }, muted, dim, warning };
	}

	it("draws the active tab bold in the accent colour and the others subtly", async () => {
		const strip = createStrip(
			[
				work("job-2", 2, { title: "npm run a long check", seconds: 1000 }),
				work("job-1", 1, { title: "npm run another long check", seconds: 1000 }),
			],
			"job-1",
		);
		const { row, of, active, muted, dim } = await styles(strip);
		expect(active.foreground).not.toBe(muted!.foreground);
		expect(row).toMatch(/^\[ Main \] \[ . Job: npm run another… 16m 40s \] \[ . Job: npm run a long … 16m 40s \]$/);
		// Hover underlines spaces in their foreground color, including the gaps around the title.
		for (const style of of(row.slice(row.indexOf(" Job:"), row.indexOf("] [", 10) + 1)))
			expect(style).toEqual(active);
		const second = row.lastIndexOf("[");
		for (const style of of(row.slice(row.indexOf(" Job:", second), row.indexOf("…", second) + 1), second)) {
			expect(style).toEqual(muted);
		}
		for (const style of [...of("[", second), ...of(" 16m 40s ]", second), ...of("[")]) expect(style).toEqual(dim);
		for (const style of of("Main")) expect(style).toEqual(muted);

		strip.state.activeTab = MAIN_WORK_TAB;
		const main = await styles(strip);
		for (const style of main.of("[ Main ]")) expect(style).toEqual(active);
		for (const style of main.of("Job: npm")) expect(style).toEqual(muted);
	});

	it("draws the text of work that awaits approval in the warning colour, bold when active", async () => {
		const strip = createStrip([
			work("job-1", 2, { title: "npm test" }),
			work("action-1", 1, { kind: "host_action", title: "Install it", state: "awaiting_approval" }),
		]);
		const { row, of, muted, warning } = await styles(strip);
		expect(row).toBe("[ Main ] [ ? Action: Install it ] [ ⠋ Job: npm test ]");
		expect(warning!.foreground).not.toBe(muted!.foreground);
		for (const style of of("? Action: Install it")) expect(style).toEqual(warning);
		for (const style of of("Job: npm test")) expect(style).toEqual(muted);

		strip.state.activeTab = "action-1";
		const chosen = await styles(strip);
		for (const style of chosen.of("Action: Install it")) expect(style).toEqual({ ...warning, bold: true });
		for (const style of chosen.of("Job: npm test")) expect(style).toEqual(muted);
	});
});

describe("work tab strip spinner", () => {
	beforeEach(() => {
		vi.useFakeTimers({ now: NOW });
	});

	it("takes the frame of running work from the clock, and draws other states still", () => {
		const finished = ended(work("job-1", 1, { title: "ended" }));
		const { row } = createStrip(
			[
				work("action-1", 3, { title: "asks", state: "awaiting_approval" }),
				work("job-2", 2, { title: "runs" }),
				finished,
			],
			"job-1",
		);
		for (let step = 0; step <= LOADER_FRAMES.length; step++) {
			vi.setSystemTime(NOW + step * LOADER_INTERVAL_MS);
			const frame = LOADER_FRAMES[step % LOADER_FRAMES.length];
			const expected = `[ Main ] [ ⠰⠆ Job: ended ] [ ${frame} Job: runs ] [ ? Job: asks ]`;
			expect(row()).toBe(expected);
			expect(row()).toBe(expected);
			vi.setSystemTime(NOW + (step + 1) * LOADER_INTERVAL_MS - 1);
			expect(row()).toBe(expected);
		}
	});

	it("asks for one render per frame while running work shows, with one timer", () => {
		vi.setSystemTime(NOW + 30);
		const { row, requestRender } = createStrip([work("job-1", 1)]);
		requestRender.mockImplementation(() => {
			row();
			row();
		});
		row();
		row();
		expect(vi.getTimerCount()).toBe(1);
		vi.advanceTimersByTime(ANIMATION_INTERVAL_MS - 1);
		expect(requestRender).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(requestRender).toHaveBeenCalledTimes(1);
		for (let frame = 2; frame <= 5; frame++) {
			vi.advanceTimersByTime(ANIMATION_INTERVAL_MS);
			expect(requestRender).toHaveBeenCalledTimes(frame);
			expect(vi.getTimerCount()).toBe(1);
		}
		// A strip that is no longer rendered asks once more and then stops.
		requestRender.mockImplementation(() => undefined);
		vi.advanceTimersByTime(ANIMATION_INTERVAL_MS * 10);
		expect(requestRender).toHaveBeenCalledTimes(6);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("has no timer when no running pill shows", () => {
		const running = work("job-1", 1, { title: "npm run check" });
		const waiting = work("action-1", 2, { title: "install rust-analyzer", state: "awaiting_approval" });
		const suspended = work("agent-1", 3, { title: "scout", suspended: true });
		const { row, state } = createStrip([running], "job-1");
		const timersAfter = (views: WorkItemView[], width = 200): number => {
			state.views = views;
			row(width);
			return vi.getTimerCount();
		};
		expect(timersAfter([running])).toBe(1);
		expect(timersAfter([ended(running)])).toBe(0);
		expect(timersAfter([running])).toBe(1);
		state.activeTab = "action-1";
		expect(timersAfter([suspended, waiting])).toBe(0);
		expect(timersAfter([running, waiting])).toBe(1);
		// The running pill is in the badge.
		expect(timersAfter([running, waiting], 50)).toBe(0);
		expect(row(50)).toContain("[ +1 ]");
		state.activeTab = MAIN_WORK_TAB;
		expect(timersAfter([running])).toBe(1);
		expect(timersAfter([])).toBe(0);
	});

	it("has no timer once disposed, also when rendered again", () => {
		const { strip, row, requestRender } = createStrip([work("job-1", 1)]);
		row();
		expect(vi.getTimerCount()).toBe(1);
		strip.dispose();
		expect(vi.getTimerCount()).toBe(0);
		row();
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(1000);
		expect(requestRender).not.toHaveBeenCalled();
	});

	it("draws running work still, without a timer, when motion is reduced", () => {
		vi.stubEnv("REDUCE_MOTION", "1");
		const { row } = createStrip([work("job-1", 1, { title: "npm test" })]);
		expect(row()).toBe("[ Main ] [ ⠊⠱ Job: npm test ]");
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("work tab strip mouse", () => {
	const WIDTH = 120;
	const TITLES = ["npm test", "🚀 deploy 👩‍💻 now", "修复终端中的滚动问题", "ascii again", "hidden one", "hidden two"];

	function pointerShapes(rawWrites: string[]) {
		return Array.from(rawWrites.join("").matchAll(/\x1b\]22;(\w*)\x1b\\/g), (match) => match[1]);
	}

	/** The strip between a transcript and an editor, as entries of the layout root. */
	async function mount(width = WIDTH, activeTab = "work-1") {
		// A still glyph, so that the text copied is known.
		vi.stubEnv("REDUCE_MOTION", "1");
		const views = TITLES.map((title, index) =>
			work(`work-${index}`, index + 1, { title, kind: index % 2 === 0 ? "job" : "review" }),
		).reverse();
		const strip = createStrip(views, activeTab);
		const rawWrites: string[] = [];
		const terminal = new VirtualTerminal(width, 6, { rawWrites, ignoreOsc8: true });
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		strip.requestRender.mockImplementation(() => tui.requestRender());
		tui.setLayoutRoot(
			new VStack([
				{ component: new Text("transcript", 0, 0), basis: 0, grow: 1 },
				{ component: strip.strip, shrink: 0 },
				{ component: new Text("editor", 0, 0), basis: 1, shrink: 0 },
			]),
		);
		tui.start();
		disposals.push(() => tui.stop());
		tui.renderNow();
		await terminal.waitForRender();
		const y = terminal.getViewport().findIndex((line) => line.startsWith("[ Main ]".slice(0, width)));
		expect(y).toBe(4);
		const send = (button: number, x: number, end: "M" | "m") =>
			terminal.sendInput(`\x1b[<${button};${x + 1};${y + 1}${end}`);
		return { ...strip, terminal, rawWrites, copied, send, tabs: bracketed(strip.row(width)!) };
	}

	it("shows the hand over the whole tab or overflow but underlines only inside the brackets", async () => {
		const { tabs, terminal, rawWrites, send, onSelect, onOpenInspector } = await withTerminalContext(
			{ TERM_PROGRAM: "ghostty", REDUCE_MOTION: "1" },
			// Fit Main, the first job and overflow. Headless xterm counts the next title's rocket as one cell.
			() => mount(40, "work-0"),
		);
		expect(tabs.at(-1)?.text).toBe("[ +5 ]");
		const gap = tabs[1]!.last + 1;
		for (const x of [tabs[0]!.first, tabs[1]!.last, gap, tabs.at(-1)!.first]) {
			send(35, x, "M");
			await terminal.waitForRender();
			const hovered = tabs.find(({ first, last }) => x >= first && x <= last);
			for (let col = 0; col < terminal.columns; col++) {
				const inside = hovered !== undefined && col > hovered.first && col < hovered.last;
				expect(terminal.getCellStyle(col, 4).underline, `pointer ${x}, column ${col}`).toBe(inside);
			}
		}
		expect(pointerShapes(rawWrites)).toEqual(["pointer", "", "pointer"]);
		expect(onSelect).not.toHaveBeenCalled();
		expect(onOpenInspector).not.toHaveBeenCalled();
	});

	it.each([
		{ line: "[ Mai", id: MAIN_WORK_TAB },
		{ line: "[ Main ] [", id: "work-0" },
	])(
		"keeps the clipped tab in '$line' clickable and underlines through its last visible letter",
		async ({ line, id }) => {
			const { terminal, rawWrites, send, onSelect } = await withTerminalContext(
				{ TERM_PROGRAM: "ghostty", REDUCE_MOTION: "1" },
				() => mount(line.length, "work-0"),
			);
			expect(terminal.getViewport()[4]).toBe(line);
			const bracket = line.lastIndexOf("[");
			send(35, bracket, "M");
			await terminal.waitForRender();
			expect(pointerShapes(rawWrites)).toEqual(["pointer"]);
			for (let col = 0; col < line.length; col++) {
				expect(terminal.getCellStyle(col, 4).underline).toBe(col > bracket);
			}
			send(0, bracket, "M");
			send(0, bracket, "m");
			expect(onSelect).toHaveBeenCalledExactlyOnceWith(id);
		},
	);

	it("follows the agent count between editor and strip, then lets keyboard selection win inside the popup", async () => {
		vi.stubEnv("REDUCE_MOTION", "1");
		const { strip, editor, state, onSelect } = createStrip([
			work("second", 2, { kind: "subagent" }),
			work("first", 1, { kind: "subagent" }),
		]);
		const rawWrites: string[] = [];
		const terminal = new VirtualTerminal(60, 6, { rawWrites, ignoreOsc8: true });
		const tui = new TuiAltScreen(terminal);
		tui.setLayoutRoot(new VStack([{ component: new Text("", 0, 0), basis: 0, grow: 1 }, strip, editor]));
		const picker = new SubagentPicker({
			agents: () => strip.agents(),
			onSelect,
			onCancel: () => tui.hideOverlay(),
			requestRender: () => tui.requestRender(),
		});
		strip.count.onOpen = () =>
			tui.showOverlay(picker, {
				width: 32,
				popup: {
					anchor: () => strip.count.anchor,
					onHeight: (height) => picker.setHeight(height),
					onDismiss: () => tui.hideOverlay(),
				},
			});
		withTerminalContext({ TERM_PROGRAM: "iTerm.app" }, () => tui.start());
		disposals.push(() => tui.stop());
		await terminal.waitForRender();
		terminal.sendInput("\x1b[<35;54;6M");
		await terminal.waitForRender();
		expect(terminal.getCellStyle(53, 5).underline).toBe(true);
		state.activeTab = "first";
		tui.requestRender();
		await terminal.waitForRender();
		expect(terminal.getCellStyle(53, 5).underline).toBe(false);
		expect(terminal.getViewport()[4]).toContain("2 agents");
		terminal.sendInput("\x1b[<35;54;5M");
		await terminal.waitForRender();
		expect(terminal.getCellStyle(53, 4).underline).toBe(true);
		terminal.sendInput("\x1b[<0;54;5M");
		terminal.sendInput("\x1b[<0;54;5m");
		await terminal.waitForRender();
		expect(terminal.getCellStyle(53, 4).underline).toBe(false);
		terminal.sendInput("\x1b[<35;45;3M");
		await terminal.waitForRender();
		expect(pointerShapes(rawWrites)).toEqual(["hand2", "", "hand2", "", "hand2"]);
		expect(terminal.getCellStyle(44, 2).underline).toBe(false);
		expect(terminal.getViewport()[2]).toContain("› ⠊⠱ Work second");
		terminal.sendInput("\x1b[A");
		await terminal.waitForRender();
		expect(terminal.getViewport()[1]).toContain("› ⠊⠱ Work first");
		terminal.sendInput("\r");
		expect(onSelect).toHaveBeenCalledExactlyOnceWith("first");
	});

	it("reports a press on the first and the last cell of every tab", async () => {
		const { tabs, send, onSelect, onOpenInspector, copied, terminal } = await mount();
		expect(tabs.map(({ text }) => text)).toEqual([
			"[ Main ]",
			"[ ⠊⠱ Job: npm test ]",
			"[ ⠊⠱ Review: 🚀 deploy 👩‍💻 … ]",
			"[ ⠊⠱ Job: 修复终端中的… ]",
			"[ ⠊⠱ Review: ascii again ]",
			"[ +2 ]",
		]);
		for (const [index, { text, first, last }] of tabs.entries()) {
			for (const x of [first, last]) {
				onSelect.mockClear();
				onOpenInspector.mockClear();
				send(0, x, "M");
				send(0, x, "m");
				const id = index === 0 ? MAIN_WORK_TAB : `work-${index - 1}`;
				const badge = index === tabs.length - 1;
				expect(onSelect.mock.calls, `${text} at ${x}`).toEqual(badge ? [] : [[id]]);
				expect(onOpenInspector, `${text} at ${x}`).toHaveBeenCalledTimes(badge ? 1 : 0);
			}
		}
		await terminal.waitForRender();
		expect(copied).toEqual([]);
	});

	it("leaves a press in a gap to the text selection", async () => {
		const { tabs, send, onSelect, onOpenInspector, copied, terminal } = await mount();
		const gap = tabs[0]!.last + 1;
		expect(tabs[1]!.first).toBe(gap + 1);
		send(0, gap, "M");
		send(32, tabs[1]!.last, "M");
		send(0, tabs[1]!.last, "m");
		await terminal.waitForRender();
		expect(copied.map((text) => text.trim())).toEqual(["[ ⠊⠱ Job: npm test ]"]);
		expect(onSelect).not.toHaveBeenCalled();
		expect(onOpenInspector).not.toHaveBeenCalled();
	});

	it("handles only a left press on a tab", async () => {
		const { tabs, send, terminal, onSelect, onOpenInspector } = await mount();
		const { first, last } = tabs[1]!;
		send(2, first, "M"); // right press
		send(2, first, "m");
		send(1, first, "M"); // middle press
		send(1, first, "m");
		send(0, first, "m"); // release without press
		send(35, first, "M"); // passive move
		terminal.sendInput(`\x1b[<0;${first + 1};6M`); // row below strip
		terminal.sendInput(`\x1b[<0;${first + 1};6m`);
		send(0, last + 1, "M"); // gap between tabs
		send(0, last + 1, "m");
		send(0, tabs.at(-1)!.last + 1, "M"); // past last tab
		send(0, tabs.at(-1)!.last + 1, "m");
		expect(onSelect).not.toHaveBeenCalled();
		expect(onOpenInspector).not.toHaveBeenCalled();
		send(0, first, "M");
		send(0, first, "m");
		expect(onSelect).toHaveBeenCalledExactlyOnceWith("work-0");
	});
});
