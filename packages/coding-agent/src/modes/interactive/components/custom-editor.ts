import {
	createRenderFrame,
	Editor,
	type EditorOptions,
	type EditorTheme,
	isKeyRelease,
	isKeyRepeat,
	type RenderFrame,
	type TUI,
} from "@hansjm10/volt-tui";
import type { AppKeybinding, KeybindingsManager } from "../../../core/keybindings.ts";
import { stripAnsi } from "../../../utils/ansi.ts";

export type EditorBorderSideRenderer = (
	side: "left" | "right",
	rowIndex: number,
	rowCount: number,
) => string | undefined;

/**
 * Custom editor that handles app-level keybindings for coding-agent and supports
 * per-side animated composer borders.
 */
export class CustomEditor extends Editor {
	private keybindings: KeybindingsManager;
	public actionHandlers: Map<AppKeybinding, () => void> = new Map();

	// Special handlers that can be dynamically replaced
	public onEscape?: () => void;
	public onCtrlD?: () => void;
	public onPasteImage?: () => void;
	/** Handler for extension-registered shortcuts. Returns true if handled. */
	public onExtensionShortcut?: (data: string) => boolean;
	/** Optional left/right border bar renderer for animated composer borders. */
	public borderSideRenderer?: EditorBorderSideRenderer;

	constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, options?: EditorOptions) {
		super(tui, theme, options);
		this.keybindings = keybindings;
	}

	override render(width: number): RenderFrame {
		const frame = super.render(width);
		if (!this.borderSideRenderer || frame.lines.length < 3) {
			return frame;
		}
		const bottomIndex = frame.lines.findIndex((line, index) => index > 0 && stripAnsi(line).startsWith("╰"));
		if (bottomIndex <= 1) {
			return frame;
		}
		const vertical = this.borderColor("│");
		const bodyCount = bottomIndex - 1;
		const firstLeft = this.borderSideRenderer("left", 0, bodyCount);
		if (firstLeft === undefined) {
			return frame;
		}
		const lines = [...frame.lines];
		for (let i = 1; i < bottomIndex; i++) {
			const line = lines[i]!;
			if (line.length >= vertical.length * 2 && line.startsWith(vertical) && line.endsWith(vertical)) {
				const inner = line.slice(vertical.length, line.length - vertical.length);
				const left = i === 1 ? firstLeft : (this.borderSideRenderer("left", i - 1, bodyCount) ?? vertical);
				const right = this.borderSideRenderer("right", i - 1, bodyCount) ?? vertical;
				lines[i] = `${left}${inner}${right}`;
			}
		}
		return createRenderFrame(lines, frame.images);
	}

	/**
	 * Register a handler for an app action.
	 */
	onAction(action: AppKeybinding, handler: () => void): void {
		this.actionHandlers.set(action, handler);
	}

	handleInput(data: string): void {
		// Check extension-registered shortcuts first
		if (this.onExtensionShortcut?.(data)) {
			return;
		}

		// Check for paste image keybinding
		if (this.keybindings.matches(data, "app.clipboard.pasteImage")) {
			this.onPasteImage?.();
			return;
		}

		// Check app keybindings first

		// Escape/interrupt - only if autocomplete is NOT active
		if (this.keybindings.matches(data, "app.interrupt")) {
			if (!this.isShowingAutocomplete()) {
				// Use dynamic onEscape if set, otherwise registered handler
				const handler = this.onEscape ?? this.actionHandlers.get("app.interrupt");
				if (handler) {
					handler();
					return;
				}
			}
			// Let parent handle escape for autocomplete cancellation
			super.handleInput(data);
			return;
		}

		// Exit (Ctrl+D) - only when editor is empty
		if (this.keybindings.matches(data, "app.exit")) {
			if (this.getText().length === 0) {
				if (isKeyRelease(data) || isKeyRepeat(data)) return;
				const handler = this.onCtrlD ?? this.actionHandlers.get("app.exit");
				if (handler) handler();
				return;
			}
			// Fall through to editor handling for delete-char-forward when not empty
		}

		// Check all other app actions
		for (const [action, handler] of this.actionHandlers) {
			if (action !== "app.interrupt" && action !== "app.exit" && this.keybindings.matches(data, action)) {
				if (action === "app.clear" && (isKeyRelease(data) || isKeyRepeat(data))) return;
				handler();
				return;
			}
		}

		// Pass to parent for editor handling
		super.handleInput(data);
	}
}
