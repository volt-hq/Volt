/**
 * Generic selector component for extensions.
 * Displays a list of string options with keyboard navigation.
 */

import { Container, getKeybindings, Spacer, Text, type TUI } from "@hansjm10/volt-tui";
import { theme } from "../../../core/theme/runtime.ts";
import { CountdownTimer } from "./countdown-timer.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import type { ListDialog } from "./fitted-dialog.ts";
import { keyHint, rawKeyHint } from "./keybinding-hints.ts";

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
	private maxVisible: number;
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
		this.addChild(
			new Text(
				rawKeyHint("↑↓", "navigate") +
					"  " +
					keyHint("tui.select.confirm", "select") +
					"  " +
					keyHint("tui.select.cancel", "cancel"),
				1,
				0,
			),
		);
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder());

		this.updateList();
	}

	showEntries(count: number): void {
		if (count === this.maxVisible) return;
		this.maxVisible = count;
		this.updateList();
	}

	private updateList(): void {
		this.listContainer.clear();

		const total = this.options.length;
		const startIndex = Math.max(
			0,
			Math.min(this.selectedIndex - Math.floor(this.maxVisible / 2), total - this.maxVisible),
		);
		const endIndex = Math.min(startIndex + this.maxVisible, total);

		for (let i = startIndex; i < endIndex; i++) {
			const isSelected = i === this.selectedIndex;
			const text = isSelected
				? theme.fg("accent", "→ ") + theme.fg("accent", this.options[i])
				: `  ${theme.fg("text", this.options[i])}`;
			this.listContainer.addChild(new Text(text, 1, 0));
		}

		// Show a position indicator when the list is scrolled/windowed.
		if (startIndex > 0 || endIndex < total) {
			this.listContainer.addChild(new Text(theme.fg("muted", `  (${this.selectedIndex + 1}/${total})`), 1, 0));
		}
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
