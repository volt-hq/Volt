import type { RpcCatalogModel, ScopedModel } from "@hansjm10/volt-protocol";
import {
	type Component,
	Container,
	createRenderFrame,
	type Focusable,
	fuzzyFilter,
	getKeybindings,
	type InlineButton,
	Input,
	type MouseWheelEvent,
	type RenderFrame,
	Spacer,
	Text,
	type TUI,
	truncateToWidth,
	withInlineButtons,
} from "@hansjm10/volt-tui";
import { theme } from "../../../core/theme/runtime.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import type { ListDialog } from "./fitted-dialog.ts";
import { keyHint, pillHoverStyle } from "./keybinding-hints.ts";

interface ModelItem {
	provider: string;
	id: string;
	model: RpcCatalogModel;
}

type ModelScope = "all" | "scoped";

/** The models the selector offers, as the conversation's `models` catalog lists them. */
export interface ModelSelectorCatalog {
	/** The selectable models: those whose providers are configured. */
	readonly models: readonly RpcCatalogModel[];
	/** The models the model cycle steps through, when a scope limits it. */
	readonly scoped: readonly ScopedModel[];
	/** The conversation's model. */
	readonly current: { readonly provider: string; readonly modelId: string } | null;
	/** Why some models could not be loaded, such as a `models.json` error. */
	readonly error?: string;
}

function isCurrent(current: ModelSelectorCatalog["current"], model: RpcCatalogModel): boolean {
	return current !== null && current.provider === model.provider && current.modelId === model.id;
}

/**
 * Component that renders a model selector with search
 */
export class ModelSelectorComponent extends Container implements Focusable, ListDialog {
	readonly mostEntries = 10;
	private maxVisible = this.mostEntries;
	private searchInput: Input;

	// Focusable implementation - propagate to searchInput for IME cursor positioning
	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value;
	}
	private listContainer: Container;
	private allModels: ModelItem[] = [];
	private scopedModelItems: ModelItem[] = [];
	private activeModels: ModelItem[] = [];
	private filteredModels: ModelItem[] = [];
	private selectedIndex: number = 0;
	private scrollTop: number = 0;
	private current: ModelSelectorCatalog["current"];
	private onSelectCallback: (model: RpcCatalogModel) => void;
	private onCancelCallback: () => void;
	private errorMessage?: string;
	private scope: ModelScope = "all";
	private tui: TUI;
	private scopeHintText?: Text;

	constructor(
		tui: TUI,
		catalog: ModelSelectorCatalog,
		onSelect: (model: RpcCatalogModel) => void,
		onCancel: () => void,
		initialSearchInput?: string,
	) {
		super();

		this.tui = tui;
		this.current = catalog.current;
		this.onSelectCallback = onSelect;
		this.onCancelCallback = onCancel;
		this.errorMessage = catalog.error;
		this.allModels = this.sortModels(
			catalog.models.map((model) => ({ provider: model.provider, id: model.id, model })),
		);
		this.scopedModelItems = catalog.scoped.flatMap((scoped) => {
			const model = catalog.models.find(
				(candidate) => candidate.provider === scoped.provider && candidate.id === scoped.modelId,
			);
			return model ? [{ provider: model.provider, id: model.id, model }] : [];
		});
		this.scope = this.scopedModelItems.length > 0 ? "scoped" : "all";

		// Add top border
		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));

		// Add hint about model filtering
		if (this.scopedModelItems.length > 0) {
			this.addChild({
				invalidate() {},
				render: (width: number): RenderFrame => this.renderScopeBar(width),
			});
			this.scopeHintText = new Text(this.getScopeHintText(), 0, 0);
			this.addChild(this.scopeHintText);
		} else {
			const hintText = "Only showing models from configured providers. Use /login to add providers.";
			this.addChild(new Text(theme.fg("warning", hintText), 0, 0));
		}
		this.addChild(new Spacer(1));

		// Create search input
		this.searchInput = new Input();
		if (initialSearchInput) {
			this.searchInput.setValue(initialSearchInput);
		}
		this.searchInput.onSubmit = () => {
			// Enter on search input selects the first filtered item
			const selected = this.filteredModels[this.selectedIndex];
			if (selected) this.onSelectCallback(selected.model);
		};
		this.addChild(this.searchInput);

		this.addChild(new Spacer(1));

		// Create list container
		this.listContainer = new Container();
		this.addChild(this.listContainer);

		this.addChild(new Spacer(1));

		// Add bottom border
		this.addChild(new DynamicBorder());

		this.activeModels = this.scope === "scoped" ? this.scopedModelItems : this.allModels;
		this.filteredModels = this.activeModels;
		const currentIndex = this.filteredModels.findIndex((item) => isCurrent(this.current, item.model));
		this.selectedIndex = Math.max(0, currentIndex);
		if (initialSearchInput) {
			this.filterModels(initialSearchInput);
		} else {
			this.updateList();
		}
		tui.requestRender();
	}

	private sortModels(models: ModelItem[]): ModelItem[] {
		const sorted = [...models];
		// Sort: current model first, then by provider
		sorted.sort((a, b) => {
			const aIsCurrent = isCurrent(this.current, a.model);
			const bIsCurrent = isCurrent(this.current, b.model);
			if (aIsCurrent && !bIsCurrent) return -1;
			if (!aIsCurrent && bIsCurrent) return 1;
			return a.provider.localeCompare(b.provider);
		});
		return sorted;
	}

	private renderScopeBar(width: number): RenderFrame {
		const safeWidth = Math.max(0, width);
		const prefix = "Scope: ";
		const allLabel = "all";
		const sep = " | ";
		const scopedLabel = "scoped";
		const line = truncateToWidth(this.getScopeText(), safeWidth, "");
		const buttons: InlineButton[] = [];
		const addButton = (x: number, labelWidth: number, target: ModelScope) => {
			if (x >= safeWidth) return;
			const spanWidth = Math.min(labelWidth, safeWidth - x);
			if (spanWidth <= 0) return;
			buttons.push({
				x,
				y: 0,
				width: spanWidth,
				hoverStyle: pillHoverStyle,
				onPress: () => {
					this.setScope(target);
					this.tui.requestRender();
				},
			});
		};
		addButton(prefix.length, allLabel.length, "all");
		addButton(prefix.length + allLabel.length + sep.length, scopedLabel.length, "scoped");
		const frame = createRenderFrame([line]);
		return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
	}

	private getScopeText(): string {
		const allText = this.scope === "all" ? theme.fg("accent", "all") : theme.fg("muted", "all");
		const scopedText = this.scope === "scoped" ? theme.fg("accent", "scoped") : theme.fg("muted", "scoped");
		return `${theme.fg("muted", "Scope: ")}${allText}${theme.fg("muted", " | ")}${scopedText}`;
	}

	private getScopeHintText(): string {
		return keyHint("tui.input.tab", "scope") + theme.fg("muted", " (all/scoped)");
	}

	private setScope(scope: ModelScope): void {
		if (this.scope === scope) return;
		this.scope = scope;
		this.activeModels = this.scope === "scoped" ? this.scopedModelItems : this.allModels;
		const currentIndex = this.activeModels.findIndex((item) => isCurrent(this.current, item.model));
		this.selectedIndex = currentIndex >= 0 ? currentIndex : 0;
		this.scrollTop = 0;
		this.filterModels(this.searchInput.getValue());
	}

	private filterModels(query: string): void {
		this.filteredModels = query
			? fuzzyFilter(
					this.activeModels,
					query,
					({ id, provider }) => `${id} ${provider} ${provider}/${id} ${provider} ${id}`,
				)
			: this.activeModels;
		this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, this.filteredModels.length - 1));
		this.scrollTop = 0;
		this.updateList();
	}

	showEntries(count: number): void {
		if (count === this.maxVisible) return;
		this.maxVisible = count;
		this.updateList();
	}

	private updateList(): void {
		this.listContainer.clear();

		// Keep the visible window sticky so pointer hover does not scroll rows out from under the cursor.
		const maxStart = Math.max(0, this.filteredModels.length - this.maxVisible);
		this.scrollTop = Math.max(0, Math.min(this.scrollTop, maxStart));
		if (this.selectedIndex < this.scrollTop) this.scrollTop = this.selectedIndex;
		else if (this.selectedIndex >= this.scrollTop + this.maxVisible) {
			this.scrollTop = this.selectedIndex - this.maxVisible + 1;
		}
		const startIndex = this.scrollTop;
		const endIndex = Math.min(startIndex + this.maxVisible, this.filteredModels.length);

		// Show visible slice of filtered models
		for (let i = startIndex; i < endIndex; i++) {
			const item = this.filteredModels[i];
			if (!item) continue;

			const isSelected = i === this.selectedIndex;
			const current = isCurrent(this.current, item.model);

			let line = "";
			if (isSelected) {
				const prefix = theme.fg("accent", "→ ");
				const modelText = `${item.id}`;
				const providerBadge = theme.fg("muted", ` [${item.provider}]`);
				const checkmark = current ? theme.fg("success", " ✓") : "";
				line = `${prefix + theme.fg("accent", modelText)}${providerBadge}${checkmark}`;
			} else {
				const modelText = `  ${item.id}`;
				const providerBadge = theme.fg("muted", ` [${item.provider}]`);
				const checkmark = current ? theme.fg("success", " ✓") : "";
				line = `${modelText}${providerBadge}${checkmark}`;
			}

			const text = new Text(line, 0, 0);
			const rowComponent: Component = {
				invalidate: () => text.invalidate(),
				render: (width: number): RenderFrame => {
					const rawFrame = text.render(width);
					const frame = isSelected
						? createRenderFrame(
								rawFrame.lines.map((rowLine) => theme.bg("selectedBg", rowLine)),
								rawFrame.images,
							)
						: rawFrame;
					const buttons: InlineButton[] = [];
					const onPress = () => {
						const currentIndex = this.filteredModels.indexOf(item);
						if (currentIndex === -1) return;
						this.selectedIndex = currentIndex;
						this.updateList();
						this.onSelectCallback(item.model);
					};
					const onHover = () => {
						const currentIndex = this.filteredModels.indexOf(item);
						if (currentIndex === -1 || this.selectedIndex === currentIndex) return;
						this.selectedIndex = currentIndex;
						this.updateList();
						this.tui.requestRender();
					};
					for (let y = 0; y < frame.lines.length; y++) {
						if (width > 0) buttons.push({ x: 0, y, width, onPress, onHover });
					}
					return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
				},
			};
			this.listContainer.addChild(rowComponent);
		}

		// Add scroll indicator if needed
		if (startIndex > 0 || endIndex < this.filteredModels.length) {
			const scrollInfo = theme.fg("muted", `  (${this.selectedIndex + 1}/${this.filteredModels.length})`);
			this.listContainer.addChild(new Text(scrollInfo, 0, 0));
		}

		// Show error message or "no results" if empty
		if (this.errorMessage) {
			// Show error in red
			const errorLines = this.errorMessage.split("\n");
			for (const line of errorLines) {
				this.listContainer.addChild(new Text(theme.fg("error", line), 0, 0));
			}
		} else if (this.filteredModels.length === 0) {
			this.listContainer.addChild(new Text(theme.fg("muted", "  No matching models"), 0, 0));
		} else {
			const selected = this.filteredModels[this.selectedIndex];
			this.listContainer.addChild(new Spacer(1));
			this.listContainer.addChild(new Text(theme.fg("muted", `  Model Name: ${selected.model.name}`), 0, 0));
		}
	}

	override handleWheel(event: MouseWheelEvent): boolean {
		if (this.filteredModels.length <= this.maxVisible) return false;
		const maxStart = this.filteredModels.length - this.maxVisible;
		const prev = Math.max(0, Math.min(this.scrollTop, maxStart));
		const next = Math.max(0, Math.min(prev + event.direction, maxStart));
		const delta = next - prev;
		if (delta !== 0) {
			this.scrollTop = next;
			this.selectedIndex = Math.max(next, Math.min(next + this.maxVisible - 1, this.selectedIndex + delta));
			this.updateList();
			this.tui.requestRender();
		}
		return true;
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		if (kb.matches(keyData, "tui.input.tab")) {
			if (this.scopedModelItems.length > 0) {
				const nextScope: ModelScope = this.scope === "all" ? "scoped" : "all";
				this.setScope(nextScope);
				if (this.scopeHintText) {
					this.scopeHintText.setText(this.getScopeHintText());
				}
			}
			return;
		}
		// Up arrow - wrap to bottom when at top
		if (kb.matches(keyData, "tui.select.up")) {
			if (this.filteredModels.length === 0) return;
			this.selectedIndex = this.selectedIndex === 0 ? this.filteredModels.length - 1 : this.selectedIndex - 1;
			this.updateList();
		}
		// Down arrow - wrap to top when at bottom
		else if (kb.matches(keyData, "tui.select.down")) {
			if (this.filteredModels.length === 0) return;
			this.selectedIndex = this.selectedIndex === this.filteredModels.length - 1 ? 0 : this.selectedIndex + 1;
			this.updateList();
		}
		// Enter
		else if (kb.matches(keyData, "tui.select.confirm")) {
			const selectedModel = this.filteredModels[this.selectedIndex];
			if (selectedModel) {
				this.onSelectCallback(selectedModel.model);
			}
		}
		// Escape or Ctrl+C
		else if (kb.matches(keyData, "tui.select.cancel")) {
			this.onCancelCallback();
		}
		// Pass everything else to search input
		else {
			this.searchInput.handleInput(keyData);
			this.filterModels(this.searchInput.getValue());
		}
	}

	getSearchInput(): Input {
		return this.searchInput;
	}
}
