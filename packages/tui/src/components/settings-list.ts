import { fuzzyFilter } from "../fuzzy.ts";
import { type InlineButton, withInlineButtons } from "../inline-buttons.ts";
import { getKeybindings } from "../keybindings.ts";
import { createRenderFrame, type RenderFrame } from "../render-frame.ts";
import type { Component, MouseWheelEvent } from "../tui.ts";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../utils.ts";
import { Input } from "./input.ts";

export interface SettingItem {
	/** Unique identifier for this setting */
	id: string;
	/** Display label (left side) */
	label: string;
	/** Optional description shown when selected */
	description?: string;
	/** Current value to display (right side) */
	currentValue: string;
	/** Optional section heading used to group related settings */
	section?: string;
	/** If provided, Enter/Space cycles through these values */
	values?: string[];
	/** If provided, Enter opens this submenu. Receives current value and done callback. */
	submenu?: (currentValue: string, done: (selectedValue?: string) => void) => Component;
}

export interface SettingsListTheme {
	label: (text: string, selected: boolean) => string;
	value: (text: string, selected: boolean) => string;
	selectedRow?: (text: string) => string;
	description: (text: string) => string;
	cursor: string;
	hint: (text: string) => string;
	section?: (text: string) => string;
}

export interface SettingsListOptions {
	enableSearch?: boolean;
	requestRender?: () => void;
}

export class SettingsList implements Component {
	private items: SettingItem[];
	private filteredItems: SettingItem[];
	private theme: SettingsListTheme;
	private selectedIndex = 0;
	private scrollTop = 0;
	// A caller can reconcile the displayed item in place without losing the next step in a cycle.
	private readonly choices = new Map<SettingItem, string>();
	private maxVisible: number;
	private onChange: (id: string, newValue: string) => void;
	private onCancel: () => void;
	private requestRender: (() => void) | undefined;
	private searchInput?: Input;
	private searchEnabled: boolean;

	// Submenu state
	private submenuComponent: Component | null = null;
	private submenuItemIndex: number | null = null;

	constructor(
		items: SettingItem[],
		maxVisible: number,
		theme: SettingsListTheme,
		onChange: (id: string, newValue: string) => void,
		onCancel: () => void,
		options: SettingsListOptions = {},
	) {
		this.items = items;
		this.filteredItems = items;
		this.maxVisible = maxVisible;
		this.theme = theme;
		this.onChange = onChange;
		this.onCancel = onCancel;
		this.requestRender = options.requestRender;
		this.searchEnabled = options.enableSearch ?? false;
		if (this.searchEnabled) {
			this.searchInput = new Input();
		}
	}

	/** Reset both the displayed value and the starting point for cycling. */
	updateValue(id: string, newValue: string): void {
		const item = this.items.find((i) => i.id === id);
		if (item) {
			this.choices.set(item, newValue);
			item.currentValue = newValue;
		}
	}

	invalidate(): void {
		this.submenuComponent?.invalidate?.();
	}

	render(width: number): RenderFrame {
		// If submenu is active, render it instead
		if (this.submenuComponent) {
			return this.submenuComponent.render(width);
		}

		return this.renderMainList(width);
	}

	private renderMainList(width: number): RenderFrame {
		const lines: string[] = [];
		const buttons: InlineButton[] = [];

		if (this.searchEnabled && this.searchInput) {
			for (const line of this.searchInput.render(width).lines) lines.push(line);
			lines.push("");
		}

		if (this.items.length === 0) {
			lines.push(this.theme.hint("  No settings available"));
			if (this.searchEnabled) {
				this.addHintLine(lines, width);
			}
			return createRenderFrame(lines);
		}

		const displayItems = this.searchEnabled ? this.filteredItems : this.items;
		if (displayItems.length === 0) {
			lines.push(truncateToWidth(this.theme.hint("  No matching settings"), width));
			this.addHintLine(lines, width);
			return createRenderFrame(lines);
		}

		// Keep the visible window sticky so pointer hover does not scroll rows out from under the cursor.
		const maxStart = Math.max(0, displayItems.length - this.maxVisible);
		this.scrollTop = Math.max(0, Math.min(this.scrollTop, maxStart));
		if (this.selectedIndex < this.scrollTop) this.scrollTop = this.selectedIndex;
		else if (this.selectedIndex >= this.scrollTop + this.maxVisible) {
			this.scrollTop = this.selectedIndex - this.maxVisible + 1;
		}
		const startIndex = this.scrollTop;
		const endIndex = Math.min(startIndex + this.maxVisible, displayItems.length);

		// Calculate max label width for alignment
		const maxLabelWidth = Math.min(
			30,
			this.items.reduce((max, item) => Math.max(max, visibleWidth(item.label)), 0),
		);

		// Render visible items
		const hoverSelects = this.requestRender !== undefined;
		for (let i = startIndex; i < endIndex; i++) {
			const item = displayItems[i];
			if (!item) continue;

			const previousSection = i > startIndex ? displayItems[i - 1]?.section : undefined;
			if (item.section && (i === startIndex || item.section !== previousSection)) {
				if (i > startIndex) lines.push("");
				const sectionText = `  ${item.section.toUpperCase()}`;
				lines.push(truncateToWidth(this.theme.section?.(sectionText) ?? this.theme.hint(sectionText), width));
			}

			const isSelected = i === this.selectedIndex;
			const prefix = isSelected ? this.theme.cursor : "  ";
			const prefixWidth = visibleWidth(prefix);

			// Pad label to align values
			const labelPadded = item.label + " ".repeat(Math.max(0, maxLabelWidth - visibleWidth(item.label)));
			const labelText = this.theme.label(labelPadded, isSelected);

			// Calculate space for value
			const separator = "  ";
			const usedWidth = prefixWidth + maxLabelWidth + visibleWidth(separator);
			const valueMaxWidth = width - usedWidth - 2;

			const valueText = this.theme.value(truncateToWidth(item.currentValue, valueMaxWidth, ""), isSelected);

			const rowY = lines.length;
			const rendered = truncateToWidth(prefix + labelText + separator + valueText, width);
			if (isSelected && this.theme.selectedRow) {
				const padded = rendered + " ".repeat(Math.max(0, width - visibleWidth(rendered)));
				lines.push(this.theme.selectedRow(padded));
			} else {
				lines.push(rendered);
			}
			const rowWidth = hoverSelects ? width : Math.min(width, visibleWidth(rendered));
			if (rowWidth > 0) {
				buttons.push({
					x: 0,
					y: rowY,
					width: rowWidth,
					...(hoverSelects
						? {
								onHover: () => {
									const currentList = this.searchEnabled ? this.filteredItems : this.items;
									const currentIndex = currentList.indexOf(item);
									if (currentIndex === -1 || this.selectedIndex === currentIndex) return;
									this.selectedIndex = currentIndex;
									this.requestRender?.();
								},
							}
						: { hoverInset: { left: visibleWidth(prefix), right: 0 } }),
					onPress: () => {
						const currentList = this.searchEnabled ? this.filteredItems : this.items;
						const currentIndex = currentList.indexOf(item);
						if (currentIndex === -1) return;
						this.selectedIndex = currentIndex;
						this.activateItem();
					},
				});
			}
		}

		// Add scroll indicator if needed
		if (startIndex > 0 || endIndex < displayItems.length) {
			const scrollText = `  (${this.selectedIndex + 1}/${displayItems.length})`;
			lines.push(this.theme.hint(truncateToWidth(scrollText, width - 2, "")));
		}

		// Add description for selected item
		const selectedItem = displayItems[this.selectedIndex];
		if (selectedItem?.description) {
			lines.push("");
			const wrappedDesc = wrapTextWithAnsi(selectedItem.description, width - 4);
			for (const line of wrappedDesc) {
				lines.push(this.theme.description(`  ${line}`));
			}
		}

		// Add hint
		this.addHintLine(lines, width);

		const frame = createRenderFrame(lines);
		return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
	}

	handleInput(data: string): void {
		// If submenu is active, delegate all input to it
		// The submenu's onCancel (triggered by escape) will call done() which closes it
		if (this.submenuComponent) {
			this.submenuComponent.handleInput?.(data);
			return;
		}

		// Main list input handling
		const kb = getKeybindings();
		const query = this.searchQuery;
		const displayItems = this.searchEnabled ? this.filteredItems : this.items;
		if (kb.matches(data, "tui.select.up")) {
			if (displayItems.length === 0) return;
			this.selectedIndex = this.selectedIndex === 0 ? displayItems.length - 1 : this.selectedIndex - 1;
		} else if (kb.matches(data, "tui.select.down")) {
			if (displayItems.length === 0) return;
			this.selectedIndex = this.selectedIndex === displayItems.length - 1 ? 0 : this.selectedIndex + 1;
		} else if (kb.matches(data, "tui.select.confirm") || (data === " " && !query)) {
			this.activateItem();
		} else if (kb.matches(data, "tui.select.cancel")) {
			this.onCancel();
		} else if (this.searchEnabled && this.searchInput) {
			this.searchInput.handleInput(data);
			// Filtering selects the first match, so a space after the search must not filter again.
			if (this.searchQuery !== query) this.applyFilter(this.searchQuery);
		}
	}

	handleWheel(event: MouseWheelEvent): boolean {
		if (this.submenuComponent) {
			return this.submenuComponent.handleWheel?.(event) === true;
		}
		const displayItems = this.searchEnabled ? this.filteredItems : this.items;
		if (displayItems.length <= this.maxVisible) return false;
		const maxStart = displayItems.length - this.maxVisible;
		const prev = Math.max(0, Math.min(this.scrollTop, maxStart));
		const next = Math.max(0, Math.min(prev + event.direction, maxStart));
		const delta = next - prev;
		if (delta !== 0) {
			this.scrollTop = next;
			this.selectedIndex = Math.max(next, Math.min(next + this.maxVisible - 1, this.selectedIndex + delta));
			this.requestRender?.();
		}
		return true;
	}

	/** The search without its outer spaces; empty in a list without a search field. */
	private get searchQuery(): string {
		return this.searchInput?.getValue().trim() ?? "";
	}

	private activateItem(): void {
		const item = this.searchEnabled ? this.filteredItems[this.selectedIndex] : this.items[this.selectedIndex];
		if (!item) return;

		if (item.submenu) {
			// Open submenu, passing current value so it can pre-select correctly
			this.submenuItemIndex = this.selectedIndex;
			this.submenuComponent = item.submenu(item.currentValue, (selectedValue?: string) => {
				if (selectedValue !== undefined) {
					item.currentValue = selectedValue;
					this.onChange(item.id, selectedValue);
				}
				this.closeSubmenu();
			});
		} else if (item.values && item.values.length > 0) {
			// Cycle through values
			const currentIndex = item.values.indexOf(this.choices.get(item) ?? item.currentValue);
			const nextIndex = (currentIndex + 1) % item.values.length;
			const newValue = item.values[nextIndex];
			if (newValue === undefined) return;
			this.choices.set(item, newValue);
			item.currentValue = newValue;
			this.onChange(item.id, newValue);
		}
	}

	private closeSubmenu(): void {
		this.submenuComponent = null;
		// Restore selection to the item that opened the submenu
		if (this.submenuItemIndex !== null) {
			this.selectedIndex = this.submenuItemIndex;
			this.submenuItemIndex = null;
		}
	}

	private applyFilter(query: string): void {
		this.filteredItems = fuzzyFilter(this.items, query, (item) => item.label);
		this.selectedIndex = 0;
		this.scrollTop = 0;
	}

	private addHintLine(lines: string[], width: number): void {
		lines.push("");
		lines.push(
			truncateToWidth(
				this.theme.hint(
					this.searchEnabled
						? `  Type to search · ${this.searchQuery ? "Enter" : "Enter/Space"} to change · Esc to cancel`
						: "  Enter/Space to change · Esc to cancel",
				),
				width,
			),
		);
	}
}
