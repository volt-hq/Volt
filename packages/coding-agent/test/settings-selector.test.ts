import {
	getInlineButtons,
	resetCapabilitiesCache,
	setCapabilities,
	setKeybindings,
	visibleWidth,
} from "@hansjm10/volt-tui";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { Personality } from "../src/core/personality.ts";
import { getCurrentThemeName, initTheme, setTheme } from "../src/core/theme/runtime.ts";
import {
	type SettingsCallbacks,
	type SettingsConfig,
	SettingsSelectorComponent,
} from "../src/modes/interactive/components/settings-selector.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createTestSession } from "./utilities.ts";

const ENTER = "\r";
const ESC = "\x1b";
const TAB = "\t";
const DOWN = "\x1b[B";
const UP = "\x1b[A";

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

		// Click the Clear button to reset the search query, then toggle with Space when search is empty.
		const frameWithClear = selector.render(110);
		const clearButton = getInlineButtons(frameWithClear).find((btn) =>
			stripAnsi(frameWithClear.lines[btn.y] ?? "")
				.slice(btn.x, btn.x + btn.width)
				.includes("Clear"),
		);
		expect(clearButton).toBeDefined();
		clearButton?.onPress?.();

		for (const character of "reportworking") selector.handleInput(character);
		expect(selectedDetailCell(selector)).toBe("› Report working directory ● On");
		selector.handleInput(ENTER);
		selector.handleInput(ENTER);
		expect(onReportWorkingDirectoryChange.mock.calls).toEqual([[false], [true]]);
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
});
