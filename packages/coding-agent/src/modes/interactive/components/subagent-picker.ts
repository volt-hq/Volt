import {
	type Component,
	Container,
	createRenderFrame,
	getKeybindings,
	LOADER_FRAMES,
	LOADER_INTERVAL_MS,
	type MouseEvent,
	type RenderFrame,
	sliceByColumn,
	truncateToWidth,
	visibleWidth,
} from "@hansjm10/volt-tui";
import { theme } from "../../../core/theme/runtime.ts";
import { stripAnsi } from "../../../utils/ansi.ts";
import { isReducedMotion } from "./art/braille-canvas.ts";
import { styledWorkGlyph, type WorkItemView, workStateLabel, workTiming, workTitle } from "./work-inspector.ts";

/** The strip drives the shared animation clock, including while only the border count shows. */
function agentGlyph(agent: WorkItemView, now: number): string {
	const spinner = isReducedMotion()
		? undefined
		: LOADER_FRAMES[Math.floor(now / LOADER_INTERVAL_MS) % LOADER_FRAMES.length];
	return styledWorkGlyph(agent, spinner);
}

/** One target shared between the composer on Main and the strip in a read-only view. */
export class AgentCount {
	anchor: Component | undefined;
	onOpen?: () => void;
	private start = 0;
	private end = 0;

	place(host: Component, agents: readonly WorkItemView[], right: number, left = 0): string {
		this.anchor = undefined;
		if (!agents.length || right <= left) return "";
		const lead =
			agents.find((agent) => workStateLabel(agent) === "awaiting approval") ??
			agents.find((agent) => workStateLabel(agent) === "running") ??
			agents[0]!;
		const label = `${agents.length} agent${agents.length === 1 ? "" : "s"}`;
		const arrow = theme.fg("accent", "▴");
		const full = `${agentGlyph(lead, Date.now())} ${theme.bold(label)} ${arrow}`;
		const text = visibleWidth(full) <= right - left ? full : `${agents.length} ${arrow}`;
		this.start = right - visibleWidth(text);
		if (this.start < left) return "";
		this.end = right;
		this.anchor = host;
		return text;
	}

	press(host: Component, event: MouseEvent): boolean {
		if (host !== this.anchor || event.kind !== "down" || event.button !== "left" || event.y !== 0) return false;
		if (event.x < this.start || event.x >= this.end) return false;
		this.onOpen?.();
		return true;
	}
}

/** The layout gives mouse input to this box, not the editor inside it. */
export class WorkEditorContainer extends Container {
	private readonly count: AgentCount;
	private prepared: { width: number; frame: RenderFrame } | undefined;

	constructor(count: AgentCount) {
		super();
		this.count = count;
	}

	handleMouse(event: MouseEvent): boolean {
		return this.count.press(this, event);
	}

	override render(width: number): RenderFrame {
		const prepared = this.prepared;
		this.prepared = undefined;
		if (prepared?.width === width) return prepared.frame;
		if (this.count.anchor === this) this.count.anchor = undefined;
		return super.render(width);
	}

	/** The strip is measured first. Render the editor once so it can decline the count before the strip fits its tabs. */
	placeCount(width: number, agents: readonly WorkItemView[]): boolean {
		const frame = super.render(width);
		this.prepared = { width, frame };
		const top = frame.lines[0] ?? "";
		// Replace only spare horizontal strokes, preserving the styled corners, mode and scroll label.
		const spare = /─+(?=╮$)/u.exec(stripAnsi(top))?.[0].length ?? 0;
		const right = width - 3;
		const badge = this.count.place(this, agents, right, width - spare + 1);
		if (!badge) return false;
		const prefix = sliceByColumn(top, 0, right - visibleWidth(badge) - 1, true);
		// Include the trailing style reset after the corner.
		const suffix = sliceByColumn(top, right + 1, 3, true);
		this.prepared.frame = createRenderFrame(
			[`${prefix}\x1b[0m ${badge} ${suffix}`, ...frame.lines.slice(1)],
			frame.images,
		);
		return true;
	}
}

interface PickerOptions {
	readonly agents: () => readonly WorkItemView[];
	readonly requestRender: () => void;
	readonly onSelect: (workId: string) => void;
	readonly onCancel: () => void;
}

/** A bounded window of one-cell-high rows. Work IDs, never shortened labels, identify rows. */
export class SubagentPicker implements Component {
	private readonly options: PickerOptions;
	private selected: string | undefined;
	private first = 0;
	private height = 10;
	private size = 8;
	private rows: string[] = [];

	constructor(options: PickerOptions, selected?: string) {
		this.options = options;
		this.selected = selected;
	}

	invalidate(): void {}

	setHeight(rows: number): void {
		this.height = rows;
	}

	handleInput(data: string): void {
		const keys = getKeybindings();
		if (keys.matches(data, "tui.select.cancel")) this.options.onCancel();
		else if (keys.matches(data, "tui.select.confirm")) this.open(this.selected);
		else if (keys.matches(data, "tui.select.up")) this.move(-1);
		else if (keys.matches(data, "tui.select.down")) this.move(1);
		else if (keys.matches(data, "tui.select.pageUp")) this.move(-this.size);
		else if (keys.matches(data, "tui.select.pageDown")) this.move(this.size);
	}

	handleMouse(event: MouseEvent): boolean {
		const id = this.rows[event.y];
		if (!id) return false;
		if (event.kind === "move" && event.button === "none") {
			if (id !== this.selected) {
				this.selected = id;
				this.options.requestRender();
			}
		} else if (event.kind === "down" && event.button === "left") this.open(id);
		else return false;
		return true;
	}

	scroll(direction: -1 | 1): void {
		this.first = Math.max(0, this.first + direction);
		this.move(direction);
	}

	private move(delta: number): void {
		const agents = this.options.agents();
		const index = agents.findIndex(({ item }) => item.workId === this.selected);
		this.selected = agents[Math.max(0, Math.min(agents.length - 1, index + delta))]?.item.workId;
		this.options.requestRender();
	}

	private open(id: string | undefined): void {
		// The work may have changed since this row was painted. Never open the item that has taken its place.
		if (id && this.options.agents().some(({ item }) => item.workId === id)) this.options.onSelect(id);
	}

	render(width: number): RenderFrame {
		const agents = this.options.agents();
		this.rows = [];
		if (!agents.length || width < 1 || this.height < 1) return createRenderFrame([]);
		const framed = this.height >= 3 && width >= 8;
		const inner = width - (framed ? 2 : 0);
		const size = Math.min(8, this.height - (framed ? 2 : 0), agents.length);
		this.size = size;
		const selected = Math.max(
			0,
			agents.findIndex(({ item }) => item.workId === this.selected),
		);
		this.selected = agents[selected]!.item.workId;
		this.first = Math.max(0, Math.min(Math.max(this.first, selected - size + 1), selected, agents.length - size));
		const border = (text: string) => theme.fg("borderAccent", text);
		const now = Date.now();
		const lines: string[] = [];
		if (framed) lines.push(border(`╭${"─".repeat(inner)}╮`));
		for (const agent of agents.slice(this.first, this.first + size)) {
			const { workId } = agent.item;
			this.rows[lines.length] = workId;
			const active = workId === this.selected;
			const prefix = `${active ? theme.fg("accent", "›") : " "} ${agentGlyph(agent, now)} `;
			const title = workTitle(agent.item);
			const parts = /^([\w.-]+): (.+)$/u.exec(title);
			const task = parts?.[2] ?? title;
			// Prefer the filename over a long shared directory or instruction prefix.
			const path = /(?:^|\s)[/\\]?(?:[^\s/\\]+[/\\])+([^\s/\\]+\.[\w-]+)/u.exec(task);
			const name = path && visibleWidth(task) > 28 ? path[1]! : task;
			const timing = workTiming(agent, now);
			const meta = [parts?.[1], timing].filter(Boolean).join("  ");
			const room = inner - visibleWidth(prefix);
			const tail = [meta, timing].find((value) => value && visibleWidth(name) + visibleWidth(value) + 3 <= room);
			const text = truncateToWidth(name, Math.max(0, room));
			const gap = " ".repeat(Math.max(0, room - visibleWidth(text) - visibleWidth(tail ?? "")));
			const row = truncateToWidth(prefix + text + gap + (tail ? theme.fg("muted", tail) : ""), inner, "");
			const styled = active ? theme.bg("selectedBg", row) : row;
			lines.push(framed ? border("│") + styled + border("│") : styled);
		}
		if (framed) {
			const position = agents.length > size ? ` ${selected + 1}/${agents.length} ` : "";
			const hint = visibleWidth(position) <= inner ? position : "";
			lines.push(border(`╰${"─".repeat(inner - visibleWidth(hint))}${hint}╯`));
		}
		return createRenderFrame(lines);
	}
}
