import type { ThinkingLevel } from "@hansjm10/volt-agent-core";
import type { Transport } from "@hansjm10/volt-ai";
import {
	Container,
	getCapabilities,
	type ScrollViewScrollbar,
	type SelectItem,
	SelectList,
	type SelectListLayoutOptions,
	type SettingItem,
	SettingsList,
	Spacer,
	Text,
} from "@hansjm10/volt-tui";
import { formatHttpIdleTimeoutMs, HTTP_IDLE_TIMEOUT_CHOICES } from "../../../core/http-dispatcher.ts";
import { PERSONALITIES, type Personality } from "../../../core/personality.ts";
import type {
	DefaultProjectTrust,
	FullscreenExitOutput,
	ImageFallbackMode,
	ImageWidthSetting,
	PromptCacheKeepAliveConfig,
	TuiMode,
	TurnDoneAlert,
	WarningSettings,
} from "../../../core/settings-manager.ts";
import { getSelectListTheme, getSettingsListTheme, theme } from "../../../core/theme/runtime.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyDisplayText } from "./keybinding-hints.ts";

const SETTINGS_SUBMENU_SELECT_LIST_LAYOUT: SelectListLayoutOptions = {
	minPrimaryColumnWidth: 12,
	maxPrimaryColumnWidth: 32,
};

const THINKING_DESCRIPTIONS: Record<ThinkingLevel, string> = {
	off: "No reasoning",
	minimal: "Very brief reasoning (~1k tokens)",
	low: "Light reasoning (~2k tokens)",
	medium: "Moderate reasoning (~8k tokens)",
	high: "Deep reasoning (~16k tokens)",
	xhigh: "Extra-high reasoning",
	max: "Maximum available reasoning",
};

const DEFAULT_PROJECT_TRUST_LABELS: Record<DefaultProjectTrust, string> = {
	ask: "Ask",
	always: "Always trust",
	never: "Never trust",
};

const DEFAULT_PROJECT_TRUST_BY_LABEL = new Map(
	Object.entries(DEFAULT_PROJECT_TRUST_LABELS).map(([value, label]) => [label, value as DefaultProjectTrust]),
);

const SESSION_MODEL_LABEL = "session model";
const CONTEXT_WARNING_TOKEN_PRESETS = [0, 250_000, 350_000, 500_000, 750_000] as const;

function formatContextWarningTokens(tokens: number): string {
	if (tokens === 0) return "off";
	if (tokens % 1000 === 0) return `${tokens / 1000}k`;
	return String(tokens);
}

function parseContextWarningTokens(value: string): number {
	if (value === "off") return 0;
	if (value.endsWith("k")) return Math.floor(Number(value.slice(0, -1)) * 1000);
	return Math.floor(Number(value));
}

function formatCompactionThreshold(tokens: number): string {
	return tokens === 0 ? "default" : formatContextWarningTokens(tokens);
}

export interface SettingsConfig {
	autoCompact: boolean;
	/** Exact provider/model ID being configured; absent when no model is selected. */
	currentModel?: string;
	compactionThresholdTokens: number;
	personality: Personality;
	showImages: boolean;
	imageWidthCells: ImageWidthSetting;
	imageFallback?: ImageFallbackMode;
	autoResizeImages: boolean;
	blockImages: boolean;
	enableSkillCommands: boolean;
	steeringMode: "all" | "one-at-a-time";
	followUpMode: "all" | "one-at-a-time";
	transport: Transport;
	httpIdleTimeoutMs: number;
	thinkingLevel: ThinkingLevel;
	availableThinkingLevels: ThinkingLevel[];
	reviewModel?: string;
	/** Model references (provider/id) available for the review model submenu. */
	availableModels: string[];
	currentTheme: string;
	availableThemes: string[];
	hideThinkingBlock: boolean;
	collapseChangelog: boolean;
	enableInstallTelemetry: boolean;
	doubleEscapeAction: "fork" | "tree" | "none";
	treeFilterMode: "default" | "no-tools" | "user-only" | "labeled-only" | "all";
	showHardwareCursor: boolean;
	editorPaddingX: number;
	autocompleteMaxVisible: number;
	quietStartup: boolean;
	defaultProjectTrust: DefaultProjectTrust;
	clearOnShrink: boolean;
	showTerminalProgress: boolean;
	programStatus: boolean;
	reportWorkingDirectory: boolean;
	turnDoneAlert?: TurnDoneAlert;
	promptCacheKeepAlive?: PromptCacheKeepAliveConfig;
	tuiMode: TuiMode;
	fullscreenExitOutput: FullscreenExitOutput;
	fullscreenScrollbar: ScrollViewScrollbar;
	collapseFinishedTurns: boolean;
	warnings: WarningSettings;
}

const PROMPT_CACHE_KEEPALIVE_CHOICES = [
	"off",
	"while working",
	"5 min idle",
	"15 min idle",
	"30 min idle",
	"60 min idle",
];

function formatPromptCacheKeepAlive(config: PromptCacheKeepAliveConfig): string {
	if (!config.enabled) return "off";
	const minutes = config.idleWindowMs / 60_000;
	return minutes === 0 ? "while working" : `${minutes} min idle`;
}

function parsePromptCacheKeepAlive(value: string): "off" | number | undefined {
	if (value === "off") return "off";
	if (value === "while working") return 0;
	const match = /^(\d+(?:\.\d+)?) min idle$/.exec(value);
	return match ? Number(match[1]) : undefined;
}

export interface SettingsCallbacks {
	onAutoCompactChange: (enabled: boolean) => void;
	onCompactionThresholdChange: (tokens: number) => void;
	onPersonalityChange: (personality: Personality) => void;
	onShowImagesChange: (enabled: boolean) => void;
	onImageWidthCellsChange: (width: ImageWidthSetting) => void;
	onImageFallbackChange?: (mode: ImageFallbackMode) => void;
	onAutoResizeImagesChange: (enabled: boolean) => void;
	onBlockImagesChange: (blocked: boolean) => void;
	onEnableSkillCommandsChange: (enabled: boolean) => void;
	onSteeringModeChange: (mode: "all" | "one-at-a-time") => void;
	onFollowUpModeChange: (mode: "all" | "one-at-a-time") => void;
	onTransportChange: (transport: Transport) => void;
	onHttpIdleTimeoutMsChange: (timeoutMs: number) => void;
	onThinkingLevelChange: (level: ThinkingLevel) => void;
	onReviewModelChange: (modelReference: string | undefined) => void;
	onThemeChange: (theme: string) => void;
	onThemePreview?: (theme: string) => void;
	onHideThinkingBlockChange: (hidden: boolean) => void;
	onCollapseChangelogChange: (collapsed: boolean) => void;
	onEnableInstallTelemetryChange: (enabled: boolean) => void;
	onDoubleEscapeActionChange: (action: "fork" | "tree" | "none") => void;
	onTreeFilterModeChange: (mode: "default" | "no-tools" | "user-only" | "labeled-only" | "all") => void;
	onShowHardwareCursorChange: (enabled: boolean) => void;
	onEditorPaddingXChange: (padding: number) => void;
	onAutocompleteMaxVisibleChange: (maxVisible: number) => void;
	onQuietStartupChange: (enabled: boolean) => void;
	onDefaultProjectTrustChange: (defaultProjectTrust: DefaultProjectTrust) => void;
	onClearOnShrinkChange: (enabled: boolean) => void;
	onShowTerminalProgressChange: (enabled: boolean) => void;
	onProgramStatusChange: (enabled: boolean) => void;
	onReportWorkingDirectoryChange: (enabled: boolean) => void;
	onTurnDoneAlertChange?: (mode: TurnDoneAlert) => void;
	/** `"off"`, or the idle window in minutes (0 = only while work runs). */
	onPromptCacheKeepAliveChange?: (mode: "off" | number) => void;
	onTuiModeChange: (mode: TuiMode) => void;
	onFullscreenExitOutputChange: (output: FullscreenExitOutput) => void;
	onFullscreenScrollbarChange: (mode: ScrollViewScrollbar) => void;
	onCollapseFinishedTurnsChange: (collapse: boolean) => void;
	onWarningsChange: (warnings: WarningSettings) => void;
	onCancel: () => void;
}

/**
 * A submenu component for selecting from a list of options.
 */
class WarningSettingsSubmenu extends Container {
	private settingsList: SettingsList;
	private state: WarningSettings;

	constructor(warnings: WarningSettings, onChange: (warnings: WarningSettings) => void, onCancel: () => void) {
		super();

		this.state = { ...warnings };
		const contextWarningTokens = this.state.contextTokens ?? 350_000;
		const contextWarningChoices = [...new Set([...CONTEXT_WARNING_TOKEN_PRESETS, contextWarningTokens])]
			.sort((a, b) => a - b)
			.map(formatContextWarningTokens);

		const items: SettingItem[] = [
			{
				id: "anthropic-extra-usage",
				label: "Anthropic extra usage",
				description: "Warn when Anthropic subscription auth may use paid extra usage",
				currentValue: (this.state.anthropicExtraUsage ?? true) ? "true" : "false",
				values: ["true", "false"],
			},
			{
				id: "context-tokens",
				label: "Context usage",
				description: "Warn in the footer at this context token count. The default is 350k.",
				currentValue: formatContextWarningTokens(contextWarningTokens),
				values: contextWarningChoices,
			},
		];

		this.settingsList = new SettingsList(
			items,
			Math.min(items.length, 10),
			getSettingsListTheme(),
			(id, newValue) => {
				switch (id) {
					case "anthropic-extra-usage":
						this.state = { ...this.state, anthropicExtraUsage: newValue === "true" };
						onChange({ ...this.state });
						break;
					case "context-tokens":
						this.state = { ...this.state, contextTokens: parseContextWarningTokens(newValue) };
						onChange({ ...this.state });
						break;
				}
			},
			onCancel,
		);

		this.addChild(this.settingsList);
	}

	handleInput(data: string): void {
		this.settingsList.handleInput(data);
	}
}

class SelectSubmenu extends Container {
	private selectList: SelectList;

	constructor(
		title: string,
		description: string,
		options: SelectItem[],
		currentValue: string,
		onSelect: (value: string) => void,
		onCancel: () => void,
		onSelectionChange?: (value: string) => void,
	) {
		super();

		// Title
		this.addChild(new Text(theme.bold(theme.fg("accent", title)), 0, 0));

		// Description
		if (description) {
			this.addChild(new Spacer(1));
			this.addChild(new Text(theme.fg("muted", description), 0, 0));
		}

		// Spacer
		this.addChild(new Spacer(1));

		// Select list
		this.selectList = new SelectList(
			options,
			Math.min(options.length, 10),
			getSelectListTheme(),
			SETTINGS_SUBMENU_SELECT_LIST_LAYOUT,
		);

		// Pre-select current value
		const currentIndex = options.findIndex((o) => o.value === currentValue);
		if (currentIndex !== -1) {
			this.selectList.setSelectedIndex(currentIndex);
		}

		this.selectList.onSelect = (item) => {
			onSelect(item.value);
		};

		this.selectList.onCancel = onCancel;

		if (onSelectionChange) {
			this.selectList.onSelectionChange = (item) => {
				onSelectionChange(item.value);
			};
		}

		this.addChild(this.selectList);

		// Hint
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("dim", "  Enter to select · Esc to go back"), 0, 0));
	}

	handleInput(data: string): void {
		this.selectList.handleInput(data);
	}
}

/**
 * Main settings selector component.
 */
export class SettingsSelectorComponent extends Container {
	private settingsList: SettingsList;

	constructor(config: SettingsConfig, callbacks: SettingsCallbacks, terminalRows: number = 24) {
		super();

		const caps = getCapabilities();
		const supportsNativeImages = caps.images !== null;
		const supportsHalfBlock = !supportsNativeImages && caps.trueColor;
		const supportsImages = supportsNativeImages || supportsHalfBlock;
		const followUpKey = keyDisplayText("app.message.followUp");
		let currentWarnings = { ...config.warnings };

		const items: SettingItem[] = [
			{
				id: "autocompact",
				label: "Auto-compact",
				description: "Automatically compact context when it gets too large",
				currentValue: config.autoCompact ? "true" : "false",
				values: ["true", "false"],
			},
			{
				id: "personality",
				label: "Personality",
				description: "Communication style for Volt's built-in system prompt",
				currentValue: config.personality,
				values: [...PERSONALITIES],
			},
			{
				id: "steering-mode",
				label: "Steering mode",
				description:
					"Enter while streaming queues steering messages. 'one-at-a-time': deliver one, wait for response. 'all': deliver all at once.",
				currentValue: config.steeringMode,
				values: ["one-at-a-time", "all"],
			},
			{
				id: "follow-up-mode",
				label: "Follow-up mode",
				description: `${followUpKey} queues follow-up messages until agent stops. 'one-at-a-time': deliver one, wait for response. 'all': deliver all at once.`,
				currentValue: config.followUpMode,
				values: ["one-at-a-time", "all"],
			},
			{
				id: "transport",
				label: "Transport",
				description: "Preferred transport for providers that support multiple transports",
				currentValue: config.transport,
				values: ["sse", "websocket", "websocket-cached", "auto"],
			},
			{
				id: "http-idle-timeout",
				label: "HTTP idle timeout",
				description:
					"Maximum idle gap while waiting for HTTP headers or body chunks. Disable for local models that pause longer than five minutes.",
				currentValue: formatHttpIdleTimeoutMs(config.httpIdleTimeoutMs),
				values: HTTP_IDLE_TIMEOUT_CHOICES.map((choice) => choice.label),
			},
			{
				id: "hide-thinking",
				label: "Hide thinking",
				description: "Hide thinking blocks in assistant responses",
				currentValue: config.hideThinkingBlock ? "true" : "false",
				values: ["true", "false"],
			},
			{
				id: "collapse-changelog",
				label: "Collapse changelog",
				description: "Show condensed changelog after updates",
				currentValue: config.collapseChangelog ? "true" : "false",
				values: ["true", "false"],
			},
			{
				id: "quiet-startup",
				label: "Quiet startup",
				description: "Disable verbose printing at startup",
				currentValue: config.quietStartup ? "true" : "false",
				values: ["true", "false"],
			},
			{
				id: "install-telemetry",
				label: "Install telemetry",
				description: "Send an anonymous version/update ping after changelog-detected updates",
				currentValue: config.enableInstallTelemetry ? "true" : "false",
				values: ["true", "false"],
			},
			{
				id: "default-project-trust",
				label: "Default project trust",
				description: "Fallback behavior when no extension or saved trust decision decides project trust",
				currentValue: DEFAULT_PROJECT_TRUST_LABELS[config.defaultProjectTrust],
				values: Object.values(DEFAULT_PROJECT_TRUST_LABELS),
			},
			{
				id: "double-escape-action",
				label: "Double-escape action",
				description: "Action when pressing Escape twice with empty editor",
				currentValue: config.doubleEscapeAction,
				values: ["tree", "fork", "none"],
			},
			{
				id: "tree-filter-mode",
				label: "Tree filter mode",
				description: "Default filter when opening /tree",
				currentValue: config.treeFilterMode,
				values: ["default", "no-tools", "user-only", "labeled-only", "all"],
			},
			{
				id: "warnings",
				label: "Warnings",
				description: "Enable or disable individual warnings",
				currentValue: "configure",
				submenu: (_currentValue, done) =>
					new WarningSettingsSubmenu(
						currentWarnings,
						(warnings) => {
							currentWarnings = warnings;
							callbacks.onWarningsChange(warnings);
						},
						() => done(),
					),
			},
			{
				id: "thinking",
				label: "Thinking level",
				description: "Reasoning depth for thinking-capable models",
				currentValue: config.thinkingLevel,
				submenu: (currentValue, done) =>
					new SelectSubmenu(
						"Thinking Level",
						"Select reasoning depth for thinking-capable models",
						config.availableThinkingLevels.map((level) => ({
							value: level,
							label: level,
							description: THINKING_DESCRIPTIONS[level],
						})),
						currentValue,
						(value) => {
							callbacks.onThinkingLevelChange(value as ThinkingLevel);
							done(value);
						},
						() => done(),
					),
			},
			{
				id: "review-model",
				label: "Review model",
				description: "Model used by /review (falls back to the session model)",
				currentValue: config.reviewModel ?? SESSION_MODEL_LABEL,
				submenu: (currentValue, done) =>
					new SelectSubmenu(
						"Review Model",
						"Select the model used by /review",
						[
							{
								value: SESSION_MODEL_LABEL,
								label: SESSION_MODEL_LABEL,
								description: "Use whatever model the session is on",
							},
							...config.availableModels.map((reference) => ({
								value: reference,
								label: reference,
							})),
						],
						currentValue,
						(value) => {
							callbacks.onReviewModelChange(value === SESSION_MODEL_LABEL ? undefined : value);
							done(value);
						},
						() => done(),
					),
			},
			{
				id: "tui-mode",
				label: "TUI mode",
				description: "Interface layout; regular uses native scrollback and fullscreen uses a fixed viewport",
				currentValue: config.tuiMode,
				values: ["regular", "fullscreen"],
			},
			{
				id: "fullscreen-exit-output",
				label: "Fullscreen exit output",
				description: "Print the transcript or only a session resume hint when exiting fullscreen mode",
				currentValue: config.fullscreenExitOutput,
				values: ["transcript", "resume-hint"],
			},
			{
				id: "fullscreen-scrollbar",
				label: "Fullscreen scrollbar",
				description: "Scrollbar behavior in fullscreen mode; has no effect in regular mode",
				currentValue: config.fullscreenScrollbar,
				values: ["auto", "always", "hidden"],
			},
			{
				id: "collapse-finished-turns",
				label: "Collapse finished turns",
				description:
					"Fold a finished turn's tool calls and thinking into one summary row in fullscreen mode and /transcript",
				currentValue: config.collapseFinishedTurns ? "true" : "false",
				values: ["true", "false"],
			},
			{
				id: "theme",
				label: "Theme",
				description: "Color theme for the interface",
				currentValue: config.currentTheme,
				submenu: (currentValue, done) =>
					new SelectSubmenu(
						"Theme",
						"Select color theme",
						config.availableThemes.map((t) => ({
							value: t,
							label: t,
						})),
						currentValue,
						(value) => {
							callbacks.onThemeChange(value);
							done(value);
						},
						() => {
							// Restore original theme on cancel
							callbacks.onThemePreview?.(currentValue);
							done();
						},
						(value) => {
							// Preview theme on selection change
							callbacks.onThemePreview?.(value);
						},
					),
			},
		];

		if (config.currentModel) {
			const thresholds = [
				...new Set([
					0,
					100_000,
					150_000,
					200_000,
					250_000,
					350_000,
					500_000,
					750_000,
					config.compactionThresholdTokens,
				]),
			].sort((a, b) => a - b);
			items.splice(1, 0, {
				id: "compact-at",
				label: "Compact at",
				description: `Auto-compact ${config.currentModel} at this token count. Default uses the context limit; requires Auto-compact. Custom counts can be set in settings.json.`,
				currentValue: formatCompactionThreshold(config.compactionThresholdTokens),
				values: thresholds.map(formatCompactionThreshold),
			});
		}

		// Only show image display controls if terminal supports native images or truecolor half-block previews
		let imageOptionsAdded = 0;
		if (supportsImages) {
			const widthChoice = String(config.imageWidthCells);
			const widthValues = ["auto", "60", "80", "120"];
			if (!widthValues.includes(widthChoice)) widthValues.push(widthChoice);
			// Insert after autocompact
			items.splice(1, 0, {
				id: "show-images",
				label: "Show images",
				description: "Render images inline in terminal",
				currentValue: config.showImages ? "true" : "false",
				values: ["true", "false"],
			});
			items.splice(2, 0, {
				id: "image-width-cells",
				label: "Image width",
				description:
					"Preferred inline image width in terminal cells ('auto' fills available width up to native pixels)",
				currentValue: widthChoice,
				values: widthValues,
			});
			imageOptionsAdded = 2;
			if (supportsHalfBlock && callbacks.onImageFallbackChange) {
				items.splice(3, 0, {
					id: "image-fallback",
					label: "Image fallback",
					description:
						"Render truecolor Unicode half-block previews when the terminal has no native image protocol",
					currentValue: config.imageFallback ?? "halfblock",
					values: ["halfblock", "text"],
				});
				imageOptionsAdded = 3;
			}
		}

		// Image auto-resize toggle (always available, affects both attached and read images)
		items.splice(1 + imageOptionsAdded, 0, {
			id: "auto-resize-images",
			label: "Auto-resize images",
			description: "Resize large images to 2000x2000 max for better model compatibility",
			currentValue: config.autoResizeImages ? "true" : "false",
			values: ["true", "false"],
		});

		// Block images toggle (always available, insert after auto-resize-images)
		const autoResizeIndex = items.findIndex((item) => item.id === "auto-resize-images");
		items.splice(autoResizeIndex + 1, 0, {
			id: "block-images",
			label: "Block images",
			description: "Prevent images from being sent to LLM providers",
			currentValue: config.blockImages ? "true" : "false",
			values: ["true", "false"],
		});

		// Skill commands toggle (insert after block-images)
		const blockImagesIndex = items.findIndex((item) => item.id === "block-images");
		items.splice(blockImagesIndex + 1, 0, {
			id: "skill-commands",
			label: "Skill commands",
			description: "Register skills as /skill:name commands",
			currentValue: config.enableSkillCommands ? "true" : "false",
			values: ["true", "false"],
		});

		// Hardware cursor toggle (insert after skill-commands)
		const skillCommandsIndex = items.findIndex((item) => item.id === "skill-commands");
		items.splice(skillCommandsIndex + 1, 0, {
			id: "show-hardware-cursor",
			label: "Show hardware cursor",
			description: "Show the terminal cursor while still positioning it for IME support",
			currentValue: config.showHardwareCursor ? "true" : "false",
			values: ["true", "false"],
		});

		// Editor padding toggle (insert after show-hardware-cursor)
		const hardwareCursorIndex = items.findIndex((item) => item.id === "show-hardware-cursor");
		items.splice(hardwareCursorIndex + 1, 0, {
			id: "editor-padding",
			label: "Editor padding",
			description: "Horizontal padding for input editor (0-3)",
			currentValue: String(config.editorPaddingX),
			values: ["0", "1", "2", "3"],
		});

		// Autocomplete max visible toggle (insert after editor-padding)
		const editorPaddingIndex = items.findIndex((item) => item.id === "editor-padding");
		items.splice(editorPaddingIndex + 1, 0, {
			id: "autocomplete-max-visible",
			label: "Autocomplete max items",
			description: "Max visible items in autocomplete dropdown (3-20)",
			currentValue: String(config.autocompleteMaxVisible),
			values: ["3", "5", "7", "10", "15", "20"],
		});

		// Clear on shrink toggle (insert after autocomplete-max-visible)
		const autocompleteIndex = items.findIndex((item) => item.id === "autocomplete-max-visible");
		items.splice(autocompleteIndex + 1, 0, {
			id: "clear-on-shrink",
			label: "Clear on shrink",
			description: "Clear empty rows when content shrinks (may cause flicker)",
			currentValue: config.clearOnShrink ? "true" : "false",
			values: ["true", "false"],
		});

		// Terminal progress toggle (insert after clear-on-shrink)
		const clearOnShrinkIndex = items.findIndex((item) => item.id === "clear-on-shrink");
		items.splice(clearOnShrinkIndex + 1, 0, {
			id: "terminal-progress",
			label: "Terminal progress",
			description:
				"Show OSC 9;4 progress in the terminal tab bar or taskbar: running, paused while Volt waits on you, or error after a failed turn",
			currentValue: config.showTerminalProgress ? "true" : "false",
			values: ["true", "false"],
		});

		// Turn done alert (insert after terminal-progress)
		if (callbacks.onTurnDoneAlertChange) {
			const terminalProgressIndex = items.findIndex((item) => item.id === "terminal-progress");
			items.splice(terminalProgressIndex + 1, 0, {
				id: "turn-done-alert",
				label: "Turn done alert",
				description:
					"Alert when Volt finishes a response while the terminal is unfocused: bell or desktop notification",
				currentValue: config.turnDoneAlert ?? "off",
				values: ["off", "bell", "notify"],
			});
		}

		// Program status toggle (insert after terminal-progress)
		const terminalProgressIndex = items.findIndex((item) => item.id === "terminal-progress");
		items.splice(terminalProgressIndex + 1, 0, {
			id: "program-status",
			label: "Program status",
			description:
				"Tell terminals that support OSC 7501 whether Volt is idle, working, waiting on you, done, or failed",
			currentValue: config.programStatus ? "true" : "false",
			values: ["true", "false"],
		});

		// Working directory toggle (insert after program-status)
		const programStatusIndex = items.findIndex((item) => item.id === "program-status");
		items.splice(programStatusIndex + 1, 0, {
			id: "report-working-directory",
			label: "Report working directory",
			description:
				"Tell the terminal the conversation's directory (OSC 7), so a new tab or split opens there; Volt reports the shell's again when it quits or suspends",
			currentValue: config.reportWorkingDirectory ? "true" : "false",
			values: ["true", "false"],
		});

		if (callbacks.onPromptCacheKeepAliveChange && config.promptCacheKeepAlive) {
			const httpIdleTimeoutIndex = items.findIndex((item) => item.id === "http-idle-timeout");
			const currentValue = formatPromptCacheKeepAlive(config.promptCacheKeepAlive);
			items.splice(httpIdleTimeoutIndex + 1, 0, {
				id: "prompt-cache-keepalive",
				label: "Prompt cache keepalive",
				description:
					"Refresh supported prompt caches shortly before expiry while work runs and for this long after it finishes",
				currentValue,
				values: PROMPT_CACHE_KEEPALIVE_CHOICES.includes(currentValue)
					? [...PROMPT_CACHE_KEEPALIVE_CHOICES]
					: [...PROMPT_CACHE_KEEPALIVE_CHOICES, currentValue],
			});
		}

		const sectionById: Record<string, string> = {
			autocompact: "Agent",
			"compact-at": "Agent",
			personality: "Agent",
			thinking: "Agent",
			"review-model": "Agent",
			"hide-thinking": "Agent",
			"steering-mode": "Messages",
			"follow-up-mode": "Messages",
			transport: "Messages",
			"http-idle-timeout": "Messages",
			"prompt-cache-keepalive": "Messages",
			theme: "Interface",
			"tui-mode": "Interface",
			"fullscreen-exit-output": "Interface",
			"fullscreen-scrollbar": "Interface",
			"collapse-finished-turns": "Interface",
			"collapse-changelog": "Interface",
			"quiet-startup": "Interface",
			"double-escape-action": "Interface",
			"tree-filter-mode": "Interface",
			"skill-commands": "Interface",
			"show-hardware-cursor": "Interface",
			"editor-padding": "Interface",
			"autocomplete-max-visible": "Interface",
			"show-images": "Images",
			"image-width-cells": "Images",
			"image-fallback": "Images",
			"auto-resize-images": "Images",
			"block-images": "Images",
			"clear-on-shrink": "Terminal",
			"terminal-progress": "Terminal",
			"program-status": "Terminal",
			"report-working-directory": "Terminal",
			"turn-done-alert": "Terminal",
			"install-telemetry": "Privacy & trust",
			"default-project-trust": "Privacy & trust",
			warnings: "Privacy & trust",
		};
		const sectionOrder = ["Agent", "Messages", "Interface", "Images", "Terminal", "Privacy & trust"];
		for (const item of items) {
			item.section = sectionById[item.id];
		}
		items.sort((a, b) => sectionOrder.indexOf(a.section ?? "") - sectionOrder.indexOf(b.section ?? ""));

		// Add borders and persistent wayfinding.
		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.bold(theme.fg("accent", "Settings")), 1, 0));
		this.addChild(new Text(theme.fg("dim", `${items.length} options · type to search`), 1, 0));
		this.addChild(new Spacer(1));

		this.settingsList = new SettingsList(
			items,
			Math.max(5, Math.min(12, terminalRows - 16)),
			getSettingsListTheme(),
			(id, newValue) => {
				switch (id) {
					case "autocompact":
						callbacks.onAutoCompactChange(newValue === "true");
						break;
					case "compact-at":
						callbacks.onCompactionThresholdChange(
							newValue === "default" ? 0 : parseContextWarningTokens(newValue),
						);
						break;
					case "personality":
						callbacks.onPersonalityChange(newValue as Personality);
						break;
					case "show-images":
						callbacks.onShowImagesChange(newValue === "true");
						break;
					case "image-width-cells":
						callbacks.onImageWidthCellsChange(newValue === "auto" ? "auto" : parseInt(newValue, 10));
						break;
					case "image-fallback":
						callbacks.onImageFallbackChange?.(newValue as ImageFallbackMode);
						break;
					case "auto-resize-images":
						callbacks.onAutoResizeImagesChange(newValue === "true");
						break;
					case "block-images":
						callbacks.onBlockImagesChange(newValue === "true");
						break;
					case "skill-commands":
						callbacks.onEnableSkillCommandsChange(newValue === "true");
						break;
					case "steering-mode":
						callbacks.onSteeringModeChange(newValue as "all" | "one-at-a-time");
						break;
					case "follow-up-mode":
						callbacks.onFollowUpModeChange(newValue as "all" | "one-at-a-time");
						break;
					case "transport":
						callbacks.onTransportChange(newValue as Transport);
						break;
					case "prompt-cache-keepalive": {
						const mode = parsePromptCacheKeepAlive(newValue);
						if (mode !== undefined) callbacks.onPromptCacheKeepAliveChange?.(mode);
						break;
					}
					case "http-idle-timeout": {
						const choice = HTTP_IDLE_TIMEOUT_CHOICES.find((item) => item.label === newValue);
						if (choice) {
							callbacks.onHttpIdleTimeoutMsChange(choice.timeoutMs);
						}
						break;
					}
					case "hide-thinking":
						callbacks.onHideThinkingBlockChange(newValue === "true");
						break;
					case "collapse-changelog":
						callbacks.onCollapseChangelogChange(newValue === "true");
						break;
					case "quiet-startup":
						callbacks.onQuietStartupChange(newValue === "true");
						break;
					case "install-telemetry":
						callbacks.onEnableInstallTelemetryChange(newValue === "true");
						break;
					case "default-project-trust": {
						const defaultProjectTrust = DEFAULT_PROJECT_TRUST_BY_LABEL.get(newValue);
						if (defaultProjectTrust) {
							callbacks.onDefaultProjectTrustChange(defaultProjectTrust);
						}
						break;
					}
					case "double-escape-action":
						callbacks.onDoubleEscapeActionChange(newValue as "fork" | "tree");
						break;
					case "tree-filter-mode":
						callbacks.onTreeFilterModeChange(
							newValue as "default" | "no-tools" | "user-only" | "labeled-only" | "all",
						);
						break;
					case "show-hardware-cursor":
						callbacks.onShowHardwareCursorChange(newValue === "true");
						break;
					case "editor-padding":
						callbacks.onEditorPaddingXChange(parseInt(newValue, 10));
						break;
					case "autocomplete-max-visible":
						callbacks.onAutocompleteMaxVisibleChange(parseInt(newValue, 10));
						break;
					case "clear-on-shrink":
						callbacks.onClearOnShrinkChange(newValue === "true");
						break;
					case "terminal-progress":
						callbacks.onShowTerminalProgressChange(newValue === "true");
						break;
					case "program-status":
						callbacks.onProgramStatusChange(newValue === "true");
						break;
					case "report-working-directory":
						callbacks.onReportWorkingDirectoryChange(newValue === "true");
						break;
					case "turn-done-alert":
						callbacks.onTurnDoneAlertChange?.(newValue as TurnDoneAlert);
						break;
					case "tui-mode":
						callbacks.onTuiModeChange(newValue as TuiMode);
						break;
					case "fullscreen-exit-output":
						callbacks.onFullscreenExitOutputChange(newValue as FullscreenExitOutput);
						break;
					case "fullscreen-scrollbar":
						callbacks.onFullscreenScrollbarChange(newValue as ScrollViewScrollbar);
						break;
					case "collapse-finished-turns":
						callbacks.onCollapseFinishedTurnsChange(newValue === "true");
						break;
				}
			},
			callbacks.onCancel,
			{ enableSearch: true },
		);

		this.addChild(this.settingsList);
		this.addChild(new DynamicBorder());
	}

	getSettingsList(): SettingsList {
		return this.settingsList;
	}
}
