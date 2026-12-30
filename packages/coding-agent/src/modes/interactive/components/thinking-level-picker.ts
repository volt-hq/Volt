import type { ThinkingLevel } from "@hansjm10/volt-agent-core";
import {
	type Component,
	createRenderFrame,
	getKeybindings,
	type InlineButton,
	type RenderFrame,
	truncateToWidth,
	visibleWidth,
	withInlineButtons,
} from "@hansjm10/volt-tui";
import { theme } from "../../../core/theme/runtime.ts";

export interface ThinkingLevelPickerOptions {
	readonly levels: () => readonly ThinkingLevel[];
	readonly current: () => ThinkingLevel;
	readonly requestRender: () => void;
	readonly onSelect: (level: ThinkingLevel) => void;
	readonly onCancel: () => void;
}

/** Bounded popup list anchored above the footer for picking a reasoning thinking level. */
export class ThinkingLevelPicker implements Component {
	private readonly options: ThinkingLevelPickerOptions;
	private selected: ThinkingLevel | undefined;
	private first = 0;
	private height = 10;
	private size = 8;

	constructor(options: ThinkingLevelPickerOptions, selected?: ThinkingLevel) {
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
		else if (keys.matches(data, "tui.select.confirm")) this.choose(this.selected);
		else if (keys.matches(data, "tui.select.up")) this.move(-1);
		else if (keys.matches(data, "tui.select.down")) this.move(1);
		else if (keys.matches(data, "tui.select.pageUp")) this.move(-this.size);
		else if (keys.matches(data, "tui.select.pageDown")) this.move(this.size);
	}

	scroll(direction: -1 | 1): void {
		this.first = Math.max(0, this.first + direction);
		this.move(direction);
	}

	private move(delta: number): void {
		const levels = this.options.levels();
		if (levels.length === 0) return;
		const index = Math.max(0, levels.indexOf(this.selected ?? this.options.current()));
		this.selected = levels[Math.max(0, Math.min(levels.length - 1, index + delta))];
		this.options.requestRender();
	}

	private choose(level: ThinkingLevel | undefined): void {
		if (level !== undefined && this.options.levels().includes(level)) this.options.onSelect(level);
	}

	render(width: number): RenderFrame {
		const levels = this.options.levels();
		if (!levels.length || width < 1 || this.height < 1) return createRenderFrame([]);
		const framed = this.height >= 3 && width >= 8;
		const inner = width - (framed ? 2 : 0);
		const size = Math.min(8, this.height - (framed ? 2 : 0), levels.length);
		this.size = size;
		const currentLevel = this.options.current();
		const selectedIndex = Math.max(0, levels.indexOf(this.selected ?? currentLevel));
		this.selected = levels[selectedIndex]!;
		this.first = Math.max(
			0,
			Math.min(Math.max(this.first, selectedIndex - size + 1), selectedIndex, levels.length - size),
		);
		const border = (text: string) => theme.fg("borderAccent", text);
		const lines: string[] = [];
		const buttons: InlineButton[] = [];
		if (framed) {
			const title = "─ Thinking ";
			const header =
				visibleWidth(title) <= inner ? `${title}${"─".repeat(inner - visibleWidth(title))}` : "─".repeat(inner);
			lines.push(border(`╭${header}╮`));
		}
		for (const level of levels.slice(this.first, this.first + size)) {
			buttons.push({
				x: 0,
				y: lines.length,
				width,
				onPress: () => this.choose(level),
				onHover: () => {
					if (this.selected === level) return;
					this.selected = level;
					this.options.requestRender();
				},
			});
			const active = level === this.selected;
			const isCurrent = level === currentLevel;
			const prefix = active ? theme.fg("accent", "› ") : "  ";
			const check = isCurrent ? `${theme.fg("success", "✓")} ` : " ";
			const room = Math.max(0, inner - visibleWidth(prefix) - visibleWidth(check));
			const label = truncateToWidth(active ? theme.fg("accent", level) : theme.fg("text", level), room, "");
			const gap = " ".repeat(Math.max(0, room - visibleWidth(label)));
			const row = truncateToWidth(`${prefix}${label}${gap}${check}`, inner, "");
			const styled = active ? theme.bg("selectedBg", row) : row;
			lines.push(framed ? border("│") + styled + border("│") : styled);
		}
		if (framed) {
			const position = levels.length > size ? ` ${selectedIndex + 1}/${levels.length} ` : "";
			const hint = visibleWidth(position) <= inner ? position : "";
			lines.push(border(`╰${"─".repeat(inner - visibleWidth(hint))}${hint}╯`));
		}
		return withInlineButtons(createRenderFrame(lines), buttons);
	}
}
