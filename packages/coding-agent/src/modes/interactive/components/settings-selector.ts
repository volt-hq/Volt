import {
	buildSplitInlineRow,
	type Component,
	concatRenderFrames,
	createRenderFrame,
	type Focusable,
	fuzzyMatch,
	getInlineButtons,
	getKeybindings,
	type InlineButton,
	type InlineRowItem,
	Input,
	ListWindow,
	type MouseWheelEvent,
	MultiSelectList,
	type MultiSelectListProps,
	onAnimationTick,
	type RenderFrame,
	type SelectItem,
	SelectList,
	type SelectListLayoutOptions,
	sanitizeText,
	truncateToWidth,
	visibleWidth,
	withInlineButtons,
	wrapTextWithAnsi,
} from "@hansjm10/volt-tui";
import { getCurrentThemeName, getSelectListTheme, theme } from "../../../core/theme/runtime.ts";
import { TUI_SEMANTIC_THEME } from "../ui-node/semantic-theme.ts";
import {
	checklistPickerList,
	currentSpinnerFrame,
	type DisplayRow,
	joinSideBySideFrames,
	makeFooterButton,
	PickerModalController,
	padFrameToHeight,
	type RowTone,
	renderFooterFrame,
	renderRowListFrame,
	sanitizeStyledTerminalText,
	sanitizeTerminalText,
	wrapBorderedFrame,
} from "./dialog-chrome.ts";
import { primaryKeyText } from "./keybinding-hints.ts";
import {
	buildSettingRecords,
	checklistChecked,
	checklistValue,
	contextWarningChoices,
	SETTINGS_SECTIONS,
	type SettingControl,
	type SettingRecord,
	type SettingsCallbacks,
	type SettingsCategoryFilter,
	type SettingsConfig,
	type SettingsEdit,
	type SettingsStart,
} from "./settings-defs.ts";

export type { SettingsCallbacks, SettingsConfig, SettingsEdit, SettingsStart };

const WIDE_SPLIT_MIN_WIDTH = 96;
const CATEGORY_RAIL_WIDTH = 26;
const MAX_DIALOG_HEIGHT = 26;
const PICKER_SHOW_CAPTION_BELOW_WIDTH = 112;

const PICKER_SELECT_LIST_LAYOUT: SelectListLayoutOptions = {
	minPrimaryColumnWidth: 14,
	maxPrimaryColumnWidth: 32,
};

const ALL_CATEGORIES: readonly SettingsCategoryFilter[] = ["all", ...SETTINGS_SECTIONS];

function categoryKey(category: SettingsCategoryFilter): string {
	return `category:${category}`;
}

function settingRowKey(id: string): string {
	return `setting:${id}`;
}

function formatSettingBadge(record: SettingRecord): { badge: string; tone: RowTone } {
	if (record.effective === "unverified") {
		return {
			badge: record.def.control.kind === "toggle" ? "unverified" : "unverified ▾",
			tone: "warning",
		};
	}
	if (record.def.control.kind === "toggle") {
		return record.effective === "true" ? { badge: "● On", tone: "success" } : { badge: "○ Off", tone: "muted" };
	}
	return {
		badge: `${record.effective} ▾`,
		tone: "accent",
	};
}

/** What Enter does to a setting, beside its name in the inspector. */
function settingControlHint(record: SettingRecord): string {
	const { control } = record.def;
	if (control.kind === "toggle") return "toggle";
	if (control.kind === "text") return "text";
	const count = control.getOptions(record).length;
	return control.kind === "multi" ? `any of ${count}` : `${count} choice${count === 1 ? "" : "s"}`;
}

/** An option as a list draws it: the text cleaned of terminal controls and BiDi overrides, `value` exact for the write. */
function displayOption(option: SelectItem): SelectItem {
	return {
		value: option.value,
		label: sanitizeTerminalText(option.label),
		...(option.description ? { description: sanitizeTerminalText(option.description) } : {}),
	};
}

/** The description of the option a list is on, for where the list's own column has no room for it. */
function optionCaption(option: SelectItem | null | undefined): DisplayRow[] {
	if (!option?.description) return [];
	return [{ text: "" }, { text: `${option.label} — ${option.description}`, tone: "muted", wrap: true }];
}

/**
 * Adaptive master-detail `/settings` component:
 * - Wide (`>= 96` cols): persistent left Category rail + right Settings pane with
 *   always-ready search bar, scrollable inline toggles & choice-picker triggers,
 *   and a fixed-height bottom inspector panel (zero vertical layout jitter).
 * - Narrow (`< 96` cols): opens directly on the searchable Settings pane with one-key
 *   `Tab` category switching and `Esc` back-out when drilled into a category.
 * - Choice pickers open inside `PickerModalController` (`SelectList`) with option
 *   descriptions, live theme preview, and safe unwind on cancel. Checklists
 *   (`MultiSelectList`) and one-line text fields open in the same modal.
 */
export class SettingsSelectorComponent implements Component, Focusable {
	private readonly config: SettingsConfig;
	private readonly callbacks: SettingsCallbacks;
	private readonly getTerminalRows: () => number;
	private readonly records: SettingRecord[];
	private readonly warningRecords: SettingRecord[];
	private readonly searchInput = new Input();
	private readonly railWindow = new ListWindow();
	private readonly detailWindow = new ListWindow();

	private issuedOrder = 0;
	private lastWarningsReadback = 0;
	private themeBeforePreview: string | undefined;
	private activePreviewTheme: string | undefined;

	private selectedCategory: SettingsCategoryFilter = "all";
	private focusedPane: "rail" | "detail" = "detail";
	private drilledFromRail = false;
	private selectedSettingId: string;
	private activePicker: PickerModalController | undefined;
	private activePickerSettingId: string | undefined;

	private hasFocus = false;
	private unsubscribeAnimation: (() => void) | undefined;
	private disposed = false;

	private lastLayoutMode: "wide" | "narrow" | "tiny" = "wide";
	/** Whether a frame was drawn, so that `lastLayoutMode` is a layout that showed. */
	private drawn = false;
	private lastDividerX = 0;
	private lastRailTopRow = 1;
	private lastRailRows: DisplayRow[] = [];
	private lastRailPageSize = 1;
	private lastDetailListTopRow = 3;
	private lastDetailRows: DisplayRow[] = [];
	private lastDetailPageSize = 1;

	constructor(
		config: SettingsConfig,
		callbacks: SettingsCallbacks,
		terminalRows: number | (() => number) = 24,
		start: SettingsStart = {},
	) {
		this.config = config;
		this.callbacks = callbacks;
		this.getTerminalRows = typeof terminalRows === "function" ? terminalRows : () => terminalRows;
		this.records = buildSettingRecords(config, callbacks, {
			readTheme: (settings) => this.themeBeforePreview ?? settings.currentTheme,
			commitTheme: (value) => {
				if (this.activePickerSettingId === "theme" && this.activePreviewTheme !== undefined) {
					const previewing = this.activePreviewTheme;
					this.releaseThemePreview();
					callbacks.onThemeChange(value);
					this.themeBeforePreview = getCurrentThemeName() ?? value;
					this.activePreviewTheme = previewing;
					callbacks.onThemePreview?.(previewing);
					return;
				}
				const restore = this.releaseThemePreview();
				try {
					callbacks.onThemeChange(value);
				} catch (error) {
					if (restore !== undefined) callbacks.onThemePreview?.(restore);
					throw error;
				}
			},
			getActiveThemeName: () => getCurrentThemeName(),
			getPickerCurrentThemeLabel: (record) => this.themeBeforePreview ?? getCurrentThemeName() ?? record.effective,
			previewTheme: (value) => {
				if (this.themeBeforePreview === undefined) {
					const currentLoaded = getCurrentThemeName();
					const themeRecord = this.records.find((candidate) => candidate.def.id === "theme");
					const fallback = themeRecord?.effective ?? config.currentTheme;
					this.themeBeforePreview =
						currentLoaded ?? (config.availableThemes.includes(fallback) ? fallback : undefined);
				}
				this.activePreviewTheme = value;
				callbacks.onThemePreview?.(value);
			},
			cancelThemePreview: () => {
				const restore = this.releaseThemePreview();
				if (restore !== undefined) callbacks.onThemePreview?.(restore);
			},
		});
		this.warningRecords = this.records.filter((record) => record.def.list === "warnings");
		const opened = this.records.find((record) => record.def.id === start.edit);
		const category = opened?.def.section ?? start.category;
		if (category !== undefined) this.selectedCategory = category;
		this.selectedSettingId = (opened ?? this.visibleRecords()[0] ?? this.records[0])?.def.id ?? "";
		// A toggle has no editor, and opening the settings on it must not change it.
		if (opened && opened.def.control.kind !== "toggle") this.activateRecord(opened);
		this.syncSearchFocus();
	}

	get focused(): boolean {
		return this.hasFocus;
	}

	set focused(value: boolean) {
		this.hasFocus = value;
		this.syncSearchFocus();
	}

	/** A later theme change owns the display, even if it chose the same theme as the preview. */
	releaseThemePreview(): string | undefined {
		const restore = this.themeBeforePreview;
		this.themeBeforePreview = undefined;
		this.activePreviewTheme = undefined;
		return restore;
	}

	/** Keep the Theme row badge synchronized when an extension, daemon broadcast, or reload changes the theme. */
	syncExternalTheme(themeName: string): void {
		const themeRecord = this.records.find((candidate) => candidate.def.id === "theme");
		if (!themeRecord) return;
		themeRecord.effective = themeName;
		themeRecord.accepted = { order: themeRecord.accepted.order, value: themeName };
		if (!themeRecord.checking) {
			themeRecord.choiceBase = themeName;
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		const restore = this.releaseThemePreview();
		if (restore !== undefined) this.callbacks.onThemePreview?.(restore);
		this.unsubscribeAnimation?.();
		this.unsubscribeAnimation = undefined;
	}

	invalidate(): void {
		this.searchInput.invalidate();
		this.activePicker?.invalidate();
	}

	private syncSearchFocus(): void {
		this.searchInput.focused = this.hasFocus && this.activePicker === undefined && this.focusedPane === "detail";
		if (this.activePicker) this.activePicker.focused = this.hasFocus;
	}

	private syncAnimationSubscription(): void {
		const needsSpinner = !this.disposed && this.records.some((record) => record.checking);
		if (needsSpinner && !this.unsubscribeAnimation) {
			this.unsubscribeAnimation = onAnimationTick(() => this.callbacks.requestRender?.());
		} else if (!needsSpinner && this.unsubscribeAnimation) {
			this.unsubscribeAnimation();
			this.unsubscribeAnimation = undefined;
		}
	}

	private requestRender(): void {
		this.callbacks.requestRender?.();
	}

	private allowActionInput(): boolean {
		if (this.disposed) return false;
		if (this.callbacks.allowAction) return this.callbacks.allowAction();
		if (!this.callbacks.allowInput) return true;
		const confirmKey = getKeybindings().getKeys("tui.select.confirm")[0];
		return confirmKey === undefined ? true : this.callbacks.allowInput(confirmKey) !== false;
	}

	private allowCancelInput(): boolean {
		if (this.disposed) return false;
		if (this.callbacks.allowCancel) return this.callbacks.allowCancel();
		if (!this.callbacks.allowInput) return true;
		const cancelKey = getKeybindings().getKeys("tui.select.cancel")[0];
		return cancelKey === undefined ? true : this.callbacks.allowInput(cancelKey) !== false;
	}

	private feedSearchInput(data: string): void {
		this.searchInput.handleInput(data);
		const raw = this.searchInput.getValue();
		const clean = sanitizeTerminalText(raw);
		if (clean !== raw) {
			this.searchInput.setValue(clean);
		}
	}

	private get searchQuery(): string {
		return this.searchInput.getValue().trim();
	}

	/**
	 * Unified relevance search across setting labels, section names, and per-word keywords:
	 * - Exact/contiguous label matches rank highest via `fuzzyMatch`.
	 * - Exact/prefix keyword or section matches (e.g. `"osc"`, `"warnings"`) outrank scattered
	 *   cross-word label subsequences, and keywords never match non-contiguous letter soup.
	 */
	private searchMatchingRecords(): SettingRecord[] {
		const query = this.searchQuery;
		if (!query) return this.records;
		const tokens = query.split(/[\s/]+/).filter((token) => token.length > 0);
		if (tokens.length === 0) return this.records;

		const scored: { record: SettingRecord; score: number }[] = [];
		for (const record of this.records) {
			const fullLabel = fuzzyMatch(query, record.def.label);
			let tokenScore = 0;
			let allTokensMatched = true;
			const metaTerms = [record.def.section, ...(record.def.keywords ?? [])];
			for (const token of tokens) {
				const tokenLower = token.toLowerCase();
				let best = Number.POSITIVE_INFINITY;
				const labelMatch = fuzzyMatch(token, record.def.label);
				if (labelMatch.matches) best = labelMatch.score;
				for (const term of metaTerms) {
					const termLower = term.toLowerCase();
					if (termLower === tokenLower) {
						best = Math.min(best, -90);
					} else if (termLower.startsWith(tokenLower)) {
						best = Math.min(best, -35 + (termLower.length - tokenLower.length) * 0.2);
					} else if (tokenLower.length >= 3 && termLower.includes(tokenLower)) {
						best = Math.min(best, -10 + termLower.indexOf(tokenLower) * 0.5);
					}
				}
				if (!Number.isFinite(best)) {
					allTokensMatched = false;
					break;
				}
				tokenScore += best;
			}
			if (!fullLabel.matches && !allTokensMatched) continue;
			const bestScore =
				fullLabel.matches && allTokensMatched
					? Math.min(fullLabel.score, tokenScore)
					: fullLabel.matches
						? fullLabel.score
						: tokenScore;
			scored.push({ record, score: bestScore });
		}
		scored.sort((left, right) => left.score - right.score);
		return scored.map((entry) => entry.record);
	}

	private visibleRecords(matches = this.searchMatchingRecords()): SettingRecord[] {
		if (this.selectedCategory === "all") return matches;
		return matches.filter((record) => record.def.section === this.selectedCategory);
	}

	private ensureValidSelection(visible = this.visibleRecords()): SettingRecord | undefined {
		if (visible.length === 0) return undefined;
		const current = visible.find((record) => record.def.id === this.selectedSettingId);
		if (current) return current;
		const first = visible[0]!;
		this.selectedSettingId = first.def.id;
		this.detailWindow.reset();
		return first;
	}

	// ============================================================================
	// Input & Mouse Handling
	// ============================================================================

	handleInput(data: string): void {
		if (this.disposed) return;
		if (this.callbacks.allowInput?.(data) === false) return;

		const kb = getKeybindings();
		const isCancel = kb.matches(data, "tui.select.cancel");
		if (isCancel ? !this.allowCancelInput() : !this.allowActionInput()) return;

		if (this.activePicker) {
			this.activePicker.handleInput(data);
			return;
		}

		if (isCancel) {
			this.handleBackOrClose();
			return;
		}

		if (kb.matches(data, "tui.focus.next") || kb.matches(data, "tui.focus.previous")) {
			this.focusedPane = this.focusedPane === "rail" ? "detail" : "rail";
			if (this.focusedPane === "rail") this.drilledFromRail = false;
			this.syncSearchFocus();
			this.requestRender();
			return;
		}

		if (this.focusedPane === "rail") {
			if (kb.matches(data, "tui.select.up")) {
				this.moveCategorySelection(-1);
				this.requestRender();
				return;
			}
			if (kb.matches(data, "tui.select.down")) {
				this.moveCategorySelection(1);
				this.requestRender();
				return;
			}
			if (kb.matches(data, "tui.select.pageUp")) {
				this.moveCategorySelection(-Math.max(2, this.lastRailPageSize - 1));
				this.requestRender();
				return;
			}
			if (kb.matches(data, "tui.select.pageDown")) {
				this.moveCategorySelection(Math.max(2, this.lastRailPageSize - 1));
				this.requestRender();
				return;
			}
			if (
				kb.matches(data, "tui.select.right") ||
				kb.matches(data, "tui.select.confirm") ||
				kb.matches(data, "tui.select.toggle")
			) {
				this.focusedPane = "detail";
				this.drilledFromRail = this.lastLayoutMode !== "wide";
				this.syncSearchFocus();
				this.requestRender();
				return;
			}
			if (
				kb.matches(data, "tui.select.left") ||
				kb.matches(data, "tui.editor.cursorLeft") ||
				kb.matches(data, "tui.editor.cursorRight") ||
				kb.matches(data, "tui.editor.cursorLineStart") ||
				kb.matches(data, "tui.editor.cursorLineEnd") ||
				kb.matches(data, "tui.editor.cursorWordLeft") ||
				kb.matches(data, "tui.editor.cursorWordRight")
			) {
				return;
			}
			const prevValue = this.searchInput.getValue();
			if (prevValue.length === 0 && data.trim().length === 0) {
				return;
			}
			if (prevValue.length > 0 && kb.matches(data, "tui.editor.deleteToLineStart")) {
				this.focusedPane = "detail";
				this.drilledFromRail = false;
				this.syncSearchFocus();
				this.clearSearch();
				return;
			}
			// Always-ready type-to-search: typing from the category rail focuses the search/detail pane.
			this.feedSearchInput(data);
			if (this.searchInput.getValue() !== prevValue) {
				this.focusedPane = "detail";
				this.drilledFromRail = false;
				this.syncSearchFocus();
				this.onSearchValueChanged(prevValue);
				this.requestRender();
			}
			return;
		}

		// Detail (Settings + Search) pane focused
		const rawSearch = this.searchInput.getValue();

		if (kb.matches(data, "tui.select.up")) {
			this.moveSettingSelection(-1);
			this.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.down")) {
			this.moveSettingSelection(1);
			this.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.pageUp")) {
			this.moveSettingSelection(-Math.max(2, this.lastDetailPageSize - 1));
			this.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.pageDown")) {
			this.moveSettingSelection(Math.max(2, this.lastDetailPageSize - 1));
			this.requestRender();
			return;
		}
		if (
			rawSearch.length === 0 &&
			(this.lastLayoutMode === "wide" || this.drilledFromRail) &&
			kb.matches(data, "tui.select.left")
		) {
			this.focusedPane = "rail";
			this.drilledFromRail = false;
			this.syncSearchFocus();
			this.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.confirm") || (rawSearch.length === 0 && kb.matches(data, "tui.select.toggle"))) {
			const selected = this.ensureValidSelection();
			if (selected) this.activateRecord(selected);
			this.requestRender();
			return;
		}
		if (rawSearch.length > 0 && kb.matches(data, "tui.editor.deleteToLineStart")) {
			this.clearSearch();
			return;
		}

		this.feedSearchInput(data);
		if (this.searchInput.getValue() !== rawSearch) {
			this.onSearchValueChanged(rawSearch);
			this.requestRender();
		}
	}

	handleWheel(event: MouseWheelEvent): boolean {
		if (!this.allowActionInput()) return false;
		if (this.activePicker) {
			return this.activePicker.handleWheel(event);
		}
		const { direction } = event;
		if (this.lastLayoutMode === "wide") {
			if (event.x <= this.lastDividerX) {
				this.wheelCategories(direction, event.y - this.lastRailTopRow);
			} else {
				this.wheelSettings(direction, event.y - this.lastDetailListTopRow);
			}
		} else if (this.focusedPane === "rail") {
			this.wheelCategories(direction, event.y - this.lastRailTopRow);
		} else {
			this.wheelSettings(direction, event.y - this.lastDetailListTopRow);
		}
		this.requestRender();
		return true;
	}

	private onSearchValueChanged(previousRaw: string): void {
		const previousTrimmed = previousRaw.trim();
		const nextTrimmed = this.searchQuery;
		if (nextTrimmed === previousTrimmed) return;
		if (nextTrimmed.length > 0 && this.selectedCategory !== "all") {
			const matchesInCategory = this.searchMatchingRecords().some(
				(record) => record.def.section === this.selectedCategory,
			);
			if (!matchesInCategory) {
				this.selectedCategory = "all";
				this.drilledFromRail = false;
			}
		}
		const visible = this.visibleRecords();
		if (nextTrimmed.length === 0) {
			if (!visible.some((record) => record.def.id === this.selectedSettingId) && visible[0]) {
				this.selectedSettingId = visible[0].def.id;
			}
		} else if (visible[0]) {
			this.selectedSettingId = visible[0].def.id;
		}
		this.detailWindow.reset();
	}

	private clearSearch(): void {
		if (!this.allowActionInput() || this.searchInput.getValue().length === 0) return;
		this.searchInput.setValue("");
		const visible = this.visibleRecords();
		if (!visible.some((record) => record.def.id === this.selectedSettingId) && visible[0]) {
			this.selectedSettingId = visible[0].def.id;
		}
		this.detailWindow.reset();
		this.requestRender();
	}

	private handleBackOrClose(): void {
		if (this.lastLayoutMode !== "wide" && this.focusedPane === "detail" && this.drilledFromRail) {
			this.focusedPane = "rail";
			this.drilledFromRail = false;
			this.syncSearchFocus();
			this.requestRender();
			return;
		}
		this.callbacks.onCancel();
	}

	private selectCategory(category: SettingsCategoryFilter, drillDetail: boolean): void {
		const changed = this.selectedCategory !== category;
		this.selectedCategory = category;
		if (changed) {
			const visible = this.visibleRecords();
			if (!visible.some((record) => record.def.id === this.selectedSettingId) && visible[0]) {
				this.selectedSettingId = visible[0].def.id;
			}
			this.detailWindow.reset();
		}
		if (drillDetail) {
			this.focusedPane = "detail";
			this.drilledFromRail = this.lastLayoutMode !== "wide";
			this.syncSearchFocus();
		}
	}

	private moveCategorySelection(delta: number): void {
		const index = ALL_CATEGORIES.indexOf(this.selectedCategory);
		const current = index < 0 ? 0 : index;
		const next =
			Math.abs(delta) === 1
				? (current + delta + ALL_CATEGORIES.length) % ALL_CATEGORIES.length
				: Math.max(0, Math.min(ALL_CATEGORIES.length - 1, current + delta));
		this.selectCategory(ALL_CATEGORIES[next] ?? "all", false);
	}

	private moveSettingSelection(delta: number): void {
		const visible = this.visibleRecords();
		if (visible.length === 0) return;
		const index = visible.findIndex((record) => record.def.id === this.selectedSettingId);
		const current = index < 0 ? 0 : index;
		const next =
			Math.abs(delta) === 1
				? (current + delta + visible.length) % visible.length
				: Math.max(0, Math.min(visible.length - 1, current + delta));
		this.selectedSettingId = visible[next]!.def.id;
		if (next === 0) {
			this.detailWindow.reset();
			return;
		}
		if (delta < 0) {
			const targetKey = settingRowKey(this.selectedSettingId);
			const selectedRowIdx = this.lastDetailRows.findIndex((row) => row.key === targetKey);
			if (
				selectedRowIdx > 0 &&
				selectedRowIdx < this.detailWindow.scrollTop &&
				this.lastDetailRows[selectedRowIdx - 1]?.key === undefined
			) {
				this.detailWindow.scrollTop = selectedRowIdx - 1;
			}
		}
	}

	private wheelCategories(direction: -1 | 1, hoveredLocalRow: number): void {
		const keyToIndex = new Map(ALL_CATEGORIES.map((category, idx) => [categoryKey(category), idx] as const));
		const currentIndex = Math.max(0, ALL_CATEGORIES.indexOf(this.selectedCategory));
		const result = this.railWindow.wheelRows(
			this.lastRailRows,
			this.lastRailPageSize,
			currentIndex,
			direction,
			hoveredLocalRow,
			(row) => (row.key !== undefined ? keyToIndex.get(row.key) : undefined),
		);
		if (result.handled) {
			if (result.changed && ALL_CATEGORIES[result.selectedIndex]) {
				this.selectCategory(ALL_CATEGORIES[result.selectedIndex]!, false);
			}
			return;
		}
		const clamped = Math.max(0, Math.min(ALL_CATEGORIES.length - 1, currentIndex + direction));
		if (clamped !== currentIndex) {
			this.selectCategory(ALL_CATEGORIES[clamped]!, false);
		}
	}

	private wheelSettings(direction: -1 | 1, hoveredLocalRow: number): void {
		const visible = this.visibleRecords();
		if (visible.length === 0) return;
		const keyToIndex = new Map(visible.map((record, idx) => [settingRowKey(record.def.id), idx] as const));
		const currentIndex = Math.max(
			0,
			visible.findIndex((record) => record.def.id === this.selectedSettingId),
		);
		const result = this.detailWindow.wheelRows(
			this.lastDetailRows,
			this.lastDetailPageSize,
			currentIndex,
			direction,
			hoveredLocalRow,
			(row) => (row.key !== undefined ? keyToIndex.get(row.key) : undefined),
		);
		if (result.handled) {
			if (result.changed && visible[result.selectedIndex]) {
				this.selectedSettingId = visible[result.selectedIndex]!.def.id;
			}
			return;
		}
		const clamped = Math.max(0, Math.min(visible.length - 1, currentIndex + direction));
		if (clamped !== currentIndex) {
			this.selectedSettingId = visible[clamped]!.def.id;
		}
	}

	// ============================================================================
	// Activation, Picker Modals & Async Verification State Machine
	// ============================================================================

	private activateRecord(record: SettingRecord): void {
		if (!this.allowActionInput()) return;
		const { control } = record.def;
		if (control.kind === "toggle") {
			const nextValue = record.choiceBase === "true" ? "false" : "true";
			this.submitEdit(record, nextValue);
		} else if (control.kind === "picker") this.openPickerModal(record, control);
		else if (control.kind === "multi") this.openChecklistModal(record, control);
		else this.openTextModal(record, control);
	}

	/** How a setting's editor closes, and the part of its modal that no control decides. */
	private editorSession(record: SettingRecord, pickerTitle: string, onCancelEditor?: () => void) {
		const close = () => {
			this.activePicker = undefined;
			this.activePickerSettingId = undefined;
			this.syncSearchFocus();
		};
		const cancel = () => {
			if (!this.allowCancelInput()) return;
			close();
			onCancelEditor?.();
			this.requestRender();
		};
		const confirm = (value: string) => {
			if (!this.allowActionInput()) return;
			close();
			this.submitEdit(record, value);
			this.requestRender();
		};
		return {
			cancel,
			confirm,
			// What the editor opens on: the last choice the host took while a later one is still checked.
			value: record.checking ? record.accepted.value : record.choiceBase,
			frame: {
				title: `Settings › ${pickerTitle}`,
				cancelLabel: "Back",
				allowAction: () => this.allowActionInput(),
				allowCancel: () => this.allowCancelInput(),
				onCancel: cancel,
				requestRender: () => this.requestRender(),
			},
		};
	}

	private showEditor(record: SettingRecord, editor: PickerModalController): void {
		this.activePickerSettingId = record.def.id;
		this.activePicker = editor;
		this.syncSearchFocus();
	}

	private openPickerModal(record: SettingRecord, control: Extract<SettingControl, { kind: "picker" }>): void {
		const options = control.getOptions(record).map(displayOption);
		if (options.length === 0) return;
		const hasAnyDescription = options.some((option) => Boolean(option.description));

		const selectList = new SelectList(options, Math.min(options.length, 10), getSelectListTheme(), {
			...PICKER_SELECT_LIST_LAYOUT,
			requestRender: () => this.requestRender(),
		});

		const { cancel, confirm, value, frame } = this.editorSession(record, control.pickerTitle, () =>
			control.onCancelPicker?.(),
		);
		const initialValue = control.getInitialSelection ? control.getInitialSelection(record) : value;
		const initialIndex = options.findIndex((option) => option.value === initialValue);
		if (initialIndex !== -1) {
			selectList.setSelectedIndex(initialIndex);
		}

		selectList.onSelect = (item) => confirm(item.value);
		selectList.onCancel = cancel;
		if (control.onHighlight) {
			selectList.onSelectionChange = (item) => {
				if (!this.allowActionInput()) return;
				control.onHighlight?.(item.value);
			};
		}

		this.showEditor(
			record,
			new PickerModalController({
				...frame,
				selectList,
				items: options,
				itemCount: options.length,
				rightLabel: () => (control.getRightLabel ? control.getRightLabel(record) : `Current: ${record.effective}`),
				confirmLabel: "Select",
				onConfirm: () => {
					const item = selectList.getSelectedItem();
					if (item) confirm(item.value);
				},
				introRows: [{ text: control.pickerDescription, tone: "muted", wrap: true }],
				captionRows: () => optionCaption(selectList.getSelectedItem()),
				...(hasAnyDescription ? { captionSlotRows: 3 } : {}),
				showCaptionBelowWidth: PICKER_SHOW_CAPTION_BELOW_WIDTH,
			}),
		);
	}

	/** A checklist: toggle checks an option, confirm saves the checked ones as one value, cancel keeps the setting. */
	private openChecklistModal(record: SettingRecord, control: Extract<SettingControl, { kind: "multi" }>): void {
		const items = control.getOptions(record).map(displayOption);
		const { cancel, confirm, value, frame } = this.editorSession(record, control.pickerTitle);
		const introRows: DisplayRow[] = [
			{ text: control.pickerDescription, tone: "muted", wrap: true },
			...(control.introRows ?? []),
		];
		if (items.length === 0) {
			// Nothing to check: the modal says why, and only goes back.
			this.showEditor(
				record,
				new PickerModalController({
					...frame,
					itemCount: 0,
					rightLabel: "",
					introRows: [...introRows, { text: "" }, { text: control.emptyText, tone: "warning", wrap: true }],
					captionRows: [],
				}),
			);
			return;
		}

		const props: MultiSelectListProps = { items, selected: checklistChecked(value, control.emptyValue) };
		const list = new MultiSelectList(TUI_SEMANTIC_THEME, props);
		const save = () => confirm(checklistValue(list.getSelectedValues(), control.emptyValue));
		list.onSubmit = save;
		list.onCancel = cancel;
		this.showEditor(
			record,
			new PickerModalController({
				...frame,
				selectList: checklistPickerList(list, props),
				itemCount: items.length,
				rightLabel: () => `${list.getSelectedValues().length} of ${items.length} selected`,
				confirmLabel: "Save",
				onConfirm: save,
				footerItems: [makeFooterButton(primaryKeyText("tui.select.toggle", { capitalize: true }), "Toggle")],
				introRows,
				captionRows: () => {
					const current = list.getCurrentItem()?.value;
					return optionCaption(items.find((item) => item.value === current));
				},
				// At any width: an option's description can be longer than its row.
				...(items.some((item) => Boolean(item.description)) ? { captionSlotRows: 3 } : {}),
			}),
		);
	}

	/** One line of text: confirm saves it, and an empty field saves the control's value of no text. */
	private openTextModal(record: SettingRecord, control: Extract<SettingControl, { kind: "text" }>): void {
		const { confirm, value, frame } = this.editorSession(record, control.pickerTitle);
		const input = new Input();
		// As typed text is cleaned: the field never draws, or saves again, a control hidden in the saved value.
		if (value !== control.emptyValue) input.setValue(sanitizeTerminalText(value));
		this.showEditor(
			record,
			new PickerModalController({
				...frame,
				itemCount: 0,
				rightLabel: () => `Current: ${record.effective}`,
				confirmLabel: "Save",
				onConfirm: () => confirm(input.getValue().trim() || control.emptyValue),
				introRows: [{ text: control.pickerDescription, tone: "muted", wrap: true }],
				captionRows: [],
				inputRow: { input, ...(control.placeholder ? { placeholder: control.placeholder } : {}) },
			}),
		);
	}

	private submitEdit(record: SettingRecord, requested: string): void {
		const order = ++this.issuedOrder;
		record.issued = order;
		record.refused = false;
		record.choiceBase = requested;
		record.checking = true;
		record.feedback = undefined;
		this.syncAnimationSubscription();

		this.callbacks.onEdit({
			list: record.def.list,
			id: record.def.id,
			label: record.def.label,
			requested,
			read: record.def.read,
			write: () => record.def.write(requested),
			settleWrite: (saved) => {
				// A refused undo can arrive before the acknowledgement of the choice it tried to undo.
				if (saved && order > record.accepted.order) {
					record.accepted = { order, value: requested };
				}
				if (order === record.issued) {
					record.refused = !saved;
					if (!saved && record.def.id === "theme" && this.activePickerSettingId !== "theme") {
						const restore = this.releaseThemePreview();
						if (restore !== undefined) this.callbacks.onThemePreview?.(restore);
					}
				}
				if (record.refused) {
					record.choiceBase = record.accepted.value;
				}
			},
			cancelCheck: () => {
				if (order === record.issued) {
					record.checking = false;
					record.choiceBase = record.accepted.value;
					if (record.def.id === "theme" && this.activePickerSettingId !== "theme") {
						const restore = this.releaseThemePreview();
						if (restore !== undefined) this.callbacks.onThemePreview?.(restore);
					}
				}
				this.syncAnimationSubscription();
			},
			finish: (effective, feedback, snapshot) => {
				if (order === record.issued) {
					record.checking = false;
					record.feedback = feedback;
				} else if (record.def.list === "main") {
					this.syncAnimationSubscription();
					return;
				}
				if (record.def.list === "warnings") {
					if (order < this.lastWarningsReadback) {
						this.syncAnimationSubscription();
						return;
					}
					this.lastWarningsReadback = order;
				}
				const targets = record.def.list === "warnings" ? this.warningRecords : [record];
				for (const row of targets) {
					const value =
						row === record
							? effective
							: effective === undefined
								? undefined
								: snapshot
									? row.def.read(snapshot)
									: row.effective;
					// Until a sibling warning row has its own edits, update its base from the latest verified snapshot.
					if (row.issued === 0 && snapshot && value !== undefined) {
						row.choiceBase = value;
						row.accepted.value = value;
					}
					if (snapshot && value !== undefined && row.def.id === "context-tokens") {
						row.dynamicChoices = contextWarningChoices(snapshot.warnings, row.accepted.value);
					}
					row.effective = value ?? "unverified";
				}
				this.syncAnimationSubscription();
			},
		});
	}

	// ============================================================================
	// Rendering
	// ============================================================================

	render(width: number): RenderFrame {
		const safeWidth = Math.max(1, Math.floor(width));
		const safeHeight = Math.max(1, Math.min(MAX_DIALOG_HEIGHT, Math.floor(this.getTerminalRows())));
		const tiny = safeWidth < 40 || safeHeight < 14;
		const isTiny = tiny || safeWidth < 12 || safeHeight < 5;
		const nextLayoutMode: "wide" | "narrow" | "tiny" = isTiny
			? "tiny"
			: safeWidth >= WIDE_SPLIT_MIN_WIDTH
				? "wide"
				: "narrow";
		if (nextLayoutMode === "wide") {
			this.drilledFromRail = false;
		} else if (
			// The settings opened on a category did not come to it from the rail: cancel closes them.
			this.drawn &&
			this.lastLayoutMode === "wide" &&
			this.focusedPane === "detail" &&
			this.selectedCategory !== "all"
		) {
			this.drilledFromRail = true;
		}
		this.lastLayoutMode = nextLayoutMode;
		this.drawn = true;

		if (this.activePicker) {
			return this.activePicker.render(safeWidth, safeHeight, tiny);
		}

		const matches = this.searchMatchingRecords();
		const visible = this.visibleRecords(matches);
		const selected = this.ensureValidSelection(visible);

		if (this.lastLayoutMode === "wide") {
			return this.renderWide(safeWidth, safeHeight, matches, visible, selected);
		}
		return this.renderNarrow(safeWidth, safeHeight, isTiny, matches, visible, selected);
	}

	private headerRightLabel(visibleCount: number): { text: string; tone: RowTone } {
		const profilePrefix = this.config.activeProfile ? `profile: ${this.config.activeProfile} · ` : "";
		const onNarrowCategories = this.focusedPane === "rail" && this.lastLayoutMode !== "wide";
		const scopeTotal =
			this.selectedCategory === "all" || onNarrowCategories
				? this.records.length
				: this.records.filter((record) => record.def.section === this.selectedCategory).length;
		if (this.searchQuery.length > 0) {
			return {
				text: `${profilePrefix}${visibleCount}/${scopeTotal} matching`,
				tone: visibleCount === 0 ? "warning" : "accent",
			};
		}
		if (this.selectedCategory !== "all" && !onNarrowCategories) {
			return {
				text: `${profilePrefix}${scopeTotal}/${this.records.length} options`,
				tone: "muted",
			};
		}
		return {
			text: `${profilePrefix}${this.records.length} options`,
			tone: "muted",
		};
	}

	private renderWide(
		width: number,
		height: number,
		matches: readonly SettingRecord[],
		visible: readonly SettingRecord[],
		selected: SettingRecord | undefined,
	): RenderFrame {
		const contentWidth = Math.max(1, width - 4);
		const footerFrame = this.renderFooter(contentWidth, false, selected);
		const bodyHeight = Math.max(1, height - 3 - footerFrame.lines.length);
		const railWidth = CATEGORY_RAIL_WIDTH;
		const dividerWidth = 3;
		const detailWidth = Math.max(1, contentWidth - railWidth - dividerWidth);
		this.lastDividerX = 2 + railWidth + 1;
		this.lastRailTopRow = 1;

		const railRows = this.buildCategoryRailRows(matches, false);
		this.lastRailRows = railRows;
		this.lastRailPageSize = bodyHeight;

		const actionAllowed = this.allowActionInput();
		const rawRailFrame = renderRowListFrame({
			rows: railRows,
			width: railWidth,
			height: bodyHeight,
			window: this.railWindow,
			selectedKey: categoryKey(this.selectedCategory),
			activePane: this.focusedPane === "rail",
			manualScroll: false,
			onRowPress: (row) => {
				if (!this.allowActionInput()) return;
				row.onPress?.();
				this.requestRender();
			},
		});
		const railFrame = actionAllowed ? rawRailFrame : createRenderFrame(rawRailFrame.lines, rawRailFrame.images);

		const detailFrame = this.renderDetailPaneFrame(detailWidth, bodyHeight, 1, visible, selected);
		const splitBody = joinSideBySideFrames(
			railFrame,
			railWidth,
			` ${theme.fg("borderMuted", "│")} `,
			detailFrame,
			detailWidth,
		);

		const right = this.headerRightLabel(visible.length);
		return wrapBorderedFrame({
			width,
			height,
			tiny: false,
			title: "Settings",
			rightLabel: right.text,
			rightTone: right.tone,
			dividerColumn: this.lastDividerX,
			bodyFrame: splitBody,
			footerFrame,
		});
	}

	private renderNarrow(
		width: number,
		height: number,
		tiny: boolean,
		matches: readonly SettingRecord[],
		visible: readonly SettingRecord[],
		selected: SettingRecord | undefined,
	): RenderFrame {
		const contentWidth = tiny ? width : Math.max(1, width - 4);
		const footerFrame = this.renderFooter(contentWidth, tiny, selected);
		const bodyHeight = Math.max(1, height - (tiny ? 1 + footerFrame.lines.length : 3 + footerFrame.lines.length));

		if (this.focusedPane === "rail") {
			this.lastRailTopRow = 1;
			const railRows = this.buildCategoryRailRows(matches, true);
			this.lastRailRows = railRows;
			this.lastRailPageSize = bodyHeight;

			const actionAllowed = this.allowActionInput();
			const rawRailFrame = renderRowListFrame({
				rows: railRows,
				width: contentWidth,
				height: bodyHeight,
				window: this.railWindow,
				selectedKey: categoryKey(this.selectedCategory),
				activePane: true,
				manualScroll: false,
				maxBadgeSpan: 44,
				onRowPress: (row) => {
					if (!this.allowActionInput()) return;
					row.onPress?.();
					this.requestRender();
				},
			});
			const railFrame = actionAllowed ? rawRailFrame : createRenderFrame(rawRailFrame.lines, rawRailFrame.images);

			const right = this.headerRightLabel(matches.length);
			return wrapBorderedFrame({
				width,
				height,
				tiny,
				title: "Settings › Categories",
				rightLabel: right.text,
				rightTone: right.tone,
				bodyFrame: railFrame,
				footerFrame,
			});
		}

		const detailFrame = this.renderDetailPaneFrame(contentWidth, bodyHeight, 1, visible, selected);
		const right =
			this.drilledFromRail && this.searchQuery.length === 0
				? {
						text: this.config.activeProfile ? `profile: ${this.config.activeProfile} · ← Back` : "← Back",
						tone: "muted" as RowTone,
					}
				: this.headerRightLabel(visible.length);
		const title = this.selectedCategory === "all" ? "Settings" : `Settings › ${this.selectedCategory}`;
		return wrapBorderedFrame({
			width,
			height,
			tiny,
			title,
			rightLabel: right.text,
			rightTone: right.tone,
			bodyFrame: detailFrame,
			footerFrame,
		});
	}

	private buildCategoryRailRows(matches: readonly SettingRecord[], drillOnSelect: boolean): DisplayRow[] {
		const counts = new Map<SettingsCategoryFilter, number>();
		counts.set("all", matches.length);
		for (const section of SETTINGS_SECTIONS) counts.set(section, 0);
		for (const record of matches) {
			counts.set(record.def.section, (counts.get(record.def.section) ?? 0) + 1);
		}

		const rows: DisplayRow[] = [{ text: "CATEGORIES", tone: "accent" }];
		const hasQuery = this.searchQuery.length > 0;
		for (const category of ALL_CATEGORIES) {
			const isSelected = this.selectedCategory === category;
			const count = counts.get(category) ?? 0;
			const glyph = isSelected ? "●" : "○";
			const tone: RowTone = isSelected ? "accent" : hasQuery && count === 0 ? "dim" : "text";
			const badgeTone: RowTone = isSelected ? "accent" : hasQuery && count === 0 ? "dim" : "muted";
			rows.push({
				key: categoryKey(category),
				text: `${glyph} ${category === "all" ? "All settings" : category}`,
				badge: String(count),
				badgeTone,
				tone,
				onPress: () => this.selectCategory(category, drillOnSelect),
			});
		}
		return rows;
	}

	private renderSearchBarFrame(width: number, showInlineHint: boolean): RenderFrame {
		const rawValue = this.searchInput.getValue();
		const activeInput = this.searchInput.focused;
		const actionAllowed = this.allowActionInput();
		const attachFocusClick = (frame: RenderFrame, spanWidth: number): RenderFrame => {
			if (!actionAllowed || this.focusedPane === "detail" || spanWidth <= 0) return frame;
			const buttons: InlineButton[] = [
				{
					x: 0,
					y: 0,
					width: spanWidth,
					hoverStyle: (text) => text,
					onPress: () => {
						if (!this.allowActionInput()) return;
						this.focusedPane = "detail";
						this.drilledFromRail = false;
						this.syncSearchFocus();
						this.requestRender();
					},
				},
				...getInlineButtons(frame),
			];
			return withInlineButtons(frame, buttons);
		};

		if (rawValue.length === 0) {
			if (!activeInput) {
				const inactive =
					showInlineHint && width >= 20
						? truncateToWidth(`> ${theme.fg("dim", "Type to search")}`, width, "", true)
						: truncateToWidth("> ", width, "", true);
				return attachFocusClick(createRenderFrame([inactive]), width);
			}
			if (showInlineHint && width >= 20) {
				const inputLine = (this.searchInput.render(3).lines[0] ?? "> ").trimEnd();
				return createRenderFrame([truncateToWidth(`${inputLine}${theme.fg("dim", "Type to search")}`, width, "")]);
			}
			return createRenderFrame([truncateToWidth(this.searchInput.render(width).lines[0] ?? "", width, "")]);
		}

		if (width >= 28) {
			const clearButton = makeFooterButton("", "Clear", actionAllowed ? () => this.clearSearch() : undefined);
			const clearWidth = visibleWidth(clearButton.text);
			const inputWidth = Math.max(6, width - clearWidth - 2);
			const inputLine = activeInput
				? truncateToWidth(this.searchInput.render(inputWidth).lines[0] ?? "", inputWidth, "")
				: truncateToWidth(`> ${sanitizeTerminalText(rawValue)}`, inputWidth, "…", true);
			const split = buildSplitInlineRow(inputLine, clearButton, width);
			return attachFocusClick(split, inputWidth);
		}

		const narrowLine = activeInput
			? truncateToWidth(this.searchInput.render(width).lines[0] ?? "", width, "")
			: truncateToWidth(`> ${sanitizeTerminalText(rawValue)}`, width, "…", true);
		return attachFocusClick(createRenderFrame([narrowLine]), width);
	}

	private renderSearchDividerLine(width: number): string {
		const label = " Type to search ";
		const labelWidth = visibleWidth(label);
		if (width >= labelWidth + 6) {
			const leftRule = "─".repeat(width - labelWidth - 2);
			return truncateToWidth(
				`${theme.fg("borderMuted", leftRule)}${theme.fg("dim", label)}${theme.fg("borderMuted", "──")}`,
				width,
				"",
			);
		}
		return theme.fg("borderMuted", "─".repeat(width));
	}

	private buildSettingDisplayRows(
		visible: readonly SettingRecord[],
		includeSections: boolean,
		compact: boolean,
	): DisplayRow[] {
		const rows: DisplayRow[] = [];
		for (let i = 0; i < visible.length; i++) {
			const record = visible[i]!;
			const prevSection = i > 0 ? visible[i - 1]?.def.section : undefined;
			if (includeSections && (i === 0 || record.def.section !== prevSection)) {
				if (rows.length > 0 && !compact) rows.push({ text: "" });
				rows.push({ text: record.def.section.toUpperCase(), tone: "accent" });
			}
			const formatted = formatSettingBadge(record);
			rows.push({
				key: settingRowKey(record.def.id),
				text: record.def.label,
				badge: formatted.badge,
				badgeTone: formatted.tone,
				tone: "text",
				onPress: () => {
					this.focusedPane = "detail";
					this.syncSearchFocus();
					this.selectedSettingId = record.def.id;
					this.activateRecord(record);
				},
			});
		}
		return rows;
	}

	private renderInspectorFrame(
		width: number,
		inspectorRows: number,
		selected: SettingRecord | undefined,
		visibleIndex: number,
		visibleTotal: number,
	): RenderFrame {
		// Top divider rule with optional right-aligned `(i/n)` position badge.
		const posText = visibleTotal > 0 ? ` ${visibleIndex + 1}/${visibleTotal} ` : "";
		const posWidth = visibleWidth(posText);
		const ruleLine =
			posWidth > 0 && width >= posWidth + 8
				? `${theme.fg("borderMuted", "─".repeat(width - posWidth - 2))}${theme.fg("dim", posText)}${theme.fg("borderMuted", "──")}`
				: theme.fg("borderMuted", "─".repeat(width));

		if (!selected) {
			const emptyFrame = padFrameToHeight(
				createRenderFrame([theme.fg("muted", truncateToWidth("  No setting selected", width, ""))]),
				inspectorRows,
			);
			return concatRenderFrames([createRenderFrame([truncateToWidth(ruleLine, width, "")]), emptyFrame]);
		}

		const lines: string[] = [];
		if (selected.checking) {
			lines.push(
				truncateToWidth(
					`  ${theme.fg("accent", `${currentSpinnerFrame()} Checking ${sanitizeTerminalText(selected.def.label)}…`)}`,
					width,
					"…",
				),
			);
		} else {
			const titleLeft = `  ${theme.bold(theme.fg("text", sanitizeTerminalText(selected.def.label)))} ${theme.fg("muted", `· ${selected.def.section} · ${settingControlHint(selected)}`)}`;
			lines.push(truncateToWidth(titleLeft, width, "…"));
		}

		const wrapCols = Math.max(1, width - 4);
		const safeFeedback = selected.feedback ? sanitizeStyledTerminalText(selected.feedback) : undefined;
		if (safeFeedback) {
			const wrappedFeedback = wrapTextWithAnsi(safeFeedback, wrapCols);
			const maxFeedbackRows = Math.max(0, inspectorRows - lines.length);
			const shownCount = Math.min(wrappedFeedback.length, maxFeedbackRows);
			for (let i = 0; i < shownCount; i++) {
				const hasMore = i === shownCount - 1 && wrappedFeedback.length > shownCount;
				const segment = hasMore ? truncateToWidth(`${wrappedFeedback[i]!}…`, wrapCols, "…") : wrappedFeedback[i]!;
				lines.push(`${truncateToWidth(`  ${segment}`, width, "")}\x1b[0m`);
			}
		}
		if (!safeFeedback || lines.length < inspectorRows) {
			const descLines = wrapTextWithAnsi(sanitizeTerminalText(selected.def.description), wrapCols);
			const maxDescRows = Math.max(0, inspectorRows - lines.length);
			const shownDesc = Math.min(descLines.length, maxDescRows);
			for (let i = 0; i < shownDesc; i++) {
				const hasMore = i === shownDesc - 1 && descLines.length > shownDesc;
				const segment = hasMore
					? sanitizeText(truncateToWidth(`${descLines[i]!}…`, wrapCols, "…"))
					: sanitizeText(descLines[i]!);
				lines.push(truncateToWidth(`  ${theme.fg("muted", segment)}`, width, ""));
			}
		}

		const contentFrame = padFrameToHeight(createRenderFrame(lines), inspectorRows);
		return concatRenderFrames([createRenderFrame([truncateToWidth(ruleLine, width, "")]), contentFrame]);
	}

	private renderDetailPaneFrame(
		width: number,
		height: number,
		paneTopY: number,
		visible: readonly SettingRecord[],
		selected: SettingRecord | undefined,
	): RenderFrame {
		const hasSearchDivider = height >= 6;
		const searchFrame = this.renderSearchBarFrame(width, !hasSearchDivider);
		if (height <= 1) {
			this.lastDetailRows = [];
			this.lastDetailPageSize = 0;
			return searchFrame;
		}

		// Keep inspector height strictly invariant on a given viewport height so passive mouse
		// hover never changes `listHeight` or shifts rows under the pointer.
		const inspectorContentRows = height >= 16 ? 4 : height >= 12 ? 3 : height >= 8 ? 2 : 0;
		const inspectorTotalHeight = inspectorContentRows > 0 ? 1 + inspectorContentRows : 0;

		// On ultra-short viewports without an inspector, still surface in-flight check or feedback in 1 banner row.
		const checkingRecord = selected?.checking ? selected : this.records.find((record) => record.checking);
		const singleLineFeedback =
			inspectorTotalHeight === 0 && selected?.feedback
				? sanitizeStyledTerminalText(selected.feedback).replace(/\n+/g, " ")
				: undefined;
		const compactBannerLine =
			inspectorTotalHeight === 0 && (checkingRecord || singleLineFeedback)
				? checkingRecord
					? truncateToWidth(
							`  ${theme.fg("accent", `${currentSpinnerFrame()} Checking ${sanitizeTerminalText(checkingRecord.def.label)}…`)}`,
							width,
							width > 1 ? "…" : "",
						)
					: `${truncateToWidth(`  ${singleLineFeedback!}`, width, width > 1 ? "…" : "")}\x1b[0m`
				: undefined;
		const bannerRows = compactBannerLine !== undefined && height >= 3 ? 1 : 0;

		const topChromeRows = 1 + (hasSearchDivider ? 1 : 0) + bannerRows;
		const listHeight = Math.max(1, height - topChromeRows - inspectorTotalHeight);
		this.lastDetailListTopRow = paneTopY + topChromeRows;

		let listFrame: RenderFrame;
		if (visible.length === 0) {
			this.lastDetailRows = [];
			this.lastDetailPageSize = listHeight;
			const emptyLine = truncateToWidth(`  ${theme.fg("muted", "No matching settings")}`, width, "");
			listFrame = padFrameToHeight(createRenderFrame([emptyLine]), listHeight);
		} else {
			const includeSections = this.selectedCategory === "all" && listHeight >= 4;
			const compactSections = listHeight < 10;
			const rows = this.buildSettingDisplayRows(visible, includeSections, compactSections);
			this.lastDetailRows = rows;
			this.lastDetailPageSize = listHeight;

			const actionAllowed = this.allowActionInput();
			const rawListFrame = renderRowListFrame({
				rows,
				width,
				height: listHeight,
				window: this.detailWindow,
				selectedKey: selected ? settingRowKey(selected.def.id) : "",
				activePane: this.focusedPane === "detail",
				manualScroll: false,
				maxBadgeSpan: 72,
				onRowPress: (row) => {
					if (!this.allowActionInput()) return;
					row.onPress?.();
					this.requestRender();
				},
				onRowHover: (row) => {
					if (!this.allowActionInput()) return;
					if (row.key?.startsWith("setting:")) {
						const id = row.key.slice("setting:".length);
						if (id !== this.selectedSettingId) {
							this.selectedSettingId = id;
							this.requestRender();
						}
					}
				},
			});
			listFrame = actionAllowed ? rawListFrame : createRenderFrame(rawListFrame.lines, rawListFrame.images);
		}

		const frames: RenderFrame[] = [searchFrame];
		if (hasSearchDivider) {
			frames.push(createRenderFrame([this.renderSearchDividerLine(width)]));
		}
		if (bannerRows > 0 && compactBannerLine !== undefined) {
			frames.push(createRenderFrame([compactBannerLine]));
		}
		frames.push(listFrame);
		if (inspectorTotalHeight > 0) {
			const visibleIndex = selected ? Math.max(0, visible.indexOf(selected)) : 0;
			frames.push(this.renderInspectorFrame(width, inspectorContentRows, selected, visibleIndex, visible.length));
		}
		return concatRenderFrames(frames);
	}

	private renderFooter(width: number, tiny: boolean, selected: SettingRecord | undefined): RenderFrame {
		const actionItems: InlineRowItem[] = [];
		const actionAllowed = this.allowActionInput();
		const cancelAllowed = this.allowCancelInput();
		const paneSwitchKey =
			primaryKeyText("tui.focus.next", { capitalize: true }) ||
			primaryKeyText("tui.focus.previous", { capitalize: true });

		if (this.focusedPane === "rail") {
			actionItems.push(
				makeFooterButton(
					primaryKeyText("tui.select.confirm", { capitalize: true }),
					"Open category",
					actionAllowed
						? () => {
								if (!this.allowActionInput()) return;
								this.focusedPane = "detail";
								this.drilledFromRail = this.lastLayoutMode !== "wide";
								this.syncSearchFocus();
								this.requestRender();
							}
						: undefined,
				),
			);
			actionItems.push(
				makeFooterButton(
					paneSwitchKey,
					"Settings",
					actionAllowed
						? () => {
								if (!this.allowActionInput()) return;
								this.focusedPane = "detail";
								this.drilledFromRail = false;
								this.syncSearchFocus();
								this.requestRender();
							}
						: undefined,
				),
			);
		} else {
			if (selected) {
				if (selected.def.control.kind === "toggle") {
					const toggleKey =
						(this.searchInput.getValue().length === 0 &&
							primaryKeyText("tui.select.toggle", { capitalize: true })) ||
						primaryKeyText("tui.select.confirm", { capitalize: true });
					actionItems.push(
						makeFooterButton(
							toggleKey,
							"Toggle",
							actionAllowed
								? () => {
										if (!this.allowActionInput()) return;
										this.activateRecord(selected);
										this.requestRender();
									}
								: undefined,
						),
					);
				} else {
					actionItems.push(
						makeFooterButton(
							primaryKeyText("tui.select.confirm", { capitalize: true }),
							selected.def.control.kind === "picker" ? "Choose…" : "Edit…",
							actionAllowed
								? () => {
										if (!this.allowActionInput()) return;
										this.activateRecord(selected);
										this.requestRender();
									}
								: undefined,
						),
					);
				}
			}
			actionItems.push(
				makeFooterButton(
					paneSwitchKey,
					"Categories",
					actionAllowed
						? () => {
								if (!this.allowActionInput()) return;
								this.focusedPane = "rail";
								this.drilledFromRail = false;
								this.syncSearchFocus();
								this.requestRender();
							}
						: undefined,
				),
			);
			if (this.searchInput.getValue().length > 0) {
				actionItems.push(
					makeFooterButton(
						primaryKeyText("tui.editor.deleteToLineStart", { capitalize: true }),
						"Clear filter",
						actionAllowed ? () => this.clearSearch() : undefined,
					),
				);
			}
		}

		const isBack = this.lastLayoutMode !== "wide" && this.focusedPane === "detail" && this.drilledFromRail;
		const closeItem = makeFooterButton(
			primaryKeyText("tui.select.cancel", { capitalize: true }),
			isBack ? "Back" : "Close",
			cancelAllowed
				? () => {
						if (!this.allowCancelInput()) return;
						this.handleBackOrClose();
					}
				: undefined,
		);

		return renderFooterFrame(actionItems, closeItem, width, tiny);
	}
}
