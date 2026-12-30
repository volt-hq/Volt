/**
 * Generic selector component for extensions.
 * Displays a list of string options with keyboard navigation.
 */

import {
	type Component,
	Container,
	createRenderFrame,
	getKeybindings,
	type InlineButton,
	type MouseWheelEvent,
	type RenderFrame,
	Spacer,
	Text,
	type TUI,
	truncateToWidth,
	visibleWidth,
	withInlineButtons,
} from "@hansjm10/volt-tui";
import { theme } from "../../../core/theme/runtime.ts";
import { stripAnsi } from "../../../utils/ansi.ts";
import { CountdownTimer } from "./countdown-timer.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import type { ListDialog } from "./fitted-dialog.ts";
import { keyPillButton, pillHoverStyle, primaryKeyText, rawKeyHint } from "./keybinding-hints.ts";

export interface ExtensionSelectorOptions {
	tui?: TUI;
	timeout?: number;
	onToggleToolsExpanded?: () => void;
	/**
	 * Guard against typing meant for something else, for a question that can
	 * show while the user types: `j`/`k` do not move the selection, and only
	 * cancelling counts for the first `ignoreInputMs` after it shows.
	 */
	typingGuard?: { readonly ignoreInputMs: number };
}

export class ExtensionSelectorComponent extends Container implements ListDialog {
	readonly mostEntries: number;
	readonly leastEntries = 5;
	/** Called first with every key the selector receives. */
	onInput?: () => void;
	private options: string[];
	private selectedIndex = 0;
	private scrollTop = 0;
	private maxVisible: number;
	private tui: TUI | undefined;
	private listContainer: Container;
	private onSelectCallback: (option: string) => void;
	private onCancelCallback: () => void;
	private titleText: Text;
	private baseTitle: string;
	private countdown: CountdownTimer | undefined;
	private onToggleToolsExpanded: (() => void) | undefined;
	/** With a typing guard: when input starts to count. */
	private readonly acceptsInputAt: number | undefined;

	constructor(
		title: string,
		options: string[],
		onSelect: (option: string) => void,
		onCancel: () => void,
		opts?: ExtensionSelectorOptions,
	) {
		super();

		this.options = options;
		this.onSelectCallback = onSelect;
		this.onCancelCallback = onCancel;
		this.tui = opts?.tui;
		this.onToggleToolsExpanded = opts?.onToggleToolsExpanded;
		this.acceptsInputAt = opts?.typingGuard === undefined ? undefined : Date.now() + opts.typingGuard.ignoreInputMs;
		this.baseTitle = title;

		// Cap the visible window so long lists (e.g. many branches) don't fill the
		// terminal; the list scrolls around the selection instead. Chrome accounts
		// for the two borders, three spacers, the title block, the hint row, and the
		// scroll indicator, leaving at least a few rows on tiny terminals.
		const rows = opts?.tui?.terminal.rows ?? 24;
		const titleLines = title.split("\n").length;
		this.mostEntries = Math.max(this.leastEntries, rows - (titleLines + 8));
		this.maxVisible = this.mostEntries;

		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));

		this.titleText = new Text(theme.fg("accent", theme.bold(title)), 1, 0);
		this.addChild(this.titleText);
		this.addChild(new Spacer(1));

		if (opts?.timeout && opts.timeout > 0 && opts.tui) {
			this.countdown = new CountdownTimer(
				opts.timeout,
				opts.tui,
				(s) => this.titleText.setText(theme.fg("accent", theme.bold(`${this.baseTitle} (${s}s)`))),
				() => this.onCancelCallback(),
			);
		}

		this.listContainer = new Container();
		this.addChild(this.listContainer);
		this.addChild(new Spacer(1));
		this.addChild({
			invalidate() {},
			render: (width: number): RenderFrame => this.renderHints(width),
		});
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder());

		this.updateList();
	}

	private renderHints(width: number): RenderFrame {
		const maxInner = Math.max(0, width - 2);
		const parts: Array<{ text: string; onPress?: () => void }> = [
			{ text: rawKeyHint("↑↓", "navigate") },
			{
				text: keyPillButton(primaryKeyText("tui.select.confirm"), "select"),
				onPress: () => {
					this.onInput?.();
					const selected = this.options[this.selectedIndex];
					if (selected) this.onSelectCallback(selected);
				},
			},
			{
				text: keyPillButton(primaryKeyText("tui.select.cancel"), "cancel"),
				onPress: () => {
					this.onInput?.();
					this.onCancelCallback();
				},
			},
		];
		const sep = "  ";
		const buttons: InlineButton[] = [];
		let x = 1;
		const maxEnd = 1 + maxInner;
		for (const [index, part] of parts.entries()) {
			if (index > 0) x += sep.length;
			if (x >= maxEnd) break;
			const partWidth = visibleWidth(part.text);
			const spanWidth = Math.min(partWidth, maxEnd - x);
			if (part.onPress && spanWidth > 0) {
				buttons.push({ x, y: 0, width: spanWidth, hoverStyle: pillHoverStyle, onPress: part.onPress });
			}
			x += partWidth;
		}
		const line = ` ${truncateToWidth(parts.map((part) => part.text).join(sep), maxInner, "")}`;
		const frame = createRenderFrame([line]);
		return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
	}

	showEntries(count: number): void {
		if (count === this.maxVisible) return;
		this.maxVisible = count;
		this.updateList();
	}

	private updateList(): void {
		this.listContainer.clear();

		const total = this.options.length;
		// Keep the visible window sticky so pointer hover does not scroll rows out from under the cursor.
		const maxStart = Math.max(0, total - this.maxVisible);
		this.scrollTop = Math.max(0, Math.min(this.scrollTop, maxStart));
		if (this.selectedIndex < this.scrollTop) this.scrollTop = this.selectedIndex;
		else if (this.selectedIndex >= this.scrollTop + this.maxVisible) {
			this.scrollTop = this.selectedIndex - this.maxVisible + 1;
		}
		const startIndex = this.scrollTop;
		const endIndex = Math.min(startIndex + this.maxVisible, total);

		const hoverSelects = this.tui !== undefined;
		for (let i = startIndex; i < endIndex; i++) {
			const option = this.options[i]!;
			const isSelected = i === this.selectedIndex;
			const text = isSelected
				? theme.fg("accent", "→ ") + theme.fg("accent", option)
				: `  ${theme.fg("text", option)}`;
			const rowText = new Text(text, 1, 0);
			const rowComponent: Component = {
				invalidate: () => rowText.invalidate(),
				render: (width: number): RenderFrame => {
					const rawFrame = rowText.render(width);
					const frame = isSelected
						? createRenderFrame(
								rawFrame.lines.map((rowLine) => theme.bg("selectedBg", rowLine)),
								rawFrame.images,
							)
						: rawFrame;
					const buttons: InlineButton[] = [];
					const onPress = () => {
						this.onInput?.();
						const currentIndex = this.options.indexOf(option);
						if (currentIndex === -1) return;
						this.selectedIndex = currentIndex;
						this.updateList();
						this.onSelectCallback(option);
					};
					const onHover = hoverSelects
						? () => {
								const currentIndex = this.options.indexOf(option);
								if (currentIndex === -1 || this.selectedIndex === currentIndex) return;
								this.selectedIndex = currentIndex;
								this.updateList();
								this.tui?.requestRender();
							}
						: undefined;
					for (let y = 0; y < frame.lines.length; y++) {
						if (hoverSelects) {
							if (width > 0) buttons.push({ x: 0, y, width, onPress, onHover });
						} else {
							const endX = Math.min(width, visibleWidth(stripAnsi(frame.lines[y]!).trimEnd()));
							if (endX > 1) {
								buttons.push({
									x: 1,
									y,
									width: endX - 1,
									...(y === 0 ? { hoverInset: { left: 2, right: 0 } } : {}),
									onPress,
								});
							}
						}
					}
					return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
				},
			};
			this.listContainer.addChild(rowComponent);
		}

		// Show a position indicator when the list is scrolled/windowed.
		if (startIndex > 0 || endIndex < total) {
			this.listContainer.addChild(new Text(theme.fg("muted", `  (${this.selectedIndex + 1}/${total})`), 1, 0));
		}
	}

	override handleWheel(event: MouseWheelEvent): boolean {
		if (this.options.length <= this.maxVisible) return false;
		const maxStart = this.options.length - this.maxVisible;
		const prev = Math.max(0, Math.min(this.scrollTop, maxStart));
		const next = Math.max(0, Math.min(prev + event.direction, maxStart));
		const delta = next - prev;
		if (delta !== 0) {
			this.scrollTop = next;
			this.selectedIndex = Math.max(next, Math.min(next + this.maxVisible - 1, this.selectedIndex + delta));
			this.updateList();
			this.tui?.requestRender();
		}
		return true;
	}

	handleInput(keyData: string): void {
		this.onInput?.();
		const kb = getKeybindings();
		const acceptsInputAt = this.acceptsInputAt;
		const guarded = acceptsInputAt !== undefined;
		if (guarded && Date.now() < acceptsInputAt && !kb.matches(keyData, "tui.select.cancel")) return;
		if (kb.matches(keyData, "app.tools.expand")) {
			this.onToggleToolsExpanded?.();
		} else if (kb.matches(keyData, "tui.select.up") || (!guarded && keyData === "k")) {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
			this.updateList();
		} else if (kb.matches(keyData, "tui.select.down") || (!guarded && keyData === "j")) {
			this.selectedIndex = Math.min(this.options.length - 1, this.selectedIndex + 1);
			this.updateList();
		} else if (kb.matches(keyData, "tui.select.confirm") || keyData === "\n") {
			const selected = this.options[this.selectedIndex];
			if (selected) this.onSelectCallback(selected);
		} else if (kb.matches(keyData, "tui.select.cancel")) {
			this.onCancelCallback();
		}
	}

	dispose(): void {
		this.countdown?.dispose();
	}
}
