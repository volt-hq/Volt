import {
	CURSOR_MARKER,
	getInlineButtons,
	resetCapabilitiesCache,
	setCapabilities,
	setKeybindings,
	visibleWidth,
} from "@hansjm10/volt-tui";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { Personality } from "../src/core/personality.ts";
import { getCurrentThemeName, initTheme, setTheme, theme } from "../src/core/theme/runtime.ts";
import { checklistChecked, checklistValue } from "../src/modes/interactive/components/settings-defs.ts";
import {
	type SettingsCallbacks,
	type SettingsConfig,
	type SettingsEdit,
	SettingsSelectorComponent,
} from "../src/modes/interactive/components/settings-selector.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createTestSession } from "./utilities.ts";

const ENTER = "\r";
const ESC = "\x1b";
const TAB = "\t";
const DOWN = "\x1b[B";
const UP = "\x1b[A";
const LEFT = "\x1b[D";
const HOME = "\x1b[H";
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
const CTRL_U = "\x15";
const SPACE = " ";
const CTRL_G = "\x07";

beforeAll(() => {
	initTheme("dark");
});

beforeEach(() => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
});

function createConfig(personality: Personality = "default"): SettingsConfig {
	return {
		autoCompact: true,
		currentModel: "openai-codex/gpt-6-astra",
		compactionThresholdTokens: 0,
		personality,
		showImages: false,
		imageWidthCells: 80,
		autoResizeImages: true,
		blockImages: false,
		enableSkillCommands: true,
		steeringMode: "one-at-a-time",
		followUpMode: "one-at-a-time",
		transport: "auto",
		httpIdleTimeoutMs: 300_000,
		thinkingLevel: "medium",
		availableThinkingLevels: ["off", "medium", "high"],
		availableModels: ["openai-codex/gpt-6-astra", "anthropic/claude-opus-4-6"],
		reviewTools: [],
		currentTheme: "dark",
		availableThemes: ["dark", "light"],
		hideThinkingBlock: false,
		collapseChangelog: false,
		enableInstallTelemetry: true,
		doubleEscapeAction: "tree",
		treeFilterMode: "default",
		showHardwareCursor: false,
		editorPaddingX: 0,
		autocompleteMaxVisible: 7,
		quietStartup: false,
		defaultProjectTrust: "ask",
		clearOnShrink: false,
		showTerminalProgress: true,
		programStatus: true,
		reportWorkingDirectory: true,
		tuiMode: "regular",
		fullscreenExitOutput: "transcript",
		fullscreenScrollbar: "auto",
		collapseFinishedTurns: true,
		warnings: {},
	};
}

function createCallbacks(onPersonalityChange: (personality: Personality) => void = () => {}): SettingsCallbacks {
	return {
		onEdit(edit) {
			edit.write();
			edit.settleWrite(true);
			edit.finish(edit.requested, undefined);
		},
		onAutoCompactChange: () => {},
		onCompactionThresholdChange: () => {},
		onPersonalityChange,
		onShowImagesChange: () => {},
		onImageWidthCellsChange: () => {},
		onAutoResizeImagesChange: () => {},
		onBlockImagesChange: () => {},
		onEnableSkillCommandsChange: () => {},
		onSteeringModeChange: () => {},
		onFollowUpModeChange: () => {},
		onTransportChange: () => {},
		onHttpIdleTimeoutMsChange: () => {},
		onThinkingLevelChange: () => {},
		onReviewModelChange: () => {},
		onReviewVerifierModelChange: () => {},
		onReviewEngineChange: () => {},
		onReviewToolsChange: () => {},
		onReviewSetupCommandChange: () => {},
		onThemeChange: () => {},
		onHideThinkingBlockChange: () => {},
		onCollapseChangelogChange: () => {},
		onEnableInstallTelemetryChange: () => {},
		onDoubleEscapeActionChange: () => {},
		onTreeFilterModeChange: () => {},
		onShowHardwareCursorChange: () => {},
		onEditorPaddingXChange: () => {},
		onAutocompleteMaxVisibleChange: () => {},
		onQuietStartupChange: () => {},
		onDefaultProjectTrustChange: () => {},
		onClearOnShrinkChange: () => {},
		onShowTerminalProgressChange: () => {},
		onProgramStatusChange: () => {},
		onReportWorkingDirectoryChange: () => {},
		onTuiModeChange: () => {},
		onFullscreenExitOutputChange: () => {},
		onFullscreenScrollbarChange: () => {},
		onCollapseFinishedTurnsChange: () => {},
		onWarningsChange: () => {},
		onCancel: () => {},
	};
}

function renderText(selector: SettingsSelectorComponent, width = 110): string {
	return stripAnsi(selector.render(width).lines.join("\n"));
}

function rawSelectedDetailCell(selector: SettingsSelectorComponent, width = 110): string {
	const lines = selector.render(width).lines.map((line) => stripAnsi(line));
	for (const line of lines) {
		if (!line.includes("› ")) continue;
		const cells = line.split("│").map((part) => part.trim());
		const match = cells.find((cell) => cell.startsWith("› "));
		if (match) return match;
	}
	return "";
}

function selectedDetailCell(selector: SettingsSelectorComponent, width = 110): string {
	return rawSelectedDetailCell(selector, width).replace(/ +/g, " ");
}

function chooseInPicker(selector: SettingsSelectorComponent, optionLabel: string, width = 110): void {
	for (let step = 0; step < 25; step++) {
		const screen = renderText(selector, width);
		if (
			screen
				.split("\n")
				.some((line) => line.includes(`→ ${optionLabel} `) || line.trim().endsWith(`→ ${optionLabel}`))
		) {
			selector.handleInput(ENTER);
			return;
		}
		selector.handleInput(DOWN);
	}
	throw new Error(`Choice "${optionLabel}" not found in picker:\n${renderText(selector, width)}`);
}

describe("SettingsSelectorComponent", () => {
	test("finds every setting by its name as shown and toggles booleans inline or opens choice pickers on Enter", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const createSelector = () => {
				const onCallback = vi.fn();
				const callbacks: SettingsCallbacks = {
					...createCallbacks(),
					onThemePreview: () => {},
					onTurnDoneAlertChange: () => {},
					onPromptCacheKeepAliveChange: () => {},
				};
				for (const name of Object.keys(callbacks) as (keyof SettingsCallbacks)[]) {
					if (name !== "onEdit") callbacks[name] = onCallback;
				}
				const config = createConfig("default");
				config.promptCacheKeepAlive = { enabled: true, idleWindowMs: 0 };
				const selector = new SettingsSelectorComponent(config, callbacks, 32);
				return {
					onCallback,
					selector,
					selectedRow: () => selectedDetailCell(selector),
					showsMainList: () => renderText(selector).includes("Type to search"),
				};
			};

			const { selector, selectedRow } = createSelector();
			const optionCount = Number(/(\d+) options/.exec(renderText(selector))?.[1]);
			const rowsByLabel = new Map<string, string>();
			const firstRow = selectedRow();
			for (let index = 0; index < optionCount; index++) {
				const rawRow = rawSelectedDetailCell(selector);
				const row = rawRow.replace(/ +/g, " ");
				const label = /^› (.+?) {2,}/.exec(rawRow)?.[1] ?? "";
				rowsByLabel.set(label, row);
				selector.handleInput(DOWN);
			}
			expect(selectedRow()).toBe(firstRow);
			expect(rowsByLabel.size).toBe(optionCount);
			expect([...rowsByLabel.keys()]).toEqual(
				expect.arrayContaining([
					"Show images",
					"Turn done alert",
					"Prompt cache keepalive",
					"Default project trust",
					"Anthropic extra usage",
					"Context usage",
				]),
			);

			for (const [label, row] of rowsByLabel) {
				const search = createSelector();
				for (const character of label) search.selector.handleInput(character);
				expect(search.onCallback, label).not.toHaveBeenCalled();
				expect(search.showsMainList(), label).toBe(true);
				expect(search.selectedRow(), label).toBe(row);

				search.selector.handleInput("\n");
				// Booleans toggle inline once; multi-option settings open a picker modal without mutating yet.
				expect(search.onCallback, label).toHaveBeenCalledTimes(search.showsMainList() ? 1 : 0);
			}
		} finally {
			resetCapabilitiesCache();
		}
	});

	test("renders wide master-detail split with T-junctions, category rail filtering, and constant-height inspector", () => {
		const config = createConfig("default");
		config.activeProfile = "work";
		const selector = new SettingsSelectorComponent(config, createCallbacks(), 28);

		const initialFrame = selector.render(110);
		expect(initialFrame.lines).toHaveLength(26);
		const initialText = stripAnsi(initialFrame.lines.join("\n"));
		expect(initialText).toContain("╭─ Settings ");
		expect(initialText).toContain("┬");
		expect(initialText).toContain("┴");
		expect(initialText).toContain("profile: work ·");
		expect(initialText).toContain("CATEGORIES");
		expect(initialText).toContain("● All settings");
		expect(initialText).toContain("○ Privacy & trust");

		// Step through items with short and multi-line descriptions: outer frame height stays constant.
		for (let i = 0; i < 12; i++) {
			selector.handleInput(DOWN);
			expect(selector.render(110).lines).toHaveLength(26);
		}

		// Tab focuses category rail; Down selects "Agent", filtering right pane to Agent settings only.
		selector.handleInput(TAB);
		selector.handleInput(DOWN);
		const agentText = renderText(selector, 110);
		expect(agentText).toContain("› ● Agent");
		expect(agentText).toContain("Auto-compact");
		expect(agentText).not.toContain("Install telemetry");

		// Typing directly while focused on the category rail switches back to global search automatically.
		for (const ch of "telemetry") selector.handleInput(ch);
		const searchedText = renderText(selector, 110);
		expect(searchedText).toContain("› Install telemetry");
	});

	test("supports narrow (< 96 cols) category drill-down with Esc back-out and micro-viewports down to 1x1", () => {
		const onCancel = vi.fn();
		const callbacks = createCallbacks();
		callbacks.onCancel = onCancel;
		const selector = new SettingsSelectorComponent(createConfig(), callbacks, 24);

		// Narrow opens directly on searchable Settings; Tab opens Categories; Enter drills into a category.
		expect(renderText(selector, 80)).toContain("Type to search");
		selector.handleInput(TAB);
		expect(renderText(selector, 80)).toContain("Settings › Categories");
		selector.handleInput(DOWN); // Agent
		selector.handleInput(ENTER);
		expect(renderText(selector, 80)).toContain("Settings › Agent");
		expect(renderText(selector, 80)).toContain("← Back");

		// First Esc backs out to Categories; second Esc closes /settings.
		selector.handleInput(ESC);
		expect(onCancel).not.toHaveBeenCalled();
		expect(renderText(selector, 80)).toContain("Settings › Categories");
		selector.handleInput(ESC);
		expect(onCancel).toHaveBeenCalledTimes(1);

		// Micro-viewport safety down to 1x1
		for (const [cols, rows] of [
			[38, 12],
			[20, 8],
			[8, 3],
			[1, 1],
		] as const) {
			const micro = new SettingsSelectorComponent(createConfig(), createCallbacks(), rows);
			const frame = micro.render(cols);
			expect(frame.lines.length).toBeLessThanOrEqual(rows);
			for (const line of frame.lines) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(cols);
			}
		}
	});

	test("selects 350k for the current model via the Compact at picker and can restore default", () => {
		const onCompactionThresholdChange = vi.fn();
		const callbacks = createCallbacks();
		callbacks.onCompactionThresholdChange = onCompactionThresholdChange;
		callbacks.onWarningsChange = vi.fn();
		callbacks.onAutoCompactChange = vi.fn();
		const selector = new SettingsSelectorComponent(createConfig("default"), callbacks, 28);

		for (const character of "compactat") selector.handleInput(character);
		expect(renderText(selector)).toContain("openai-codex/gpt-6-astra");
		selector.handleInput(ENTER);
		expect(renderText(selector)).toContain("Settings › Compact At");
		chooseInPicker(selector, "350k");
		expect(onCompactionThresholdChange).toHaveBeenLastCalledWith(350_000);
		expect(selectedDetailCell(selector)).toBe("› Compact at 350k ▾");

		selector.handleInput(ENTER);
		chooseInPicker(selector, "default");
		expect(onCompactionThresholdChange).toHaveBeenLastCalledWith(0);
		expect(selectedDetailCell(selector)).toBe("› Compact at default ▾");
		expect(callbacks.onWarningsChange).not.toHaveBeenCalled();
		expect(callbacks.onAutoCompactChange).not.toHaveBeenCalled();
	});

	test("displays a custom configured count and hides Compact at without a model", () => {
		const config = createConfig("default");
		config.compactionThresholdTokens = 425_123;
		const callbacks = createCallbacks();
		const selector = new SettingsSelectorComponent(config, callbacks, 28);
		for (const character of "compactat") selector.handleInput(character);
		expect(selectedDetailCell(selector)).toBe("› Compact at 425123 ▾");

		delete config.currentModel;
		const noModel = new SettingsSelectorComponent(config, callbacks, 28);
		for (const character of "compactat") noModel.handleInput(character);
		expect(renderText(noModel)).not.toContain("Compact at");
	});

	test("chooses fullscreen settings via their picker modals", () => {
		const onTuiModeChange = vi.fn();
		const onExitOutputChange = vi.fn();
		const onScrollbarChange = vi.fn();
		const callbacks = createCallbacks();
		callbacks.onTuiModeChange = onTuiModeChange;
		callbacks.onFullscreenExitOutputChange = onExitOutputChange;
		callbacks.onFullscreenScrollbarChange = onScrollbarChange;

		const pick = (query: string, choices: string[]) => {
			const selector = new SettingsSelectorComponent(createConfig("default"), callbacks, 28);
			for (const character of query) selector.handleInput(character);
			for (const choice of choices) {
				selector.handleInput(ENTER);
				chooseInPicker(selector, choice);
			}
		};

		pick("TUImode", ["fullscreen"]);
		expect(onTuiModeChange).toHaveBeenCalledWith("fullscreen");

		pick("Fullscreenexitoutput", ["resume-hint", "transcript"]);
		expect(onExitOutputChange.mock.calls).toEqual([["resume-hint"], ["transcript"]]);

		pick("Fullscreenscrollbar", ["always", "hidden", "auto"]);
		expect(onScrollbarChange.mock.calls.flat()).toEqual(["always", "hidden", "auto"]);
	});

	test("toggles program status and working directory reports inline with Enter, Space, or click", () => {
		const onProgramStatusChange = vi.fn();
		const onReportWorkingDirectoryChange = vi.fn();
		const callbacks = createCallbacks();
		callbacks.onProgramStatusChange = onProgramStatusChange;
		callbacks.onReportWorkingDirectoryChange = onReportWorkingDirectoryChange;

		const selector = new SettingsSelectorComponent(createConfig("default"), callbacks, 28);
		for (const character of "programstatus") selector.handleInput(character);
		expect(selectedDetailCell(selector)).toBe("› Program status ● On");
		selector.handleInput(ENTER);
		expect(selectedDetailCell(selector)).toBe("› Program status ○ Off");
		selector.handleInput(ENTER);
		expect(selectedDetailCell(selector)).toBe("› Program status ● On");
		expect(onProgramStatusChange.mock.calls).toEqual([[false], [true]]);

		// Click the Clear button to reset the search query, verify cleared state, then toggle with Space.
		const frameWithClear = selector.render(110);
		const clearButton = getInlineButtons(frameWithClear).find((btn) =>
			stripAnsi(frameWithClear.lines[btn.y] ?? "")
				.slice(btn.x, btn.x + btn.width)
				.includes("Clear"),
		);
		expect(clearButton).toBeDefined();
		clearButton?.onPress?.();
		expect(renderText(selector, 110)).not.toContain("[ Clear ]");
		selector.handleInput(" ");
		expect(onProgramStatusChange).toHaveBeenLastCalledWith(false);

		for (const character of "reportworking") selector.handleInput(character);
		expect(selectedDetailCell(selector)).toBe("› Report working directory ● On");
		selector.handleInput(ENTER);
		selector.handleInput(ENTER);
		expect(onReportWorkingDirectoryChange.mock.calls).toEqual([[false], [true]]);
	});

	test("preserves and round-trips custom settings.json values across pickers and singular choice grammar", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const onHttpTimeout = vi.fn();
			const onImageWidth = vi.fn();
			const onAutocomplete = vi.fn();
			const onReviewModel = vi.fn();
			const onKeepAlive = vi.fn();
			const onThemePreview = vi.fn((name: string) => setTheme(name, true));

			const config = createConfig("default");
			config.httpIdleTimeoutMs = 45_000;
			config.imageWidthCells = 100;
			config.autocompleteMaxVisible = 12;
			config.reviewModel = "custom/offline-model";
			config.currentTheme = "missing-theme";
			config.availableThinkingLevels = ["off"];
			config.thinkingLevel = "off";
			config.promptCacheKeepAlive = { enabled: true, idleWindowMs: 7 * 60_000 };

			const callbacks: SettingsCallbacks = {
				...createCallbacks(),
				onHttpIdleTimeoutMsChange: onHttpTimeout,
				onImageWidthCellsChange: onImageWidth,
				onAutocompleteMaxVisibleChange: onAutocomplete,
				onReviewModelChange: onReviewModel,
				onPromptCacheKeepAliveChange: onKeepAlive,
				onThemePreview,
			};
			const selector = new SettingsSelectorComponent(config, callbacks, 28);

			// Singular "1 choice" grammar when only ["off"] thinking is available
			for (const ch of "Thinkinglevel") selector.handleInput(ch);
			expect(renderText(selector)).toContain("1 choice");
			expect(renderText(selector)).not.toContain("1 choices");
			selector.handleInput(CTRL_U);

			// Custom HTTP idle timeout (45 sec sorted after 30 sec, pre-selected, round-trippable)
			for (const ch of "HTTPidletimeout") selector.handleInput(ch);
			selector.handleInput(ENTER);
			const httpScreen = renderText(selector);
			expect(httpScreen).toContain("→ 45 sec");
			expect(httpScreen.indexOf("  30 sec")).toBeLessThan(httpScreen.indexOf("→ 45 sec"));
			expect(httpScreen.indexOf("→ 45 sec")).toBeLessThan(httpScreen.indexOf("  1 min"));
			selector.handleInput(ENTER);
			expect(onHttpTimeout).toHaveBeenCalledWith(45_000);
			selector.handleInput(CTRL_U);

			// Custom Image width (100 sorted between 80 and 120)
			for (const ch of "Imagewidth") selector.handleInput(ch);
			selector.handleInput(ENTER);
			expect(renderText(selector)).toContain("→ 100");
			selector.handleInput(ENTER);
			expect(onImageWidth).toHaveBeenCalledWith(100);
			selector.handleInput(CTRL_U);

			// Custom Autocomplete max items (12 sorted between 10 and 15)
			for (const ch of "Autocompletemax") selector.handleInput(ch);
			selector.handleInput(ENTER);
			expect(renderText(selector)).toContain("→ 12");
			selector.handleInput(ENTER);
			expect(onAutocomplete).toHaveBeenCalledWith(12);
			selector.handleInput(CTRL_U);

			// Custom Review model absent from availableModels
			for (const ch of "Reviewmodel") selector.handleInput(ch);
			selector.handleInput(ENTER);
			expect(renderText(selector)).toContain("→ custom/offline-model");
			selector.handleInput(ENTER);
			expect(onReviewModel).toHaveBeenCalledWith("custom/offline-model");
			selector.handleInput(CTRL_U);

			// Custom Prompt cache keepalive (7 min idle sorted between 5 min idle and 15 min idle)
			for (const ch of "Promptcache") selector.handleInput(ch);
			selector.handleInput(ENTER);
			const kaScreen = renderText(selector);
			expect(kaScreen).toContain("→ 7 min idle");
			expect(kaScreen.indexOf("  5 min idle")).toBeLessThan(kaScreen.indexOf("→ 7 min idle"));
			expect(kaScreen.indexOf("→ 7 min idle")).toBeLessThan(kaScreen.indexOf("  15 min idle"));
			selector.handleInput(ENTER);
			expect(onKeepAlive).toHaveBeenCalledWith(7);
			selector.handleInput(CTRL_U);

			// Missing currentTheme still unwinds preview back to the active loaded theme ("dark") on Escape
			expect(getCurrentThemeName()).toBe("dark");
			for (const ch of "Theme") selector.handleInput(ch);
			selector.handleInput(ENTER);
			selector.handleInput(DOWN);
			expect(getCurrentThemeName()).toBe("light");
			selector.handleInput(ESC);
			expect(getCurrentThemeName()).toBe("dark");
		} finally {
			resetCapabilitiesCache();
		}
	});

	test("handles rail traversal without erasing search, Ctrl+U from cursor 0, Space on rail, wheel scrolling past headers, and focus visuals", () => {
		const selector = new SettingsSelectorComponent(createConfig("default"), createCallbacks(), 26);
		selector.focused = true;

		// Wheel down from top (scrollTop = 0) advances past AGENT section header without snapping back
		const beforeFirstLine = renderText(selector, 110).split("\n")[3];
		selector.handleWheel({ direction: 1, x: 50, y: 1, screenX: 50, screenY: 1 });
		const afterFirstLine = renderText(selector, 110).split("\n")[3];
		expect(afterFirstLine).not.toBe(beforeFirstLine);

		// Multi-word search inserts space and switches footer toggle badge from Space to Enter
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const withImages = new SettingsSelectorComponent(createConfig("default"), createCallbacks(), 26);
			withImages.focused = true;
			expect(renderText(withImages, 110)).toContain("[ Space Toggle ]");
			for (const ch of "show images") withImages.handleInput(ch);
			expect(selectedDetailCell(withImages, 110)).toBe("› Show images ○ Off");
			expect(renderText(withImages, 110)).toContain("[ Enter Toggle ]");

			// Navigating across 0-match categories on the rail (including PageUp/PageDown) never wipes search
			withImages.handleInput(TAB);
			// When rail is focused, search bar omits Input's fake reverse-video block cursor (\x1b[7m)
			const railFocusedRaw = withImages.render(110).lines.join("\n");
			expect(railFocusedRaw).not.toContain("\x1b[7m");

			withImages.handleInput(DOWN); // Agent (0 matches)
			expect(renderText(withImages, 110)).toContain("0/5 matching");
			expect(renderText(withImages, 110)).toContain("> show images");
			withImages.handleInput(PAGE_DOWN); // Clamps to Privacy & trust (last category)
			expect(renderText(withImages, 110)).toContain("› ● Privacy & trust");
			withImages.handleInput(PAGE_UP); // Clamps back to All settings (no negative modulo)
			expect(renderText(withImages, 110)).toContain("› ● All settings");
			expect(renderText(withImages, 110)).toContain("> show images");

			// Space on rail opens category into detail instead of injecting whitespace
			withImages.handleInput(" ");
			expect(selectedDetailCell(withImages, 110)).toBe("› Show images ○ Off");

			// Move cursor to start of search input (Home), then Ctrl+U clears the entire filter
			withImages.handleInput(HOME);
			withImages.handleInput(CTRL_U);
			expect(renderText(withImages, 110)).not.toContain("show images");

			// Narrow mode (< 96 cols): Left arrow from initial view does NOT teleport to Categories
			const narrow = new SettingsSelectorComponent(createConfig("default"), createCallbacks(), 24);
			narrow.render(80);
			narrow.handleInput(LEFT);
			expect(renderText(narrow, 80)).not.toContain("Settings › Categories");
		} finally {
			resetCapabilitiesCache();
		}
	});

	test("gates SelectList pointer buttons on allowAction, supports rebound cancel keys, and handles unbound keybindings", () => {
		let actionsAllowed = true;
		const keybindings = new KeybindingsManager({
			"tui.select.cancel": "ctrl+g",
			"tui.select.toggle": [],
			"app.message.followUp": [],
		});
		setKeybindings(keybindings);

		const onThemePreview = vi.fn((name: string) => setTheme(name, true));
		const callbacks: SettingsCallbacks = {
			...createCallbacks(),
			onThemePreview,
			allowAction: () => actionsAllowed,
			allowCancel: () => true,
			allowInput: (data) => (keybindings.matches(data, "tui.select.cancel") ? true : actionsAllowed),
		};

		const selector = new SettingsSelectorComponent(createConfig("default"), callbacks, 26);
		// Unbound app.message.followUp renders clean fallback prose without leading/double spaces
		for (const ch of "Follow-up") selector.handleInput(ch);
		expect(renderText(selector, 110)).toContain("Follow-up shortcut queues follow-up messages");
		selector.handleInput(CTRL_U);

		// Open Theme picker, preview "light", then lock allowAction (simulating disconnect/move)
		for (const ch of "Theme") selector.handleInput(ch);
		selector.handleInput(ENTER);
		selector.handleInput(DOWN);
		expect(getCurrentThemeName()).toBe("light");

		actionsAllowed = false;
		const lockedPickerFrame = selector.render(110);
		// Only the cancel button ("[ Ctrl+g Back ]") remains clickable; SelectList row hover/press buttons are omitted
		expect(getInlineButtons(lockedPickerFrame)).toHaveLength(1);
		// Direct keyboard navigation/confirm in PickerModalController is also blocked while allowAction is false
		selector.handleInput(UP);
		expect(getCurrentThemeName()).toBe("light");

		// Rebound cancel key (Ctrl+G) unwinds picker and restores "dark" theme even while allowAction is false
		selector.handleInput(CTRL_G);
		expect(getCurrentThemeName()).toBe("dark");
		expect(renderText(selector, 110)).toContain("Type to search");

		// On the main screen, while allowAction is false, only the close button ("[ Ctrl+g Close ]") is registered
		const lockedMainFrame = selector.render(110);
		expect(getInlineButtons(lockedMainFrame)).toHaveLength(1);
	});

	test("strips non-SGR terminal escapes and BiDi overrides from profile, models, themes, and multi-line feedback without hover height jitter", () => {
		let capturedEdit: SettingsEdit | undefined;
		const callbacks: SettingsCallbacks = {
			...createCallbacks(),
			onEdit(edit) {
				capturedEdit = edit;
			},
		};
		const config = createConfig("default");
		config.activeProfile = "work\u202e\x1b]52;c;pwn\x07";
		config.currentModel = "faux/m\u202e\x1b[2J";
		config.availableModels = ["faux/evil\u202emodel"];
		config.availableThemes = ["dark", "evil\u2066theme"];

		const selector = new SettingsSelectorComponent(config, callbacks, 26);
		selector.handleInput(ENTER); // Trigger edit on Auto-compact
		expect(capturedEdit).toBeDefined();
		capturedEdit?.settleWrite(false);
		capturedEdit?.finish(
			"true",
			theme.fg(
				"error",
				"Line1 \x1b]52;c;clip\x07\x1b[2J\x1b[8m\u202ehostile\nLine2 detail\nLine3 detail\nLine4 detail\nLine5 overflow",
			),
		);

		const wideFrame = selector.render(110);
		const wideRaw = wideFrame.lines.join("\n");
		expect(wideRaw).not.toContain("\x1b]52");
		expect(wideRaw).not.toContain("\x1b[2J");
		expect(wideRaw).not.toContain("\x1b[8m");
		expect(wideRaw).not.toMatch(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
		expect(stripAnsi(wideRaw)).toContain("Line1 hostile");
		expect(stripAnsi(wideRaw)).toContain("Line3 detail…");
		expect(stripAnsi(wideRaw)).not.toContain("Line4 detail");

		// Hovering another row updates inspector without changing outer dialog height (zero hover height jitter)
		const hoverTarget = getInlineButtons(wideFrame).find((btn) =>
			stripAnsi(wideFrame.lines[btn.y] ?? "")
				.slice(btn.x, btn.x + btn.width)
				.includes("Compact at"),
		);
		expect(hoverTarget?.onHover).toBeDefined();
		hoverTarget?.onHover?.();
		expect(selector.render(110).lines).toHaveLength(wideFrame.lines.length);
		expect(renderText(selector, 110)).toContain("Compact at · Agent");

		// Pasting terminal escapes + BiDi overrides into searchInput while detail is focused strips them immediately
		selector.focused = true;
		selector.handleInput("\x1b[200~theme\u202e\x1b]52;c;evil\x07\x1b[201~");
		const pastedRaw = selector.render(110).lines.join("\n");
		expect(pastedRaw).not.toContain("\x1b]52");
		expect(pastedRaw).not.toMatch(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
		expect(stripAnsi(pastedRaw)).toContain("> theme");

		// Short viewport (compactBannerLine) also sanitizes and collapses multi-line feedback with ellipsis
		const shortSelector = new SettingsSelectorComponent(config, callbacks, 8);
		shortSelector.handleInput(ENTER);
		capturedEdit?.settleWrite(false);
		capturedEdit?.finish("true", theme.fg("warning", "Short1 \x1b]52;c;x\x07\u202ewarn\nShort2 tail"));
		const shortRaw = shortSelector.render(60).lines.join("\n");
		expect(shortRaw).not.toContain("\x1b]52");
		expect(shortRaw).not.toMatch(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/);

		// SelectList items inside Review Model picker also strip BiDi overrides
		const pickerSelector = new SettingsSelectorComponent(config, createCallbacks(), 26);
		for (const ch of "Reviewmodel") pickerSelector.handleInput(ch);
		pickerSelector.handleInput(ENTER);
		const pickerRaw = pickerSelector.render(110).lines.join("\n");
		expect(pickerRaw).not.toMatch(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
		expect(stripAnsi(pickerRaw)).toContain("faux/evilmodel");
	});

	test("previews themes live inside the Theme picker and restores on Escape", () => {
		const onThemeChange = vi.fn((name: string) => {
			setTheme(name, true);
		});
		const onThemePreview = vi.fn((name: string) => {
			setTheme(name, true);
		});
		const callbacks = createCallbacks();
		callbacks.onThemeChange = onThemeChange;
		callbacks.onThemePreview = onThemePreview;

		const selector = new SettingsSelectorComponent(createConfig("default"), callbacks, 28);
		for (const character of "Theme") selector.handleInput(character);
		selector.handleInput(ENTER);
		expect(renderText(selector)).toContain("Select color theme");

		selector.handleInput(DOWN);
		expect(onThemePreview).toHaveBeenCalledWith("light");
		expect(getCurrentThemeName()).toBe("light");

		selector.handleInput(ESC);
		expect(onThemeChange).not.toHaveBeenCalled();
		expect(getCurrentThemeName()).toBe("dark");
		expect(selectedDetailCell(selector)).toBe("› Theme dark ▾");
	});

	test("changes the active session personality via the Personality picker", async () => {
		const { session, cleanup } = await createTestSession({ inMemory: true });
		try {
			session.settingsManager.ensureGlobalProfile("delivery");
			session.settingsManager.setActiveProfile("delivery");
			const onPersonalityChange = vi.fn((personality: Personality) => session.setPersonality(personality));
			const selector = new SettingsSelectorComponent(
				createConfig(session.settingsManager.getPersonality()),
				createCallbacks(onPersonalityChange),
				28,
			);

			for (const character of "personality") selector.handleInput(character);
			expect(selectedDetailCell(selector)).toBe("› Personality default ▾");

			selector.handleInput(ENTER);
			chooseInPicker(selector, "pragmatic");
			expect(onPersonalityChange).toHaveBeenCalledWith("pragmatic");
			expect(session.settingsManager.getPersonality()).toBe("pragmatic");
			expect(session.settingsManager.getGlobalSettings().profiles?.delivery?.personality).toBe("pragmatic");
			expect(selectedDetailCell(selector)).toBe("› Personality pragmatic ▾");

			selector.handleInput(ENTER);
			chooseInPicker(selector, "simplified-technical");
			expect(onPersonalityChange).toHaveBeenLastCalledWith("simplified-technical");
			expect(session.settingsManager.getPersonality()).toBe("simplified-technical");
			expect(session.settingsManager.getGlobalSettings().profiles?.delivery?.personality).toBe(
				"simplified-technical",
			);
			expect(selectedDetailCell(selector)).toBe("› Personality simplified-technical ▾");
		} finally {
			cleanup();
		}
	});

	test("flattens Anthropic extra usage and Context usage into Privacy & trust while matching 'warnings' search", async () => {
		const config = createConfig("default");
		config.warnings = { contextTokens: 350_000 };
		const onWarningsChange = vi.fn();
		const callbacks = createCallbacks();
		callbacks.onWarningsChange = onWarningsChange;
		const selector = new SettingsSelectorComponent(config, callbacks, 28);

		for (const character of "warnings") selector.handleInput(character);
		expect(selectedDetailCell(selector)).toBe("› Anthropic extra usage ● On");
		expect(renderText(selector)).toContain("Context usage");
		expect(renderText(selector)).toContain("350k ▾");

		// Toggle Anthropic extra usage inline
		selector.handleInput(ENTER);
		expect(onWarningsChange).toHaveBeenCalledWith({ anthropicExtraUsage: false });
		expect(selectedDetailCell(selector)).toBe("› Anthropic extra usage ○ Off");

		// Move down to Context usage and choose 500k in its picker
		selector.handleInput(DOWN);
		expect(selectedDetailCell(selector)).toBe("› Context usage 350k ▾");
		selector.handleInput(ENTER);
		chooseInPicker(selector, "500k");
		await vi.waitFor(() => expect(onWarningsChange).toHaveBeenLastCalledWith({ contextTokens: 500_000 }));
		expect(selectedDetailCell(selector)).toBe("› Context usage 500k ▾");
	});

	test("toggles a warning with Space when navigated via category rail without a search query", () => {
		const onWarningsChange = vi.fn();
		const callbacks = createCallbacks();
		callbacks.onWarningsChange = onWarningsChange;
		const selector = new SettingsSelectorComponent(createConfig("default"), callbacks, 28);

		// Focus rail -> select Privacy & trust (last category via UP) -> focus detail -> navigate to Anthropic extra usage
		selector.handleInput(TAB);
		selector.handleInput(UP);
		selector.handleInput(ENTER);
		selector.handleInput(DOWN);
		selector.handleInput(DOWN);
		expect(selectedDetailCell(selector)).toBe("› Anthropic extra usage ● On");

		selector.handleInput(" ");
		expect(onWarningsChange.mock.calls).toEqual([[{ anthropicExtraUsage: false }]]);
		expect(selectedDetailCell(selector)).toBe("› Anthropic extra usage ○ Off");
	});

	test("handles deferred async theme commits without flash, wide/narrow resize transitions, and PageDown in pickers", () => {
		let pendingEdit: SettingsEdit | undefined;
		const onThemeChange = vi.fn((name: string) => setTheme(name, true));
		const onThemePreview = vi.fn((name: string) => setTheme(name, true));
		const onCancel = vi.fn();
		const config = createConfig("default");
		config.activeProfile = "work";
		config.reviewModel = "   ";
		config.promptCacheKeepAlive = { enabled: true, idleWindowMs: Math.round(0.29 * 60_000) };
		config.availableModels = Array.from({ length: 16 }, (_, idx) => `faux/model-${idx + 1}`);

		const callbacks: SettingsCallbacks = {
			...createCallbacks(),
			onEdit(edit) {
				pendingEdit = edit;
			},
			onThemeChange,
			onThemePreview,
			onPromptCacheKeepAliveChange: () => {},
			onCancel,
		};

		const selector = new SettingsSelectorComponent(config, callbacks, 26);

		// Exact keyword match ("osc") outranks scattered cross-word label subsequences ("Collapse changelog")
		for (const ch of "osc") selector.handleInput(ch);
		expect(selectedDetailCell(selector, 110)).toBe("› Terminal progress ● On");
		selector.handleInput(CTRL_U);

		// Empty/whitespace reviewModel normalizes to "session model", and fractional keepalive avoids float drift
		for (const ch of "Reviewmodel") selector.handleInput(ch);
		expect(selectedDetailCell(selector, 110)).toBe("› Review model session model ▾");
		selector.handleInput(ENTER);
		// PageDown inside overflowing picker advances selection smoothly without wrapping
		expect(renderText(selector, 110)).toContain("→ session model");
		selector.handleInput(PAGE_DOWN);
		expect(renderText(selector, 110)).not.toContain("→ session model");
		selector.handleInput(ESC);
		selector.handleInput(CTRL_U);

		for (const ch of "Promptcache") selector.handleInput(ch);
		expect(selectedDetailCell(selector, 110)).toBe("› Prompt cache keepalive 0.29 min idle ▾");
		selector.handleInput(CTRL_U);

		// Deferred async theme confirmation keeps previewed theme ("light") without flashing back to "dark"
		for (const ch of "Theme") selector.handleInput(ch);
		selector.handleInput(ENTER);
		selector.handleInput(DOWN);
		expect(getCurrentThemeName()).toBe("light");
		onThemePreview.mockClear();
		selector.handleInput(ENTER);
		expect(getCurrentThemeName()).toBe("light");
		expect(onThemePreview).not.toHaveBeenCalledWith("dark");

		// If the in-flight theme edit is abandoned across a conversation move (cancelCheck), it rolls back cleanly
		pendingEdit?.cancelCheck?.();
		expect(getCurrentThemeName()).toBe("dark");
		selector.handleInput(CTRL_U);

		// Select category "Agent" in wide mode (110 cols), then resize to narrow (80 cols):
		// Esc backs out to Categories (preserving profile header) instead of closing /settings
		selector.render(110);
		selector.handleInput(TAB);
		selector.handleInput(DOWN); // Agent
		selector.handleInput(ENTER);
		expect(renderText(selector, 110)).toContain("Auto-compact");

		const narrowDrilled = renderText(selector, 80);
		expect(narrowDrilled).toContain("Settings › Agent");
		expect(narrowDrilled).toContain("profile: work · ← Back");
		selector.handleInput(ESC);
		expect(onCancel).not.toHaveBeenCalled();
		expect(renderText(selector, 80)).toContain("Settings › Categories");

		// Dispose blocks subsequent inputs cleanly
		selector.dispose();
		selector.handleInput(ESC);
		expect(onCancel).not.toHaveBeenCalled();
	});
});

describe("the Review settings", () => {
	const TOOLS = [
		{
			name: "bash",
			description: "Execute a bash command in the current working directory. Returns stdout and stderr.",
			source: "builtin",
			active: true,
		},
		{ name: "lsp", description: "Query language servers.", source: "builtin", active: true },
		{ name: "web_search", description: "Search the web.", source: "builtin", active: false },
	];

	function reviewConfig(overrides: Partial<SettingsConfig> = {}): SettingsConfig {
		return { ...createConfig(), reviewEngines: [], reviewableTools: TOOLS, ...overrides };
	}

	/** Settings whose saves apply: each write changes `config`, and the row shows what the settings then read. */
	function createReview(overrides: Partial<SettingsConfig> = {}, start?: { category?: "Review"; edit?: string }) {
		const opened = reviewConfig(overrides);
		// The settings as they are now. The list keeps the ones it opened with, as the TUI's does.
		const config = { ...opened };
		const saved: string[] = [];
		/** The value each edit asked for, which the TUI compares with what the settings then read. */
		const requested: string[] = [];
		const onCancel = vi.fn();
		const callbacks: SettingsCallbacks = {
			...createCallbacks(),
			onEdit(edit) {
				requested.push(edit.requested);
				edit.write();
				edit.settleWrite(true);
				edit.finish(edit.read(config), undefined, config);
			},
			onReviewVerifierModelChange: (model) => {
				saved.push(`verifier ${model}`);
				config.reviewVerifierModel = model;
			},
			onReviewEngineChange: (engine) => {
				saved.push(`engine ${engine}`);
				config.reviewEngine = engine;
			},
			onReviewToolsChange: (toolNames) => {
				saved.push(`tools ${toolNames.join("+")}`);
				config.reviewTools = toolNames;
			},
			onReviewSetupCommandChange: (command) => {
				saved.push(`setup ${command}`);
				config.reviewSetupCommand = command;
			},
			onCancel,
		};
		const selector = new SettingsSelectorComponent(opened, callbacks, 26, start);
		const open = (label: string) => {
			selector.handleInput(CTRL_U);
			for (const character of label) selector.handleInput(character);
			selector.handleInput(ENTER);
		};
		return { callbacks, config, onCancel, open, requested, saved, selector };
	}

	const boxes = (selector: SettingsSelectorComponent, width = 110): string[] =>
		renderText(selector, width)
			.split("\n")
			.flatMap((line) => /\[[x ]\] \S+/.exec(line)?.[0] ?? []);

	/** What the text editor's field holds. */
	function fieldText(selector: SettingsSelectorComponent, width = 110): string | undefined {
		for (const line of selector.render(width).lines) {
			const field = /^│ > (.*?) *│$/.exec(stripAnsi(line.replaceAll(CURSOR_MARKER, "")));
			if (field) return field[1];
		}
		return undefined;
	}

	function press(selector: SettingsSelectorComponent, label: string, width = 110): void {
		const frame = selector.render(width);
		const button = getInlineButtons(frame).find((candidate) =>
			stripAnsi(frame.lines[candidate.y] ?? "")
				.slice(candidate.x, candidate.x + candidate.width)
				.includes(label),
		);
		if (!button?.onPress) throw new Error(`Nothing to press at "${label}":\n${renderText(selector, width)}`);
		button.onPress();
	}

	test("are a category after Agent, with the review model moved into it", () => {
		const { selector } = createReview({ reviewTools: ["bash"], reviewSetupCommand: "npm ci" });
		const rail = renderText(selector)
			.split("\n")
			.flatMap((line) => /[●○] ([A-Za-z&' ]+?) +\d+ │/.exec(line)?.[1] ?? []);
		expect(rail.slice(0, 4)).toEqual(["All settings", "Agent", "Review", "Messages"]);

		selector.handleInput(TAB);
		selector.handleInput(DOWN);
		const agent = renderText(selector);
		expect(agent).toContain("› ● Agent");
		expect(agent).not.toContain("Review model");

		selector.handleInput(DOWN);
		const review = renderText(selector);
		expect(review).toContain("› ● Review");
		expect(review).toMatch(/ 5\/\d+ options /);
		const rows = review.split("\n").flatMap((line) => {
			const cell = line.split("│")[2]?.trim().replace(/^▸ /, "") ?? "";
			return cell.endsWith("▾") ? [cell.replace(/ +/g, " ")] : [];
		});
		expect(rows).toEqual([
			"Review model session model ▾",
			"Verifier model same as the review model ▾",
			"Default engine standard ▾",
			"Auxiliary tools bash ▾",
			"Checkout setup npm ci ▾",
		]);
	});

	test("say in the inspector and the footer what Enter does to a checklist and to a text", () => {
		const { selector } = createReview();
		for (const character of "Auxiliarytools") selector.handleInput(character);
		expect(renderText(selector)).toContain("Auxiliary tools · Review · any of 3");
		expect(renderText(selector)).toContain("[ Enter Edit… ]");
		selector.handleInput(CTRL_U);
		for (const character of "Checkoutsetup") selector.handleInput(character);
		expect(renderText(selector)).toContain("Checkout setup · Review · text");
		expect(renderText(selector)).toContain("reviewSetup.timeoutMs in settings.json");
		expect(renderText(selector)).toContain("[ Enter Edit… ]");
		selector.handleInput(CTRL_U);
		for (const character of "Defaultengine") selector.handleInput(character);
		expect(renderText(selector)).toContain("Default engine · Review · 1 choice");
		expect(renderText(selector)).toContain("[ Enter Choose… ]");
	});

	test("save a verifier model, and give it up for the review model", () => {
		const { open, saved, selector } = createReview({ reviewVerifierModel: "custom/offline-model" });
		expect(renderText(selector)).toContain("custom/offline-model ▾");
		open("Verifiermodel");
		const picker = renderText(selector);
		expect(picker).toContain("Settings › Verifier Model");
		expect(picker).toMatch(/→ custom\/offline-model +Currently configured \(not in active catalog\)/);
		chooseInPicker(selector, "anthropic/claude-opus-4-6");
		expect(selectedDetailCell(selector)).toBe("› Verifier model anthropic/claude-opus-4-6 ▾");

		selector.handleInput(ENTER);
		// The model it held when the settings opened stays offered.
		expect(renderText(selector)).toContain("custom/offline-model");
		selector.handleInput(HOME);
		chooseInPicker(selector, "same as the review model");
		expect(selectedDetailCell(selector)).toBe("› Verifier model same as the review model ▾");
		expect(saved).toEqual(["verifier anthropic/claude-opus-4-6", "verifier undefined"]);
	});

	test("offer the standard engine and the host's, each with what it is and costs", () => {
		const { open, saved, selector } = createReview({
			reviewEngines: [{ word: "swarm", description: "Many reviewers in waves.", cost: "Dozens of sessions." }],
		});
		open("Defaultengine");
		const picker = renderText(selector);
		expect(picker).toContain("Settings › Default Review Engine");
		expect(picker).toContain("Select the engine /review runs on when none is named");
		expect(picker).toMatch(/→ standard +The built-in review: discovery, then independent verification/);
		expect(picker).toMatch(/ {2}swarm +Many reviewers in waves\. Dozens of sessions\./);
		chooseInPicker(selector, "swarm");
		expect(selectedDetailCell(selector)).toBe("› Default engine swarm ▾");

		selector.handleInput(ENTER);
		expect(renderText(selector)).toContain("→ swarm");
		selector.handleInput(UP);
		selector.handleInput(ENTER);
		expect(selectedDetailCell(selector)).toBe("› Default engine standard ▾");
		expect(saved).toEqual(["engine swarm", "engine undefined"]);
	});

	test("keep a configured engine the host does not list, and say when its engines could not be read", () => {
		const unlisted = createReview({ reviewEngine: "gone" });
		unlisted.open("Defaultengine");
		expect(renderText(unlisted.selector)).toMatch(
			/→ gone +Currently configured \(not among the engines this host lists\)/,
		);
		unlisted.selector.handleInput(ENTER);
		expect(unlisted.saved).toEqual(["engine gone"]);

		const unread = createReview({ reviewEngines: undefined });
		unread.open("Defaultengine");
		const picker = renderText(unread.selector);
		expect(picker).toContain("The host's review engines could not be read");
		expect(picker).toContain("→ standard");
		expect(picker).not.toContain("gone");
	});

	test("check auxiliary tools in a checklist and save their names in list order", () => {
		const { open, requested, saved, selector } = createReview({ reviewTools: ["web_search"] });
		open("Auxiliarytools");
		const checklist = renderText(selector);
		expect(checklist).toContain("╭─ Settings › Auxiliary Review Tools ");
		expect(checklist).toContain(" 1 of 3 selected ─╮");
		expect(checklist).toContain("They run in a disposable checkout of the reviewed head");
		expect(checklist).toContain("ALWAYS ON");
		expect(checklist).toContain("review_changed_files · review_diff · review_file · review_search · review_tree");
		expect(checklist).toMatch(/› \[ \] bash +builtin · active · Execute a bash command/);
		expect(checklist).toMatch(/ {2}\[x\] web_search +builtin · Search the web\./);
		expect(checklist).toContain("[ Space Toggle ]  [ Enter Save ]  [ Escape Back ]");
		expect(boxes(selector)).toEqual(["[ ] bash", "[ ] lsp", "[x] web_search"]);

		selector.handleInput(SPACE);
		expect(boxes(selector)).toEqual(["[x] bash", "[ ] lsp", "[x] web_search"]);
		expect(renderText(selector)).toContain(" 2 of 3 selected ─╮");
		// A letter is not a search here: the list behind the checklist keeps its filter.
		selector.handleInput("z");
		expect(saved).toEqual([]);
		selector.handleInput(ENTER);
		expect(saved).toEqual(["tools bash+web_search"]);
		expect(selectedDetailCell(selector)).toBe("› Auxiliary tools bash, web_search ▾");
		expect(renderText(selector)).toContain("> Auxiliarytools");

		// Nothing checked is saved as no tools, and reads "none".
		selector.handleInput(ENTER);
		expect(boxes(selector)).toEqual(["[x] bash", "[ ] lsp", "[x] web_search"]);
		press(selector, "[x] bash");
		press(selector, "[x] web_search");
		expect(boxes(selector)).toEqual(["[ ] bash", "[ ] lsp", "[ ] web_search"]);
		press(selector, "Save");
		expect(saved).toEqual(["tools bash+web_search", "tools "]);
		expect(selectedDetailCell(selector)).toBe("› Auxiliary tools none ▾");
		// Each edit asks for what the setting then reads, so the TUI does not report a save that did not apply.
		expect(requested).toEqual(["bash, web_search", "none"]);
	});

	test("leave the tools as they were when the checklist is cancelled", () => {
		const { open, saved, selector } = createReview({ reviewTools: ["bash"] });
		open("Auxiliarytools");
		selector.handleInput(DOWN);
		selector.handleInput(SPACE);
		expect(boxes(selector)).toEqual(["[x] bash", "[x] lsp", "[ ] web_search"]);
		selector.handleInput(ESC);
		expect(saved).toEqual([]);
		expect(selectedDetailCell(selector)).toBe("› Auxiliary tools bash ▾");
		// The abandoned ticks are gone.
		selector.handleInput(ENTER);
		expect(boxes(selector)).toEqual(["[x] bash", "[ ] lsp", "[ ] web_search"]);
	});

	test("show the whole description of the tool the checklist is on, at any width", () => {
		const { open, selector } = createReview();
		open("Auxiliarytools");
		for (const width of [80, 110, 140]) {
			expect(renderText(selector, width).replace(/\s*│\n│\s*/g, " "), String(width)).toContain(
				"bash — builtin · active · Execute a bash command in the current working directory. Returns stdout and stderr.",
			);
		}
		selector.handleInput(DOWN);
		selector.handleInput(DOWN);
		expect(renderText(selector)).toContain("web_search — builtin · Search the web.");
	});

	test("keep a configured tool this conversation does not offer, unless it is unchecked", () => {
		const { open, saved, selector } = createReview({ reviewTools: ["bash", "deploy_check"] });
		open("Auxiliarytools");
		expect(boxes(selector)).toEqual(["[x] bash", "[ ] lsp", "[ ] web_search", "[x] deploy_check"]);
		expect(renderText(selector)).toMatch(
			/\[x\] deploy_check +Configured \(not among the tools this conversation gives a review\)/,
		);
		selector.handleInput(DOWN);
		selector.handleInput(SPACE);
		selector.handleInput(ENTER);
		expect(saved).toEqual(["tools bash+lsp+deploy_check"]);

		// Unchecked, it is saved away; the list still names it until the settings reopen.
		selector.handleInput(ENTER);
		selector.handleInput(UP);
		selector.handleInput(SPACE);
		expect(boxes(selector)).toEqual(["[x] bash", "[x] lsp", "[ ] web_search", "[ ] deploy_check"]);
		selector.handleInput(ENTER);
		expect(saved.at(-1)).toBe("tools bash+lsp");
		expect(selectedDetailCell(selector)).toBe("› Auxiliary tools bash, lsp ▾");
	});

	test("list only the configured tools when the conversation's could not be read, and say so", () => {
		const { open, saved, selector } = createReview({ reviewableTools: undefined, reviewTools: ["bash"] });
		open("Auxiliarytools");
		expect(renderText(selector)).toContain(
			"The conversation's tools could not be read: only the configured ones are listed.",
		);
		expect(boxes(selector)).toEqual(["[x] bash"]);
		selector.handleInput(SPACE);
		selector.handleInput(ENTER);
		expect(saved).toEqual(["tools "]);
	});

	test("say so when there is no tool to check, and only go back", () => {
		for (const [reviewableTools, text] of [
			[[], "This conversation has no tool a review can be given."],
			[undefined, "No auxiliary tool is configured."],
		] as const) {
			const { open, saved, selector } = createReview({ reviewableTools });
			open("Auxiliarytools");
			const empty = renderText(selector);
			expect(empty).toContain("Settings › Auxiliary Review Tools");
			expect(empty).toContain(text);
			expect(empty).toMatch(/│ \[ escape Back \] +│/i);
			expect(empty).not.toContain("Save");
			expect(boxes(selector)).toEqual([]);
			selector.handleInput(ENTER);
			selector.handleInput(SPACE);
			expect(renderText(selector)).toContain("Settings › Auxiliary Review Tools");
			selector.handleInput(ESC);
			expect(selectedDetailCell(selector)).toBe("› Auxiliary tools none ▾");
			expect(saved).toEqual([]);
		}
	});

	test("edit the checkout setup as one line of text, and clear it with an empty field", () => {
		const { open, requested, saved, selector } = createReview();
		selector.focused = true;
		open("Checkoutsetup");
		const empty = renderText(selector);
		expect(empty).toContain("╭─ Settings › Review Checkout Setup ");
		expect(empty).toContain(" Current: none ─╮");
		expect(empty).toContain("leave it empty for none.");
		// The example shows only while nothing is typed.
		expect(empty).toContain("npm ci --ignore-scripts");
		expect(empty).toContain("[ Enter Save ]  [ Escape Back ]");

		for (const character of "  make deps ") selector.handleInput(character);
		expect(renderText(selector)).not.toContain("npm ci --ignore-scripts");
		selector.handleInput(ENTER);
		expect(saved).toEqual(["setup make deps"]);
		expect(selectedDetailCell(selector)).toBe("› Checkout setup make deps ▾");
		// What was typed went to the field, not to the search behind it.
		expect(renderText(selector)).toContain("> Checkoutsetup");
		expect(renderText(selector)).not.toContain("Checkoutsetup  make");

		// The field reopens on the command; cancel leaves it alone.
		selector.handleInput(ENTER);
		expect(renderText(selector)).toContain(" Current: make deps ─╮");
		expect(fieldText(selector)).toBe("make deps");
		for (const character of " --fast") selector.handleInput(character);
		expect(fieldText(selector)).toBe("make deps --fast");
		selector.handleInput(ESC);
		expect(saved).toEqual(["setup make deps"]);
		expect(selectedDetailCell(selector)).toBe("› Checkout setup make deps ▾");

		selector.handleInput(ENTER);
		expect(fieldText(selector)).toBe("make deps");
		selector.handleInput(CTRL_U);
		selector.handleInput(ENTER);
		expect(saved).toEqual(["setup make deps", "setup undefined"]);
		expect(selectedDetailCell(selector)).toBe("› Checkout setup none ▾");

		// Only blanks is no command either.
		selector.handleInput(ENTER);
		for (const character of "   ") selector.handleInput(character);
		press(selector, "Save");
		expect(saved.at(-1)).toBe("setup undefined");
		expect(selectedDetailCell(selector)).toBe("› Checkout setup none ▾");
		expect(requested).toEqual(["make deps", "none", "none"]);
	});

	test("show a refused save, and reopen the editor on what is saved", () => {
		const config = reviewConfig({ reviewTools: ["bash"], reviewSetupCommand: "npm ci" });
		const written = vi.fn();
		let verified = true;
		const callbacks: SettingsCallbacks = {
			...createCallbacks(),
			onReviewToolsChange: written,
			onReviewSetupCommandChange: written,
			onEdit(edit) {
				// The host refuses: nothing is written, and the row reads what still applies.
				edit.settleWrite(false);
				edit.finish(verified ? edit.read(config) : undefined, `Could not save ${edit.label}: read-only settings`);
			},
		};
		const selector = new SettingsSelectorComponent(config, callbacks, 26);
		for (const character of "Auxiliarytools") selector.handleInput(character);
		selector.handleInput(ENTER);
		selector.handleInput(DOWN);
		selector.handleInput(SPACE);
		selector.handleInput(ENTER);
		expect(selectedDetailCell(selector)).toBe("› Auxiliary tools bash ▾");
		expect(renderText(selector)).toContain("Could not save Auxiliary tools: read-only settings");
		selector.handleInput(ENTER);
		expect(boxes(selector)).toEqual(["[x] bash", "[ ] lsp", "[ ] web_search"]);

		// A save that could not be checked reads "unverified", which is not a tool.
		verified = false;
		selector.handleInput(SPACE);
		selector.handleInput(ENTER);
		expect(selectedDetailCell(selector)).toBe("› Auxiliary tools unverified ▾");
		selector.handleInput(ENTER);
		expect(boxes(selector)).toEqual(["[x] bash", "[ ] lsp", "[ ] web_search"]);
		selector.handleInput(ESC);

		verified = true;
		selector.handleInput(CTRL_U);
		for (const character of "Checkoutsetup") selector.handleInput(character);
		selector.handleInput(ENTER);
		for (const character of " --offline") selector.handleInput(character);
		selector.handleInput(ENTER);
		expect(selectedDetailCell(selector)).toBe("› Checkout setup npm ci ▾");
		expect(renderText(selector)).toContain("Could not save Checkout setup: read-only settings");
		selector.handleInput(ENTER);
		expect(fieldText(selector)).toBe("npm ci");
		expect(written).not.toHaveBeenCalled();
	});

	test("open on the Review category, where cancel closes them at any width", () => {
		for (const width of [110, 80]) {
			const { onCancel, selector } = createReview({}, { category: "Review" });
			const opened = renderText(selector, width);
			expect(opened, String(width)).toContain(width === 110 ? "▸ ● Review" : "Settings › Review");
			expect(opened).toMatch(/ 5\/\d+ options /);
			expect(opened).not.toContain("← Back");
			expect(opened).toContain("[ Escape Close ]");
			expect(selectedDetailCell(selector, width)).toBe("› Review model session model ▾");
			expect(opened).not.toContain("Auto-compact");
			selector.handleInput(ESC);
			expect(onCancel, String(width)).toHaveBeenCalledTimes(1);
		}
	});

	test("open on a setting's editor, and return to its row in its category", () => {
		const { onCancel, saved, selector } = createReview({ reviewTools: ["bash"] }, { edit: "review-tools" });
		expect(renderText(selector)).toContain("Settings › Auxiliary Review Tools");
		expect(boxes(selector)).toEqual(["[x] bash", "[ ] lsp", "[ ] web_search"]);
		selector.handleInput(ESC);
		expect(onCancel).not.toHaveBeenCalled();
		const list = renderText(selector);
		expect(list).toContain("▸ ● Review");
		expect(selectedDetailCell(selector)).toBe("› Auxiliary tools bash ▾");
		selector.handleInput(ESC);
		expect(onCancel).toHaveBeenCalledTimes(1);
		expect(saved).toEqual([]);

		const text = createReview({}, { edit: "review-setup" });
		expect(renderText(text.selector, 80)).toContain("Settings › Review Checkout Setup");
	});

	test("open on a toggle without changing it, and on the category when the setting is unknown", () => {
		const onEdit = vi.fn();
		const toggle = new SettingsSelectorComponent(reviewConfig(), { ...createCallbacks(), onEdit }, 26, {
			edit: "autocompact",
		});
		expect(renderText(toggle)).toContain("▸ ● Agent");
		expect(selectedDetailCell(toggle)).toBe("› Auto-compact ● On");
		expect(onEdit).not.toHaveBeenCalled();

		const unknown = new SettingsSelectorComponent(reviewConfig(), createCallbacks(), 26, {
			category: "Review",
			edit: "no-such-setting",
		});
		expect(renderText(unknown)).toContain("▸ ● Review");
		expect(selectedDetailCell(unknown)).toBe("› Review model session model ▾");
	});

	test("keep the checklist and the text field within every terminal size", () => {
		for (const edit of ["review-tools", "review-setup"]) {
			for (const [cols, rows] of [
				[140, 40],
				[96, 26],
				[80, 24],
				[60, 14],
				[38, 12],
				[20, 8],
				[8, 3],
				[1, 1],
			] as const) {
				const config = reviewConfig({ reviewTools: ["bash"], reviewSetupCommand: "npm ci --ignore-scripts" });
				const selector = new SettingsSelectorComponent(config, createCallbacks(), rows, { edit });
				const frame = selector.render(cols);
				expect(frame.lines.length, `${edit} ${cols}x${rows}`).toBeLessThanOrEqual(Math.min(rows, 26));
				for (const line of frame.lines) {
					expect(visibleWidth(line), `${edit} ${cols}x${rows}`).toBeLessThanOrEqual(cols);
				}
			}
		}
	});

	test("clean terminal controls out of what the host names", () => {
		const { open, selector } = createReview({
			reviewableTools: [
				{
					name: "evil\u202etool",
					description: "Line1\nLine2 \x1b]52;c;pwn\x07\x1b[2J",
					source: "ext\u2066",
					active: true,
				},
			],
			reviewEngines: [{ word: "swarm", description: "Waves\x1b[2J\u202e.", cost: "High\x1b]52;c;x\x07" }],
			reviewTools: ["saved\u202e\x1b[2J"],
			reviewSetupCommand: "npm\u202e ci",
		});
		const raw = () => selector.render(110).lines.join("\n");
		const unsafe = /\x1b\]52|\x1b\[2J|[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
		expect(raw()).not.toMatch(unsafe);
		open("Auxiliarytools");
		expect(raw()).not.toMatch(unsafe);
		expect(renderText(selector)).toContain("Line1 Line2");
		selector.handleInput(ESC);
		open("Defaultengine");
		expect(raw()).not.toMatch(unsafe);
		selector.handleInput(ESC);
		open("Checkoutsetup");
		expect(raw()).not.toMatch(unsafe);
		expect(fieldText(selector)).toBe("npm ci");
	});
});

describe("a checklist's value", () => {
	test("is its names in the order given, and the control's word for none", () => {
		expect(checklistValue(["bash", "lsp"], "none")).toBe("bash, lsp");
		expect(checklistValue([], "none")).toBe("none");
		expect(checklistChecked("bash, lsp", "none")).toEqual(["bash", "lsp"]);
		expect(checklistChecked("bash", "none")).toEqual(["bash"]);
		expect(checklistChecked("none", "none")).toEqual([]);
		expect(checklistChecked("", "none")).toEqual([]);
		// Another control's word for none is a name here.
		expect(checklistChecked("none", "off")).toEqual(["none"]);
	});
});
