import { type Component, Container, type MouseWheelEvent, type RenderFrame, type TUI } from "@hansjm10/volt-tui";

/** A dialog with a list that can show fewer entries. */
export interface ListDialog extends Component {
	/** How many entries the list shows where the dialog fits. */
	readonly mostEntries: number;
	/** How many entries the list keeps in any terminal; one by default. */
	readonly leastEntries?: number;
	/** Show up to `count` entries from the next render on. */
	showEntries(count: number): void;
}

/**
 * Renders a list dialog no taller than the terminal: its list gives up
 * entries until the whole dialog fits. Every render works this out again, so
 * wrapped rows, a long error, and a resize all count.
 */
export class FittedDialog extends Container {
	private readonly dialog: ListDialog;
	private readonly tui: TUI;

	constructor(dialog: ListDialog, tui: TUI) {
		super();
		this.dialog = dialog;
		this.tui = tui;
		this.addChild(dialog);
	}

	override handleWheel(event: MouseWheelEvent): boolean {
		return this.dialog.handleWheel?.(event) === true;
	}

	override render(width: number): RenderFrame {
		const least = this.dialog.leastEntries ?? 1;
		for (let count = this.dialog.mostEntries; ; count--) {
			this.dialog.showEntries(count);
			const frame = this.dialog.render(width);
			if (count <= least || frame.lines.length <= this.tui.terminal.rows) return frame;
		}
	}
}
