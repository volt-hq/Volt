import {
	buildSplitInlineRow,
	type Component,
	concatRenderFrames,
	createRenderFrame,
	type Focusable,
	fuzzyFilter,
	fuzzyMatch,
	getKeybindings,
	HStack,
	type InlineRowItem,
	Input,
	ListWindow,
	type MouseWheelEvent,
	onAnimationTick,
	type RenderFrame,
	SelectList,
	type SelectListLayoutOptions,
	sanitizeText,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@hansjm10/volt-tui";
import { getCurrentThemeName, getSelectListTheme, theme } from "../../../core/theme/runtime.ts";
import {
	currentSpinnerFrame,
	type DisplayRow,
	makeFooterButton,
	PickerModalController,
	padFrameToHeight,
	type RowTone,
	renderFooterFrame,
	renderRowListFrame,
	sanitizeTerminalText,
	wrapBorderedFrame,
} from "./dialog-chrome.ts";
import { primaryKeyText } from "./keybinding-hints.ts";
import {
	buildSettingRecords,
	contextWarningChoices,
	SETTINGS_SECTIONS,
	type SettingRecord,
	type SettingsCallbacks,
	type SettingsCategoryFilter,
	type SettingsConfig,
	type SettingsEdit,
} from "./settings-defs.ts";

export type { SettingsCallbacks, SettingsConfig, SettingsEdit };

const WIDE_SPLIT_MIN_WIDTH = 96;
const CATEGORY_RAIL_WIDTH = 26;
const MAX_DIALOG_HEIGHT = 26;

const PICKER_SELECT_LIST_LAYOUT: SelectListLayoutOptions = {
	minPrimaryColumnWidth: 14,
	maxPrimaryColumnWidth: 32,
};

const ALL_CATEGORIES: readonly SettingsCategoryFilter[] = ["all", ...SETTINGS_SECTIONS];

function categoryKey(category: SettingsCategoryFilter): string {
	return `category:${category}`;
}

function categoryLabel(category: SettingsCategoryFilter): string {
	return category === "all" ? "All settings" : category;
}

function settingRowKey(id: string): string {
	return `setting:${id}`;
}

function formatSettingBadge(record: SettingRecord): { badge: string; tone: RowTone } {
	if (record.effective === "unverified") {
		return {
			badge: record.def.control.kind === "picker" ? "unverified ▾" : "unverified",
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

/**
 * Adaptive master-detail `/settings` component:
 * - Wide (`>= 96` cols): persistent left Category rail + right Settings pane with
 *   always-ready search bar, scrollable inline toggles & choice-picker triggers,
 *   and a fixed-height bottom inspector panel (zero vertical layout jitter).
 * - Narrow (`< 96` cols): opens directly on the searchable Settings pane with one-key
 *   `Tab` category switching and `Esc` back-out when drilled into a category.
 * - Choice pickers open inside `PickerModalController` (`SelectList`) with option
 *   descriptions, live theme preview, and safe unwind on cancel.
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

	private selectedCategory: SettingsCategoryFilter = "all";
	private focusedPane: "rail" | "detail" = "detail";
	private drilledFromRail = false;
	private selectedSettingId: string;
	private activePicker: { record: SettingRecord; controller: PickerModalController; onCancel: () => void } | undefined;

	private hasFocus = false;
	private unsubscribeAnimation: (() => void) | undefined;
	private disposed = false;

	private lastLayoutMode: "wide" | "narrow" | "tiny" = "wide";
	private lastDividerX = 0;
	private lastRailTopRow = 1;
	private lastRailRows: DisplayRow[] = [];
	private lastRailPageSize = 1;
	private lastDetailListTopRow = 3;
	private lastDetailRows: DisplayRow[] = [];
	private lastDetailPageSize = 1;

	constructor(config: SettingsConfig, callbacks: SettingsCallbacks, terminalRows: number | (() => number) = 24) {
		this.config = config;
		this.callbacks = callbacks;
		this.getTerminalRows = typeof terminalRows === "function" ? terminalRows : () => terminalRows;
		this.records = buildSettingRecords(config, callbacks, {
			readTheme: (settings) => this.themeBeforePreview ?? settings.currentTheme,
			commitTheme: (value) => {
				this.releaseThemePreview();
				callbacks.onThemeChange(value);
			},
			getActiveThemeName: () => getCurrentThemeName(),
			previewTheme: (value) => {
				const themeRecord = this.records.find((candidate) => candidate.def.id === "theme");
				this.themeBeforePreview ??= getCurrentThemeName() ?? themeRecord?.effective ?? config.currentTheme;
				callbacks.onThemePreview?.(value);
			},
			cancelThemePreview: () => {
				const restore = this.releaseThemePreview();
				if (restore !== undefined) callbacks.onThemePreview?.(restore);
			},
		});
		this.warningRecords = this.records.filter((record) => record.def.list === "warnings");
		this.selectedSettingId = this.records[0]?.def.id ?? "";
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
		return restore;
	}

	dispose(): void {
		this.disposed = true;
		this.unsubscribeAnimation?.();
		this.unsubscribeAnimation = undefined;
	}

	invalidate(): void {
		this.searchInput.invalidate();
		this.activePicker?.controller.invalidate();
	}

	private syncSearchFocus(): void {
		this.searchInput.focused = this.hasFocus && this.activePicker === undefined && this.focusedPane === "detail";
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

	private allowActionInput(probe = "\r"): boolean {
		return this.callbacks.allowInput?.(probe) !== false;
	}

	private allowCancelInput(): boolean {
		return this.callbacks.allowInput?.("\x1b") !== false;
	}

	private get searchQuery(): string {
		return this.searchInput.getValue().trim();
	}

	/**
	 * Two-tier fuzzy search across all settings:
	 * 1. Direct label matches ranked by `@hansjm10/volt-tui` `fuzzyFilter`.
	 * 2. Per-term section/keyword matches for remaining items (e.g. `"warnings"`, `"osc"`),
	 *    matching each keyword individually so unrelated words never match cross-word subsequences.
	 */
	private searchMatchingRecords(): SettingRecord[] {
		const query = this.searchQuery;
		if (!query) return this.records;
		const labelMatches = fuzzyFilter(this.records, query, (record) => record.def.label);
		const seen = new Set(labelMatches);
		const tokens = query.split(/[\s/]+/).filter((token) => token.length > 0);
		if (tokens.length === 0) return labelMatches;

		const metaMatches: { record: SettingRecord; score: number }[] = [];
		for (const record of this.records) {
			if (seen.has(record)) continue;
			const terms = [record.def.label, record.def.section, ...(record.def.keywords ?? [])];
			let totalScore = 0;
			let allMatched = true;
			for (const token of tokens) {
				let best = Number.POSITIVE_INFINITY;
				for (const term of terms) {
					const m = fuzzyMatch(token, term);
					if (m.matches && m.score < best) best = m.score;
				}
				if (!Number.isFinite(best)) {
					allMatched = false;
					break;
				}
				totalScore += best;
			}
			if (allMatched) metaMatches.push({ record, score: totalScore });
		}
		metaMatches.sort((left, right) => left.score - right.score);
		return [...labelMatches, ...metaMatches.map((entry) => entry.record)];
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
		if (this.callbacks.allowInput?.(data) === false) return;

		if (this.activePicker) {
			this.activePicker.controller.handleInput(data);
			return;
		}

		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.cancel")) {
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
				this.moveCategorySelection(-Math.max(1, this.lastRailPageSize - 1));
				this.requestRender();
				return;
			}
			if (kb.matches(data, "tui.select.pageDown")) {
				this.moveCategorySelection(Math.max(1, this.lastRailPageSize - 1));
				this.requestRender();
				return;
			}
			if (kb.matches(data, "tui.select.right") || kb.matches(data, "tui.select.confirm") || data === "\n") {
				this.focusedPane = "detail";
				this.drilledFromRail = this.lastLayoutMode !== "wide";
				this.syncSearchFocus();
				this.requestRender();
				return;
			}
			// Always-ready type-to-search: typing from the category rail focuses the search/detail pane.
			const prevValue = this.searchInput.getValue();
			this.searchInput.handleInput(data);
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
		const query = this.searchQuery;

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
			this.moveSettingSelection(-Math.max(1, this.lastDetailPageSize - 1));
			this.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.pageDown")) {
			this.moveSettingSelection(Math.max(1, this.lastDetailPageSize - 1));
			this.requestRender();
			return;
		}
		if (rawSearch.length === 0 && kb.matches(data, "tui.select.left")) {
			this.focusedPane = "rail";
			this.drilledFromRail = false;
			this.syncSearchFocus();
			this.requestRender();
			return;
		}
		if (
			kb.matches(data, "tui.select.confirm") ||
			data === "\n" ||
			(!query && kb.matches(data, "tui.select.toggle"))
		) {
			const selected = this.ensureValidSelection();
			if (selected) this.activateRecord(selected);
			this.requestRender();
			return;
		}

		this.searchInput.handleInput(data);
		if (this.searchInput.getValue() !== rawSearch) {
			this.onSearchValueChanged(rawSearch);
			this.requestRender();
		}
	}

	handleWheel(event: MouseWheelEvent): boolean {
		if (!this.allowActionInput()) return false;
		if (this.activePicker) {
			return this.activePicker.controller.handleWheel(event);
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
		// Always-ready global search: starting or editing a query widens across all categories
		// whenever the active category would hide matching settings.
		if (nextTrimmed.length > 0 && this.selectedCategory !== "all") {
			this.selectedCategory = "all";
		}
		const visible = this.visibleRecords();
		if (visible[0]) {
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
		if (category !== "all" && this.searchQuery.length > 0) {
			const categoryMatches = this.searchMatchingRecords().filter((record) => record.def.section === category);
			if (categoryMatches.length === 0) {
				this.searchInput.setValue("");
			}
		}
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
		const next = (index + delta + ALL_CATEGORIES.length) % ALL_CATEGORIES.length;
		this.selectCategory(ALL_CATEGORIES[next] ?? "all", false);
	}

	private moveSettingSelection(delta: number): void {
		const visible = this.visibleRecords();
		if (visible.length === 0) return;
		const index = visible.findIndex((record) => record.def.id === this.selectedSettingId);
		const current = index < 0 ? 0 : index;
		let next: number;
		if (Math.abs(delta) === 1) {
			next = (current + delta + visible.length) % visible.length;
		} else {
			next = Math.max(0, Math.min(visible.length - 1, current + delta));
		}
		this.selectedSettingId = visible[next]!.def.id;
		if (next === 0) this.detailWindow.reset();
	}

	private wheelCategories(direction: -1 | 1, hoveredLocalRow: number): void {
		const keyToIndex = new Map(ALL_CATEGORIES.map((category, idx) => [categoryKey(category), idx] as const));
		const currentIndex = ALL_CATEGORIES.indexOf(this.selectedCategory);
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
		this.moveCategorySelection(direction);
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
		this.moveSettingSelection(direction);
	}

	// ============================================================================
	// Activation, Picker Modals & Async Verification State Machine
	// ============================================================================

	private activateRecord(record: SettingRecord): void {
		if (!this.allowActionInput()) return;
		if (record.def.control.kind === "toggle") {
			const nextValue = record.choiceBase === "true" ? "false" : "true";
			this.submitEdit(record, nextValue);
			return;
		}
		this.openPickerModal(record);
	}

	private openPickerModal(record: SettingRecord): void {
		if (record.def.control.kind !== "picker") return;
		const control = record.def.control;
		const options = control.getOptions(record);
		if (options.length === 0) return;

		const selectList = new SelectList(options, Math.min(options.length, 10), getSelectListTheme(), {
			...PICKER_SELECT_LIST_LAYOUT,
			requestRender: () => this.requestRender(),
		});

		const initialValue = control.getInitialSelection
			? control.getInitialSelection(record)
			: record.checking
				? record.effective
				: record.choiceBase;
		const initialIndex = options.findIndex((option) => option.value === initialValue);
		if (initialIndex !== -1) {
			selectList.setSelectedIndex(initialIndex);
		}

		const closePicker = () => {
			this.activePicker = undefined;
			this.syncSearchFocus();
		};

		const cancelPicker = () => {
			if (!this.allowCancelInput()) return;
			closePicker();
			control.onCancelPicker?.();
			this.requestRender();
		};

		const confirmSelection = (value: string) => {
			if (!this.allowActionInput()) return;
			closePicker();
			this.submitEdit(record, value);
			// Release any unconsumed theme preview if `submitEdit` did not run synchronously.
			control.onCancelPicker?.();
			this.requestRender();
		};

		selectList.onSelect = (item) => confirmSelection(item.value);
		selectList.onCancel = cancelPicker;
		if (control.onHighlight) {
			selectList.onSelectionChange = (item) => {
				if (!this.allowActionInput()) return;
				control.onHighlight?.(item.value);
			};
		}

		const controller = new PickerModalController({
			selectList,
			itemCount: options.length,
			title: `Settings › ${control.pickerTitle}`,
			rightLabel: `Current: ${record.effective}`,
			cancelLabel: "Back",
			confirmLabel: "Select",
			onConfirm: () => {
				const item = selectList.getSelectedItem();
				if (item) confirmSelection(item.value);
			},
			introRows: [{ text: control.pickerDescription, tone: "muted", wrap: true }],
			captionRows: () => {
				const highlighted = selectList.getSelectedItem();
				if (!highlighted?.description) return [];
				return [
					{ text: "" },
					{ text: `${highlighted.label} — ${highlighted.description}`, tone: "muted", wrap: true },
				];
			},
			showCaptionBelowWidth: 88,
			onCancel: cancelPicker,
			requestRender: () => this.requestRender(),
		});

		this.activePicker = { record, controller, onCancel: cancelPicker };
		this.syncSearchFocus();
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
				}
				if (record.refused) {
					record.choiceBase = record.accepted.value;
				}
			},
			finish: (effective, feedback, snapshot) => {
				record.checking = false;
				record.feedback = feedback;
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
						if (row.def.id === "context-tokens") {
							row.dynamicChoices = contextWarningChoices(snapshot.warnings);
						}
						row.choiceBase = value;
						row.accepted.value = value;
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

		if (this.activePicker) {
			return this.activePicker.controller.render(safeWidth, safeHeight, tiny);
		}

		const isTiny = tiny || safeWidth < 12 || safeHeight < 5;
		this.lastLayoutMode = isTiny ? "tiny" : safeWidth >= WIDE_SPLIT_MIN_WIDTH ? "wide" : "narrow";

		const matches = this.searchMatchingRecords();
		const visible = this.visibleRecords(matches);
		const selected = this.ensureValidSelection(visible);

		if (this.lastLayoutMode === "wide") {
			return this.renderWide(safeWidth, safeHeight, matches, visible, selected);
		}
		return this.renderNarrow(safeWidth, safeHeight, isTiny, matches, visible, selected);
	}

	private headerRightLabel(matchesCount: number): { text: string; tone: RowTone } {
		const profilePrefix = this.config.activeProfile ? `profile: ${this.config.activeProfile} · ` : "";
		if (this.searchQuery.length > 0) {
			return {
				text: `${profilePrefix}${matchesCount}/${this.records.length} matching`,
				tone: matchesCount === 0 ? "warning" : "accent",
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

		const railFrame = renderRowListFrame({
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

		const detailFrame = this.renderDetailPaneFrame(detailWidth, bodyHeight, 1, visible, selected);
		const dividerLines = Array.from({ length: bodyHeight }, () => ` ${theme.fg("borderMuted", "│")} `);
		const splitStack = new HStack([
			{ component: { invalidate() {}, render: () => railFrame }, basis: railWidth, shrink: 0 },
			{
				component: { invalidate() {}, render: () => createRenderFrame(dividerLines) },
				basis: dividerWidth,
				shrink: 0,
			},
			{ component: { invalidate() {}, render: () => detailFrame }, basis: detailWidth, grow: 1 },
		]);

		const right = this.headerRightLabel(matches.length);
		return wrapBorderedFrame({
			width,
			height,
			tiny: false,
			title: "Settings",
			rightLabel: right.text,
			rightTone: right.tone,
			dividerColumn: this.lastDividerX,
			bodyFrame: splitStack.render(contentWidth),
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

			const railFrame = renderRowListFrame({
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
		const right = this.drilledFromRail
			? { text: "← Back", tone: "muted" as RowTone }
			: this.headerRightLabel(matches.length);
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
				text: `${glyph} ${categoryLabel(category)}`,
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
		if (rawValue.length === 0) {
			if (showInlineHint && width >= 20) {
				const inputLine = (this.searchInput.render(4).lines[0] ?? "> ").trimEnd();
				return createRenderFrame([truncateToWidth(`${inputLine} ${theme.fg("dim", "Type to search")}`, width, "")]);
			}
			return createRenderFrame([truncateToWidth(this.searchInput.render(width).lines[0] ?? "", width, "")]);
		}

		if (width >= 28) {
			const clearButton = makeFooterButton("", "Clear", () => this.clearSearch());
			const clearWidth = visibleWidth(clearButton.text);
			const inputWidth = Math.max(6, width - clearWidth - 2);
			const inputLine = truncateToWidth(this.searchInput.render(inputWidth).lines[0] ?? "", inputWidth, "");
			return buildSplitInlineRow(inputLine, clearButton, width);
		}

		return createRenderFrame([truncateToWidth(this.searchInput.render(width).lines[0] ?? "", width, "")]);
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
			const controlHint =
				selected.def.control.kind === "toggle"
					? "toggle"
					: `${selected.def.control.getOptions(selected).length} choices`;
			const titleLeft = `  ${theme.bold(theme.fg("text", sanitizeTerminalText(selected.def.label)))} ${theme.fg("muted", `· ${selected.def.section} · ${controlHint}`)}`;
			lines.push(truncateToWidth(titleLeft, width, "…"));
		}

		const wrapCols = Math.max(1, width - 4);
		if (selected.feedback) {
			for (const line of wrapTextWithAnsi(selected.feedback, wrapCols)) {
				lines.push(truncateToWidth(`  ${line}`, width, ""));
			}
		}
		if (!selected.feedback || lines.length < inspectorRows) {
			for (const line of wrapTextWithAnsi(sanitizeTerminalText(selected.def.description), wrapCols)) {
				if (lines.length >= inspectorRows) break;
				lines.push(truncateToWidth(`  ${theme.fg("muted", sanitizeText(line))}`, width, ""));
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
		if (height <= 1) return searchFrame;
		const baseInspectorRows = height >= 16 ? 4 : height >= 12 ? 3 : height >= 8 ? 2 : 0;
		let inspectorContentRows = baseInspectorRows;
		if (baseInspectorRows > 0 && selected?.feedback) {
			const feedbackLines = wrapTextWithAnsi(selected.feedback, Math.max(1, width - 4)).length;
			inspectorContentRows = Math.min(Math.max(baseInspectorRows, 1 + feedbackLines), Math.max(2, height - 4));
		}
		const inspectorTotalHeight = inspectorContentRows > 0 ? 1 + inspectorContentRows : 0;

		// On ultra-short viewports without an inspector, still surface in-flight check or feedback in 1 banner row.
		const checkingRecord = selected?.checking ? selected : this.records.find((record) => record.checking);
		const compactBannerLine =
			inspectorTotalHeight === 0 && (checkingRecord || selected?.feedback)
				? checkingRecord
					? truncateToWidth(
							`  ${theme.fg("accent", `${currentSpinnerFrame()} Checking ${sanitizeTerminalText(checkingRecord.def.label)}…`)}`,
							width,
							"…",
						)
					: truncateToWidth(
							`  ${wrapTextWithAnsi(selected!.feedback!, Math.max(1, width - 2))[0] ?? ""}`,
							width,
							"",
						)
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

			const selectedKey = selected ? settingRowKey(selected.def.id) : "";
			const selectedRowIdx = rows.findIndex((row) => row.key === selectedKey);
			if (
				selectedRowIdx > 0 &&
				selectedRowIdx <= this.detailWindow.scrollTop &&
				rows[selectedRowIdx - 1]?.key === undefined
			) {
				this.detailWindow.scrollTop = selectedRowIdx - 1;
			}

			listFrame = renderRowListFrame({
				rows,
				width,
				height: listHeight,
				window: this.detailWindow,
				selectedKey,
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
		if (this.focusedPane === "rail") {
			actionItems.push(
				makeFooterButton(primaryKeyText("tui.select.confirm", { capitalize: true }), "Open category", () => {
					if (!this.allowActionInput()) return;
					this.focusedPane = "detail";
					this.drilledFromRail = this.lastLayoutMode !== "wide";
					this.syncSearchFocus();
					this.requestRender();
				}),
			);
			actionItems.push(
				makeFooterButton(primaryKeyText("tui.focus.next", { capitalize: true }), "Settings", () => {
					if (!this.allowActionInput()) return;
					this.focusedPane = "detail";
					this.drilledFromRail = false;
					this.syncSearchFocus();
					this.requestRender();
				}),
			);
		} else {
			if (selected) {
				if (selected.def.control.kind === "toggle") {
					actionItems.push(
						makeFooterButton(primaryKeyText("tui.select.toggle", { capitalize: true }), "Toggle", () => {
							if (!this.allowActionInput()) return;
							this.activateRecord(selected);
							this.requestRender();
						}),
					);
				} else {
					actionItems.push(
						makeFooterButton(primaryKeyText("tui.select.confirm", { capitalize: true }), "Choose…", () => {
							if (!this.allowActionInput()) return;
							this.activateRecord(selected);
							this.requestRender();
						}),
					);
				}
			}
			actionItems.push(
				makeFooterButton(primaryKeyText("tui.focus.next", { capitalize: true }), "Categories", () => {
					if (!this.allowActionInput()) return;
					this.focusedPane = "rail";
					this.drilledFromRail = false;
					this.syncSearchFocus();
					this.requestRender();
				}),
			);
			if (this.searchInput.getValue().length > 0) {
				actionItems.push(
					makeFooterButton(
						primaryKeyText("tui.editor.deleteToLineStart", { capitalize: true }),
						"Clear filter",
						() => this.clearSearch(),
					),
				);
			}
		}

		const isBack = this.lastLayoutMode !== "wide" && this.focusedPane === "detail" && this.drilledFromRail;
		const closeItem = makeFooterButton(
			primaryKeyText("tui.select.cancel", { capitalize: true }),
			isBack ? "Back" : "Close",
			() => {
				if (!this.allowCancelInput()) return;
				this.handleBackOrClose();
			},
		);

		return renderFooterFrame(actionItems, closeItem, width, tiny);
	}
}
